// VN-05 C8: penerapan ID chapter lewat tombol panel overlay, sampai byte di disk.
// DOM dari vnManager.html asli (jsdom) dengan state.js, utils.js, tabel legacy,
// panel overlay, dan pengikat dokumen rename produk; IPC diteruskan ke handler
// produk di direktori sementara milik test (helpers/identity-apply-dom.js).
//
// Yang dibuktikan: rencana transaksi menggantikan pratinjau sebelum persetujuan
// ditawarkan, persetujuan eksplisit terikat handle dan sidik jari rencana itu,
// draft naskah/legacy menahan persiapan dan penerapan tanpa disentuh, perubahan
// draft atau dokumen selama jawaban tertunda menggugurkan izinnya, hold produk
// dikenali handler simpan/navigasi selama apply, draft yang muncul lewat jalur lain
// tidak ditimpa pemuatan ulang, kegagalan pemuatan ulang tidak menyamarkan commit,
// ID bertahan saat disimpan lagi, dan hasil ditolak/no-op/dipulihkan/perlu-recovery
// tampil berbeda dengan pemulihan yang tetap bisa dicapai.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { buatWorkspaceNovel } = require('./helpers/novel-crud-sandbox');
const { fsYangGagal } = require('./helpers/rename-fixture');
const { createIdentityEditor } = require('./helpers/identity-apply-dom');

const NOVEL = 'Novel Editor Identitas';
const CHAPTER = 'Bab 1';
const NEIGHBOUR = 'Bab 2';
const PROJECT_ID = 'aa217256-8da4-4da7-a6fd-34b525ff1653';
const HOSTILE = '<img src=x onerror="window.__applyXss = 1">Halo.';

function legacySource() {
    return [
        { type: 'phase', name: 'Pembuka' },
        { type: 'dialogue', speaker: 'Rin', text: HOSTILE },
        { type: 'dialogue', speaker: 'Rin', text: 'Apa kabar?', entryId: 'e_lama01' },
        { type: 'label', name: 'akhir' }
    ];
}

function legacyEnglish(source) {
    return source.map((entry) => {
        const copy = JSON.parse(JSON.stringify(entry));
        if (typeof copy.text === 'string') copy.text = '[LEGACY] ' + copy.text;
        return copy;
    });
}

function sha(bytes) {
    return crypto.createHash('sha256').update(bytes).digest('hex');
}

function treeInventory(root) {
    const out = {};
    const walk = (dir) => {
        for (const name of fs.readdirSync(dir)) {
            const full = path.join(dir, name);
            const key = path.relative(root, full).split(path.sep).join('/');
            if (fs.lstatSync(full).isDirectory()) { out[key + '/'] = 'folder'; walk(full); }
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

function chapterFile(file, chapter) {
    return NOVEL + '/' + (chapter || CHAPTER) + '/' + file;
}

function readJson(ws, relative) {
    return JSON.parse(fs.readFileSync(path.join(ws.akar, relative), 'utf8'));
}

function setup(t, options) {
    const ws = buatWorkspaceNovel(options);
    t.after(() => ws.bersihkan());
    const novelDir = path.join(ws.akar, NOVEL);
    fs.mkdirSync(novelDir, { recursive: true });
    fs.writeFileSync(path.join(novelDir, 'novel-meta.json'), JSON.stringify({ title: NOVEL, id: PROJECT_ID }), 'utf8');
    [CHAPTER, NEIGHBOUR].forEach((chapter) => {
        ws.siapkanChapter(NOVEL, chapter, legacySource());
        ws.siapkanTerjemahan(NOVEL, chapter, 'en', legacyEnglish(legacySource()));
    });
    fs.mkdirSync(path.join(novelDir, 'saves'), { recursive: true });
    fs.writeFileSync(path.join(novelDir, 'saves', 'seen.json'), JSON.stringify({ [CHAPTER]: [0, 1] }), 'utf8');
    const editor = createIdentityEditor({ workspace: ws, novel: NOVEL });
    t.after(() => editor.close());
    return { ws, editor };
}

async function reviewReady(editor) {
    await editor.openChapter(CHAPTER);
    await editor.openLanguage('en');
    const preview = await editor.preview();
    assert.equal(preview.status, 'siap', JSON.stringify(preview));
    const prepared = await editor.prepare();
    assert.ok(prepared.review, JSON.stringify(prepared));
    return prepared;
}

function transactionHold(editor) {
    return editor.win.VN.Documents.transactionHold();
}

// Objek dari realm jsdom punya prototipe lain; yang dibandingkan isinya.
function plain(value) {
    return JSON.parse(JSON.stringify(value));
}

// ============================================================================
// 1. Alur penuh
// ============================================================================

test('tombol produk: rencana transaksi menggantikan pratinjau, persetujuan eksplisit, commit, muat ulang, dan ID bertahan saat disimpan', async (t) => {
    const { ws, editor } = setup(t);
    const before = treeInventory(ws.akar);
    await editor.openChapter(CHAPTER);
    await editor.openLanguage('en');
    assert.match(editor.stateText(), /diterapkan dengan persetujuan terpisah/);
    assert.equal(editor.el('trans-overlay-export').disabled, true);

    const preview = await editor.preview();
    const previewText = editor.stateText();
    assert.match(previewText, /ID calon di bawah belum resmi/);
    const previewChapterId = /Identitas chapter: calon (c_[0-9a-f]+)/.exec(previewText)[1];
    assert.equal(editor.el('trans-setup-apply'), null, 'Pratinjau tidak menawarkan Terapkan.');
    assert.equal(editor.el('trans-setup-begin').disabled, false);

    const prepared = await editor.prepare();
    const reviewText = editor.stateText();
    assert.match(reviewText, /Rencana penerapan ID untuk chapter "Bab 1"/);
    assert.doesNotMatch(reviewText, /Pratinjau penyiapan ID untuk chapter/, 'Proyeksi pratinjau sudah diganti.');
    assert.equal(reviewText.includes(previewChapterId), false, 'ID calon pratinjau tidak ditawarkan untuk disetujui.');
    assert.ok(reviewText.includes(prepared.review.chapterId));
    assert.deepEqual(prepared.review.files, ['script.json', 'script.en.json', 'chapter-meta.json']);
    assert.ok(reviewText.includes(HOSTILE), 'Ringkasan entri tampil sebagai teks.');
    assert.equal(editor.el('trans-overlay-state').querySelector('img'), null);
    assert.equal(editor.win.__applyXss, undefined);
    const beginPayload = editor.lastPayload('identity-setup:begin-review');
    assert.deepEqual(plain(beginPayload), { storyTitle: NOVEL, chapterName: CHAPTER },
        'previewId tidak dikirim sebagai izin.');
    assert.ok(editor.channels().indexOf('identity-setup:discard') > editor.channels().indexOf('identity-setup:preview'));
    assert.deepEqual(treeChanges(before, treeInventory(ws.akar)), [], 'Peninjauan tidak menulis apa pun.');

    // Persetujuan eksplisit: tanpa centang, tombolnya mati.
    assert.equal(editor.el('trans-setup-apply').disabled, true);
    editor.approve();
    assert.equal(editor.state().setup.review.approved, true);
    editor.click('trans-setup-apply');
    const notice = await editor.waitNotice(n => n.kind === 'berhasil' && n.reload === 'berhasil', 'commit lalu muat ulang');
    assert.equal(notice.chapter, CHAPTER);

    const applyPayload = editor.lastPayload('identity-setup:apply-reviewed');
    assert.notEqual(applyPayload.handle, preview.previewId);
    assert.equal(applyPayload.approval.direction, 'identity');
    assert.equal(applyPayload.approval.planFingerprint, applyPayload.planFingerprint);
    assert.equal(editor.channels().filter(c => c === 'identity-setup:begin-review').length, 1,
        'Terapkan tidak menyusun rencana ulang.');

    assert.deepEqual(treeChanges(before, treeInventory(ws.akar)),
        [chapterFile('chapter-meta.json'), chapterFile('script.en.json'), chapterFile('script.json')]);
    const written = readJson(ws, chapterFile('script.json'));
    assert.equal(readJson(ws, chapterFile('chapter-meta.json')).chapterId, prepared.review.chapterId);

    // Dimuat ulang lewat loader, overlay dibuka lagi, hold dilepas.
    assert.deepEqual(editor.script.loads, [CHAPTER, CHAPTER]);
    assert.deepEqual(editor.script.data.map(entry => entry.entryId), written.map(entry => entry.entryId));
    assert.equal(editor.win.VN.Workspace.current, 'translation');
    assert.equal(editor.state().doc.lang, 'en');
    assert.equal(editor.state().overlayState, 'absent');
    assert.equal(editor.el('trans-overlay-export').disabled, false, 'Ekspor overlay sekarang tersedia.');
    assert.equal(transactionHold(editor), null);
    assert.equal(editor.state().transactionBusy, null);
    // Pengikat dokumen rename memeriksa riwayatnya secara async sesudah pemuatan ulang.
    await editor.idle();
    assert.equal(!!editor.el('editor-main-screen').inert, false);
    assert.match(editor.stateText(), /Penerapan ID tidak punya Undo/);
    assert.match(editor.stateText(), /sudah dimuat ulang dari disk/);

    // Simpan berikutnya dari dokumen yang dimuat ulang mempertahankan ID. Tabel legacy
    // dulu: begitu naskah disimpan, revisi sumber yang dipegang tabel memang basi.
    await editor.waitFor(() => editor.win._translationDocOwner(), 'tabel legacy dimuat ulang');
    editor.typeLegacy('Terjemahan baru');
    editor.click('trans-save-btn');
    await editor.waitFor(() => !editor.win._translationIsDirty(), 'tabel legacy tersimpan');
    assert.deepEqual(readJson(ws, chapterFile('script.en.json')).map(entry => entry.entryId),
        written.map(entry => entry.entryId), 'Tabel legacy yang dimuat ulang menyimpan ID dasar.');
    const saved = await editor.saveScript(data => { data[2].text = 'Apa kabar, lagi?'; });
    assert.equal(saved.success, true, JSON.stringify(saved));
    assert.deepEqual(readJson(ws, chapterFile('script.json')).map(entry => entry.entryId),
        written.map(entry => entry.entryId));
});

// ============================================================================
// 2. Draft menahan, perubahan selama menunggu menggugurkan izin
// ============================================================================

test('draft naskah dan draft legacy menahan persiapan dan penerapan tanpa disentuh', async (t) => {
    const { ws, editor } = setup(t);
    const before = treeInventory(ws.akar);
    await editor.openChapter(CHAPTER);
    await editor.openLanguage('en');
    await editor.preview();

    editor.setScriptDirty(true);
    editor.click('trans-setup-preview');
    await editor.waitFor(() => editor.state().setup && editor.state().setup.previewId, 'pratinjau dibaca ulang');
    assert.equal(editor.el('trans-setup-begin').disabled, true);
    assert.match(editor.stateText(), /Persiapan penerapan ID ditahan karena ada draft naskah yang belum disimpan/);
    // Handler produknya sendiri ikut menolak, bukan cuma tombol yang mati.
    editor.el('trans-setup-begin').disabled = false;
    editor.el('trans-setup-begin').click();
    await editor.idle();
    assert.equal(editor.channels().includes('identity-setup:begin-review'), false);
    assert.match(editor.statusText(), /ditahan karena ada draft naskah/);

    editor.setScriptDirty(false);
    const input = editor.typeLegacy('Draft legacy belum disimpan');
    editor.click('trans-setup-preview');
    await editor.waitFor(() => editor.state().setup && editor.state().setup.previewId, 'pratinjau dibaca ulang lagi');
    assert.equal(editor.el('trans-setup-begin').disabled, true);
    assert.match(editor.stateText(), /draft tabel terjemahan legacy yang belum disimpan/);

    assert.equal(input.value, 'Draft legacy belum disimpan');
    assert.equal(editor.win._translationIsDirty(), true);
    assert.deepEqual(treeChanges(before, treeInventory(ws.akar)), []);
});

test('draft yang berubah selama jawaban rencana atau persetujuan tertunda menggugurkan izinnya', async (t) => {
    const { ws, editor } = setup(t);
    const before = treeInventory(ws.akar);
    await editor.openChapter(CHAPTER);
    await editor.openLanguage('en');
    await editor.preview();

    // Jawaban rencana tertahan, kreator mengetik di tabel legacy, lalu jawabannya tiba.
    editor.holdNextResponse('identity-setup:begin-review');
    editor.click('trans-setup-begin');
    await editor.waitFor(() => editor.responseHeld('identity-setup:begin-review'), 'jawaban rencana tertahan');
    editor.typeLegacy('Draft saat menunggu');
    editor.releaseResponse('identity-setup:begin-review');
    await editor.idle();
    assert.equal(editor.state().setup.review, null);
    assert.equal(editor.state().setup.failureStage, 'penerapan');
    assert.match(editor.stateText(), /Draft berubah selagi rencana penerapan menunggu persetujuan/);
    assert.ok(editor.channels().includes('identity-setup:cancel-review'), 'Izin di main ikut dilepas.');
    assert.equal(ws.renameOperations.activeReviewCount(), 0);

    // Kreator menghapus ketikannya lagi, jadi tabel kembali sama dengan baseline-nya.
    editor.el('trans-tbody').querySelector('textarea, input').value = '';
    assert.equal(editor.win._translationIsDirty(), false);
    await editor.openLanguage('en');

    // Rencana tampil, lalu draft naskah berubah lewat jalan yang tidak memancarkan input.
    await editor.preview();
    await editor.prepare();
    editor.approve();
    editor.setScriptDirty(true);
    editor.el('trans-setup-apply').disabled = false;
    editor.el('trans-setup-apply').click();
    await editor.idle();
    assert.equal(editor.channels().includes('identity-setup:apply-reviewed'), false, 'Terapkan tidak dikirim.');
    assert.equal(editor.state().setup.review, null);
    assert.match(editor.stateText(), /Penerapan ID ditahan karena ada draft naskah yang belum disimpan/);
    assert.equal(ws.renameOperations.activeReviewCount(), 0);
    assert.deepEqual(treeChanges(before, treeInventory(ws.akar)), []);
});

// ============================================================================
// 3. Dokumen berganti, hold produk selama apply
// ============================================================================

test('dokumen yang berganti selagi rencana tertunda tidak menyetujui dokumen lain', async (t) => {
    const { ws, editor } = setup(t);
    const before = treeInventory(ws.akar);
    await editor.openChapter(CHAPTER);
    await editor.openLanguage('en');
    await editor.preview();

    editor.holdNextResponse('identity-setup:begin-review');
    editor.click('trans-setup-begin');
    await editor.waitFor(() => editor.responseHeld('identity-setup:begin-review'), 'jawaban rencana tertahan');
    await editor.win.loadChapterScript(NEIGHBOUR);
    editor.releaseResponse('identity-setup:begin-review');
    await editor.idle();
    assert.equal(editor.state().doc, null);
    assert.equal(editor.state().setup, null);
    assert.equal(ws.renameOperations.activeReviewCount(), 0, 'Rencana untuk dokumen lama tidak tersisa di main.');

    // Chapter yang sama dibuka ulang: rencana lama gugur bersama dokumennya.
    await editor.openChapter(CHAPTER);
    await editor.openLanguage('en');
    await editor.preview();
    await editor.prepare();
    await editor.openLanguage('en');
    assert.equal(editor.state().setup, null);
    assert.equal(editor.el('trans-setup-apply'), null);
    assert.equal(ws.renameOperations.activeReviewCount(), 0);
    assert.deepEqual(treeChanges(before, treeInventory(ws.akar)), []);
});

test('selama apply berjalan, simpan, dialog draft, pindah view, overlay, dan shortcut mengenali hold produk', async (t) => {
    const { ws, editor } = setup(t);
    await reviewReady(editor);
    editor.approve();
    editor.holdNextResponse('identity-setup:apply-reviewed');
    editor.click('trans-setup-apply');
    await editor.waitFor(() => editor.responseHeld('identity-setup:apply-reviewed'), 'apply tertahan');

    const VN = editor.win.VN;
    assert.match(transactionHold(editor), /Penerapan ID chapter "Bab 1" sedang berjalan/);
    assert.equal(editor.state().transactionBusy, 'apply');
    assert.equal(editor.el('editor-main-screen').inert, true);
    assert.deepEqual(plain(await VN.Documents.saveAll()), { success: false, held: true, results: [] });
    assert.equal(await VN.Utils.resolveDirtyDecision({ dirty: false }), false, 'Pindah dokumen bersih pun ditahan.');
    editor.win.switchWorkspaceView('script');
    assert.equal(VN.Workspace.current, 'translation', 'Perpindahan view ditolak.');
    const savesBefore = editor.channels().filter(c => c === 'i18n:save-translation').length;
    assert.equal(await editor.win.saveTranslationChanges(), false);
    assert.equal(editor.channels().filter(c => c === 'i18n:save-translation').length, savesBefore);
    assert.equal(editor.el('trans-overlay-open').disabled, true);
    assert.equal(editor.el('trans-overlay-export').disabled, true);
    const key = new editor.win.KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true });
    editor.win.document.dispatchEvent(key);
    assert.equal(key.defaultPrevented, true, 'Ctrl+S ditelan selama transaksi.');
    // Pengikatan dokumen rename di tengah transaksi tidak melepas layar editor.
    await editor.win._renameEditorDocumentLoaded({ storyTitle: NOVEL, chapterName: CHAPTER });
    assert.equal(editor.el('editor-main-screen').inert, true);

    editor.releaseResponse('identity-setup:apply-reviewed');
    await editor.waitNotice(n => n.kind === 'berhasil' && n.reload === 'berhasil', 'commit lalu muat ulang');
    assert.equal(transactionHold(editor), null);
    await editor.idle();
    assert.equal(!!editor.el('editor-main-screen').inert, false);
    assert.ok(fs.existsSync(path.join(ws.akar, chapterFile('chapter-meta.json'))));
});

// ============================================================================
// 4. Sesudah commit: konflik dan kegagalan muat ulang
// ============================================================================

test('draft yang muncul lewat jalur lain selama apply tidak ditimpa: commit berhasil dengan konflik muat ulang', async (t) => {
    const { ws, editor } = setup(t);
    const prepared = await reviewReady(editor);
    const staleRevision = editor.win._scriptDiskRevision;
    editor.approve();
    editor.holdNextResponse('identity-setup:apply-reviewed');
    editor.click('trans-setup-apply');
    await editor.waitFor(() => editor.responseHeld('identity-setup:apply-reviewed'), 'apply tertahan');
    editor.setScriptDirty(true);
    editor.releaseResponse('identity-setup:apply-reviewed');
    const notice = await editor.waitNotice(n => n.kind === 'berhasil' && n.reload === 'konflik', 'konflik muat ulang');
    assert.equal(notice.kind, 'berhasil', 'Commit tetap dilaporkan berhasil.');
    assert.deepEqual(editor.script.loads, [CHAPTER], 'Loader tidak dipanggil di atas draft.');
    assert.equal(editor.win._scriptIsDirty(), true);
    assert.match(editor.stateText(), /Editor TIDAK dimuat ulang karena ada draft naskah yang belum disimpan/);
    assert.equal(readJson(ws, chapterFile('chapter-meta.json')).chapterId, prepared.review.chapterId);
    assert.equal(transactionHold(editor), null);

    // Draft basi pra-ID ditolak gerbang revisi; ID di disk utuh.
    assert.equal(editor.win._scriptDiskRevision, staleRevision);
    const stale = await editor.saveScript();
    assert.equal(stale.success, false, JSON.stringify(stale));
    assert.ok(readJson(ws, chapterFile('script.json')).every(entry => typeof entry.entryId === 'string'));

    // Kreator membuang draftnya lewat alur editor, lalu memuat ulang.
    assert.equal(editor.el('trans-setup-reload').disabled, false);
    editor.setScriptDirty(false);
    editor.click('trans-setup-reload');
    await editor.waitNotice(n => n.reload === 'berhasil', 'muat ulang sesudah draft dibuang');
    assert.deepEqual(editor.script.loads, [CHAPTER, CHAPTER]);
    assert.notEqual(editor.win._scriptDiskRevision, staleRevision);
});

test('kegagalan muat ulang tidak menyamarkan commit, dan Muat ulang dokumen tidak menerapkan ulang', async (t) => {
    const { ws, editor } = setup(t);
    const prepared = await reviewReady(editor);
    editor.failNextLoad();
    editor.approve();
    editor.click('trans-setup-apply');
    const notice = await editor.waitNotice(n => n.reload === 'gagal', 'muat ulang gagal');
    assert.equal(notice.kind, 'berhasil');
    assert.match(editor.stateText(), /ID chapter "Bab 1" diterapkan/);
    assert.match(editor.stateText(), /editor gagal memuat ulang: naskah tidak termuat ulang/);
    assert.equal(editor.win._scriptLoadedChapter, null, 'Naskah basi tidak tersisa untuk disimpan.');
    assert.equal(readJson(ws, chapterFile('chapter-meta.json')).chapterId, prepared.review.chapterId);
    assert.equal(transactionHold(editor), null);

    editor.click('trans-setup-reload');
    await editor.waitNotice(n => n.reload === 'berhasil', 'muat ulang berhasil');
    assert.equal(editor.channels().filter(c => c === 'identity-setup:apply-reviewed').length, 1);
    assert.equal(editor.win._scriptLoadedChapter, CHAPTER);
    assert.equal(editor.state().doc.lang, 'en');
});

// ============================================================================
// 5. Ditolak, no-op, dipulihkan, perlu-recovery
// ============================================================================

test('ditolak dan no-op tampil berbeda dari berhasil', async (t) => {
    const { ws, editor } = setup(t);
    await reviewReady(editor);
    ws.siapkanTerjemahan(NOVEL, CHAPTER, 'en', legacyEnglish(legacySource()).map((entry, index) =>
        index === 1 ? Object.assign({}, entry, { text: 'Disunting di luar editor.' }) : entry));
    const shifted = treeInventory(ws.akar);
    editor.approve();
    editor.click('trans-setup-apply');
    const refused = await editor.waitNotice(n => n.kind === 'ditolak', 'penolakan');
    assert.equal(refused.reload, null);
    assert.match(editor.stateText(), /Penerapan ID ditolak\. Tidak ada berkas yang berubah\./);
    assert.match(editor.stateText(), /BAHAN_BERUBAH/);
    assert.match(editor.stateText(), /Rencana ini sudah dilepas/);
    assert.deepEqual(treeChanges(shifted, treeInventory(ws.akar)), []);
    assert.deepEqual(editor.script.loads, [CHAPTER], 'Penolakan tidak memuat ulang apa pun.');
    assert.equal(ws.renameOperations.activeReviewCount(), 0);

    // ID diterapkan di luar panel ini sesudah pratinjau: Siapkan penerapan menjadi no-op.
    await editor.preview();
    const owner = { novel: NOVEL, chapter: CHAPTER };
    const outside = ws.renameOperations.beginIdentityReview({ storyTitle: NOVEL, chapter: CHAPTER, owner });
    assert.equal(ws.renameOperations.approveIdentitySetup({ handle: outside.review.handle,
        planFingerprint: outside.review.planFingerprint, owner }).state, 'committed');
    editor.click('trans-setup-begin');
    const noop = await editor.waitNotice(n => n.kind === 'noop', 'no-op');
    assert.equal(noop.reload, null);
    assert.match(editor.stateText(), /Tidak ada yang diterapkan: seluruh identitas chapter ini sudah ada/);
    assert.equal(editor.el('trans-setup-apply'), null);
});

test('dipulihkan di tempat dilaporkan tanpa recovery dan tanpa perubahan berkas', async (t) => {
    const { ws, editor } = setup(t, {
        fsImpl: fsYangGagal('renameSync', ([, to]) => path.basename(to) === 'chapter-meta.json')
    });
    const before = treeInventory(ws.akar);
    await reviewReady(editor);
    editor.approve();
    editor.click('trans-setup-apply');
    await editor.waitNotice(n => n.kind === 'dipulihkan', 'dipulihkan');
    assert.match(editor.stateText(), /sudah dipulihkan di tempat/);
    assert.match(editor.stateText(), /PENERAPAN_GAGAL/);
    assert.equal(editor.state().recovery, null);
    assert.deepEqual(treeChanges(before, treeInventory(ws.akar)), []);
});

test('perlu-recovery membuka pemulihan lewat pintu lama, termasuk saat overlay dan pratinjau ditahan', async (t) => {
    const { ws, editor } = setup(t, {
        fsImpl: fsYangGagal('renameSync', ([, to]) => path.basename(to) === 'receipt.json')
    });
    const before = treeInventory(ws.akar);
    await reviewReady(editor);
    editor.approve();
    editor.click('trans-setup-apply');
    await editor.waitNotice(n => n.kind === 'perlu-recovery', 'perlu recovery');
    await editor.waitFor(() => editor.state().recovery && editor.state().recovery.pending, 'pemeriksaan otomatis');
    assert.equal(editor.state().recovery.pending.length, 1);
    assert.match(editor.stateText(), /belum dapat dipulihkan otomatis/);
    assert.match(editor.stateText(), /COMMIT_TIDAK_TERCATAT/);
    assert.equal(transactionHold(editor), null);

    // Overlay yang dibuka lagi ditolak, tetapi jalan pemulihan tetap tampil tanpa dokumen overlay.
    editor.el('trans-overlay-lang').value = 'en';
    editor.click('trans-overlay-open');
    await editor.waitFor(() => /Overlay tidak dapat dibuka/.test(editor.statusText()), 'overlay ditolak');
    assert.equal(editor.state().doc, null);
    assert.ok(editor.el('trans-setup-recovery'), 'Blok pemulihan tidak bergantung pada overlay atau pratinjau.');
    assert.match(editor.stateText(), /bukan membatalkan transaksi yang sudah selesai/);

    const recover = editor.el('trans-setup-recovery').querySelector('.trans-setup-recover');
    assert.ok(recover);
    recover.click();
    await editor.waitNotice(n => n.kind === 'pulih' && n.reload === 'berhasil', 'pulih lalu muat ulang');
    assert.equal(editor.state().recovery, null);
    assert.deepEqual(treeChanges(before, treeInventory(ws.akar)), [], 'Berkas chapter kembali seperti semula.');
    assert.match(editor.stateText(), /bukan Undo atas penerapan yang sudah selesai/);
    assert.equal(editor.state().doc.lang, 'en');
    assert.ok(editor.el('trans-setup-preview'), 'Penyiapan ditawarkan lagi dari isi yang dipulihkan.');
});
