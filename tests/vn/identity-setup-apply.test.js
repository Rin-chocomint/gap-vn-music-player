// VN-05 C7: penerapan identitas chapter lewat layanan produk, tanpa IPC.
//
// Yang dibuktikan, semuanya di atas disk sungguhan milik test: peninjauan membuat
// id calon sekali dan penerapan menulis byte itu persis (sumber, seluruh
// terjemahan, chapter-meta.json baru), id lama bertahan, dan tetangga serta
// progres tidak berubah. Bahan yang bergeser sesudah peninjauan, bentrok id,
// keunikan yang tak terpastikan (termasuk metadata saudara yang ADA tetapi rusak,
// dibedakan dari yang belum ada), pemilik/handle/pintu yang salah, owner alias
// yang dialihkan, dan chapter sibuk/tertunda ditolak sebelum target pertama
// ditulis. Proses yang mati di tengah dan receipt yang gagal dipulihkan instance
// baru lewat discovery, recovery, dan koordinator yang sama.
//
// Layanannya dirakit createChapterServices() lewat sandbox novel-crud yang sama
// dengan test C4-C6, bukan rakitan test.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { buatWorkspaceNovel } = require('./helpers/novel-crud-sandbox');
const { fsYangGagal } = require('./helpers/rename-fixture');

const NOVEL = 'Novel Lama';
const CHAPTER = 'Bab 1';
const PROJECT_ID = 'aa217256-8da4-4da7-a6fd-34b525ff1653';
const KEPT_ID = 'e_lama01';
const NEIGHBOUR_ID = 'c_tetangga1';
const SIDE_ID = 'c_sisi00001';
const KILL_CHILD = path.join(__dirname, 'helpers', 'identity-kill-child.cjs');

// Naskah lama: satu entri sudah ber-id, sisanya belum.
function legacySource() {
    return [
        { type: 'phase', name: 'Pembuka' },
        { type: 'dialogue', speaker: 'Rin', text: 'Halo dunia.' },
        { type: 'dialogue', speaker: 'Rin', text: 'Halo dunia.', entryId: KEPT_ID },
        { type: 'choice', text: 'Ke mana?', choices: [
            { text: 'Kiri', jump: 'kiri' },
            { text: 'Kanan', jump: 'kanan' }
        ] },
        { type: 'label', name: 'kiri' },
        { type: 'label', name: 'kanan' }
    ];
}

function translated(source, tag) {
    return source.map((entry) => {
        const copy = JSON.parse(JSON.stringify(entry));
        if (typeof copy.text === 'string') copy.text = '[' + tag + '] ' + copy.text;
        return copy;
    });
}

function sha(bytes) {
    return crypto.createHash('sha256').update(bytes).digest('hex');
}

function withoutEntryId(entry) {
    const copy = Object.assign({}, entry);
    delete copy.entryId;
    return copy;
}

// Inventaris pohon termasuk folder dan tautan, sama dengan test C6.
function treeInventory(root) {
    const out = {};
    if (!fs.existsSync(root)) return out;
    const walk = (dir) => {
        for (const name of fs.readdirSync(dir)) {
            const full = path.join(dir, name);
            const key = path.relative(root, full).split(path.sep).join('/');
            const stat = fs.lstatSync(full);
            if (stat.isSymbolicLink()) out[key] = 'tautan:' + fs.readlinkSync(full);
            else if (stat.isDirectory()) { out[key + '/'] = 'folder'; walk(full); }
            else out[key] = sha(fs.readFileSync(full));
        }
    };
    walk(root);
    return out;
}

function treeChanges(before, after) {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    return [...keys].filter(key => before[key] !== after[key]).sort();
}

function makeJunction(target, link) {
    try {
        fs.symlinkSync(target, link, 'junction');
    } catch (error) {
        throw new Error('Prasyarat lingkungan tidak terpenuhi: junction tidak dapat dibuat (' + error.code + ').');
    }
}

function codes(result) {
    return ((result && result.issues) || []).map(item => item.code);
}

function chapterFile(file, chapter) {
    return NOVEL + '/' + (chapter || CHAPTER) + '/' + file;
}

function setup(t, options) {
    const ws = buatWorkspaceNovel(options);
    t.after(() => ws.bersihkan());
    const write = (relative, content) => {
        const target = path.join(ws.akar, relative);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, typeof content === 'string' ? content : JSON.stringify(content, null, 2), 'utf8');
    };
    const read = relative => fs.readFileSync(path.join(ws.akar, relative));
    const readJson = relative => JSON.parse(read(relative).toString('utf8'));
    const exists = relative => fs.existsSync(path.join(ws.akar, relative));
    const artifacts = () => (fs.existsSync(ws.akarArtefak) ? fs.readdirSync(ws.akarArtefak).sort() : []);
    const chapterDir = chapter => path.join(ws.akar, NOVEL, chapter || CHAPTER);
    return { ws, write, read, readJson, exists, artifacts, chapterDir };
}

// Novel ber-id dengan chapter lama dua bahasa, plus semua yang TIDAK boleh
// tersentuh: chapter tetangga, side story, progres pemain, dan overlay.
function seedNovel(ctx) {
    const source = legacySource();
    ctx.write(NOVEL + '/novel-meta.json', { title: NOVEL, id: PROJECT_ID });
    ctx.ws.siapkanChapter(NOVEL, CHAPTER, source);
    ctx.ws.siapkanTerjemahan(NOVEL, CHAPTER, 'en', translated(source, 'EN'));
    ctx.ws.siapkanTerjemahan(NOVEL, CHAPTER, 'ja', translated(source, 'JA'));
    ctx.ws.siapkanChapter(NOVEL, 'Bab 2', legacySource());
    ctx.write(chapterFile('chapter-meta.json', 'Bab 2'), { identityFormatVersion: 1, chapterId: NEIGHBOUR_ID });
    ctx.ws.siapkanChapter(NOVEL, 'SideStories/Sisi', legacySource());
    ctx.write(chapterFile('chapter-meta.json', 'SideStories/Sisi'), { identityFormatVersion: 1, chapterId: SIDE_ID });
    ctx.write(NOVEL + '/saves/save_slot_1.json', { versi: 1, chapter: CHAPTER, index: 3 });
    ctx.write(NOVEL + '/saves/seen.json', { [CHAPTER]: ['Rin|Halo dunia.'] });
    ctx.write(chapterFile('locales/fr.overlay.json'), { overlayFormatVersion: 1, entries: {} });
    return source;
}

function ownerOf(chapter, novel) {
    return { novel: novel || NOVEL, chapter: chapter || CHAPTER };
}

function review(ctx, chapter, extra) {
    return ctx.ws.renameOperations.beginIdentityReview(Object.assign({
        storyTitle: NOVEL, chapter: chapter || CHAPTER, owner: ownerOf(chapter)
    }, extra));
}

function approve(ctx, reviewed, extra) {
    return ctx.ws.renameOperations.approveIdentitySetup(Object.assign({
        handle: reviewed.handle, planFingerprint: reviewed.planFingerprint, owner: ownerOf(reviewed.chapter)
    }, extra));
}

function chapterBytes(ctx) {
    return {
        script: ctx.read(chapterFile('script.json')),
        en: ctx.read(chapterFile('script.en.json')),
        ja: ctx.read(chapterFile('script.ja.json'))
    };
}

// ============================================================================
// 1. Jalur berhasil
// ============================================================================

test('penerapan menulis ID sejajar ke sumber dan seluruh terjemahan, membuat chapter-meta, ID lama bertahan, persis kandidat review', (t) => {
    const ctx = setup(t);
    const source = seedNovel(ctx);
    const before = treeInventory(ctx.ws.akar);

    const opened = review(ctx);
    assert.equal(opened.ok, true, JSON.stringify(opened.issues));
    const reviewed = opened.review;
    assert.equal(reviewed.applied, false);
    assert.equal(reviewed.status, 'siap');
    assert.equal(reviewed.projectId, PROJECT_ID);
    assert.match(reviewed.chapterId, /^c_[0-9a-f]{16}$/);
    assert.deepEqual(reviewed.documents.map(doc => [doc.file, doc.action]), [
        ['script.json', 'diubah'],
        ['script.en.json', 'diubah'],
        ['script.ja.json', 'diubah'],
        ['chapter-meta.json', 'dibuat']
    ]);
    assert.equal(reviewed.documents[3].sourceByteRevision, null, 'chapter-meta.json memang belum ada.');
    const serialized = JSON.stringify(reviewed);
    assert.equal(serialized.includes(JSON.stringify(ctx.ws.akar).slice(1, -1)), false, 'Path tidak keluar dari main.');
    assert.equal(serialized.includes('candidateBytes'), false);
    const reviewedIds = reviewed.entries.rows.map(row => row.entryId);
    const reviewedChapterId = reviewed.chapterId;
    const candidateRevisions = reviewed.documents.map(doc => [doc.file, doc.candidateByteRevision]);
    assert.equal(reviewedIds[2], KEPT_ID);
    assert.deepEqual(treeChanges(before, treeInventory(ctx.ws.akar)), [], 'Peninjauan tidak menulis apa pun.');
    assert.deepEqual(ctx.artifacts(), []);

    // Proyeksinya lepas. Menyuntingnya tidak mengubah apa yang diterapkan.
    reviewed.chapterId = 'c_palsu0001';
    reviewed.entries.rows[0].entryId = 'e_palsu0001';

    const applied = approve(ctx, reviewed);
    assert.equal(applied.ok, true, JSON.stringify(applied.issues));
    assert.equal(applied.state, 'committed');
    assert.equal(applied.result.operation, 'identity');

    const script = ctx.readJson(chapterFile('script.json'));
    assert.deepEqual(script.map(entry => entry.entryId), reviewedIds, 'ID yang ditulis persis ID yang ditinjau.');
    assert.deepEqual(script.map(withoutEntryId), source.map(withoutEntryId), 'Isi selain ID tidak berubah.');
    ['en', 'ja'].forEach((lang) => {
        const translation = ctx.readJson(chapterFile('script.' + lang + '.json'));
        assert.deepEqual(translation.map(entry => entry.entryId), reviewedIds, 'Terjemahan "' + lang + '" sejajar.');
        assert.equal(translation[1].text, '[' + lang.toUpperCase() + '] Halo dunia.');
    });
    assert.deepEqual(ctx.readJson(chapterFile('chapter-meta.json')),
        { identityFormatVersion: 1, chapterId: reviewedChapterId });
    candidateRevisions.forEach(([file, revision]) => {
        assert.equal(sha(ctx.read(chapterFile(file))), revision, file + ' sama dengan byte kandidat review.');
    });

    assert.deepEqual(treeChanges(before, treeInventory(ctx.ws.akar)), [
        chapterFile('chapter-meta.json'),
        chapterFile('script.en.json'),
        chapterFile('script.ja.json'),
        chapterFile('script.json')
    ], 'Tetangga, side story, novel-meta, progres, dan overlay tidak berubah.');

    // Bukan bagian riwayat rename.
    const inspected = ctx.ws.renameOperations.inspectChapter({ storyTitle: NOVEL, chapter: CHAPTER, owner: ownerOf() });
    assert.equal(inspected.ok, true);
    assert.deepEqual(inspected.history.entries, []);
    assert.equal(inspected.history.canUndo, false);
    assert.deepEqual(inspected.pending, []);
    const undo = ctx.ws.renameOperations.beginUndoReview({ storyTitle: NOVEL, chapter: CHAPTER, owner: ownerOf() });
    assert.deepEqual(codes(undo), ['TIDAK_ADA_YANG_DAPAT_DIBATALKAN']);

    // Panggilan kedua mengulang hasil, bukan transaksi kedua.
    const again = approve(ctx, reviewed);
    assert.equal(again.repeated, true);
    assert.equal(ctx.artifacts().length, 1);
    const terminal = ctx.ws.renameExecutor.inspectTransaction(ctx.artifacts()[0]);
    assert.deepEqual([terminal.kind, terminal.state], ['identity', 'sudah-committed']);

    // Chapter yang sudah ber-id: no-op eksplisit, tanpa sesi dan tanpa artefak.
    const noop = review(ctx);
    assert.equal(noop.ok, true, JSON.stringify(noop.issues));
    assert.equal(noop.noop, true);
    assert.equal(noop.review, null);
    assert.equal(ctx.artifacts().length, 1);
});

// ============================================================================
// 2. Bahan yang bergeser sesudah peninjauan
// ============================================================================

const DRIFTS = [
    { name: 'byte sumber berubah walau isinya sama', code: 'BAHAN_BERUBAH',
        mutate: ctx => ctx.write(chapterFile('script.json'), JSON.stringify(legacySource(), null, 4)) },
    { name: 'bahasa bertambah', code: 'DAFTAR_BAHASA_BERUBAH',
        mutate: ctx => ctx.ws.siapkanTerjemahan(NOVEL, CHAPTER, 'fr', translated(legacySource(), 'FR')) },
    { name: 'bahasa hilang', code: 'DAFTAR_BAHASA_BERUBAH',
        mutate: ctx => fs.rmSync(path.join(ctx.chapterDir(), 'script.ja.json')) },
    { name: 'chapter-meta yang absent menjadi present', code: 'CHAPTER_META_MUNCUL',
        mutate: ctx => ctx.write(chapterFile('chapter-meta.json'), { identityFormatVersion: 1, chapterId: 'c_asing0001' }) },
    { name: 'ID novel berubah', code: 'IDENTITAS_NOVEL_BERUBAH',
        mutate: ctx => ctx.write(NOVEL + '/novel-meta.json', { title: NOVEL, id: 'bb217256-8da4-4da7-a6fd-34b525ff1653' }) },
    { name: 'chapter lain mulai memakai chapterId yang ditinjau', code: 'CHAPTER_ID_BENTROK',
        mutate: (ctx, reviewed) => ctx.write(chapterFile('chapter-meta.json', 'Bab 2'),
            { identityFormatVersion: 1, chapterId: reviewed.chapterId }) },
    { name: 'metadata chapter tetangga menjadi array', code: 'KEUNIKAN_ID_CHAPTER_TIDAK_TERPASTIKAN',
        mutate: ctx => ctx.write(chapterFile('chapter-meta.json', 'Bab 2'), '[]') }
];

test('bahan yang bergeser sesudah review membatalkan apply sebelum target pertama ditulis', async (t) => {
    for (const drift of DRIFTS) {
        await t.test(drift.name, (st) => {
            const ctx = setup(st);
            seedNovel(ctx);
            const opened = review(ctx);
            assert.equal(opened.ok, true, JSON.stringify(opened.issues));
            drift.mutate(ctx, opened.review);
            const before = treeInventory(ctx.ws.akar);

            const applied = approve(ctx, opened.review);
            assert.equal(applied.ok, false);
            assert.equal(applied.state, 'ditolak');
            assert.ok(codes(applied).includes(drift.code), JSON.stringify(applied.issues));
            assert.deepEqual(treeChanges(before, treeInventory(ctx.ws.akar)), [], 'Tidak ada target yang disentuh.');
            assert.deepEqual(ctx.artifacts(), [], 'Penolakan terjadi sebelum jurnal dan backup.');
        });
    }
});

// ============================================================================
// 3. Identitas novel dan keunikan
// ============================================================================

test('novel tanpa projectId, bentrok ID, dan keunikan yang tak terpastikan ditolak saat review tanpa sesi', async (t) => {
    const rejectedReview = (ctx, expected, chapter) => {
        const before = treeInventory(ctx.ws.akar);
        const result = review(ctx, chapter);
        assert.equal(result.ok, false);
        assert.equal(result.review, null);
        const found = result.issues.filter(item => item.code === expected);
        assert.ok(found.length > 0 && found.every(item => item.severity === 'error'), JSON.stringify(result.issues));
        assert.equal(ctx.ws.renameOperations.activeReviewCount(), 0);
        assert.deepEqual(treeChanges(before, treeInventory(ctx.ws.akar)), []);
        assert.deepEqual(ctx.artifacts(), []);
        return result;
    };

    await t.test('novel-meta.json tidak ada', (st) => {
        const ctx = setup(st);
        ctx.ws.siapkanChapter(NOVEL, CHAPTER, legacySource());
        rejectedReview(ctx, 'IDENTITAS_NOVEL_BELUM_ADA');
    });

    await t.test('novel-meta.json tanpa id tidak diberi id', (st) => {
        const ctx = setup(st);
        ctx.write(NOVEL + '/novel-meta.json', { title: NOVEL });
        ctx.ws.siapkanChapter(NOVEL, CHAPTER, legacySource());
        rejectedReview(ctx, 'IDENTITAS_NOVEL_BELUM_ADA');
        assert.deepEqual(ctx.readJson(NOVEL + '/novel-meta.json'), { title: NOVEL });
    });

    await t.test('salinan novel ber-id sama', (st) => {
        const ctx = setup(st);
        seedNovel(ctx);
        ctx.write(NOVEL + ' - salinan/novel-meta.json', { title: NOVEL, id: PROJECT_ID });
        rejectedReview(ctx, 'PROYEK_ID_BENTROK');
    });

    await t.test('novel saudara di luar akar fisik', (st) => {
        const ctx = setup(st);
        seedNovel(ctx);
        const outside = path.join(ctx.ws.workDir, 'di-luar', 'Novel Asing');
        fs.mkdirSync(outside, { recursive: true });
        fs.writeFileSync(path.join(outside, 'novel-meta.json'), JSON.stringify({ id: 'cc217256-8da4-4da7-a6fd-34b525ff1653' }));
        makeJunction(outside, path.join(ctx.ws.akar, 'Alias Luar'));
        rejectedReview(ctx, 'KEUNIKAN_ID_NOVEL_TIDAK_TERPASTIKAN');
    });

    await t.test('chapterId lama dipakai side story lain', (st) => {
        const ctx = setup(st);
        seedNovel(ctx);
        ctx.write(chapterFile('chapter-meta.json'), { identityFormatVersion: 1, chapterId: SIDE_ID });
        const result = rejectedReview(ctx, 'CHAPTER_ID_BENTROK');
        assert.ok(result.issues.some(item => item.code === 'CHAPTER_ID_BENTROK'
            && item.message.includes('SideStories/Sisi')), JSON.stringify(result.issues));
    });

    await t.test('chapter saudara di luar akar fisik tidak dibaca', (st) => {
        const ctx = setup(st);
        seedNovel(ctx);
        const outside = path.join(ctx.ws.workDir, 'di-luar', 'Bab Asing');
        fs.mkdirSync(outside, { recursive: true });
        const foreignMeta = path.join(outside, 'chapter-meta.json');
        fs.writeFileSync(foreignMeta, JSON.stringify({ identityFormatVersion: 1, chapterId: 'c_asing0001' }));
        makeJunction(outside, path.join(ctx.chapterDir('Bab Luar')));
        const comparable = file => process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file);
        const forbidden = new Set([foreignMeta, path.join(ctx.chapterDir('Bab Luar'), 'chapter-meta.json')].map(comparable));
        const reads = [];
        const originalRead = fs.readFileSync;
        fs.readFileSync = function (file, ...args) {
            if (typeof file === 'string' && forbidden.has(comparable(file))) reads.push(file);
            return originalRead.call(fs, file, ...args);
        };
        try {
            const result = rejectedReview(ctx, 'KEUNIKAN_ID_CHAPTER_TIDAK_TERPASTIKAN');
            assert.ok(result.issues.some(item => item.message.includes('"Bab Luar"')), JSON.stringify(result.issues));
        } finally {
            fs.readFileSync = originalRead;
        }
        assert.deepEqual(reads, [], 'chapter-meta.json di luar akar tidak dibuka.');
    });

    // null, array, dan identitas tak sah yang TERSIMPAN bukan chapter legacy. Validator
    // global membaca null sebagai "belum ada", jadi bentuknya harus dibedakan di pemanggil.
    await t.test('metadata chapter saudara yang ada tetapi rusak tidak dianggap legacy', (st) => {
        const broken = ['null', '[]', '{ "identityFormatVersion": 1, "chapterId": 7 }',
            '{ "identityFormatVersion": "2", "chapterId": "c_versi0001" }'];
        broken.forEach((content) => {
            const ctx = setup(st);
            seedNovel(ctx);
            ctx.ws.siapkanChapter(NOVEL, 'Bab 3', legacySource());
            ctx.write(chapterFile('chapter-meta.json', 'Bab 3'), content);
            const result = rejectedReview(ctx, 'KEUNIKAN_ID_CHAPTER_TIDAK_TERPASTIKAN');
            assert.ok(result.issues.some(item => item.code === 'KEUNIKAN_ID_CHAPTER_TIDAK_TERPASTIKAN'
                && item.message.includes('"Bab 3"')), content + ': ' + JSON.stringify(result.issues));
        });
    });

    await t.test('kontrol: chapter saudara tanpa chapterId sah, metadata versi baru tetap dibaca', (st) => {
        const ctx = setup(st);
        seedNovel(ctx);
        ctx.ws.siapkanChapter(NOVEL, 'Bab 3', legacySource());
        ctx.write(chapterFile('chapter-meta.json', 'Bab 3'), { catatan: 'belum ber-id' });
        ctx.ws.siapkanChapter(NOVEL, 'Bab 4', legacySource());
        ctx.write(chapterFile('chapter-meta.json', 'Bab 4'), { identityFormatVersion: 2, chapterId: 'c_masa0001' });
        const accepted = review(ctx);
        assert.equal(accepted.ok, true, JSON.stringify(accepted.issues));
        ctx.ws.renameOperations.cancelReview({ handle: accepted.review.handle, owner: ownerOf() });

        // chapterId versi baru ikut dihitung: dipakai lagi oleh chapter ini, ia bentrok.
        ctx.write(chapterFile('chapter-meta.json'), { identityFormatVersion: 1, chapterId: 'c_masa0001' });
        const clash = rejectedReview(ctx, 'CHAPTER_ID_BENTROK');
        assert.ok(clash.issues.some(item => item.code === 'CHAPTER_ID_BENTROK' && item.message.includes('Bab 4')),
            JSON.stringify(clash.issues));
    });

    await t.test('novel-meta saudara yang ada tetapi rusak tidak dianggap legacy; tanpa id tetap sah', (st) => {
        const ctx = setup(st);
        seedNovel(ctx);
        ctx.write('Novel Lain/novel-meta.json', { title: 'Novel Lain' });
        const accepted = review(ctx);
        assert.equal(accepted.ok, true, JSON.stringify(accepted.issues));
        ctx.ws.renameOperations.cancelReview({ handle: accepted.review.handle, owner: ownerOf() });

        ctx.write('Novel Lain/novel-meta.json', 'null');
        const result = rejectedReview(ctx, 'KEUNIKAN_ID_NOVEL_TIDAK_TERPASTIKAN');
        assert.ok(result.issues.some(item => item.message.includes('"Novel Lain"')), JSON.stringify(result.issues));
    });

    await t.test('kontrol: alias internal yang sah dipakai dan bukan bentrok, chapterId lama dipertahankan', (st) => {
        const ctx = setup(st);
        seedNovel(ctx);
        const keptMeta = { identityFormatVersion: 1, chapterId: 'c_lama00001', catatanKreator: 'tetap' };
        ctx.write(chapterFile('chapter-meta.json'), keptMeta);
        const metaBytes = ctx.read(chapterFile('chapter-meta.json'));
        makeJunction(ctx.chapterDir(), ctx.chapterDir('Bab Alias'));

        // Dibuka lewat alias: alias itu chapter fisik yang sama, bukan chapter kedua
        // yang memakai id yang sama, dan tulisannya mendarat di folder fisiknya.
        const opened = review(ctx, 'Bab Alias');
        assert.equal(opened.ok, true, JSON.stringify(opened.issues));
        assert.equal(opened.review.chapterId, 'c_lama00001');
        assert.equal(opened.review.chapterIdentity.origin, 'dipertahankan');
        assert.deepEqual(opened.review.documents.map(doc => doc.file),
            ['script.json', 'script.en.json', 'script.ja.json'], 'chapter-meta.json yang sudah ber-id tidak ditulis.');
        const applied = approve(ctx, opened.review);
        assert.equal(applied.ok, true, JSON.stringify(applied.issues));
        assert.deepEqual(ctx.read(chapterFile('chapter-meta.json')), metaBytes);
        assert.equal(sha(ctx.read(chapterFile('script.json'))), opened.review.documents[0].candidateByteRevision);
    });
});

// ============================================================================
// 4. Pemilik, handle, dan pintu
// ============================================================================

test('handle palsu, kedaluwarsa, atau dilepas, pemilik lain, previewId C6, dan pintu rename tidak menulis', async (t) => {
    let nowMs = 1000;
    const ctx = setup(t, { layanan: { clock: () => nowMs, maxReviewAgeMs: 5000 } });
    seedNovel(ctx);
    const before = treeInventory(ctx.ws.akar);
    const ops = ctx.ws.renameOperations;

    const foreignTarget = review(ctx, CHAPTER, { owner: ownerOf('Bab 2') });
    assert.deepEqual(codes(foreignTarget), ['SASARAN_BUKAN_DOKUMEN_PEMILIK']);

    const opened = review(ctx);
    assert.equal(opened.ok, true, JSON.stringify(opened.issues));
    const reviewed = opened.review;

    const preview = await ctx.ws.handlers['identity-setup:preview'](ctx.ws.eventEditor,
        { storyTitle: NOVEL, chapterName: CHAPTER });
    assert.equal(preview.success, true);

    const renameReview = ops.beginReview({ storyTitle: NOVEL, chapter: CHAPTER, owner: ownerOf(),
        selection: { kind: 'label', index: 4, name: 'kiri' }, newName: 'kiriBaru' });
    assert.equal(renameReview.ok, true, JSON.stringify(renameReview.issues));

    const attempts = [
        [approve(ctx, reviewed, { handle: 'rev_palsu' }), 'SESI_TIDAK_DIKENAL'],
        [approve(ctx, reviewed, { handle: preview.preview.previewId }), 'SESI_TIDAK_DIKENAL'],
        [approve(ctx, reviewed, { planFingerprint: 'sha256-palsu' }), 'SIDIK_JARI_TIDAK_COCOK'],
        [approve(ctx, reviewed, { owner: ownerOf('Bab 2') }), 'SESI_MILIK_DOKUMEN_LAIN'],
        [approve(ctx, reviewed, { approval: { direction: 'rename' } }), 'PERSETUJUAN_BUKAN_UNTUK_ARAH_INI'],
        [ops.approveAndApply({ handle: reviewed.handle, planFingerprint: reviewed.planFingerprint, owner: ownerOf() }),
            'SESI_BUKAN_UNTUK_PINTU_INI'],
        [ops.approveIdentitySetup({ handle: renameReview.review.handle,
            planFingerprint: renameReview.review.planFingerprint, owner: ownerOf() }), 'SESI_BUKAN_UNTUK_PINTU_INI'],
        [ctx.ws.renameExecutor.applyIdentityTransaction({ transactionId: 'rn_palsu' }), 'TRANSAKSI_TIDAK_DIKENAL']
    ];
    attempts.forEach(([result, code]) => {
        assert.equal(result.ok, false);
        assert.deepEqual(codes(result), [code], JSON.stringify(result.issues));
    });
    assert.deepEqual(treeChanges(before, treeInventory(ctx.ws.akar)), []);
    assert.deepEqual(ctx.artifacts(), []);

    const cancelled = ops.cancelReview({ handle: reviewed.handle, owner: ownerOf() });
    assert.equal(cancelled.released, true);
    assert.deepEqual(codes(approve(ctx, reviewed)), ['SESI_TIDAK_DIKENAL']);

    const aging = review(ctx).review;
    nowMs += 5000;
    const expired = approve(ctx, aging);
    assert.deepEqual(codes(expired), ['SESI_KEDALUWARSA']);
    assert.deepEqual(codes(approve(ctx, aging)), ['SESI_TIDAK_DIKENAL'], 'Sesi kedaluwarsa dilepas.');
    assert.deepEqual(treeChanges(before, treeInventory(ctx.ws.akar)), []);
    assert.deepEqual(ctx.artifacts(), []);

    const fresh = review(ctx).review;
    const applied = approve(ctx, fresh);
    assert.equal(applied.ok, true, JSON.stringify(applied.issues));
    assert.equal(ctx.readJson(chapterFile('chapter-meta.json')).chapterId, fresh.chapterId);
});

// ============================================================================
// 5. Owner alias yang dialihkan
// ============================================================================

test('owner alias yang berpindah atau keluar akar sesudah review membatalkan apply', async (t) => {
    for (const where of ['kembar di dalam akar', 'luar akar']) {
        await t.test(where, (st) => {
            const ctx = setup(st);
            seedNovel(ctx);
            const opened = review(ctx);
            assert.equal(opened.ok, true, JSON.stringify(opened.issues));

            // Ejaan yang sama kini menunjuk folder lain yang byte-nya identik, jadi
            // gerbang revisi sendirian tidak akan curiga.
            const stash = ctx.chapterDir('Bab 1 asli');
            fs.renameSync(ctx.chapterDir(), stash);
            const twin = where === 'luar akar'
                ? path.join(ctx.ws.workDir, 'di-luar', 'Bab 1')
                : ctx.chapterDir('Bab Kembar');
            fs.mkdirSync(path.dirname(twin), { recursive: true });
            fs.cpSync(stash, twin, { recursive: true });
            makeJunction(twin, ctx.chapterDir());
            const novelBefore = treeInventory(ctx.ws.akar);
            const twinBefore = treeInventory(twin);

            const applied = approve(ctx, opened.review);
            assert.equal(applied.ok, false);
            assert.deepEqual(codes(applied), [where === 'luar akar' ? 'CHAPTER_DI_LUAR_ROOT' : 'OWNER_CHAPTER_BERPINDAH'],
                JSON.stringify(applied.issues));
            assert.deepEqual(treeChanges(novelBefore, treeInventory(ctx.ws.akar)), []);
            assert.deepEqual(treeChanges(twinBefore, treeInventory(twin)), []);
            assert.deepEqual(ctx.artifacts(), []);
        });
    }
});

// ============================================================================
// 6. Chapter sibuk dan tertunda
// ============================================================================

test('chapter sibuk atau menunggu pemulihan menolak review dan apply tanpa menulis', (t) => {
    const ctx = setup(t);
    seedNovel(ctx);
    const before = treeInventory(ctx.ws.akar);
    const key = ctx.ws.koordinator.chapterKey(ctx.chapterDir());

    let lock = ctx.ws.koordinator.acquire(key);
    assert.deepEqual(codes(review(ctx)), ['CHAPTER_SEDANG_DIPAKAI']);
    lock.release();

    const opened = review(ctx);
    assert.equal(opened.ok, true, JSON.stringify(opened.issues));
    lock = ctx.ws.koordinator.acquire(key);
    const busy = approve(ctx, opened.review);
    lock.release();
    assert.equal(busy.state, 'ditolak');
    assert.deepEqual(codes(busy), ['CHAPTER_SEDANG_DIPAKAI']);

    ctx.ws.koordinator.registerPendingSource('uji-c7', () => ({
        ok: true, transactions: [{ chapterKey: key, transactionId: 'tx-uji-c7' }]
    }));
    assert.ok(codes(review(ctx)).includes('CHAPTER_MENUNGGU_RECOVERY'));
    const pending = approve(ctx, opened.review);
    assert.equal(pending.state, 'ditolak');
    assert.ok(codes(pending).includes('CHAPTER_MENUNGGU_RECOVERY'), JSON.stringify(pending.issues));

    assert.deepEqual(treeChanges(before, treeInventory(ctx.ws.akar)), []);
    assert.deepEqual(ctx.artifacts(), []);
    const again = ctx.ws.koordinator.acquire(key);
    assert.notEqual(again, null, 'Setiap penolakan melepas lock chapter.');
    again.release();
});

// ============================================================================
// 7. Kehilangan proses dan kegagalan sebelum receipt
// ============================================================================

test('proses yang mati sesudah target pertama: instance baru menemukan transaksi identitas, menahan writer, lalu memulihkan', async (t) => {
    const ctx = setup(t);
    seedNovel(ctx);
    const original = chapterBytes(ctx);

    const child = spawnSync(process.execPath, [
        KILL_CHILD, ctx.ws.akar, ctx.ws.akarArtefak, ctx.chapterDir(), NOVEL, CHAPTER
    ], { encoding: 'utf8' });
    assert.notEqual(child.status, 0, 'Anak harus berhenti, bukan menyelesaikan apply: ' + (child.stderr || ''));
    assert.notEqual(child.status, 2, 'Peninjauan di anak gagal: ' + (child.stderr || ''));
    assert.notEqual(child.status, 4, 'Anak tidak sampai mati: ' + (child.stderr || ''));

    // Keadaan parsialnya ada di disk, bukan di memori proses yang sudah hilang.
    assert.notDeepEqual(ctx.read(chapterFile('script.json')), original.script);
    assert.deepEqual(ctx.read(chapterFile('script.en.json')), original.en);
    assert.equal(ctx.exists(chapterFile('chapter-meta.json')), false);

    const next = buatWorkspaceNovel({ akarPakai: { akar: ctx.ws.akar, akarArtefak: ctx.ws.akarArtefak } });
    const discovery = next.renameExecutor.findPendingTransactions();
    assert.equal(discovery.ok, true, JSON.stringify(discovery.issues));
    assert.deepEqual(discovery.transactions.map(tx => [tx.transactionId, tx.kind, tx.state]),
        [['rn_identitas_anak', 'identity', 'sebagian-menerapkan']]);

    // Writer lain ditahan lewat koordinator yang sama, chapter tetangga tidak.
    const save = await next.simpan(NOVEL, CHAPTER, legacySource());
    assert.equal(save.success, false);
    assert.deepEqual(codes(save), ['CHAPTER_MENUNGGU_RECOVERY']);
    const preview = await next.handlers['identity-setup:preview'](next.eventEditor, { storyTitle: NOVEL, chapterName: CHAPTER });
    assert.deepEqual(codes(preview), ['CHAPTER_MENUNGGU_RECOVERY']);
    assert.ok(codes(next.renameOperations.beginIdentityReview({ storyTitle: NOVEL, chapter: CHAPTER, owner: ownerOf() }))
        .includes('CHAPTER_MENUNGGU_RECOVERY'));
    const neighbour = next.renameOperations.beginIdentityReview({ storyTitle: NOVEL, chapter: 'Bab 2', owner: ownerOf('Bab 2') });
    assert.equal(neighbour.ok, true, JSON.stringify(neighbour.issues));
    next.renameOperations.cancelReview({ handle: neighbour.review.handle, owner: ownerOf('Bab 2') });
    const inspected = next.renameOperations.inspectChapter({ storyTitle: NOVEL, chapter: CHAPTER, owner: ownerOf() });
    assert.deepEqual(inspected.pending.map(item => [item.kind, item.ownedByThisChapter]), [['identity', true]]);

    const recovered = next.renameOperations.recoverPendingTransaction({
        storyTitle: NOVEL, chapter: CHAPTER, owner: ownerOf(), transactionId: 'rn_identitas_anak'
    });
    assert.equal(recovered.ok, true, JSON.stringify(recovered.issues));
    assert.equal(recovered.state, 'sudah-dipulihkan');
    assert.deepEqual(chapterBytes(ctx), original);
    assert.equal(ctx.exists(chapterFile('chapter-meta.json')), false);

    const repeated = next.renameExecutor.recoverTransaction('rn_identitas_anak');
    assert.equal(repeated.ok, true);
    assert.equal(repeated.state, 'sudah-dipulihkan');
    assert.deepEqual(repeated.restored, [], 'Transaksi terminal tidak dipulihkan ulang.');
    assert.deepEqual(next.renameExecutor.findPendingTransactions().transactions, []);

    const reopened = next.renameOperations.beginIdentityReview({ storyTitle: NOVEL, chapter: CHAPTER, owner: ownerOf() });
    assert.equal(reopened.ok, true, JSON.stringify(reopened.issues));
    const applied = next.renameOperations.approveIdentitySetup({
        handle: reopened.review.handle, planFingerprint: reopened.review.planFingerprint, owner: ownerOf()
    });
    assert.equal(applied.state, 'committed', JSON.stringify(applied.issues));
});

test('receipt gagal sesudah seluruh target selesai: jurnal rusak dan suntingan asing menahan, lalu berkas baru dihapus hanya bila terbukti kandidat', async (t) => {
    const ctx = setup(t, { fsImpl: fsYangGagal('renameSync', ([, to]) => path.basename(to) === 'receipt.json') });
    seedNovel(ctx);
    const original = chapterBytes(ctx);
    const opened = review(ctx);
    assert.equal(opened.ok, true, JSON.stringify(opened.issues));

    const applied = approve(ctx, opened.review);
    assert.equal(applied.ok, false);
    assert.equal(applied.state, 'perlu-recovery');
    assert.ok(codes(applied).includes('COMMIT_TIDAK_TERCATAT'), JSON.stringify(applied.issues));
    opened.review.documents.forEach((doc) => {
        assert.equal(sha(ctx.read(chapterFile(doc.file))), doc.candidateByteRevision, doc.file + ' sudah kandidat.');
    });
    assert.equal(approve(ctx, opened.review).repeated, true, 'Sesi yang sudah menyentuh disk tidak menulis lagi.');
    const released = ctx.ws.renameOperations.cancelReview({ handle: opened.review.handle, owner: ownerOf() });
    assert.equal(released.released, true);
    assert.equal(ctx.artifacts().length, 1, 'Melepas sesi di memori tidak menghapus artefak recovery.');
    const [transactionId] = ctx.artifacts();
    const artifactDir = path.join(ctx.ws.akarArtefak, transactionId);
    assert.deepEqual(fs.readdirSync(artifactDir).sort(),
        ['backup.script.en.json', 'backup.script.ja.json', 'backup.script.json', 'journal.json'],
        'Tidak ada backup karangan untuk chapter-meta.json yang belum pernah ada.');

    const next = buatWorkspaceNovel({ akarPakai: { akar: ctx.ws.akar, akarArtefak: ctx.ws.akarArtefak } });
    const [pending] = next.renameExecutor.findPendingTransactions().transactions;
    assert.deepEqual([pending.transactionId, pending.kind, pending.state],
        [transactionId, 'identity', 'seluruhnya-menerapkan']);

    // Jurnal yang mengaku script.json belum pernah ada: pemiliknya tidak dapat
    // dibuktikan, jadi SEMUA chapter ditahan dan tidak ada yang dihapus.
    const journalPath = path.join(artifactDir, 'journal.json');
    const journalBytes = fs.readFileSync(journalPath);
    const tampered = JSON.parse(journalBytes.toString('utf8'));
    tampered.documents[0].sourceByteRevision = null;
    tampered.documents[0].backup = null;
    fs.writeFileSync(journalPath, JSON.stringify(tampered, null, 2));
    const blind = next.renameExecutor.recoverTransaction(transactionId);
    assert.equal(blind.ok, false);
    assert.ok(codes(blind).includes('JURNAL_RUSAK'), JSON.stringify(blind.issues));
    const neighbourSave = await next.simpan(NOVEL, 'Bab 2', legacySource());
    assert.equal(neighbourSave.success, false, 'Owner yang tak diketahui menahan chapter mana pun.');
    assert.ok(codes(neighbourSave).includes('ARTEFAK_TIDAK_DAPAT_DIPERIKSA'), JSON.stringify(neighbourSave.issues));
    opened.review.documents.forEach((doc) => {
        assert.equal(sha(ctx.read(chapterFile(doc.file))), doc.candidateByteRevision);
    });
    fs.writeFileSync(journalPath, journalBytes);

    // Suntingan asing pada chapter-meta.json baru: bukan lagi milik transaksi ini.
    const metaPath = path.join(ctx.chapterDir(), 'chapter-meta.json');
    const candidateMeta = fs.readFileSync(metaPath);
    const foreign = '{ "identityFormatVersion": 1, "chapterId": "c_tangan0001" }';
    fs.writeFileSync(metaPath, foreign);
    const held = next.renameOperations.recoverPendingTransaction({
        storyTitle: NOVEL, chapter: CHAPTER, owner: ownerOf(), transactionId
    });
    assert.equal(held.ok, false);
    assert.ok(codes(held).includes('TARGET_BUKAN_VERSI_YANG_DIKENAL'), JSON.stringify(held.issues));
    assert.equal(fs.readFileSync(metaPath, 'utf8'), foreign, 'Berkas yang disunting tangan tidak dihapus.');
    assert.equal(sha(ctx.read(chapterFile('script.json'))), opened.review.documents[0].candidateByteRevision,
        'Tidak ada yang dikembalikan sebagian.');

    // Isinya dikembalikan ke kandidat: sekarang terbukti milik transaksi ini.
    fs.writeFileSync(metaPath, candidateMeta);
    const recovered = next.renameOperations.recoverPendingTransaction({
        storyTitle: NOVEL, chapter: CHAPTER, owner: ownerOf(), transactionId
    });
    assert.equal(recovered.ok, true, JSON.stringify(recovered.issues));
    assert.equal(recovered.state, 'sudah-dipulihkan');
    assert.ok(recovered.restored.some(item => item.removed === true));
    assert.deepEqual(chapterBytes(ctx), original);
    assert.equal(fs.existsSync(metaPath), false);
    assert.equal(fs.existsSync(path.join(artifactDir, 'recovery.json')), true);
    assert.deepEqual(next.renameExecutor.recoverTransaction(transactionId).restored, []);
    assert.deepEqual(next.renameExecutor.findPendingTransactions().transactions, []);
});

test('kegagalan menulis chapter-meta.json dipulihkan langsung di dalam apply', (t) => {
    const ctx = setup(t, { fsImpl: fsYangGagal('renameSync', ([, to]) => path.basename(to) === 'chapter-meta.json') });
    seedNovel(ctx);
    const original = chapterBytes(ctx);
    const opened = review(ctx);
    assert.equal(opened.ok, true, JSON.stringify(opened.issues));

    const applied = approve(ctx, opened.review);
    assert.equal(applied.ok, false);
    assert.equal(applied.state, 'dipulihkan', JSON.stringify(applied.issues));
    assert.ok(codes(applied).includes('PENERAPAN_GAGAL'));
    assert.deepEqual(chapterBytes(ctx), original);
    assert.equal(ctx.exists(chapterFile('chapter-meta.json')), false);
    assert.deepEqual(ctx.ws.renameExecutor.findPendingTransactions().transactions, []);
    assert.equal(ctx.ws.renameExecutor.inspectTransaction(ctx.artifacts()[0]).state, 'sudah-dipulihkan');
});
