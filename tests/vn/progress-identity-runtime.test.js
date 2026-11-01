// VN-05 D2: save, load, dan catatan sudah-dibaca berbasis identitas yang SUDAH
// tersambung ke runtime.
//
// Bedanya dengan progress-identity.test.js: di sini tidak ada blok yang ditangkap
// test sendiri. Save ditulis handler `vn-engine:save-game` (manual dan quick) dan
// autosave lewat save builder produk, ke disk sementara dengan atomic writer
// asli. Save dimuat handler `vn-engine:load-game` dan `load-game-from-hub` dari
// berkas itu. Kelanjutannya dijalankan handler ready/request-next-line/choice-made
// produk. Pembaca identitas dan koordinatornya dirakit createChapterServices()
// seperti index.js, dan seen lewat dua pelacak produk.
//
// Satu jalan pintas yang disengaja: sesi dimulai lewat readChapterSession() produk
// lalu setState, bukan proceedToPlayChapter(). Fungsi itu merakit path dari akar
// aplikasi, dan test tidak boleh menyentuh folder novel pemain. Jalur
// proceedToPlayChapter sungguhan dibuktikan smoke Electron.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const Module = require('node:module');
const { EventEmitter } = require('node:events');
const { engineDir } = require('./helpers/paths');
const {
    muatCoreTerisolasi, muatSaveSystem, muatIpcHandlers, muatProgressGate, muatPreviewManager, webContentsTiruan
} = require('./helpers/engine-sandbox');

const storyCarry = require(path.join(engineDir, 'story-carry.js'));
const rngSesi = require(path.join(engineDir, 'rng-sesi.js'));
const { readChapterScript } = require(path.join(engineDir, 'chapter-script-reader.js'));
const { resolveTarget } = require(path.join(engineDir, 'story-navigation.js'));
const { buatPelacak, sidikBaris } = require(path.join(engineDir, 'seen-tracker.js'));
const { createIdentitySeenTracker, SEEN_IDENTITY_FILE } = require(path.join(engineDir, 'seen-identity.js'));
const { createChapterServices } = require(path.join(engineDir, 'chapter-services.js'));
const { sourceEntryHash } = require(path.join(engineDir, 'translation-overlay.js'));

const PROJECT_ID = 'b7c1d2e3-0d20-4d20-8d20-00000000d201';
const OTHER_PROJECT_ID = 'b7c1d2e3-0d20-4d20-8d20-00000000d299';
const CHAPTER_ID = 'c_d2a0000000000001';
const NEIGHBOUR_ID = 'c_d2a0000000000002';
const STORY = 'Novel D2';
const RENAMED_STORY = 'Novel D2 Baru';
const CHAPTER = 'Bab Satu';
const RENAMED_CHAPTER = 'Bab Pertama';
const NEIGHBOUR = 'Bab Dua';
const LEGACY_CHAPTER = 'Bab Lama';
const NOVEL_META = { title: STORY, id: PROJECT_ID };
const CHAPTER_META = { identityFormatVersion: 1, chapterId: CHAPTER_ID };
const NEIGHBOUR_META = { identityFormatVersion: 1, chapterId: NEIGHBOUR_ID };
const SENTINEL_ID = 'e_baruLuar';

function withId(id, entry) {
    return Object.assign({ entryId: 'e_' + id }, entry);
}

// --- Naskah ---------------------------------------------------------------
// Undian ditaruh di jalur kelanjutan, termasuk di dalam label tujuan pilihan,
// supaya RNG ikut jadi pembanding: titik kembali yang meleset, atau pilihan yang
// dijalankan dua kali, menggeser urutan undian sesudahnya.
const SOURCE = [
    withId('fase', { type: 'phase', name: 'Pembuka' }),                                        // 0
    withId('awal', { type: 'dialogue', speaker: 'N', text: 'Awal cerita.' }),                  // 1
    withId('undi1', { type: 'set_var', name: 'u1', op: 'random', value: [1, 1000000] }),       // 2
    withId('panggilLuar', { type: 'call', target: 'Luar' }),                                    // 3
    withId('sesudahLuar', { type: 'dialogue', speaker: 'N', text: 'Kembali ke alur utama.' }), // 4
    withId('undi3', { type: 'set_var', name: 'u3', op: 'random', value: [1, 1000000] }),       // 5
    withId('penutup', { type: 'dialogue', speaker: 'N', text: 'Menjelang tamat.' }),           // 6
    withId('keTamat', { type: 'jump', target: 'Tamat' }),                                       // 7
    withId('labelLuar', { type: 'label', name: 'Luar' }),                                       // 8
    withId('masukLuar', { type: 'dialogue', speaker: 'N', text: 'Masuk blok luar.' }),         // 9
    withId('panggilDalam', { type: 'call', target: 'Dalam' }),                                  // 10
    withId('kembaliLuar', { type: 'dialogue', speaker: 'N', text: 'Kembali ke blok luar.' }),  // 11
    withId('undi2', { type: 'set_var', name: 'u2', op: 'random', value: [1, 1000000] }),       // 12
    withId('pulangLuar', { type: 'return' }),                                                   // 13
    withId('labelDalam', { type: 'label', name: 'Dalam' }),                                     // 14
    withId('masukDalam', { type: 'dialogue', speaker: 'N', text: 'Masuk blok dalam.' }),       // 15
    withId('pilih', {
        type: 'choice', autoDialogue: true, speaker: 'N', text: 'Ke mana sekarang?',
        choices: [
            { text: 'Pulang dulu', jump: 'rumah', setVariable: { name: 'skor', op: '+=', value: 1 } },
            { text: 'Tetap di sini', jump: '', setVariable: { name: 'skor', op: '+=', value: 10 } }
        ]
    }),                                                                                         // 16
    withId('tidakDipilih', { type: 'dialogue', speaker: 'N', text: 'Tetap di blok dalam.' }),  // 17
    withId('pulangDalam', { type: 'return' }),                                                  // 18
    withId('labelRumah', { type: 'label', name: 'rumah' }),                                     // 19
    withId('diRumah', { type: 'dialogue', speaker: 'N', text: 'Sudah di rumah.' }),            // 20
    withId('undiRumah', { type: 'set_var', name: 'ur', op: 'random', value: [1, 1000000] }),   // 21
    withId('pulangRumah', { type: 'return' }),                                                  // 22
    withId('labelTamat', { type: 'label', name: 'Tamat' }),                                     // 23
    withId('tamat', { type: 'dialogue', speaker: 'N', text: 'Tamat.' })                        // 24
];

const NEIGHBOUR_SCRIPT = [
    withId('dua1', { type: 'dialogue', speaker: 'N', text: 'Bab dua, baris satu.' }),
    withId('dua2', { type: 'dialogue', speaker: 'N', text: 'Bab dua, baris dua.' }),
    withId('dua3', { type: 'dialogue', speaker: 'N', text: 'Bab dua, baris tiga.' })
];

function pick(id, changes) {
    const entry = SOURCE.find(e => e.entryId === 'e_' + id);
    return Object.assign(JSON.parse(JSON.stringify(entry)), changes || {});
}

/**
 * Revisi kreator sesudah save dibuat: sisipan sebelum posisi, blok Dalam dipindah
 * ke depan blok Luar dengan ID tetap, label `rumah` di-rename beserta referensinya,
 * dan beberapa teks diubah. Entri baru di indeks lama posisi save (16) adalah
 * sentinel: pemuatan per indeks mendarat persis di sana.
 */
function targetRevision(edit) {
    const pilih = pick('pilih');
    pilih.choices[0].jump = 'rumah-baru';
    pilih.choices[0].text = 'Pulang sebentar';
    const script = [
        pick('fase'),
        pick('awal', { text: 'Awal cerita, revisi kedua.' }),                                 // 1
        withId('sisipan1', { type: 'dialogue', speaker: 'N', text: 'Sisipan pertama.' }),     // 2
        withId('sisipan2', { type: 'dialogue', speaker: 'N', text: 'Masuk blok luar.' }),     // 3
        pick('undi1'), pick('panggilLuar'), pick('sesudahLuar'), pick('undi3'),               // 4-7
        pick('penutup', { text: 'Menjelang tamat, versi revisi.' }),                          // 8
        pick('keTamat'),                                                                      // 9
        pick('labelDalam'), pick('masukDalam'), pilih, pick('tidakDipilih'), pick('pulangDalam'), // 10-14
        pick('labelLuar'),                                                                    // 15
        withId('baruLuar', { type: 'dialogue', speaker: 'N', text: 'Baris baru di awal blok luar.' }), // 16
        pick('masukLuar'), pick('panggilDalam'), pick('kembaliLuar'), pick('undi2'), pick('pulangLuar'), // 17-21
        pick('labelRumah', { name: 'rumah-baru' }), pick('diRumah'), pick('undiRumah'), pick('pulangRumah'), // 22-25
        pick('labelTamat'), pick('tamat')                                                     // 26-27
    ];
    return edit ? edit(script) : script;
}

// --- Disk milik test ------------------------------------------------------

function makeRoot(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vn-uji-d2-'));
    t.after(() => {
        assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir())));
        fs.rmSync(root, { recursive: true, force: true });
    });
    fs.mkdirSync(novelsDir(root), { recursive: true });
    return root;
}

function novelsDir(root) {
    return path.join(root, 'novels');
}

function novelDir(root, story) {
    return path.join(novelsDir(root), story || STORY);
}

function chapterDir(root, chapter, story) {
    return path.join(novelDir(root, story), chapter);
}

function writeJson(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2), 'utf8');
}

function writeChapter(root, story, { name, script, meta }) {
    writeJson(path.join(chapterDir(root, name, story), 'script.json'), script);
    if (meta !== undefined) writeJson(path.join(chapterDir(root, name, story), 'chapter-meta.json'), meta);
}

function writeNovel(root, options) {
    const story = options.story || STORY;
    fs.mkdirSync(novelDir(root, story), { recursive: true });
    const meta = Object.prototype.hasOwnProperty.call(options, 'meta') ? options.meta : NOVEL_META;
    if (meta !== undefined) writeJson(path.join(novelDir(root, story), 'novel-meta.json'), meta);
    options.chapters.forEach(chapter => writeChapter(root, story, chapter));
}

function slotPath(root, story, slotId) {
    return path.join(novelDir(root, story), 'saves', 'save_slot_' + slotId + '.json');
}

function readSlot(root, story, slotId) {
    return JSON.parse(fs.readFileSync(slotPath(root, story, slotId), 'utf8'));
}

function sha(file) {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** Sidik jari isi direktori: path relatif -> SHA-256. */
function inventory(dir) {
    const result = new Map();
    const walk = (current, prefix) => {
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
            const full = path.join(current, entry.name);
            const relative = prefix ? prefix + '/' + entry.name : entry.name;
            if (entry.isDirectory()) walk(full, relative);
            else result.set(relative, crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex'));
        }
    };
    walk(dir, '');
    return result;
}

function inventoryDiff(before, after) {
    return {
        bertambah: [...after.keys()].filter(k => !before.has(k)).sort(),
        hilang: [...before.keys()].filter(k => !after.has(k)).sort(),
        berubah: [...after.keys()].filter(k => before.has(k) && before.get(k) !== after.get(k)).sort()
    };
}

function settle() {
    return new Promise(resolve => setImmediate(resolve));
}

// --- Rakitan produk -------------------------------------------------------

/**
 * Satu "aplikasi": core, layanan chapter, dua pelacak seen, save-system dengan
 * akar data milik test, dan handler runtime, dirakit seperti index.js. Rakitan
 * baru untuk setiap tahap juga berarti cache pelacak dan state engine baru, sama
 * seperti aplikasi yang dibuka ulang.
 */
function assemble(root, options) {
    const opts = options || {};
    const gate = opts.gate || muatProgressGate();
    const { core, jendela } = muatCoreTerisolasi({ gate });
    core.init(() => jendela, novelsDir(root));
    const services = createChapterServices({ visualNovelsRoot: novelsDir(root), artifactsRoot: path.join(root, 'artefak') });
    core.setIdentityReader(services.identityReader);
    const legacySeen = buatPelacak(novelsDir(root));
    const identitySeen = createIdentitySeenTracker(novelsDir(root));
    core.setSeenTracker(legacySeen);
    core.setIdentitySeenTracker(identitySeen);
    const loaded = [];
    const mainWindow = {
        isDestroyed: () => false,
        loadFile: (file) => { loaded.push(String(file)); },
        webContents: { send() {}, once() {} }
    };
    const storage = muatSaveSystem({ core, gate, rootData: novelsDir(root), naskahJson: null, getMainWindow: () => mainWindow });
    core.setAutoSaver(reason => storage.save.autoSave(reason));
    const handlers = muatIpcHandlers({ core, jendela, rootData: novelsDir(root) });
    const replies = [];
    const event = { sender: { id: 11, send: (channel, payload) => replies.push({ channel, payload }) } };
    return { root, gate, core, jendela, services, legacySeen, identitySeen, storage, handlers, event, replies, loaded,
        flush() { identitySeen.flush(); legacySeen.tulisSekarang(); } };
}

/** Mulai chapter dengan pembaca produk, bentuk state awal sama dengan proceedToPlayChapter. */
function start(app, chapter, options) {
    const opts = options || {};
    const story = opts.story || STORY;
    const language = opts.language || 'default';
    const session = app.core.readChapterSession(story, chapter, chapterDir(app.root, chapter, story), language,
        dir => readChapterScript({ chapterDir: dir, language }));
    assert.ok(session.read.ok, 'Prasyarat: naskah fixture terbaca.');
    app.core.setPlayerAuthorityMode('engine');
    app.core.setState({
        currentStoryTitle: story,
        currentChapter: chapter,
        currentVNIndex: 0,
        currentVNScript: session.read.script,
        currentVNIdentity: session.identity,
        vnDialogueHistory: [],
        currentVNState: Object.assign({}, storyCarry.stateAwal(),
            { variables: {}, rng: rngSesi.buatState(opts.seed || 20261008) })
    });
    return session.identity;
}

function identityOfTarget(name, script) {
    const result = resolveTarget(name, script);
    return result.status === 'found' ? result.matches[0].entryId : 'tidak-terselesaikan:' + result.status;
}

/** Satu langkah lewat handler produk, dicatat dalam bahasa identitas. */
function step(app, name) {
    const before = app.jendela.terkirim.length;
    if (name === 'ready') {
        app.handlers['vn-engine:ready'](app.event, {});
    } else if (name === 'next') {
        app.handlers['vn-engine:request-next-line'](app.event, {});
    } else if (name.startsWith('pilih:')) {
        const offered = app.jendela.terkirim
            .filter(x => x.kanal === 'vn-engine:update-display' && x.muatan.choiceToken).at(-1).muatan;
        app.handlers['vn-engine:choice-made'](app.event,
            { choiceToken: offered.choiceToken, optionIndex: Number(name.slice(6)) }, {});
    } else {
        throw new Error('Langkah tidak dikenal: ' + name);
    }
    const sent = app.jendela.terkirim.slice(before);
    const state = app.core.getState();
    const script = state.currentVNScript;
    const pending = state.currentVNState.pendingJump;
    return {
        step: name,
        shown: sent.filter(x => x.kanal === 'vn-engine:update-display').map(x => ({
            type: x.muatan.type, entryId: x.muatan.entryId || null, text: x.muatan.text,
            seen: x.muatan.seen, offered: !!x.muatan.choiceToken
        })),
        ended: sent.some(x => x.kanal === 'vn-engine:end-of-chapter'),
        returnsAfter: (state.currentVNState.callStack || []).map(p => (script[p - 1] || {}).entryId || null),
        pendingTarget: typeof pending === 'string' ? (pending ? identityOfTarget(pending, script) : 'linear') : null,
        rng: { semai: state.currentVNState.rng.semai, langkah: state.currentVNState.rng.langkah },
        variables: Object.assign({}, state.currentVNState.variables)
    };
}

function run(app, steps) {
    return steps.map(name => step(app, name));
}

/** Bagian jejak yang dibandingkan antar-revisi: identitas entri, bukan teks atau seen. */
function positions(trail) {
    return trail.map(s => ({
        shown: s.shown.map(x => x.entryId), offered: s.shown.some(x => x.offered), ended: s.ended,
        returnsAfter: s.returnsAfter, pendingTarget: s.pendingTarget, rng: s.rng, variables: s.variables
    }));
}

async function save(app, slotId) {
    app.storage.handlers['vn-engine:save-game'](app.event, { slotId });
    await settle();
    return readSlot(app.root, app.core.getState().currentStoryTitle, slotId);
}

/** Muat lewat handler produk. Tanpa `story`: muat in-game; dengan `story`: dari hub. */
function load(app, slotId, story) {
    const before = app.replies.length;
    const loadedBefore = app.loaded.length;
    if (story) app.storage.handlers['vn-engine:load-game-from-hub'](app.event, { storyTitle: story, slotId });
    else app.storage.handlers['vn-engine:load-game'](app.event, { slotId });
    return {
        errors: app.replies.slice(before).filter(r => r.channel === 'vn-engine:load-error').map(r => r.payload.error),
        playerLoaded: app.loaded.length > loadedBefore
    };
}

function sessionSnapshot(app) {
    const s = app.core.getState();
    return {
        story: s.currentStoryTitle, chapter: s.currentChapter, index: s.currentVNIndex,
        script: s.currentVNScript, identity: s.currentVNIdentity,
        state: JSON.stringify(s.currentVNState), history: JSON.stringify(s.vnDialogueHistory),
        loaded: app.loaded.length
    };
}

function assertSessionUntouched(app, before, label) {
    const after = sessionSnapshot(app);
    assert.equal(after.story, before.story, label);
    assert.equal(after.chapter, before.chapter, label);
    assert.equal(after.index, before.index, label);
    assert.equal(after.script, before.script, 'Naskah sesi tidak diganti: ' + label);
    assert.equal(after.identity, before.identity, 'Konteks identitas sesi tidak diganti: ' + label);
    assert.equal(after.state, before.state, label);
    assert.equal(after.history, before.history, label);
    assert.equal(after.loaded, before.loaded, 'Player tidak dimuat ulang: ' + label);
}

/**
 * Novel ber-ID, dimainkan dengan handler produk sampai pilihan di dalam dua call
 * bersarang. Quick save sebelum menjawab, save manual slot 1 sesudah menjawab
 * (jeda autoDialogue), dan autosave produk sesudah lompatannya dikomit.
 */
async function goldenSaves(t) {
    const root = makeRoot(t);
    writeNovel(root, { chapters: [
        { name: CHAPTER, script: SOURCE, meta: CHAPTER_META },
        { name: NEIGHBOUR, script: NEIGHBOUR_SCRIPT, meta: NEIGHBOUR_META }
    ] });
    const app = assemble(root);
    start(app, CHAPTER);
    const toChoice = run(app, ['ready', 'next', 'next', 'next']);
    assert.deepEqual(toChoice.at(-1).shown.map(x => x.entryId), ['e_pilih'], 'Prasyarat: sesi berhenti di pilihan.');
    assert.deepEqual(app.core.getState().currentVNState.callStack, [4, 11], 'Prasyarat: dua titik kembali milik engine.');

    const quick = await save(app, 'quick');
    const answer = run(app, ['pilih:0']);
    assert.equal(app.core.getState().currentVNState.pendingJump, 'rumah', 'Prasyarat: jeda autoDialogue.');
    const answered = await save(app, 1);
    const commit = step(app, 'next');
    await settle();
    const auto = readSlot(root, STORY, 'auto');
    // Kontrol tanpa simpan-muat sama sekali: sesi yang sama dimainkan terus.
    const continuous = [commit].concat(run(app, ['next', 'next', 'next', 'next', 'next', 'next']));
    app.flush();
    return { root, app, quick, answered, auto, answer, continuous };
}

const CONTINUATION = ['ready', 'next', 'next', 'next', 'next', 'next', 'next'];

// ============================================================================
// Writer
// ============================================================================

test('writer: manual, quick, dan autosave produk membawa blok identitas dari sesi yang sama', async (t) => {
    const golden = await goldenSaves(t);
    for (const [label, saved] of [['quick', golden.quick], ['manual', golden.answered], ['auto', golden.auto]]) {
        assert.ok(saved.identity, label + ': blok identitas ditulis builder bersama.');
        assert.equal(saved.identity.projectId, PROJECT_ID, label);
        assert.equal(saved.identity.chapterId, CHAPTER_ID, label);
        assert.equal(saved.identity.language, 'default', label);
        assert.equal(saved.identity.binding.index, saved.index, label + ': binding menerangkan envelope-nya sendiri.');
        assert.deepEqual(saved.identity.binding.callStack, saved.state.callStack, label);
        assert.ok(saved.identity.anchors, label);
    }
    assert.equal(golden.quick.identity.anchors.current.entryId, 'e_pilih');
    assert.equal(golden.quick.identity.binding.pendingJump, null, 'Belum dijawab: tanpa pendingJump.');
    assert.equal(golden.answered.identity.binding.pendingJump, 'rumah', 'Sudah dijawab: pendingJump tersimpan.');
    assert.equal(golden.answered.identity.anchors.pendingJump.symbolEntryId, 'e_labelRumah');
    assert.equal(golden.auto.savedBy, 'auto');
    assert.equal(golden.auto.identity.anchors.current.entryId, 'e_labelRumah',
        'Autosave sesudah komit pilihan menunjuk tujuan lompatan yang belum diproses.');
});

test('writer: metadata disk yang berubah di tengah sesi tidak dipasangkan dengan naskah sesi lama', async (t) => {
    const root = makeRoot(t);
    writeNovel(root, { chapters: [{ name: CHAPTER, script: SOURCE, meta: CHAPTER_META }] });
    const app = assemble(root);
    start(app, CHAPTER);
    run(app, ['ready']);
    // Kreator mengganti chapterId dan id novel sesudah sesi dimulai.
    writeJson(path.join(chapterDir(root, CHAPTER), 'chapter-meta.json'), { identityFormatVersion: 1, chapterId: 'c_lainSamaSekali' });
    writeJson(path.join(novelDir(root), 'novel-meta.json'), { title: STORY, id: OTHER_PROJECT_ID });
    const saved = await save(app, 1);
    assert.equal(saved.identity.chapterId, CHAPTER_ID, 'Blok memakai potret metadata saat naskah sesi dibaca.');
    assert.equal(saved.identity.projectId, PROJECT_ID);
});

test('writer: metadata tidak ada berbeda dari metadata yang gagal dibaca', async (t) => {
    const root = makeRoot(t);
    const bare = SOURCE.map(({ entryId, ...rest }) => rest);
    writeNovel(root, { meta: undefined, chapters: [
        { name: LEGACY_CHAPTER, script: bare },
        { name: CHAPTER, script: SOURCE, meta: '{ rusak' },
        { name: NEIGHBOUR, script: NEIGHBOUR_SCRIPT, meta: NEIGHBOUR_META }
    ] });
    // chapter-meta.json yang ADA tapi tidak bisa dibaca sebagai berkas: folder.
    fs.rmSync(path.join(chapterDir(root, NEIGHBOUR), 'chapter-meta.json'));
    fs.mkdirSync(path.join(chapterDir(root, NEIGHBOUR), 'chapter-meta.json'));
    const app = assemble(root);

    // Tidak ada: blok hanya-revisi, klaim sah bahwa identitas memang belum ada.
    start(app, LEGACY_CHAPTER);
    run(app, ['ready']);
    const absent = await save(app, 1);
    assert.ok(absent.identity, 'Metadata yang tidak ada tetap menghasilkan blok.');
    assert.equal(absent.identity.anchors, null);
    assert.equal(absent.identity.projectId, null);
    assert.equal(absent.identity.chapterId, null);

    // Rusak (JSON tidak sah) dan tak terbaca (EISDIR): save tetap ditulis, TANPA blok.
    for (const chapter of [CHAPTER, NEIGHBOUR]) {
        const identity = start(app, chapter);
        assert.equal(identity.available, true);
        assert.equal(identity.chapterMeta, null, chapter + ': berkas yang ada tapi gagal dibaca menjadi null.');
        run(app, ['ready']);
        const broken = await save(app, 2);
        assert.equal(broken.chapter, chapter);
        assert.equal(broken.identity, undefined, chapter + ': tidak ada blok pengganti.');
    }

    // Custom player tidak diberi klaim identitas apa pun.
    start(app, LEGACY_CHAPTER);
    app.core.setPlayerAuthorityMode('legacy-custom');
    const custom = await save(app, 3);
    assert.equal(custom.identity, undefined);
    app.flush();
});

// ============================================================================
// Reader dan runtime: golden
// ============================================================================

test('golden: save sebelum sisip/reorder/rename dimuat sesudahnya lewat handler dan melanjutkan sama dengan kontrol', async (t) => {
    const golden = await goldenSaves(t);
    const root = golden.root;

    // --- kontrol di revisi asal, lewat handler yang sama ---
    // Slot auto dimuat sebelum quick: menjawab pilihan dari quick save memicu
    // autosave produk yang menimpa slot auto. Isinya dikembalikan sesudah kontrol,
    // supaya yang dimuat di revisi baru tetap autosave golden.
    const autoBytes = fs.readFileSync(slotPath(root, STORY, 'auto'));
    const control = assemble(root);
    start(control, NEIGHBOUR);
    run(control, ['ready']);
    assert.deepEqual(load(control, 1), { errors: [], playerLoaded: true });
    const controlAnswered = run(control, CONTINUATION);
    assert.deepEqual(load(control, 'auto', STORY), { errors: [], playerLoaded: true });
    const controlAuto = run(control, ['ready', 'next', 'next', 'next']);
    assert.deepEqual(load(control, 'quick'), { errors: [], playerLoaded: true });
    const controlQuick = run(control, ['ready', 'pilih:1', 'next', 'next', 'next', 'next']);
    await settle();
    control.flush();
    fs.writeFileSync(slotPath(root, STORY, 'auto'), autoBytes);

    // Pilihan yang sudah dijawab: tidak ditawarkan ulang, efek dan undiannya tidak
    // berlipat. Pembandingnya sesi yang tidak pernah disimpan dan dimuat.
    assert.deepEqual(positions(controlAnswered), positions(golden.continuous),
        'Simpan lalu muat di jeda autoDialogue harus sama dengan bermain terus tanpa jeda.');
    assert.equal(controlAnswered.some(s => s.shown.some(x => x.offered)), false);
    assert.equal(controlAnswered.at(-1).variables.skor, 1, 'setVariable opsi tepat sekali.');
    assert.deepEqual(controlAnswered.map(s => s.shown.map(x => x.entryId)), [
        ['e_diRumah'], ['e_kembaliLuar'], ['e_sesudahLuar'], ['e_penutup'], ['e_tamat'], [], []
    ]);
    assert.deepEqual(controlAuto[0].shown.map(x => x.entryId), ['e_diRumah'],
        'Di revisi yang sama autosave sesudah komit pilihan dimuat di label tujuannya.');
    assert.deepEqual(positions(controlAuto).map(s => s.variables.skor), [1, 1, 1, 1]);

    // --- kreator menyunting, me-rename chapter, dan me-rename novel ---
    const beforeEdit = sha(slotPath(root, STORY, 1));
    fs.renameSync(chapterDir(root, CHAPTER), chapterDir(root, RENAMED_CHAPTER));
    writeJson(path.join(chapterDir(root, RENAMED_CHAPTER), 'script.json'), targetRevision());
    fs.renameSync(novelDir(root, STORY), novelDir(root, RENAMED_STORY));
    // Kontrol negatif: save yang sama tanpa blok, cuma disesuaikan nama foldernya.
    const naive = readSlot(root, RENAMED_STORY, 1);
    delete naive.identity;
    naive.storyTitle = RENAMED_STORY;
    naive.chapter = RENAMED_CHAPTER;
    writeJson(slotPath(root, RENAMED_STORY, 9), naive);
    const slotsBefore = ['1', 'quick', 'auto', '9'].map(id => [id, sha(slotPath(root, RENAMED_STORY, id))]);
    assert.equal(slotsBefore[0][1], beforeEdit, 'Prasyarat: slot ikut pindah bersama folder novel, isinya utuh.');
    const metaBefore = sha(path.join(chapterDir(root, RENAMED_CHAPTER, RENAMED_STORY), 'chapter-meta.json'));

    const mapped = assemble(root);
    // Dari hub: novel yang dipilih pemain adalah folder baru, save menyebut nama lama.
    assert.deepEqual(load(mapped, 1, RENAMED_STORY), { errors: [], playerLoaded: true });
    assert.equal(mapped.core.getState().currentStoryTitle, RENAMED_STORY);
    assert.equal(mapped.core.getState().currentChapter, RENAMED_CHAPTER);
    assert.equal(mapped.core.getState().currentVNIndex, 12, 'Prasyarat angka; oraclenya jejak di bawah.');
    assert.ok(mapped.loaded.at(-1).endsWith(path.join('vn-player', 'player.html')));
    const mappedAnswered = run(mapped, CONTINUATION);
    assert.deepEqual(positions(mappedAnswered), positions(controlAnswered),
        'Entri, titik kembali, tujuan tertunda, undian, dan variabel harus sama dengan kontrol.');
    assert.deepEqual(mappedAnswered.find(s => s.shown.length && s.shown[0].entryId === 'e_penutup').shown[0].text,
        'Menjelang tamat, versi revisi.', 'Teks yang tampil milik revisi baru.');

    // Autosave sesudah komit pilihan berjangkar di entri label tujuan itu sendiri.
    // Rename label mengubah struktur entri itu (nama label ikut menentukan batas
    // blok sub-label), jadi kebijakan perubahan jangkar D1 memintanya dikonfirmasi.
    // D2 belum punya layar konfirmasi: ditahan dengan penjelasan, sesi utuh.
    const beforeAuto = sessionSnapshot(mapped);
    const autoRefused = load(mapped, 'auto', RENAMED_STORY);
    assert.equal(autoRefused.playerLoaded, false);
    assert.match(autoRefused.errors[0], /persetujuan/);
    assertSessionUntouched(mapped, beforeAuto, 'autosave di label yang di-rename');

    // In-game: sesi aktif di novel baru, lalu quick save (pilihan belum dijawab).
    start(mapped, NEIGHBOUR, { story: RENAMED_STORY });
    run(mapped, ['ready']);
    assert.deepEqual(load(mapped, 'quick'), { errors: [], playerLoaded: true });
    const mappedQuick = run(mapped, ['ready', 'pilih:1', 'next', 'next', 'next', 'next']);
    assert.deepEqual(positions(mappedQuick), positions(controlQuick));
    assert.equal(mappedQuick[0].shown[0].offered, true, 'Pilihan yang belum dijawab tetap ditawarkan.');
    await settle();

    // Kontrol negatif oracle: indeks lama tanpa blok mendarat di sentinel.
    assert.deepEqual(load(mapped, 9, RENAMED_STORY), { errors: [], playerLoaded: true });
    const wrong = run(mapped, CONTINUATION);
    assert.equal(wrong[0].shown[0].entryId, SENTINEL_ID, 'Pemuatan per indeks memang menunjuk entri lain.');
    assert.notDeepEqual(positions(wrong), positions(controlAnswered));
    mapped.flush();

    // Muat tidak menulis ulang slot dan tidak menyentuh metadata.
    // (quick dan auto ikut ditulis gameplay sesudah pilihan; yang diperiksa slot 1
    // dan 9 yang tidak dilewati autosave, plus chapter-meta.)
    assert.equal(sha(slotPath(root, RENAMED_STORY, 1)), slotsBefore[0][1]);
    assert.equal(sha(slotPath(root, RENAMED_STORY, 9)), slotsBefore[3][1]);
    assert.equal(sha(path.join(chapterDir(root, RENAMED_CHAPTER, RENAMED_STORY), 'chapter-meta.json')), metaBefore);
});

test('muat tidak menulis ulang slot yang dimuat, termasuk slot auto', async (t) => {
    const golden = await goldenSaves(t);
    const root = golden.root;
    const app = assemble(root);
    for (const slot of [1, 'quick', 'auto']) {
        const before = inventory(novelDir(root));
        assert.deepEqual(load(app, slot, STORY), { errors: [], playerLoaded: true });
        step(app, 'ready');
        await settle();
        app.flush();
        const diff = inventoryDiff(before, inventory(novelDir(root)));
        assert.deepEqual(diff.hilang, [], String(slot));
        assert.deepEqual(diff.berubah.filter(f => f.startsWith('saves/save_slot_')), [],
            String(slot) + ': memuat dan menggambar ulang tidak menyentuh berkas slot mana pun.');
    }
});

test('akhir chapter dibawa bila entri terakhir sama, naskah yang bertambah di belakang ditolak tanpa mutasi sesi', async (t) => {
    const root = makeRoot(t);
    const script = [
        withId('satu', { type: 'dialogue', speaker: 'N', text: 'Satu.' }),
        withId('dua', { type: 'dialogue', speaker: 'N', text: 'Dua.' })
    ];
    writeNovel(root, { chapters: [
        { name: CHAPTER, script, meta: CHAPTER_META },
        { name: NEIGHBOUR, script: NEIGHBOUR_SCRIPT, meta: NEIGHBOUR_META }
    ] });
    const app = assemble(root);
    start(app, CHAPTER);
    const trail = run(app, ['ready', 'next', 'next']);
    assert.equal(trail.at(-1).ended, true, 'Prasyarat: runtime mencapai akhir chapter.');
    const ended = await save(app, 1);
    assert.equal(ended.index, 2);
    assert.deepEqual(ended.identity.anchors.current, { kind: 'end-of-chapter', lastEntryId: 'e_dua' });
    app.flush();

    writeJson(path.join(chapterDir(root, CHAPTER), 'script.json'),
        [withId('nol', { type: 'dialogue', speaker: 'N', text: 'Nol.' })].concat(script));
    const inserted = assemble(root);
    assert.deepEqual(load(inserted, 1, STORY), { errors: [], playerLoaded: true });
    assert.equal(inserted.core.getState().currentVNIndex, 3);
    assert.equal(step(inserted, 'ready').ended, true, 'Akhir chapter tetap akhir chapter.');

    writeJson(path.join(chapterDir(root, CHAPTER), 'script.json'),
        script.concat([withId('tiga', { type: 'dialogue', speaker: 'N', text: 'Tiga.' })]));
    const appended = assemble(root);
    start(appended, NEIGHBOUR);
    run(appended, ['ready', 'next']);
    const before = sessionSnapshot(appended);
    const result = load(appended, 1);
    assert.equal(result.playerLoaded, false);
    assert.equal(result.errors.length, 1);
    assert.match(result.errors[0], /akhir chapter/i);
    assertSessionUntouched(appended, before, 'akhir chapter bertambah');
    appended.flush();
});

// ============================================================================
// Penolakan
// ============================================================================

test('penolakan: blok rusak, versi baru, ID ganda, metadata gagal dibaca, inventaris dan proyek ditolak tanpa mutasi sesi', async (t) => {
    const golden = await goldenSaves(t);
    const root = golden.root;
    const novel = novelDir(root);
    const scriptFile = path.join(chapterDir(root, CHAPTER), 'script.json');
    const chapterMetaFile = path.join(chapterDir(root, CHAPTER), 'chapter-meta.json');
    const novelMetaFile = path.join(novel, 'novel-meta.json');

    // Tiap varian mengubah satu hal lalu mengembalikannya.
    const swapFile = (file, content) => {
        const original = fs.readFileSync(file);
        writeJson(file, content);
        return () => fs.writeFileSync(file, original);
    };
    const withSlot = (slot, mutate) => {
        const data = JSON.parse(JSON.stringify(golden.answered));
        mutate(data);
        writeJson(slotPath(root, STORY, slot), data);
        return () => fs.rmSync(slotPath(root, STORY, slot));
    };
    const variants = [
        { label: 'blok null', slot: 21, code: 'SAVE_POSISI_TIDAK_TERBUKTI', message: /bukan objek/,
            prepare: () => withSlot(21, (s) => { s.identity = null; }) },
        { label: 'versi blok lebih baru', slot: 22, code: 'SAVE_POSISI_TIDAK_TERBUKTI', message: /lebih baru/,
            prepare: () => withSlot(22, (s) => { s.identity.version = 2; }) },
        { label: 'binding tidak sejalan', slot: 23, code: 'SAVE_POSISI_TIDAK_TERBUKTI', message: /posisi yang berbeda/,
            prepare: () => withSlot(23, (s) => { s.index = 15; }) },
        { label: 'ID ganda di naskah tujuan', slot: 1, code: 'SAVE_POSISI_TIDAK_TERBUKTI', message: /identitas yang sama/,
            prepare: () => swapFile(scriptFile, SOURCE.map(e => (e.entryId === 'e_tidakDipilih'
                ? Object.assign({}, e, { entryId: 'e_masukDalam' }) : e))) },
        { label: 'entri posisi dihapus', slot: 1, code: 'SAVE_POSISI_TIDAK_TERBUKTI', message: /tidak ada di revisi tujuan/,
            prepare: () => swapFile(scriptFile, SOURCE.filter(e => e.entryId !== 'e_pilih')) },
        { label: 'chapter-meta bukan JSON', slot: 1, code: 'SAVE_POSISI_TIDAK_TERBUKTI', message: /chapter-meta\.json tujuan/,
            prepare: () => swapFile(chapterMetaFile, '{ rusak') },
        { label: 'novel-meta tak terbaca (folder)', slot: 1, code: 'SAVE_POSISI_TIDAK_TERBUKTI', message: /novel-meta\.json tujuan/,
            prepare: () => {
                const original = fs.readFileSync(novelMetaFile);
                fs.rmSync(novelMetaFile);
                fs.mkdirSync(novelMetaFile);
                return () => { fs.rmdirSync(novelMetaFile); fs.writeFileSync(novelMetaFile, original); };
            } },
        { label: 'proyek berbeda', slot: 1, code: 'SAVE_POSISI_TIDAK_TERBUKTI', message: /novel lain/,
            prepare: () => swapFile(novelMetaFile, { title: STORY, id: OTHER_PROJECT_ID }) },
        { label: 'chapter lain metadatanya rusak', slot: 1, code: 'SAVE_POSISI_TIDAK_TERBUKTI', message: /tidak dapat dibaca/,
            prepare: () => swapFile(path.join(chapterDir(root, NEIGHBOUR), 'chapter-meta.json'), 'null') },
        { label: 'chapterId dipegang dua folder', slot: 1, code: 'SAVE_POSISI_TIDAK_TERBUKTI', message: /dipakai 2 chapter/,
            prepare: () => {
                fs.cpSync(chapterDir(root, CHAPTER), chapterDir(root, 'Salinan Bab'), { recursive: true });
                return () => fs.rmSync(chapterDir(root, 'Salinan Bab'), { recursive: true, force: true });
            } },
        // Folder artefak KOSONG sengaja tidak menahan (jurnalnya gagal ditulis
        // sebelum apa pun disentuh). Yang berisi tanpa jurnal tidak terjelaskan.
        { label: 'transaksi chapter tidak terpastikan', slot: 1, code: 'SAVE_TUJUAN_TIDAK_TERPERIKSA', message: /tidak punya jurnal/,
            prepare: () => {
                writeJson(path.join(root, 'artefak', 'asing', 'sisa.json'), {});
                return () => fs.rmSync(path.join(root, 'artefak'), { recursive: true, force: true });
            } },
        { label: 'pilihan belum dijawab berubah struktur', slot: 'quick', code: 'SAVE_PERLU_KONFIRMASI', message: /persetujuan/,
            prepare: () => swapFile(scriptFile, SOURCE.map((e) => {
                if (e.entryId !== 'e_pilih') return e;
                const copy = JSON.parse(JSON.stringify(e));
                copy.choices[1].condition = { var: 'skor', op: '>=', value: 5 };
                return copy;
            })) }
    ];

    const app = assemble(root);
    start(app, NEIGHBOUR);
    run(app, ['ready', 'next']);
    for (const variant of variants) {
        const undo = variant.prepare();
        try {
            const slotFile = slotPath(root, STORY, variant.slot);
            const slotBytes = sha(slotFile);
            const before = sessionSnapshot(app);
            const result = load(app, variant.slot);
            assert.equal(result.playerLoaded, false, variant.label);
            assert.equal(result.errors.length, 1, variant.label + ': ' + JSON.stringify(result.errors));
            assert.match(result.errors[0], variant.message, variant.label + ': ' + result.errors[0]);
            assert.match(result.errors[0], /tidak dimuat dan berkasnya tidak diubah/, variant.label);
            assertSessionUntouched(app, before, variant.label);
            assert.equal(sha(slotFile), slotBytes, 'Berkas slot utuh: ' + variant.label);

            // Kode keputusannya, dari reader yang sama dengan handler.
            assert.throws(() => app.storage.save.restoreEngineStateFromSave(readSlot(root, STORY, variant.slot),
                { expectedStoryTitle: STORY, visualNovelsRoot: novelsDir(root) }),
            (err) => err.code === variant.code, variant.label);
            assertSessionUntouched(app, before, variant.label + ' (pemanggilan langsung)');
        } finally {
            undo();
        }
    }

    // Kontrol: sesudah semua varian dikembalikan, save yang sama dimuat.
    assert.deepEqual(load(app, 1), { errors: [], playerLoaded: true });
    assert.deepEqual(load(app, 'quick'), { errors: [], playerLoaded: true });
    app.flush();
});

test('save lama tanpa blok tetap dimuat per indeks dengan status tidak terverifikasi', async (t) => {
    const golden = await goldenSaves(t);
    const root = golden.root;
    const legacy = JSON.parse(JSON.stringify(golden.answered));
    delete legacy.identity;
    writeJson(slotPath(root, STORY, 5), legacy);

    const app = assemble(root);
    start(app, NEIGHBOUR);
    run(app, ['ready']);
    assert.deepEqual(load(app, 5), { errors: [], playerLoaded: true });
    assert.equal(app.core.getState().currentVNIndex, 16);
    const restored = app.storage.save.restoreEngineStateFromSave(legacy,
        { expectedStoryTitle: STORY, visualNovelsRoot: novelsDir(root) });
    assert.deepEqual(restored.identitas, { status: 'legacy', confidence: 'unverified' });

    // Pemilik tetap dinilai dari nama folder untuk save tanpa blok.
    const foreign = Object.assign({}, legacy, { storyTitle: 'Novel Lain' });
    writeJson(slotPath(root, STORY, 6), foreign);
    const before = sessionSnapshot(app);
    const refused = load(app, 6);
    assert.equal(refused.playerLoaded, false);
    assert.match(refused.errors[0], /milik novel lain/);
    assertSessionUntouched(app, before, 'save legacy milik novel lain');

    // Sesi dari save legacy menulis save BARU dengan blok yang menerangkan dirinya.
    load(app, 5);
    run(app, ['ready']);
    const resaved = await save(app, 7);
    assert.ok(resaved.identity);
    assert.equal(resaved.identity.binding.index, resaved.index);
    app.flush();
});

test('chapter yang di-rename dicari lewat chapterId hanya di novel terpilih; novel lain tidak dipindai', async (t) => {
    const golden = await goldenSaves(t);
    const root = golden.root;
    // Novel lain dengan chapter salinan (chapterId sama) dan projectId berbeda.
    writeNovel(root, { story: 'Novel Tetangga', meta: { title: 'Novel Tetangga', id: OTHER_PROJECT_ID },
        chapters: [{ name: RENAMED_CHAPTER, script: SOURCE, meta: CHAPTER_META }] });
    fs.renameSync(chapterDir(root, CHAPTER), chapterDir(root, RENAMED_CHAPTER));
    const neighbourNovel = path.resolve(novelDir(root, 'Novel Tetangga'));
    const neighbourBefore = inventory(neighbourNovel);

    const app = assemble(root);
    const touched = [];
    const originals = {};
    for (const name of ['readdirSync', 'readFileSync', 'statSync', 'lstatSync', 'existsSync']) {
        originals[name] = fs[name];
        fs[name] = function (target, ...rest) {
            if (typeof target === 'string' || Buffer.isBuffer(target)) touched.push(path.resolve(String(target)));
            return originals[name].call(this, target, ...rest);
        };
    }
    let result;
    try {
        result = load(app, 1, STORY);
    } finally {
        Object.assign(fs, originals);
    }
    assert.deepEqual(result, { errors: [], playerLoaded: true });
    assert.equal(app.core.getState().currentChapter, RENAMED_CHAPTER);
    assert.deepEqual(touched.filter(p => p === neighbourNovel || p.startsWith(neighbourNovel + path.sep)), [],
        'Memuat save di satu novel tidak membaca folder novel lain.');

    // Daftar slot memperlihatkan folder chapter sekarang, bukan menghilangkan slotnya.
    const slots = await app.storage.handlers['vn-engine:get-save-slots'](app.event, STORY);
    const one = slots.find(s => s.slotId === 1);
    assert.equal(one.chapter, RENAMED_CHAPTER);
    assert.equal(one.savedChapter, CHAPTER);
    assert.equal(slots.length, 3, 'quick, auto, dan slot 1 semuanya tetap tampil.');

    // Salinan slot yang dibawa ke novel tetangga ditolak: projectId berbeda.
    writeJson(slotPath(root, 'Novel Tetangga', 1), fs.readFileSync(slotPath(root, STORY, 1), 'utf8'));
    const foreign = load(app, 1, 'Novel Tetangga');
    assert.equal(foreign.playerLoaded, false);
    assert.match(foreign.errors[0], /novel lain/);
    const diff = inventoryDiff(neighbourBefore, inventory(neighbourNovel));
    assert.deepEqual(diff, { bertambah: ['saves/save_slot_1.json'], hilang: [], berubah: [] },
        'Berkas tetangga utuh; satu-satunya tambahan salinan slot milik test.');
    app.flush();
});

// ============================================================================
// Catatan sudah-dibaca
// ============================================================================

function seenIdentityFile(root, story) {
    return path.join(novelDir(root, story), 'saves', SEEN_IDENTITY_FILE);
}

function legacySeenFile(root, story) {
    return path.join(novelDir(root, story), 'saves', 'seen.json');
}

/** Mainkan satu chapter dari awal sampai habis lewat handler; seen per entryId. */
function playThrough(app, chapter, options) {
    start(app, chapter, options);
    const seen = {};
    let trail = run(app, ['ready']);
    for (let i = 0; i < 40 && !trail.at(-1).ended; i++) {
        const last = trail.at(-1).shown.at(-1);
        trail = trail.concat(run(app, [last && last.offered ? 'pilih:0' : 'next']));
    }
    trail.forEach(s => s.shown.forEach((x) => {
        if (x.entryId && !(x.entryId in seen)) seen[x.entryId] = x.seen;
    }));
    return seen;
}

test('seen identitas: kunjungan pertama dan ulang lewat payload, berkas terpisah, seen.json lama dipertahankan', async (t) => {
    const root = makeRoot(t);
    const script = [
        withId('s1', { type: 'dialogue', speaker: 'N', text: 'Satu.' }),
        withId('s2', { type: 'dialogue', speaker: 'N', text: 'Dua.' }),
        withId('s3', { type: 'dialogue', speaker: 'N', text: 'Tiga.' })
    ];
    const bare = script.map(({ entryId, ...rest }) => rest);
    writeNovel(root, { chapters: [
        { name: CHAPTER, script, meta: CHAPTER_META },
        { name: LEGACY_CHAPTER, script: bare }
    ] });
    // Catatan lama yang sudah memuat baris chapter ber-ID ini dengan teks persis sama.
    const oldSeen = { version: 1, chapters: { [CHAPTER]: [sidikBaris('N', 'Satu.'), sidikBaris('N', 'Dua.')] } };
    writeJson(legacySeenFile(root), oldSeen);
    const oldSeenBytes = sha(legacySeenFile(root));

    const app = assemble(root);
    assert.deepEqual(playThrough(app, CHAPTER), { e_s1: false, e_s2: false, e_s3: false },
        'Tidak ada impor otomatis dari seen.json: kredit identitas mulai dari kosong.');
    assert.deepEqual(playThrough(app, CHAPTER), { e_s1: true, e_s2: true, e_s3: true });
    app.flush();
    const record = JSON.parse(fs.readFileSync(seenIdentityFile(root), 'utf8'));
    assert.equal(record.projectId, PROJECT_ID);
    assert.deepEqual(Object.keys(record.chapters[CHAPTER_ID]).sort(), ['e_s1', 'e_s2', 'e_s3']);
    assert.equal(sha(legacySeenFile(root)), oldSeenBytes, 'Chapter ber-ID tidak menulis ke seen.json lama.');

    // Naskah legacy tetap tracker lama, dengan catatan lama yang ada.
    const legacy = assemble(root);
    start(legacy, LEGACY_CHAPTER);
    const first = run(legacy, ['ready'])[0].shown[0];
    assert.equal(first.seen, false);
    legacy.flush();
    const legacyAfter = JSON.parse(fs.readFileSync(legacySeenFile(root), 'utf8'));
    assert.deepEqual(legacyAfter.chapters[CHAPTER], oldSeen.chapters[CHAPTER], 'Catatan lama dipertahankan.');
    assert.deepEqual(legacyAfter.chapters[LEGACY_CHAPTER], [sidikBaris('N', 'Satu.')]);
});

test('seen identitas: reorder dan rename tidak memindahkan kredit, entri baru teks sama dan teks berubah belum dibaca', async (t) => {
    const root = makeRoot(t);
    const script = [
        withId('r1', { type: 'dialogue', speaker: 'N', text: 'Pagi itu.' }),
        withId('r2', { type: 'dialogue', speaker: 'N', text: 'Siang itu.' }),
        withId('r3', { type: 'dialogue', speaker: 'N', text: 'Malam itu.' })
    ];
    writeNovel(root, { chapters: [{ name: CHAPTER, script, meta: CHAPTER_META }] });
    const app = assemble(root);
    playThrough(app, CHAPTER);
    app.flush();

    fs.renameSync(chapterDir(root, CHAPTER), chapterDir(root, RENAMED_CHAPTER));
    writeJson(path.join(chapterDir(root, RENAMED_CHAPTER), 'script.json'), [
        script[2],                                                                          // reorder
        withId('kembar', { type: 'dialogue', speaker: 'N', text: 'Pagi itu.' }),            // entri baru, teks sama
        Object.assign({}, script[1], { text: 'Siang itu, versi baru.' }),                   // teks berubah
        script[0]
    ]);
    const again = assemble(root);
    assert.deepEqual(playThrough(again, RENAMED_CHAPTER),
        { e_r3: true, e_kembar: false, e_r2: false, e_r1: true });
    again.flush();
});

test('seen identitas mengikuti teks runtime bahasa aktif', async (t) => {
    const root = makeRoot(t);
    const script = [
        withId('b1', { type: 'dialogue', speaker: 'N', text: 'Halo.' }),
        withId('b2', { type: 'dialogue', speaker: 'N', text: 'Sampai jumpa.' })
    ];
    writeNovel(root, { chapters: [{ name: CHAPTER, script, meta: CHAPTER_META }] });
    writeJson(path.join(chapterDir(root, CHAPTER), 'locales', 'en.overlay.json'), {
        overlayFormatVersion: 1, lang: 'en',
        records: script.map((e, i) => ({ entryId: e.entryId, sourceHash: sourceEntryHash(e), text: ['Hello.', 'Goodbye.'][i] }))
    });
    const app = assemble(root);
    assert.deepEqual(playThrough(app, CHAPTER, { language: 'en' }), { e_b1: false, e_b2: false });
    assert.deepEqual(playThrough(app, CHAPTER, { language: 'en' }), { e_b1: true, e_b2: true });
    assert.deepEqual(playThrough(app, CHAPTER, { language: 'default' }), { e_b1: false, e_b2: false },
        'Membaca terjemahan tidak menandai teks sumber.');
    assert.deepEqual(playThrough(app, CHAPTER, { language: 'en' }), { e_b1: true, e_b2: true });
    app.flush();
});

test('seen: catatan rusak, versi baru, atau milik novel lain tidak memberi kredit dan tidak ditimpa', async (t) => {
    const script = [withId('k1', { type: 'dialogue', speaker: 'N', text: 'Satu.' })];
    const cases = [
        ['rusak', '{ bukan json'],
        ['versi baru', JSON.stringify({ version: 2, projectId: PROJECT_ID, chapters: {} })],
        ['novel lain', JSON.stringify({ version: 1, projectId: OTHER_PROJECT_ID,
            chapters: { [CHAPTER_ID]: { e_k1: [sidikBaris('N', 'Satu.')] } } })]
    ];
    for (const [label, content] of cases) {
        const root = makeRoot(t);
        writeNovel(root, { chapters: [{ name: CHAPTER, script, meta: CHAPTER_META }] });
        writeJson(seenIdentityFile(root), content);
        // Catatan lama yang SUDAH memberi kredit baris ini: tidak boleh dipakai pengganti.
        writeJson(legacySeenFile(root), { version: 1, chapters: { [CHAPTER]: [sidikBaris('N', 'Satu.')] } });
        const before = inventory(novelDir(root));
        const app = assemble(root);
        assert.deepEqual(playThrough(app, CHAPTER), { e_k1: false }, label);
        assert.deepEqual(playThrough(app, CHAPTER), { e_k1: false }, label + ': tetap tanpa kredit di kunjungan ulang.');
        app.flush();
        assert.deepEqual(inventoryDiff(before, inventory(novelDir(root))), { bertambah: [], hilang: [], berubah: [] },
            label + ': catatan tidak ditimpa sebagai kosong.');
    }
});

test('seen: metadata identitas yang tidak terbaca mematikan kredit tanpa jatuh ke tracker lama', async (t) => {
    const root = makeRoot(t);
    const script = [withId('m1', { type: 'dialogue', speaker: 'N', text: 'Satu.' })];
    writeNovel(root, { chapters: [{ name: CHAPTER, script, meta: '{ rusak' }] });
    writeJson(legacySeenFile(root), { version: 1, chapters: { [CHAPTER]: [sidikBaris('N', 'Satu.')] } });
    const before = inventory(novelDir(root));
    const app = assemble(root);
    assert.deepEqual(playThrough(app, CHAPTER), { e_m1: false });
    app.flush();
    assert.deepEqual(inventoryDiff(before, inventory(novelDir(root))), { bertambah: [], hilang: [], berubah: [] });
});

test('seen: entryId yang ada tapi tidak sah tidak jatuh ke tracker lama; naskah tanpa field ID tetap memakainya', async (t) => {
    // Tidak ada satu pun entryId sah di naskah rusak, jadi hitungan ID-nya 0 persis
    // seperti naskah legacy. Bedanya cuma terlihat dari validitasnya.
    const broken = [
        { type: 'dialogue', speaker: 'N', text: 'Satu.', entryId: 7 },
        { type: 'dialogue', speaker: 'N', text: 'Dua.' }
    ];
    const bare = broken.map(({ entryId, ...rest }) => rest);
    const credited = [sidikBaris('N', 'Satu.'), sidikBaris('N', 'Dua.')];
    const visibleSeen = app => run(app, ['ready', 'next']).map(s => s.shown.map(x => [x.text, x.seen])).flat();
    const sessions = [
        ['konteks sesi dari pembaca produk', (app, chapter) => start(app, chapter)],
        ['sesi tanpa konteks', (app, chapter) => {
            start(app, chapter);
            app.core.setState({ currentVNIdentity: null });
        }]
    ];
    for (const [label, begin] of sessions) {
        const root = makeRoot(t);
        writeNovel(root, { chapters: [
            { name: CHAPTER, script: broken, meta: CHAPTER_META },
            { name: NEIGHBOUR, script: bare, meta: NEIGHBOUR_META }
        ] });
        // Catatan lama yang SUDAH memberi kredit kedua baris di kedua chapter.
        writeJson(legacySeenFile(root), { version: 1, chapters: { [CHAPTER]: credited, [NEIGHBOUR]: credited } });
        const before = inventory(novelDir(root));

        const app = assemble(root);
        begin(app, CHAPTER);
        assert.deepEqual(visibleSeen(app), [['Satu.', false], ['Dua.', false]],
            label + ': tanpa kredit sidik teks dari seen.json.');
        begin(app, CHAPTER);
        assert.deepEqual(visibleSeen(app), [['Satu.', false], ['Dua.', false]],
            label + ': kunjungan ulang tetap tanpa kredit, jadi tidak ada progres yang tercatat.');
        app.flush();
        assert.deepEqual(inventoryDiff(before, inventory(novelDir(root))), { bertambah: [], hilang: [], berubah: [] },
            label + ': seen.json tidak ditulis dan seen-identity.json tidak dibuat.');

        // Kontrol: metadata sah yang sama, naskah benar-benar tanpa field entryId.
        const control = assemble(root);
        begin(control, NEIGHBOUR);
        assert.deepEqual(visibleSeen(control), [['Satu.', true], ['Dua.', true]],
            label + ': naskah tanpa field ID tetap memakai kredit tracker lama.');
    }
});

// ============================================================================
// Preview
// ============================================================================

function loadModule(filename, overrides) {
    const full = path.join(engineDir, filename);
    const mod = new Module(full, module);
    mod.filename = full;
    mod.paths = Module._nodeModulePaths(engineDir);
    mod.require = (id) => Object.prototype.hasOwnProperty.call(overrides, id)
        ? overrides[id]
        : require(id.startsWith('.') ? path.resolve(engineDir, id) : id);
    mod._compile(fs.readFileSync(full, 'utf8'), full);
    return mod.exports;
}

/** BrowserWindow tiruan yang mencatat payload dan punya siklus hidup. */
function windowClass(opened) {
    let nextId = 5000;
    return class extends EventEmitter {
        constructor() {
            super();
            this.destroyed = false;
            this.sent = [];
            this.webContents = new EventEmitter();
            this.webContents.id = nextId++;
            this.webContents.send = (channel, payload) => { this.sent.push({ channel, payload }); };
            this.webContents.isDestroyed = () => this.destroyed;
            this.webContents.executeJavaScript = async () => {};
            opened.push(this);
        }
        loadFile(file) { this.loaded = file; }
        isDestroyed() { return this.destroyed; }
        show() {}
        focus() {}
        close() { this.destroyed = true; this.emit('closed'); }
    };
}

test('preview: overlay seen identitas dengan sentuhan pertama dan umur sesi; disk dan cache pemain tidak bergerak', async (t) => {
    const root = makeRoot(t);
    const script = [
        withId('p1', { type: 'dialogue', speaker: 'N', text: 'Satu.' }),
        withId('p2', { type: 'dialogue', speaker: 'N', text: 'Dua.' })
    ];
    writeNovel(root, { chapters: [{ name: CHAPTER, script, meta: CHAPTER_META }] });
    writeNovel(root, { story: 'Novel Main', meta: { title: 'Novel Main', id: OTHER_PROJECT_ID },
        chapters: [{ name: CHAPTER, script: NEIGHBOUR_SCRIPT, meta: NEIGHBOUR_META }] });

    const gate = muatProgressGate();
    const app = assemble(root, { gate });
    // Pemain sudah membaca baris pertama novel D2 (tercatat di disk).
    start(app, CHAPTER);
    run(app, ['ready']);
    app.flush();
    // Pemain sedang bermain novel lain; catatannya ada di cache pelacak pemain.
    start(app, CHAPTER, { story: 'Novel Main' });
    run(app, ['ready']);
    const gameplayIdentity = app.core.getState().currentVNIdentity;
    const before = inventory(novelDir(root));

    const windows = [];
    const preview = loadModule('preview-manager.js', {
        './core': app.core,
        electron: { BrowserWindow: windowClass(windows), ipcMain: { on() {}, handle() {} } }
    });
    gate.setPreviewContext({
        isPreviewSender: id => preview.isPreviewSender(id),
        isPreviewSession: () => preview.isPreviewSession(),
        hasActivePreview: () => preview.isAnyPreviewActive(),
        overlayForSender: id => preview.overlayForSender(id),
        overlayForSession: () => preview.overlayForSession(),
        captureSessionToken: () => preview.captureSessionToken()
    });

    const win = preview.openPlayerPreview(STORY, {}, novelsDir(root), CHAPTER);
    assert.equal(app.core.getState().currentVNIdentity.available, true, 'Preview chapter membaca konteks identitasnya.');
    const shown = () => win.sent.filter(x => x.channel === 'vn-engine:update-display').at(-1).payload;
    app.core.processAndSendVNUpdate();
    assert.equal(shown().seen, true, 'Nilai awal overlay: catatan pemain pada sentuhan pertama.');
    app.core.incrementIndex();
    app.core.processAndSendVNUpdate();
    assert.equal(shown().seen, false, 'Baris yang belum pernah dibaca pemain.');
    // Sesudah sentuhan pertama, tulisan gameplay di disk tidak mengubah overlay.
    fs.rmSync(seenIdentityFile(root));
    app.core.setState({ currentVNIndex: 0 });
    app.core.processAndSendVNUpdate();
    assert.equal(shown().seen, true, 'Overlay beku selama sesi preview.');
    app.core.setState({ currentVNIndex: 1 });
    app.core.processAndSendVNUpdate();
    assert.equal(shown().seen, true, 'Kunjungan ulang di sesi preview yang sama.');
    win.close();

    assert.equal(app.core.getState().currentVNIdentity, gameplayIdentity, 'Konteks identitas gameplay dipulihkan.');
    assert.deepEqual(inventoryDiff(before, inventory(novelDir(root))),
        { bertambah: [], hilang: ['saves/' + SEEN_IDENTITY_FILE], berubah: [] },
        'Preview tidak menulis apa pun ke novelnya; satu-satunya perubahan dibuat test.');

    // Cache pemain tidak dipindah ke novel preview: yang disiram tetap catatan
    // novel yang sedang dimainkan, dan novel preview tidak menerima apa pun.
    app.flush();
    const mainRecord = JSON.parse(fs.readFileSync(seenIdentityFile(root, 'Novel Main'), 'utf8'));
    assert.deepEqual(Object.keys(mainRecord.chapters[NEIGHBOUR_ID]), ['e_dua1']);
    assert.equal(fs.existsSync(seenIdentityFile(root)), false, 'Novel preview tidak menerima tulisan apa pun.');

    // Sesi preview berikutnya mulai lagi dari catatan pemain, bukan sisa sesi lama.
    const win2 = preview.openPlayerPreview(STORY, {}, novelsDir(root), CHAPTER);
    app.core.processAndSendVNUpdate();
    assert.equal(win2.sent.filter(x => x.channel === 'vn-engine:update-display').at(-1).payload.seen, false);
    win2.close();
});

test('preview: konteks identitas gameplay ikut backup/restore, save sesudahnya tetap membawa blok', async (t) => {
    const root = makeRoot(t);
    writeNovel(root, { chapters: [{ name: CHAPTER, script: SOURCE, meta: CHAPTER_META }] });
    const app = assemble(root);
    start(app, CHAPTER);
    run(app, ['ready']);
    const identity = app.core.getState().currentVNIdentity;
    const preview = muatPreviewManager({ core: app.core, naskah: NEIGHBOUR_SCRIPT });
    assert.equal(preview.startEmbeddedPlaythrough(webContentsTiruan(), STORY, NEIGHBOUR).success, true);
    assert.notEqual(app.core.getState().currentVNIdentity, identity, 'Preview memakai konteksnya sendiri.');
    preview.stopEmbeddedPlaythrough();
    assert.equal(app.core.getState().currentVNIdentity, identity);

    // Preview label: naskah sementara dari editor, tanpa konteks; ditutup lewat IPC-nya.
    const ipc = {};
    const labelPreview = loadModule('preview-manager.js', {
        './core': app.core,
        electron: {
            BrowserWindow: windowClass([]),
            ipcMain: { on: (name, fn) => { ipc[name] = fn; }, handle: (name, fn) => { ipc[name] = fn; } }
        }
    });
    labelPreview.registerHandlers();
    ipc['vn-engine:preview-label']({ sender: { id: 77, send() {} } },
        { labelName: 'Uji', entries: [{ type: 'dialogue', text: 'Isi label.' }], context: {} });
    assert.equal(app.core.getState().currentVNIdentity, null, 'Naskah label sementara tidak meminjam konteks gameplay.');
    ipc['vn-engine:preview-label-close']();
    assert.equal(app.core.getState().currentVNIdentity, identity);
    assert.equal(app.core.getState().currentChapter, CHAPTER);

    const saved = await save(app, 1);
    assert.equal(saved.identity.chapterId, CHAPTER_ID);
    assert.equal(saved.identity.binding.index, saved.index);
    app.flush();
});
