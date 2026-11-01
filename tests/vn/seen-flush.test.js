// VN-05 D3: tanda sudah-dibaca yang masih menunggu debounce dikeluarkan saat
// aplikasi keluar normal.
//
// Yang dijaga di sini tingkat pelacak dan core: flush memakai pelacak yang sama
// dengan yang mencatat (bukan instance baru), hanya menulis bila memang ada tanda
// tertunda, dan kegagalan tulis terbaca sebagai gagal, bukan sukses yang diam.
// Sambungannya ke `will-quit` di vn-engine/index.js dibuktikan anak Electron
// terisolasi di luar repo, karena event itu milik
// proses Electron sungguhan.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { engineDir } = require('./helpers/paths');
const { muatCoreTerisolasi, muatProgressGate } = require('./helpers/engine-sandbox');

const { buatPelacak, sidikBaris } = require(path.join(engineDir, 'seen-tracker.js'));
const { createIdentitySeenTracker, SEEN_IDENTITY_FILE } = require(path.join(engineDir, 'seen-identity.js'));
const { createChapterServices } = require(path.join(engineDir, 'chapter-services.js'));
const { readChapterScript } = require(path.join(engineDir, 'chapter-script-reader.js'));
const storyCarry = require(path.join(engineDir, 'story-carry.js'));
const rngSesi = require(path.join(engineDir, 'rng-sesi.js'));

const STORY = 'Novel D3';
const PROJECT_ID = 'b7c1d2e3-0d30-4d30-8d30-00000000d301';
const CHAPTER_ID = 'c_d3a0000000000001';
const IDENTITY_CHAPTER = 'Bab Identitas';
const LEGACY_CHAPTER = 'Bab Lama';
const IDENTITY_SCRIPT = [
    { entryId: 'e_satu', type: 'dialogue', text: 'Baris identitas satu' },
    { entryId: 'e_dua', type: 'dialogue', text: 'Baris identitas dua' }
];
const LEGACY_SCRIPT = [
    { type: 'dialogue', text: 'Baris lama satu' },
    { type: 'dialogue', text: 'Baris lama dua' }
];

function makeRoot(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vn-uji-d3-'));
    t.after(() => {
        assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir())));
        fs.rmSync(root, { recursive: true, force: true });
    });
    const novel = path.join(root, 'novels', STORY);
    const write = (file, value) => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify(value, null, 2), 'utf8');
    };
    write(path.join(novel, 'novel-meta.json'), { title: STORY, id: PROJECT_ID });
    write(path.join(novel, IDENTITY_CHAPTER, 'script.json'), IDENTITY_SCRIPT);
    write(path.join(novel, IDENTITY_CHAPTER, 'chapter-meta.json'), { identityFormatVersion: 1, chapterId: CHAPTER_ID });
    write(path.join(novel, LEGACY_CHAPTER, 'script.json'), LEGACY_SCRIPT);
    return root;
}

function savesDir(root) {
    return path.join(root, 'novels', STORY, 'saves');
}

function sha(file) {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** Core, layanan chapter, dan dua pelacak, dirakit seperti index.js. */
function assemble(root) {
    const novels = path.join(root, 'novels');
    const { core, jendela } = muatCoreTerisolasi({ gate: muatProgressGate() });
    core.init(() => jendela, novels);
    const services = createChapterServices({ visualNovelsRoot: novels, artifactsRoot: path.join(root, 'artefak') });
    core.setIdentityReader(services.identityReader);
    const legacySeen = buatPelacak(novels);
    const identitySeen = createIdentitySeenTracker(novels);
    core.setSeenTracker(legacySeen);
    core.setIdentitySeenTracker(identitySeen);
    return { core, novels, legacySeen, identitySeen };
}

/** Mulai sesi lewat pembaca produk lalu kirim baris pertama: core yang mencatat. */
function showFirstLine(app, chapter) {
    const session = app.core.readChapterSession(STORY, chapter, path.join(app.novels, STORY, chapter), 'default',
        dir => readChapterScript({ chapterDir: dir, language: 'default' }));
    assert.ok(session.read.ok, 'Prasyarat: naskah fixture terbaca.');
    app.core.setPlayerAuthorityMode('engine');
    app.core.setState({
        currentStoryTitle: STORY,
        currentChapter: chapter,
        currentVNIndex: 0,
        currentVNScript: session.read.script,
        currentVNIdentity: session.identity,
        vnDialogueHistory: [],
        currentVNState: Object.assign({}, storyCarry.stateAwal(), { variables: {}, rng: rngSesi.buatState(20261008) })
    });
    app.core.processAndSendVNUpdate();
}

test('flush core mengeluarkan tanda yang masih menunggu debounce lewat pelacak runtime yang sama', (t) => {
    const root = makeRoot(t);
    const app = assemble(root);
    const identityFile = path.join(savesDir(root), SEEN_IDENTITY_FILE);
    const legacyFile = path.join(savesDir(root), 'seen.json');

    showFirstLine(app, IDENTITY_CHAPTER);
    showFirstLine(app, LEGACY_CHAPTER);
    // Prasyarat: kedua tanda baru ada di memori. Kalau berkasnya sudah lahir di
    // sini, yang terbukti di bawah bukan flush melainkan debounce.
    assert.equal(fs.existsSync(identityFile), false, 'Prasyarat: seen-identity.json belum ditulis.');
    assert.equal(fs.existsSync(legacyFile), false, 'Prasyarat: seen.json belum ditulis.');

    const results = app.core.flushSeenTrackers();
    assert.deepEqual(results.map(r => [r.file, r.ok, r.written]),
        [['seen.json', true, true], ['seen-identity.json', true, true]]);
    const record = JSON.parse(fs.readFileSync(identityFile, 'utf8'));
    assert.deepEqual(Object.keys(record.chapters[CHAPTER_ID]), ['e_satu']);
    const legacy = JSON.parse(fs.readFileSync(legacyFile, 'utf8'));
    assert.deepEqual(legacy.chapters[LEGACY_CHAPTER], [sidikBaris(undefined, 'Baris lama satu')]);

    // Tanpa tanda baru, flush berikutnya tidak menulis ulang apa pun.
    const before = [sha(identityFile), sha(legacyFile)];
    const again = app.core.flushSeenTrackers();
    assert.deepEqual(again.map(r => [r.file, r.ok, r.written]),
        [['seen.json', true, false], ['seen-identity.json', true, false]]);
    assert.deepEqual([sha(identityFile), sha(legacyFile)], before);
});

test('kunjungan ulang tanpa tanda baru tidak membuat flush menulis ulang seen.json', (t) => {
    const root = makeRoot(t);
    const first = assemble(root);
    showFirstLine(first, LEGACY_CHAPTER);
    first.core.flushSeenTrackers();
    const legacyFile = path.join(savesDir(root), 'seen.json');
    const before = sha(legacyFile);

    // Aplikasi dibuka ulang: catatan dibaca dari disk, baris yang sama sudah terbaca.
    const second = assemble(root);
    showFirstLine(second, LEGACY_CHAPTER);
    assert.equal(second.core.getState().currentVNIndex, 0);
    const results = second.core.flushSeenTrackers();
    assert.deepEqual(results.map(r => [r.file, r.ok, r.written]),
        [['seen.json', true, false], ['seen-identity.json', true, false]]);
    assert.equal(sha(legacyFile), before, 'updatedAt tidak berubah: berkasnya tidak ditulis ulang.');

    // Kontrol: tulisSekarang() memang menulis ulang walau tidak ada yang baru, jadi
    // asersi di atas benar-benar membedakan flushPending dari jalur lama.
    assert.equal(second.legacySeen.tulisSekarang().written, true);
});

test('flush yang gagal menulis terbaca gagal, tanda tetap tertunda, dan percobaan berikutnya menulisnya', (t) => {
    const root = makeRoot(t);
    const app = assemble(root);
    const identityFile = path.join(savesDir(root), SEEN_IDENTITY_FILE);
    const legacyFile = path.join(savesDir(root), 'seen.json');
    showFirstLine(app, IDENTITY_CHAPTER);
    showFirstLine(app, LEGACY_CHAPTER);

    // Direktori di tempat berkasnya: rename atomic writer pasti gagal, dan berkas
    // lama (di sini: tidak ada) tetap tidak tersentuh.
    fs.mkdirSync(identityFile, { recursive: true });
    fs.mkdirSync(legacyFile, { recursive: true });
    const errors = [];
    const originalError = console.error;
    console.error = (...args) => { errors.push(args.join(' ')); };
    let failed;
    try {
        failed = app.core.flushSeenTrackers();
    } finally {
        console.error = originalError;
    }
    assert.deepEqual(failed.map(r => [r.file, r.ok, r.written]),
        [['seen.json', false, false], ['seen-identity.json', false, false]]);
    assert.ok(failed.every(r => typeof r.error === 'string' && r.error.length > 0), JSON.stringify(failed));
    assert.equal(errors.length, 2, 'Kedua pelacak mencatat kegagalannya sendiri: ' + JSON.stringify(errors));
    assert.ok(fs.statSync(identityFile).isDirectory() && fs.statSync(legacyFile).isDirectory());
    assert.deepEqual(fs.readdirSync(savesDir(root)).sort(), ['seen-identity.json', 'seen.json'],
        'Tidak ada berkas sementara yang tertinggal.');

    fs.rmdirSync(identityFile);
    fs.rmdirSync(legacyFile);
    const retried = app.core.flushSeenTrackers();
    assert.deepEqual(retried.map(r => [r.file, r.ok, r.written]),
        [['seen.json', true, true], ['seen-identity.json', true, true]]);
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(identityFile, 'utf8')).chapters[CHAPTER_ID]), ['e_satu']);
});

test('pelacak yang melempar saat flush dilaporkan gagal, bukan dilewati', () => {
    const { core } = muatCoreTerisolasi({ gate: muatProgressGate() });
    core.setSeenTracker({ tandaiBaris: () => false, flushPending() { throw new Error('disk penuh'); } });
    core.setIdentitySeenTracker({ markEntry: () => false, classifySeenSession: () => ({ mode: 'legacy' }), flush: () => undefined });
    const results = core.flushSeenTrackers();
    assert.deepEqual(results, [
        { file: 'seen.json', ok: false, written: false, error: 'disk penuh' },
        { file: 'seen-identity.json', ok: true, written: false, error: undefined }
    ]);
    core.setSeenTracker(null);
    core.setIdentitySeenTracker(null);
    assert.deepEqual(core.flushSeenTrackers(), []);
});
