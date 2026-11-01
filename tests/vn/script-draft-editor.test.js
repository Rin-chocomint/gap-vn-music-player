// VN-07 A: cadangan dan pemulihan draft naskah lewat editor PRODUK (jsdom).
//
// Chapter dibuka lewat loadChapterScript() produk, ketikan masuk lewat event input
// sungguhan, keputusan diambil lewat tombol dialog dan gerbang Buang & Lanjut
// produk, simpan lewat tombol Simpan. IPC diteruskan ke handler produk di disk
// sementara (script-draft-dom.js). "Restart" berarti editor dan layanan baru di
// atas disk yang sama, sementara editor pertama ditinggal begitu saja tanpa unload:
// itu yang terjadi saat proses dibunuh.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
    createDraftWorkspace, registerDraftService, draftFiles, readDraftFile, cleanup
} = require('./helpers/script-draft-fixture');
const { openDraftEditor } = require('./helpers/script-draft-dom');

const SOURCE = [
    { type: 'phase', name: 'Pembuka', entryId: 'e_0000000000000001' },
    {
        type: 'dialogue', speaker: 'Rin', text: 'Halo dunia.', entryId: 'e_0000000000000002',
        spriteSticky: true,
        audioChannels: [{ channel: 'music2', queue: ['satu.ogg', 'dua.ogg'] }],
        bgmLoopStart: 12.5,
        muatanExtension: { versi: 2, data: [1, 2, 3] }
    },
    { type: 'dialogue', speaker: 'Rin', text: 'Apa kabar?', entryId: 'e_0000000000000003' },
    { type: 'label', name: 'akhir', entryId: 'e_0000000000000004' }
];

function wait(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function texts(editor) {
    return editor.kumpulkan().filter(entry => entry.type === 'dialogue').map(entry => entry.text);
}

function setup(t, chapters) {
    const env = createDraftWorkspace();
    t.after(() => cleanup(env));
    (chapters || [['Novel A', 'Bab 1']]).forEach(([novel, chapter]) => env.ws.siapkanChapter(novel, chapter, SOURCE));
    return env;
}

function open(t, env, svc, novel) {
    const editor = openDraftEditor(env, svc, { novel: novel || 'Novel A' });
    t.after(() => editor.tutup());
    return editor;
}

function restart(t, env, options) {
    const env2 = createDraftWorkspace(env);
    return { env: env2, svc: registerDraftService(env2, options) };
}

async function discardThroughGate(editor) {
    // Gerbang produk yang dipakai pindah/hapus/ganti nama chapter (editorPanelNav.js).
    const decision = editor.win.resolveActiveScriptDraft('membuka chapter lain');
    await editor.waitFor(() => editor.el('confirmation-modal-overlay').classList.contains('visible'),
        'dialog keputusan draft tampil');
    editor.el('confirm-discard-btn').click();
    assert.equal(await decision, true);
}

test('editor: ketikan dicadangkan, bertahan restart, dipulihkan lewat dialog sebagai perubahan belum disimpan, sumber utuh sampai Simpan', async (t) => {
    const env = setup(t);
    const sourceBytes = env.ws.bacaMentah('Novel A', 'Bab 1');
    const first = open(t, env, registerDraftService(env));
    await first.open('Bab 1');
    assert.equal(first.dialogOpen(), false);
    assert.equal(first.state().state, 'owner');

    const typedAt = Date.now();
    first.ketikDi('Apa kabar?', 'Apa kabar, dunia?');
    await wait(300);
    assert.deepEqual(draftFiles(env), [], 'Belum ada cadangan sebelum jeda.');
    await first.waitBackup();
    assert.ok(Date.now() - typedAt >= 900, 'Cadangan menunggu jeda sekitar satu detik.');
    const [file] = draftFiles(env);
    const record = readDraftFile(env, file);
    const beforeCrash = first.kumpulkan();
    assert.deepEqual(record.content, beforeCrash, 'Isi draft = hasil serializer produk yang dipakai Simpan.');
    const extension = record.content.find(entry => entry.entryId === 'e_0000000000000002');
    assert.deepEqual([extension.spriteSticky, extension.bgmLoopStart, extension.muatanExtension],
        [true, 12.5, { versi: 2, data: [1, 2, 3] }], 'Field extension dan entryId ikut dicadangkan.');
    assert.equal(env.ws.bacaMentah('Novel A', 'Bab 1'), sourceBytes, 'Cadangan bukan autosave.');
    assert.match(first.state().status, /^Draft dicadangkan .*Belum disimpan ke script\.json\.$/);

    // Proses pertama "mati": jendelanya tidak ditutup dan tidak ada unload.
    const { env: env2, svc: svc2 } = restart(t, env);
    const second = open(t, env2, svc2);
    await second.open('Bab 1');
    assert.equal(second.dialogOpen(), true, 'Draft ditawarkan saat chapter yang sama dibuka.');
    const shown = second.dialogText();
    assert.match(shown, /Draft naskah yang belum disimpan ditemukan/);
    assert.match(shown, /Chapter "Bab 1" pada novel "Novel A"/);
    assert.ok(shown.includes(String(new Date(record.updatedAt).getFullYear())), 'Waktu pencadangan ditampilkan.');
    assert.equal(second.win.document.activeElement.id, 'script-draft-defer', 'Fokus bawaan tidak memulihkan.');
    assert.deepEqual(texts(second), ['Halo dunia.', 'Apa kabar?'], 'Tanpa keputusan, editor memegang sumber.');
    assert.equal(second.dirty(), false);

    second.click('script-draft-restore');
    await second.waitFor(() => !second.dialogOpen() && second.state().state === 'owner', 'pemulihan selesai');
    assert.deepEqual(second.kumpulkan(), beforeCrash, 'Pemulihan lossless.');
    assert.equal(second.dirty(), true, 'Draft pulihan adalah perubahan yang belum disimpan.');
    assert.equal(env.ws.bacaMentah('Novel A', 'Bab 1'), sourceBytes, 'script.json belum berubah.');

    const undo = second.el('undo-script-btn');
    const redo = second.el('redo-script-btn');
    assert.equal(undo.disabled, false);
    undo.click();
    assert.deepEqual(texts(second), ['Halo dunia.', 'Apa kabar?'], 'Undo sekali kembali ke sumber.');
    // Penanda dirty Undo naik lewat MutationObserver, yang menyala sesudah task ini.
    await wait(20);
    assert.equal(second.dirty(), false);
    redo.click();
    assert.deepEqual(second.kumpulkan(), beforeCrash, 'Redo memasang draft lagi.');
    await wait(20);
    assert.equal(second.dirty(), true);
    await wait(1300);
    await second.idle();
    assert.equal(env.ws.bacaMentah('Novel A', 'Bab 1'), sourceBytes, 'Undo/Redo dan cadangan tidak menyentuh sumber.');

    second.el('save-script-btn').click();
    await second.waitFor(() => env.ws.bacaMentah('Novel A', 'Bab 1') !== sourceBytes, 'Simpan menulis script.json');
    await second.waitFor(() => draftFiles(env).length === 0, 'draft selesai sesudah Simpan');
    const disk = JSON.parse(env.ws.bacaMentah('Novel A', 'Bab 1'));
    assert.equal(disk[2].text, 'Apa kabar, dunia?');
    assert.deepEqual(disk.map(entry => entry.entryId), SOURCE.map(entry => entry.entryId));
    assert.deepEqual(disk[1].muatanExtension, { versi: 2, data: [1, 2, 3] });
    assert.equal(second.dirty(), false);
});

test('editor: cadangan tidak bocor ke chapter bernama sama di novel lain maupun chapter lain di novel yang sama', async (t) => {
    const env = setup(t, [['Novel A', 'Bab 1'], ['Novel A', 'Bab 2'], ['Novel B', 'Bab 1']]);
    const first = open(t, env, registerDraftService(env));
    await first.open('Bab 1');
    first.ketikDi('Apa kabar?', 'Hanya untuk Novel A Bab 1.');
    await first.waitBackup();

    const { env: env2, svc: svc2 } = restart(t, env);
    const other = open(t, env2, svc2, 'Novel B');
    await other.open('Bab 1');
    assert.equal(other.dialogOpen(), false, 'Novel B/Bab 1 tidak menerima draft Novel A/Bab 1.');
    assert.equal(other.state().hasOffer, false);
    assert.deepEqual(texts(other), ['Halo dunia.', 'Apa kabar?']);

    other.win.currentlyEditing.novel = 'Novel A';
    await other.open('Bab 2');
    assert.equal(other.dialogOpen(), false, 'Bab 2 di novel yang sama juga tidak.');
    await other.open('Bab 1');
    assert.equal(other.dialogOpen(), true, 'Draft tetap milik Novel A/Bab 1.');
    assert.equal(draftFiles(env).length, 1);
});

test('editor: revisi sumber berubah menampilkan konflik tanpa Pulihkan; Esc menunda, cadangan baru tidak menimpa; Buang draft eksplisit', async (t) => {
    const env = setup(t);
    const first = open(t, env, registerDraftService(env));
    await first.open('Bab 1');
    first.ketikDi('Apa kabar?', 'Draft yang akan bertabrakan.');
    await first.waitBackup();
    const [file] = draftFiles(env);
    const draftBytes = fs.readFileSync(path.join(env.draftRoot, file));

    const changed = JSON.parse(JSON.stringify(SOURCE));
    changed[1].text = 'Diubah di luar editor.';
    assert.equal((await env.ws.simpan('Novel A', 'Bab 1', changed)).success, true);
    const sourceBytes = env.ws.bacaMentah('Novel A', 'Bab 1');

    const { env: env2, svc: svc2 } = restart(t, env);
    const second = open(t, env2, svc2);
    await second.open('Bab 1');
    assert.equal(second.dialogOpen(), true);
    assert.match(second.dialogText(), /bertabrakan dengan perubahan di disk/);
    assert.match(second.dialogText(), /pemulihan untuk keadaan ini belum tersedia/);
    assert.equal(second.buttonShown('script-draft-restore'), false, 'Tidak ada Pulihkan biasa yang menimpa sumber.');
    assert.equal(second.buttonShown('script-draft-discard'), true);

    second.el('script-draft-dialog').dispatchEvent(new second.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assert.equal(second.dialogOpen(), false);
    assert.equal(second.state().state, 'awaiting');
    assert.match(second.state().status, /Cadangan otomatis ditahan/);
    assert.equal(second.buttonShown('script-draft-review-btn'), true);

    second.ketikDi('Apa kabar?', 'Ketikan sesudah menunda.');
    await wait(1400);
    assert.equal(second.callsOf('script-draft:write').length, 0, 'Cadangan ditahan selama draft lama belum diputuskan.');
    assert.deepEqual(fs.readFileSync(path.join(env.draftRoot, file)), draftBytes, 'Journal utuh.');
    assert.equal(env.ws.bacaMentah('Novel A', 'Bab 1'), sourceBytes, 'Sumber utuh.');

    second.click('script-draft-review-btn');
    assert.equal(second.dialogOpen(), true);
    second.click('script-draft-discard');
    await second.waitFor(() => draftFiles(env).length === 0, 'draft konflik dibuang');
    assert.equal(second.state().state, 'owner');
    second.ketikDi('Ketikan sesudah menunda.', 'Ketikan sesudah draft lama dibuang.');
    await second.waitBackup();
    assert.equal(readDraftFile(env, file).content[2].text, 'Ketikan sesudah draft lama dibuang.');
});

test('editor: save gagal mempertahankan draft; ketikan selama save tetap dicadangkan; save sukses menyelesaikan draft', async (t) => {
    const env = setup(t);
    const editor = open(t, env, registerDraftService(env));
    await editor.open('Bab 1');
    editor.ketikDi('Apa kabar?', 'Versi satu.');
    await editor.waitBackup();
    const [file] = draftFiles(env);
    const scriptPath = path.join(env.ws.akar, 'Novel A', 'Bab 1', 'script.json');
    const original = fs.readFileSync(scriptPath);

    // Gerbang revisi menolak: berkas berubah di luar editor.
    fs.writeFileSync(scriptPath, Buffer.concat([original, Buffer.from('\n')]));
    editor.el('save-script-btn').click();
    await editor.waitFor(() => editor.notifikasi.some(n => n.jenis === 'error'), 'save gagal dilaporkan');
    await editor.idle();
    assert.equal(readDraftFile(env, file).content[2].text, 'Versi satu.', 'Save gagal mempertahankan draft.');
    assert.equal(editor.dirty(), true);
    fs.writeFileSync(scriptPath, original);

    // Save yang tertahan: kreator terus mengetik selagi save berjalan.
    editor.holdRequest('save-script-content');
    editor.el('save-script-btn').click();
    await editor.waitFor(() => editor.isHeld('save-script-content'), 'save tertahan');
    editor.ketikDi('Versi satu.', 'Versi dua selama save.');
    await editor.waitBackup();
    assert.equal(readDraftFile(env, file).content[2].text, 'Versi dua selama save.');
    editor.release('save-script-content');
    await editor.waitFor(() => JSON.parse(fs.readFileSync(scriptPath, 'utf8'))[2].text === 'Versi satu.', 'save selesai');
    await wait(100);
    await editor.idle();
    const revisionAfterSave = await env.ws.revisiDisk('Novel A', 'Bab 1');
    const kept = readDraftFile(env, file);
    assert.equal(kept.content[2].text, 'Versi dua selama save.', 'Ketikan selama save tidak ikut terhapus.');
    assert.equal(kept.sourceRevision, revisionAfterSave, 'Draft itu sekarang berdasar versi yang barusan disimpan.');
    assert.equal(editor.dirty(), true);

    editor.el('save-script-btn').click();
    await editor.waitFor(() => draftFiles(env).length === 0, 'draft selesai sesudah save yang mencakupnya');
    assert.equal(JSON.parse(fs.readFileSync(scriptPath, 'utf8'))[2].text, 'Versi dua selama save.');
    assert.equal(editor.dirty(), false);
    await wait(1300);
    assert.deepEqual(draftFiles(env), [], 'Editor bersih tidak menerbitkan draft lagi.');
});

test('editor: Buang & Lanjut membuang cadangan; timer, permintaan, dan jawaban tulis yang tertahan tidak menerbitkannya lagi', async (t) => {
    const env = setup(t);
    const editor = open(t, env, registerDraftService(env));
    await editor.open('Bab 1');

    // Timer: buang sebelum jeda satu detik habis.
    editor.ketikDi('Apa kabar?', 'Dibuang sebelum dicadangkan.');
    await discardThroughGate(editor);
    await wait(1400);
    assert.equal(editor.callsOf('script-draft:write').length, 0, 'Timer yang dibatalkan tidak menulis.');
    assert.deepEqual(draftFiles(env), []);

    // Permintaan tulis belum sampai ke main saat kreator membuang.
    await editor.open('Bab 1');
    editor.holdRequest('script-draft:write');
    editor.ketikDi('Apa kabar?', 'Permintaan tertahan.');
    await editor.waitFor(() => editor.isHeld('script-draft:write'), 'permintaan tulis tertahan', 3000);
    await discardThroughGate(editor);
    editor.release('script-draft:write');
    await editor.idle();
    assert.deepEqual(draftFiles(env), [], 'Main menolak tulisan yang lahir sebelum keputusan buang.');
    assert.notEqual(editor.state().statusKind, 'ok');

    // Main sudah menulis, jawabannya yang tertahan.
    await editor.open('Bab 1');
    editor.holdResponse('script-draft:write');
    editor.ketikDi('Apa kabar?', 'Jawaban tertahan.');
    await editor.waitFor(() => editor.isHeld('script-draft:write'), 'jawaban tulis tertahan', 3000);
    assert.equal(draftFiles(env).length, 1, 'Main sudah menulis draft-nya.');
    await discardThroughGate(editor);
    await editor.waitFor(() => draftFiles(env).length === 0, 'draft dibuang');
    editor.release('script-draft:write');
    await editor.idle();
    await wait(1300);
    assert.deepEqual(draftFiles(env), [], 'Jawaban basi tidak menerbitkan ulang draft.');
    assert.notEqual(editor.state().statusKind, 'ok', 'Jawaban basi tidak mencap tercadangkan.');
});

test('editor: Keluar Tanpa Simpan membuang cadangan draft naskah', async (t) => {
    const env = setup(t);
    const editor = open(t, env, registerDraftService(env));
    await editor.open('Bab 1');
    editor.ketikDi('Apa kabar?', 'Akan ditinggal tanpa simpan.');
    await editor.waitBackup();
    assert.equal(draftFiles(env).length, 1);
    editor.el('back-to-novel-selection-btn').click();
    await editor.waitFor(() => editor.toast.some(item => /belum disimpan/.test(item.ringkasan)), 'toast keluar tampil');
    editor.tekanAksiToast('Keluar Tanpa Simpan');
    await editor.waitFor(() => draftFiles(env).length === 0, 'draft dibuang saat keluar tanpa simpan');
});

test('editor: jawaban dialog yang basi tidak mengubah dokumen yang sekarang terbuka', async (t) => {
    const env = setup(t, [['Novel A', 'Bab 1'], ['Novel A', 'Bab 2']]);
    const first = open(t, env, registerDraftService(env));
    await first.open('Bab 1');
    first.ketikDi('Apa kabar?', 'Draft Bab 1.');
    await first.waitBackup();
    await first.open('Bab 2');
    first.ketikDi('Apa kabar?', 'Draft Bab 2.');
    await first.waitBackup();
    assert.equal(draftFiles(env).length, 2);

    const { env: env2, svc: svc2 } = restart(t, env);
    const second = open(t, env2, svc2);

    // Permintaan "buang" untuk Bab 1 baru sampai ke main sesudah Bab 2 diikat.
    await second.open('Bab 1');
    second.holdRequest('script-draft:decide');
    second.click('script-draft-discard');
    await second.open('Bab 2');
    assert.match(second.dialogText(), /Chapter "Bab 2"/);
    second.release('script-draft:decide');
    await second.idle();
    assert.equal(draftFiles(env).length, 2, 'Generasi lama ditolak main; kedua draft utuh.');
    assert.equal(second.dialogOpen(), true, 'Dialog Bab 2 tidak ditutup jawaban milik Bab 1.');
    assert.equal(second.state().chapterName, 'Bab 2');

    // Main sudah menjalankan "pulihkan" Bab 1, jawabannya tiba sesudah Bab 2 terbuka.
    await second.open('Bab 1');
    second.holdResponse('script-draft:decide');
    second.click('script-draft-restore');
    await second.waitFor(() => second.isHeld('script-draft:decide'), 'jawaban pulihkan tertahan');
    await second.open('Bab 2');
    second.release('script-draft:decide');
    await second.idle();
    assert.deepEqual(texts(second), ['Halo dunia.', 'Apa kabar?'], 'Draft Bab 1 tidak terpasang di kanvas Bab 2.');
    assert.equal(second.dirty(), false);
    assert.equal(second.dialogOpen(), true);
    assert.match(second.dialogText(), /Chapter "Bab 2"/);
    assert.equal(draftFiles(env).length, 2, 'Pemulihan tidak menghapus berkas draft apa pun.');
});

test('editor: draft yang isinya sudah sama dengan sumber tidak ditawarkan lagi', async (t) => {
    const env = setup(t);
    const first = open(t, env, registerDraftService(env));
    await first.open('Bab 1');
    first.ketikDi('Apa kabar?', 'Sudah tersimpan di tempat lain.');
    await first.waitBackup();
    const [file] = draftFiles(env);
    // Isinya sampai ke script.json lewat jalur lain (mis. jendela yang menyimpan
    // sebelum penyelesaian draft sempat terjadi).
    assert.equal((await env.ws.simpan('Novel A', 'Bab 1', readDraftFile(env, file).content)).success, true);

    const { env: env2, svc: svc2 } = restart(t, env);
    const second = open(t, env2, svc2);
    await second.open('Bab 1');
    await second.idle();
    assert.equal(second.dialogOpen(), false);
    assert.equal(second.state().state, 'owner');
    assert.deepEqual(draftFiles(env), [], 'Draft yang tidak membawa apa pun dibereskan.');
});

test('editor: batas ukuran terlihat dan tidak mencap tercadangkan; draft rusak disisihkan lewat dialog; retensi dilaporkan', async (t) => {
    const env = setup(t);
    // Ukur payload naskah ini, lalu pasang batas yang lolos pemeriksaan awal renderer
    // tetapi ditolak main (amplop journal ikut dihitung di sana).
    const probe = open(t, env, registerDraftService(env));
    await probe.open('Bab 1');
    const length = JSON.stringify(probe.kumpulkan()).length + 60;
    probe.tutup();
    await wait(50);

    const { env: env2, svc: svc2 } = restart(t, env, { store: { maxBytes: length } });
    const small = open(t, env2, svc2);
    await small.open('Bab 1');
    small.ketikDi('Apa kabar?', 'Apa kabar?!');
    await small.waitFor(() => small.state().statusKind === 'error', 'penolakan ukuran tampil', 3000);
    assert.match(small.state().status, /Draft belum dicadangkan: Draft tidak dicadangkan karena ukurannya .* melebihi batas cadangan/);
    assert.deepEqual(draftFiles(env), []);
    small.ketikDi('Apa kabar?!', 'x'.repeat(200));
    await small.waitFor(() => /sekitar .* melebihi batas cadangan/.test(small.state().status),
        'pemeriksaan awal renderer tampil', 3000);
    assert.deepEqual(draftFiles(env), []);

    // Draft rusak untuk chapter ini, dan satu draft lama milik chapter lain.
    const { env: env3, svc: svc3 } = restart(t, env);
    const key = env.ws.koordinator.chapterKey(path.join(env.ws.akar, 'Novel A', 'Bab 1'));
    fs.mkdirSync(env.draftRoot, { recursive: true });
    const corrupt = path.join(env.draftRoot, svc3.store.fileNameFor(key));
    fs.writeFileSync(corrupt, 'bukan json', 'utf8');
    const old = svc3.store.buildRecord({
        document: { storyTitle: 'Novel Lama', chapterName: 'Bab Lama', novelKey: 'n', chapterKey: 'kunci-lama' },
        owner: { instanceId: 'lama', generation: 1, sequence: 1 }, sourceRevision: null, content: []
    });
    svc3.store.write('kunci-lama', old, null);
    const oldFile = path.join(env.draftRoot, svc3.store.fileNameFor('kunci-lama'));
    const longAgo = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
    fs.utimesSync(oldFile, longAgo, longAgo);

    const third = open(t, env3, svc3);
    await third.open('Bab 1');
    assert.equal(third.dialogOpen(), true);
    assert.match(third.dialogText(), /Cadangan draft tidak dapat dibaca/);
    assert.match(third.dialogText(), /tidak dihapus/);
    assert.deepEqual(texts(third), ['Halo dunia.', 'Apa kabar?'], 'Naskah sumber tetap terbuka.');
    assert.equal(third.buttonShown('script-draft-restore'), false);
    assert.ok(third.toast.some(item => /draft naskah dihapus karena tidak disentuh lebih dari 30 hari: "Bab Lama" \(Novel Lama\)/
        .test(item.ringkasan)), 'Draft kedaluwarsa dilaporkan.');
    assert.equal(fs.existsSync(oldFile), false);

    third.click('script-draft-set-aside');
    await third.waitFor(() => !third.dialogOpen(), 'berkas disisihkan');
    assert.equal(fs.existsSync(corrupt), false);
    const asides = draftFiles(env).filter(name => name.includes('.set-aside-'));
    assert.equal(asides.length, 1);
    assert.equal(fs.readFileSync(path.join(env.draftRoot, asides[0]), 'utf8'), 'bukan json');
    third.ketikDi('Apa kabar?', 'Cadangan berjalan lagi.');
    await third.waitBackup();
    assert.equal(readDraftFile(env, path.basename(corrupt)).content[2].text, 'Cadangan berjalan lagi.');
});

// ---- Koreksi review VN-07 A (R1, R2) ----------------------------------------

/** Draft "Draft lama" dari proses pertama, ditawarkan di proses kedua. */
async function offerAfterRestart(t, env) {
    const first = open(t, env, registerDraftService(env));
    await first.open('Bab 1');
    first.ketikDi('Apa kabar?', 'Draft lama');
    await first.waitBackup();
    const [file] = draftFiles(env);
    const bytes = fs.readFileSync(path.join(env.draftRoot, file));
    const next = restart(t, env);
    const second = open(t, next.env, next.svc);
    await second.open('Bab 1');
    assert.equal(second.dialogOpen(), true);
    return { second, svc: next.svc, file, bytes };
}

function display(editor, id) {
    return editor.win.getComputedStyle(editor.el(id)).display;
}

function decisions(editor) {
    return editor.callsOf('script-draft:decide').map(item => item.payload.decision);
}

test('editor: dialog yang ditutup tidak lagi menutupi editor sesudah menunda, memulihkan, dan pindah dokumen', async (t) => {
    const env = setup(t, [['Novel A', 'Bab 1'], ['Novel A', 'Bab 2']]);
    const { second, svc, file } = await offerAfterRestart(t, env);
    assert.equal(display(second, 'script-draft-dialog'), 'flex', 'Dialog terbuka tetap tata letak flex.');

    second.click('script-draft-defer');
    assert.equal(second.el('script-draft-dialog').hidden, true);
    assert.equal(display(second, 'script-draft-dialog'), 'none', 'Menunda melenyapkan overlay, bukan cuma atributnya.');
    assert.notEqual(display(second, 'script-draft-review-btn'), 'none');

    second.click('script-draft-review-btn');
    assert.equal(display(second, 'script-draft-dialog'), 'flex');
    second.click('script-draft-restore');
    await second.waitFor(() => second.state().state === 'owner', 'pemulihan diserahkan');
    assert.equal(display(second, 'script-draft-dialog'), 'none', 'Pulihkan melenyapkan overlay.');
    assert.equal(display(second, 'script-draft-review-btn'), 'none');
    second.ketikDi('Draft lama', 'Disunting sesudah dipulihkan');
    await second.waitBackup();
    const record = readDraftFile(env, file);
    assert.equal(record.content[2].text, 'Disunting sesudah dipulihkan', 'Editor dapat disunting dan dicadangkan lagi.');
    assert.equal(record.owner.instanceId, svc.service.instanceId);

    // Dialog dokumen lama lenyap saat chapter lain dibuka.
    const next = restart(t, env);
    const third = open(t, next.env, next.svc);
    await third.open('Bab 1');
    assert.equal(display(third, 'script-draft-dialog'), 'flex');
    await third.open('Bab 2');
    assert.equal(display(third, 'script-draft-dialog'), 'none');
    assert.equal(third.state().hasOffer, false);
    third.ketikDi('Apa kabar?', 'Bab 2 bisa disunting.');
    await third.waitBackup();
    assert.equal(draftFiles(env).length, 2);
});

test('editor: jawaban Pulihkan yang tertahan tetap dipasang bila maksud dan isi editor tidak berubah', async (t) => {
    const env = setup(t);
    const { second, svc, file } = await offerAfterRestart(t, env);
    second.holdResponse('script-draft:decide');
    second.click('script-draft-restore');
    await second.waitFor(() => second.isHeld('script-draft:decide'), 'jawaban pemeriksaan tertahan');
    assert.equal(second.state().deciding, 'restore');
    assert.deepEqual(texts(second), ['Halo dunia.', 'Apa kabar?'], 'Belum ada yang dipasang selama jawaban ditunggu.');
    assert.equal(second.callsOf('script-draft:write').length, 0);

    second.release('script-draft:decide');
    await second.waitFor(() => second.state().state === 'owner', 'draft terpasang lalu diserahkan');
    assert.deepEqual(texts(second), ['Halo dunia.', 'Draft lama']);
    assert.equal(second.dirty(), true);
    assert.deepEqual(decisions(second), ['restore', 'restore-applied']);
    assert.equal(display(second, 'script-draft-dialog'), 'none');
    await second.waitBackup();
    const record = readDraftFile(env, file);
    assert.equal(record.owner.instanceId, svc.service.instanceId, 'Sesudah diserahkan, cadangan milik sesi ini.');
    assert.equal(record.content[2].text, 'Draft lama');
});

test('editor: Esc selagi jawaban Pulihkan tertahan lalu mengetik mempertahankan ketikan dan draft lama, tanpa cadangan yang menimpa', async (t) => {
    const env = setup(t);
    const { second, file, bytes } = await offerAfterRestart(t, env);
    second.holdResponse('script-draft:decide');
    second.click('script-draft-restore');
    await second.waitFor(() => second.isHeld('script-draft:decide'), 'jawaban pemeriksaan tertahan');
    second.pressEscape();
    assert.equal(display(second, 'script-draft-dialog'), 'none');
    second.ketikDi('Apa kabar?', 'Ketikan baru selama pemulihan');
    second.release('script-draft:decide');
    await second.idle();
    await wait(1400);

    assert.deepEqual(texts(second), ['Halo dunia.', 'Ketikan baru selama pemulihan'], 'Ketikan baru tidak ditimpa.');
    assert.deepEqual(decisions(second), ['restore'], 'Berkas draft tidak diserahkan untuk pemulihan yang batal.');
    assert.equal(second.callsOf('script-draft:write').length, 0, 'Ketikan baru tidak dicadangkan di atas draft lama.');
    assert.deepEqual(fs.readFileSync(path.join(env.draftRoot, file)), bytes, 'Draft lama utuh.');
    assert.equal(second.state().state, 'awaiting');
    assert.match(second.state().status, /Cadangan otomatis ditahan/);

    // Draft lama masih bisa ditinjau; memulihkannya di atas ketikan baru ditolak.
    second.click('script-draft-review-btn');
    second.click('script-draft-restore');
    assert.match(second.dialogText(), /sudah kamu ubah sejak dibuka/);
    assert.deepEqual(decisions(second), ['restore']);
    assert.deepEqual(texts(second), ['Halo dunia.', 'Ketikan baru selama pemulihan']);
});

test('editor: isi berubah tanpa menunda selagi Pulihkan tertahan, atau cuma menunda: draft tidak dipasang', async (t) => {
    const env = setup(t);
    const { second, file, bytes } = await offerAfterRestart(t, env);

    // Isi editor berubah lewat jalan selain ketikan di balik dialog yang masih terbuka.
    second.holdResponse('script-draft:decide');
    second.click('script-draft-restore');
    await second.waitFor(() => second.isHeld('script-draft:decide'), 'jawaban pemeriksaan tertahan');
    second.ketikDi('Apa kabar?', 'Diubah kode lain');
    second.release('script-draft:decide');
    await second.waitFor(() => /berubah selagi pemulihan diproses/.test(second.dialogText()), 'penolakan di dialog');
    assert.deepEqual(texts(second), ['Halo dunia.', 'Diubah kode lain']);
    assert.equal(second.dialogOpen(), true);
    assert.equal(second.el('script-draft-defer').disabled, false, 'Dialog tidak tertinggal sibuk.');
    assert.deepEqual(decisions(second), ['restore']);
    assert.deepEqual(fs.readFileSync(path.join(env.draftRoot, file)), bytes);

    // Menunda tanpa mengetik selagi jawaban tertahan juga membatalkan pemasangan.
    const next = restart(t, env);
    const third = open(t, next.env, next.svc);
    await third.open('Bab 1');
    third.holdResponse('script-draft:decide');
    third.click('script-draft-restore');
    await third.waitFor(() => third.isHeld('script-draft:decide'), 'jawaban pemeriksaan tertahan');
    third.click('script-draft-defer');
    third.release('script-draft:decide');
    await third.idle();
    assert.deepEqual(texts(third), ['Halo dunia.', 'Apa kabar?']);
    assert.equal(third.dirty(), false);
    assert.deepEqual(decisions(third), ['restore']);
    assert.equal(third.state().state, 'awaiting');
    assert.deepEqual(fs.readFileSync(path.join(env.draftRoot, file)), bytes);
});
