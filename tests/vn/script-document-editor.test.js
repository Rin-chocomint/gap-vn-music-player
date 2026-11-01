// VN-07 B: dokumen naskah lewat editor PRODUK (jsdom).
//
// Chapter dibuka lewat loadChapterScript() produk, ketikan lewat event input
// sungguhan, Simpan/Undo/Redo lewat tombol produk, IPC diteruskan ke handler produk
// di disk sementara (script-draft-dom.js). Yang diuji adalah urutan yang dulu jatuh
// di antara jeda history 280 ms dan pembacaan: ketik lalu langsung Simpan atau Undo,
// ketik selama save, pindah dan buka ulang chapter, serta pemulihan draft VN-07 A.
const test = require('node:test');
const assert = require('node:assert/strict');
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
        muatanExtension: { versi: 2, data: [1, 2, 3] }
    },
    { type: 'dialogue', speaker: 'Rin', text: 'Apa kabar?', entryId: 'e_0000000000000003' },
    { type: 'label', name: 'cabang', entryId: 'e_0000000000000004' },
    {
        type: 'choice', entryId: 'e_0000000000000005',
        choices: [
            { text: 'Ke akhir', jump: 'akhir', opsiExtension: { warna: 'biru' } },
            { text: 'Ulangi', jump: 'cabang' }
        ]
    },
    { type: 'label', name: 'akhir', entryId: 'e_0000000000000006' },
    { type: 'dialogue', speaker: 'Rin', text: 'Selesai.', entryId: 'e_0000000000000007' }
];

// Jeda history 280 ms (scriptEditor.js) plus ruang untuk timer jsdom.
const HISTORY_SETTLE_MS = 400;

function wait(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function setup(t, chapters, script) {
    const env = createDraftWorkspace();
    t.after(() => cleanup(env));
    (chapters || [['Novel A', 'Bab 1']]).forEach(([novel, chapter]) => env.ws.siapkanChapter(novel, chapter, script || SOURCE));
    return env;
}

function open(t, env, svc) {
    const editor = openDraftEditor(env, svc || registerDraftService(env), { novel: 'Novel A' });
    t.after(() => editor.tutup());
    return editor;
}

function restart(env) {
    const env2 = createDraftWorkspace(env);
    return { env: env2, svc: registerDraftService(env2) };
}

function texts(editor) {
    return editor.kumpulkan().filter(entry => entry.type === 'dialogue').map(entry => entry.text);
}

function doc(editor) {
    return editor.win._scriptDocumentState();
}

function button(editor, id) {
    return editor.el(id);
}

function disk(env, chapter) {
    return JSON.parse(env.ws.bacaMentah('Novel A', chapter || 'Bab 1'));
}

function lastSavePayload(editor) {
    const calls = editor.callsOf('save-script-content');
    return calls[calls.length - 1].payload;
}

async function savedThroughButton(editor) {
    const before = editor.notifikasi.length;
    editor.el('save-script-btn').click();
    await editor.waitFor(() => editor.notifikasi.slice(before).some(n => n.jenis === 'success' || n.jenis === 'error'),
        'jawaban Simpan diproses');
}

test('ketik lalu langsung Simpan tanpa menunggu jeda history: payload memuat ketikan terakhir, potret itu jadi baseline, revision editor bukan revisi disk', async (t) => {
    const env = setup(t);
    const editor = open(t, env);
    await editor.open('Bab 1');
    const loaded = doc(editor);
    assert.equal(loaded.dirty, false);
    assert.equal(loaded.undoDepth, 0);

    editor.ketikDi('Apa kabar?', 'Apa kabar, langsung disimpan?');
    assert.equal(doc(editor).pending, true);
    assert.equal(doc(editor).revision, loaded.revision, 'Ketikan belum masuk dokumen: jeda history belum lewat.');
    await savedThroughButton(editor);

    assert.equal(lastSavePayload(editor).scriptContent[2].text, 'Apa kabar, langsung disimpan?');
    assert.equal(disk(env)[2].text, 'Apa kabar, langsung disimpan?');
    const saved = doc(editor);
    assert.ok(saved.revision > loaded.revision);
    assert.equal(saved.savedRevision, saved.revision, 'Yang jadi baseline adalah potret yang dikirim.');
    assert.equal(saved.dirty, false);
    assert.equal(editor.dirty(), false);
    assert.equal(saved.undoDepth, 1, 'Simpan tidak menghapus history.');
    assert.equal(editor.win._scriptDiskRevision, await env.ws.revisiDisk('Novel A', 'Bab 1'),
        'Revisi disk diganti revisi berkas yang barusan ditulis.');
    assert.notEqual(String(editor.win._scriptDiskRevision), String(saved.revision));
});

test('ketik lalu langsung Undo tanpa menunggu jeda: ketikan jadi langkah sendiri, Undo kembali ke isi sebelumnya, Redo memulihkan ketikan itu', async (t) => {
    const env = setup(t);
    const editor = open(t, env);
    await editor.open('Bab 1');
    const undo = button(editor, 'undo-script-btn');
    const redo = button(editor, 'redo-script-btn');
    assert.equal(undo.disabled, true, 'Dokumen yang baru dibuka belum punya langkah Undo.');

    // Ketikan pertama sesudah dibuka, langsung Undo.
    editor.ketikDi('Apa kabar?', 'Ketikan pertama.');
    assert.equal(undo.disabled, false, 'Ketikan yang belum masuk dokumen sudah bisa di-Undo.');
    undo.click();
    assert.deepEqual(texts(editor), ['Halo dunia.', 'Apa kabar?', 'Selesai.']);
    assert.equal(editor.dirty(), false);
    redo.click();
    assert.deepEqual(texts(editor), ['Halo dunia.', 'Ketikan pertama.', 'Selesai.'], 'Ketikan itu tidak hilang.');

    // Ketikan kedua sebelum jeda history lewat, langsung Undo.
    await wait(HISTORY_SETTLE_MS);
    editor.ketikDi('Ketikan pertama.', 'Ketikan kedua, belum lewat jeda.');
    undo.click();
    assert.deepEqual(texts(editor), ['Halo dunia.', 'Ketikan pertama.', 'Selesai.'],
        'Undo membatalkan ketikan terakhir saja, bukan melompat ke langkah sebelumnya.');
    redo.click();
    assert.deepEqual(texts(editor), ['Halo dunia.', 'Ketikan kedua, belum lewat jeda.', 'Selesai.']);

    // Render dari potret dokumen tidak berputar jadi suntingan atau langkah baru.
    await wait(HISTORY_SETTLE_MS);
    assert.equal(doc(editor).undoDepth, 2);
    assert.equal(doc(editor).pending, false);
    undo.click();
    undo.click();
    assert.deepEqual(texts(editor), ['Halo dunia.', 'Apa kabar?', 'Selesai.']);
    await wait(HISTORY_SETTLE_MS);
    assert.equal(doc(editor).redoDepth, 2, 'Redo utuh sesudah render Undo.');
    assert.equal(undo.disabled, true);
    assert.equal(editor.dirty(), false);
});

test('edit selama save berjalan: payload tetap potret saat tombol ditekan, ketikan sesudahnya kotor dan tercatat; Undo sampai isi tersimpan bersih', async (t) => {
    const env = setup(t);
    const editor = open(t, env);
    await editor.open('Bab 1');
    editor.ketikDi('Apa kabar?', 'Versi tersimpan.');
    await wait(HISTORY_SETTLE_MS);

    editor.holdRequest('save-script-content');
    editor.el('save-script-btn').click();
    await editor.waitFor(() => editor.isHeld('save-script-content'), 'save tertahan');
    const sent = doc(editor);
    editor.ketikDi('Versi tersimpan.', 'Diketik selama save.');
    editor.release('save-script-content');
    await editor.waitFor(() => !editor.el('save-script-btn').disabled && doc(editor).savedRevision === sent.revision,
        'jawaban save diproses');

    assert.equal(lastSavePayload(editor).scriptContent[2].text, 'Versi tersimpan.');
    assert.equal(disk(env)[2].text, 'Versi tersimpan.');
    assert.equal(editor.dirty(), true, 'Ketikan selama save belum ada di disk.');
    assert.deepEqual(texts(editor), ['Halo dunia.', 'Diketik selama save.', 'Selesai.']);

    button(editor, 'undo-script-btn').click();
    assert.deepEqual(texts(editor), ['Halo dunia.', 'Versi tersimpan.', 'Selesai.']);
    assert.equal(editor.dirty(), false, 'Undo ke isi yang tersimpan terbaca bersih.');
    button(editor, 'undo-script-btn').click();
    assert.deepEqual(texts(editor), ['Halo dunia.', 'Apa kabar?', 'Selesai.']);
    assert.equal(editor.dirty(), true, 'Isi saat dibuka bukan lagi isi di disk.');
});

test('save gagal tidak mengubah baseline maupun history', async (t) => {
    const env = setup(t);
    const editor = open(t, env);
    await editor.open('Bab 1');
    editor.ketikDi('Apa kabar?', 'Belum tersimpan.');
    await wait(HISTORY_SETTLE_MS);
    const before = doc(editor);

    // Gerbang revisi menolak: berkas berubah di luar editor.
    const changed = JSON.parse(JSON.stringify(SOURCE));
    changed[1].text = 'Diubah di luar editor.';
    assert.equal((await env.ws.simpan('Novel A', 'Bab 1', changed)).success, true);
    await savedThroughButton(editor);
    assert.ok(editor.notifikasi.some(n => n.jenis === 'error'));

    const after = doc(editor);
    assert.equal(after.savedRevision, before.savedRevision);
    assert.equal(after.undoDepth, before.undoDepth);
    assert.equal(after.revision, before.revision);
    assert.equal(editor.dirty(), true);
    assert.equal(disk(env)[1].text, 'Diubah di luar editor.', 'Perubahan dari luar tidak tertimpa.');
});

test('Redo lalu edit memotong Redo: tombol Redo padam begitu ada ketikan baru, Undo kembali ke isi hasil Redo', async (t) => {
    const env = setup(t);
    const editor = open(t, env);
    await editor.open('Bab 1');
    const undo = button(editor, 'undo-script-btn');
    const redo = button(editor, 'redo-script-btn');
    editor.ketikDi('Apa kabar?', 'A');
    await wait(HISTORY_SETTLE_MS);
    editor.ketikDi('A', 'B');
    await wait(HISTORY_SETTLE_MS);

    undo.click();
    redo.click();
    assert.deepEqual(texts(editor), ['Halo dunia.', 'B', 'Selesai.']);
    undo.click();
    assert.equal(redo.disabled, false);
    editor.ketikDi('A', 'C');
    assert.equal(redo.disabled, true, 'Ketikan baru membuat Redo gugur.');
    redo.click();
    assert.deepEqual(texts(editor), ['Halo dunia.', 'C', 'Selesai.']);
    await wait(HISTORY_SETTLE_MS);
    assert.equal(doc(editor).redoDepth, 0);
    assert.equal(redo.disabled, true);

    undo.click();
    assert.deepEqual(texts(editor), ['Halo dunia.', 'A', 'Selesai.']);
    undo.click();
    assert.deepEqual(texts(editor), ['Halo dunia.', 'Apa kabar?', 'Selesai.']);
    assert.equal(undo.disabled, true);
});

test('pindah chapter dan buka ulang chapter yang sama: dokumen baru, history kosong, tidak mengadopsi dokumen lama; jawaban save dokumen lama tidak menyentuh dokumen baru', async (t) => {
    const env = setup(t, [['Novel A', 'Bab 1'], ['Novel A', 'Bab 2']]);
    const editor = open(t, env);
    await editor.open('Bab 1');
    const first = doc(editor);
    editor.ketikDi('Apa kabar?', 'Hanya di Bab 1.');
    await wait(HISTORY_SETTLE_MS);
    assert.equal(doc(editor).undoDepth, 1);

    // Save Bab 1 sudah ditulis main, jawabannya tertahan sampai Bab 2 terbuka.
    editor.holdResponse('save-script-content');
    editor.el('save-script-btn').click();
    await editor.waitFor(() => editor.isHeld('save-script-content'), 'jawaban save Bab 1 tertahan');
    await editor.open('Bab 2');
    const second = doc(editor);
    assert.ok(second.generation > first.generation);
    assert.equal(second.undoDepth, 0);
    assert.equal(second.dirty, false);
    assert.equal(button(editor, 'undo-script-btn').disabled, true);

    // Isi Bab 2 dibuat sama persis dengan potret Bab 1 yang sedang disimpan.
    editor.ketikDi('Apa kabar?', 'Hanya di Bab 1.');
    const diskRevisionBab2 = editor.win._scriptDiskRevision;
    const before = editor.notifikasi.length;
    editor.release('save-script-content');
    await editor.waitFor(() => editor.notifikasi.slice(before).some(n => n.jenis === 'success'), 'jawaban save Bab 1 diproses');
    assert.equal(editor.dirty(), true, 'Potret Bab 1 tidak jadi baseline Bab 2 walau isinya sama.');
    assert.equal(editor.win._scriptDiskRevision, diskRevisionBab2, 'Revisi disk Bab 1 tidak dipasang ke Bab 2.');
    assert.equal(disk(env, 'Bab 2')[2].text, 'Apa kabar?', 'Bab 2 di disk tidak tersentuh.');

    // Buka ulang Bab 1: isinya dari disk, history dan baseline milik dokumen baru.
    await editor.open('Bab 1');
    const reopened = doc(editor);
    assert.ok(reopened.generation > second.generation);
    assert.equal(reopened.undoDepth, 0, 'History dokumen Bab 1 yang lama tidak diadopsi.');
    assert.equal(reopened.redoDepth, 0);
    assert.equal(reopened.dirty, false);
    assert.deepEqual(texts(editor), ['Halo dunia.', 'Hanya di Bab 1.', 'Selesai.']);
    button(editor, 'undo-script-btn').click();
    assert.deepEqual(texts(editor), ['Halo dunia.', 'Hanya di Bab 1.', 'Selesai.'], 'Undo tidak membawa kanvas lama kembali.');
});

test('field extension, choice bersarang, dan reorder lewat kanvas produk: tiap operasi tercatat, Undo/Redo dan payload Simpan lossless', async (t) => {
    const env = setup(t);
    const editor = open(t, env);
    await editor.open('Bab 1');
    const area = editor.win.scriptEditorArea;
    const loaded = editor.kumpulkan();
    const choiceOf = (script) => script.find(entry => entry.type === 'choice');
    const entry = (script, id) => script.find(item => item.entryId === id);
    const steps = () => doc(editor).undoDepth;

    // Teks opsi pilihan di dalam label.
    editor.ketikDi('Ke akhir', 'Ke akhir, diubah.');
    await wait(HISTORY_SETTLE_MS);
    assert.equal(steps(), 1);

    // Tombol Tambah Opsi produk menumbuhkan opsi baru di kartu choice; opsi tanpa
    // teks tidak diserialkan, jadi langkahnya baru ada begitu teksnya diisi.
    const choiceCard = [...area.querySelectorAll('.dialogue-entry-card')]
        .find(card => card.querySelector('.choice-options-container'));
    choiceCard.querySelector('.add-choice-option-btn').click();
    const options = choiceCard.querySelectorAll('.choice-option-text');
    assert.equal(options.length, 3);
    options[2].value = 'Opsi baru.';
    options[2].dispatchEvent(new editor.win.Event('input', { bubbles: true }));
    await wait(HISTORY_SETTLE_MS);
    assert.equal(steps(), 2, 'Opsi dari widget beserta teksnya adalah satu langkah.');

    // Reorder seperti Sortable menjatuhkan kartu: node kartu dipindah di DOM.
    const cardWith = (text) => [...area.querySelectorAll('.dialogue-entry-card')]
        .find(card => [...card.querySelectorAll('textarea')].some(el => el.value === text));
    const halo = cardWith('Halo dunia.');
    halo.parentElement.insertBefore(cardWith('Apa kabar?'), halo);
    await wait(HISTORY_SETTLE_MS);
    assert.equal(steps(), 3, 'Reorder adalah satu langkah.');
    const edited = editor.kumpulkan();
    assert.deepEqual(texts(editor), ['Apa kabar?', 'Halo dunia.', 'Selesai.']);

    await savedThroughButton(editor);
    const payload = lastSavePayload(editor).scriptContent;
    assert.deepEqual(payload, edited, 'Payload Simpan = isi kanvas.');
    const choice = choiceOf(payload);
    assert.deepEqual(choice.choices.map(option => option.text), ['Ke akhir, diubah.', 'Ulangi', 'Opsi baru.']);
    assert.equal(choice.choices[0].jump, 'akhir');
    assert.deepEqual(choice.choices[0].opsiExtension, { warna: 'biru' }, 'Field extension opsi ikut.');
    const halloEntry = entry(payload, 'e_0000000000000002');
    assert.deepEqual([halloEntry.spriteSticky, halloEntry.muatanExtension, halloEntry.audioChannels],
        [true, { versi: 2, data: [1, 2, 3] }, [{ channel: 'music2', queue: ['satu.ogg', 'dua.ogg'] }]]);
    assert.deepEqual(payload.map(item => item.entryId).filter(Boolean),
        ['e_0000000000000001', 'e_0000000000000003', 'e_0000000000000002', 'e_0000000000000004',
            'e_0000000000000005', 'e_0000000000000006', 'e_0000000000000007']);
    assert.equal(editor.dirty(), false);

    const undo = button(editor, 'undo-script-btn');
    const redo = button(editor, 'redo-script-btn');
    undo.click();
    undo.click();
    undo.click();
    assert.deepEqual(editor.kumpulkan(), loaded, 'Tiga Undo kembali persis ke isi saat dibuka.');
    assert.equal(editor.dirty(), true, 'Disk sekarang berisi hasil suntingan.');
    redo.click();
    redo.click();
    redo.click();
    assert.deepEqual(editor.kumpulkan(), edited, 'Redo memulihkan semuanya, field extension termasuk.');
    assert.equal(editor.dirty(), false);
    await wait(HISTORY_SETTLE_MS);
    assert.deepEqual([doc(editor).undoDepth, doc(editor).redoDepth], [3, 0], 'Render Undo/Redo tidak menambah langkah.');
});

test('nilai yang diset kode tanpa event ikut terbaca Simpan dan menempel ke langkah yang sedang berjalan', async (t) => {
    const env = setup(t);
    const editor = open(t, env);
    await editor.open('Bab 1');
    editor.ketikDi('Apa kabar?', 'Langkah biasa.');
    await wait(HISTORY_SETTLE_MS);

    const field = [...editor.win.scriptEditorArea.querySelectorAll('textarea')].find(el => el.value === 'Halo dunia.');
    field.value = 'Diset kode tanpa event.';
    await savedThroughButton(editor);
    assert.equal(lastSavePayload(editor).scriptContent[1].text, 'Diset kode tanpa event.');
    assert.equal(editor.dirty(), false);
    assert.equal(doc(editor).undoDepth, 1, 'Tidak ada langkah Undo baru untuk perubahan tanpa sinyal.');

    button(editor, 'undo-script-btn').click();
    assert.deepEqual(texts(editor), ['Halo dunia.', 'Apa kabar?', 'Selesai.']);
    button(editor, 'redo-script-btn').click();
    assert.deepEqual(texts(editor), ['Diset kode tanpa event.', 'Langkah biasa.', 'Selesai.']);
    assert.equal(editor.dirty(), false);
});

// ---- Koreksi review VN-07 B (R1) --------------------------------------------

/** Teks A lalu B sebagai dua langkah, lalu Undo ke A: satu cabang Redo ke B. */
async function branchAtA(editor, original) {
    editor.ketikDi(original, 'Versi A');
    await wait(HISTORY_SETTLE_MS);
    editor.ketikDi('Versi A', 'Versi B');
    await wait(HISTORY_SETTLE_MS);
    button(editor, 'undo-script-btn').click();
    assert.equal(doc(editor).redoDepth, 1);
    assert.equal(button(editor, 'redo-script-btn').disabled, false);
}

function setByCode(editor, from, to) {
    const field = [...editor.win.scriptEditorArea.querySelectorAll('textarea')].find(el => el.value === from);
    field.value = to;
}

test('R1: nilai yang diset kode tanpa event sesudah Undo lalu disimpan memotong cabang Redo lama tanpa langkah Undo baru', async (t) => {
    const env = setup(t);
    const editor = open(t, env);
    await editor.open('Bab 1');
    await branchAtA(editor, 'Apa kabar?');
    const redo = button(editor, 'redo-script-btn');

    setByCode(editor, 'Versi A', 'Versi C, diset kode.');
    await savedThroughButton(editor);
    assert.equal(disk(env)[2].text, 'Versi C, diset kode.');
    assert.deepEqual([doc(editor).undoDepth, doc(editor).redoDepth, doc(editor).dirty], [1, 0, false],
        'Perbedaan menempel ke langkah A, tapi Redo ke B gugur.');
    assert.equal(redo.disabled, true);
    redo.click();
    assert.deepEqual(texts(editor), ['Halo dunia.', 'Versi C, diset kode.', 'Selesai.'], 'Versi B tidak kembali menimpa isi tersimpan.');

    button(editor, 'undo-script-btn').click();
    assert.deepEqual(texts(editor), ['Halo dunia.', 'Apa kabar?', 'Selesai.']);
    redo.click();
    assert.deepEqual(texts(editor), ['Halo dunia.', 'Versi C, diset kode.', 'Selesai.'], 'Redo membawa isi yang diakui Simpan.');
    assert.equal(editor.dirty(), false);
});

test('R1: nilai yang diset kode tanpa event sesudah Undo lalu langsung Undo: Redo membawa nilai itu, bukan cabang lama', async (t) => {
    const env = setup(t);
    const editor = open(t, env);
    await editor.open('Bab 1');
    await branchAtA(editor, 'Apa kabar?');

    setByCode(editor, 'Versi A', 'Versi C, diset kode.');
    button(editor, 'undo-script-btn').click();
    assert.deepEqual(texts(editor), ['Halo dunia.', 'Apa kabar?', 'Selesai.']);
    assert.deepEqual([doc(editor).undoDepth, doc(editor).redoDepth], [0, 1]);
    button(editor, 'redo-script-btn').click();
    assert.deepEqual(texts(editor), ['Halo dunia.', 'Versi C, diset kode.', 'Selesai.']);
    assert.equal(button(editor, 'redo-script-btn').disabled, true, 'Tidak ada lagi jalan ke Versi B.');
});

/**
 * Chapter yang cukup besar untuk mode ringkas; mode itu dipilih loader produk sendiri
 * dari jumlah entri. Entri 5 membawa speaker berspasi: payload ringkas
 * mengembalikannya mentah, kartu penuh mengekstraknya lewat widget yang men-trim.
 */
function largeScript() {
    const script = [{ type: 'phase', name: 'Pembuka', entryId: 'e_1000000000000000' }];
    for (let i = 0; i < 210; i++) {
        script.push({ type: 'dialogue', speaker: i === 5 ? '  Rin  ' : 'Rin', text: 'Isi ' + i,
            entryId: 'e_2' + String(i).padStart(15, '0') });
    }
    return script;
}

/** Kartu ringkas dicari dari payload-nya, kartu penuh dari isi kolom teksnya. */
function cardByText(editor, text) {
    return [...editor.win.scriptEditorArea.querySelectorAll('.dialogue-entry-card')].find(card => {
        const field = card.querySelector('textarea[data-key="text"]');
        return field ? field.value === text : JSON.parse(card.dataset.rawEntry || '{}').text === text;
    });
}

function expandCard(editor, text) {
    cardByText(editor, text).querySelector('.compact-entry-open').click();
}

async function openLarge(t) {
    const env = setup(t, null, largeScript());
    const editor = open(t, env);
    await editor.open('Bab 1');
    assert.equal(editor.win._vnEditorCompactMode, true, 'Loader produk harus memilih mode ringkas.');
    return { env, editor };
}

test('R1: chapter besar, kartu ringkas yang dibuka mengubah bentuk ekstraksi tanpa langkah Undo baru dan tanpa memotong Redo', async (t) => {
    const { editor } = await openLarge(t);
    const textOf = (index) => editor.kumpulkan()[index + 1].text;

    expandCard(editor, 'Isi 1');
    await branchAtA(editor, 'Isi 1');
    assert.equal(textOf(1), 'Versi A');
    assert.equal(doc(editor).undoDepth, 1);

    const before = editor.kumpulkan();
    expandCard(editor, 'Isi 5');
    const after = editor.kumpulkan();
    assert.equal(before[6].speaker, '  Rin  ');
    assert.equal(after[6].speaker, 'Rin', 'Prasyarat: kartu penuh memang mengekstrak bentuk lain.');
    await wait(HISTORY_SETTLE_MS);
    assert.deepEqual([doc(editor).undoDepth, doc(editor).redoDepth, doc(editor).pending], [1, 1, false],
        'Membuka kartu bukan suntingan.');
    cardByText(editor, 'Isi 5').querySelector('.compact-entry-collapse').click();
    assert.equal(cardByText(editor, 'Isi 5').dataset.compactEntry, 'true');
    assert.deepEqual([doc(editor).undoDepth, doc(editor).redoDepth, doc(editor).pending], [1, 1, false],
        'Meringkas kartu lagi juga bukan suntingan.');

    const redo = button(editor, 'redo-script-btn');
    assert.equal(redo.disabled, false);
    redo.click();
    assert.equal(textOf(1), 'Versi B', 'Redo tetap ke cabang B.');
    assert.deepEqual([doc(editor).undoDepth, doc(editor).redoDepth], [2, 0]);
    button(editor, 'undo-script-btn').click();
    assert.equal(textOf(1), 'Versi A');
    button(editor, 'undo-script-btn').click();
    assert.equal(textOf(1), 'Isi 1');
    assert.equal(button(editor, 'undo-script-btn').disabled, true);
});

// Kartu harus dibuka dulu sebelum kolomnya bisa diset kode, dan render Undo
// meringkas semua kartu lagi. Kalau pergantian bentuk cuma dicatat sebagai penanda
// sampai ekstraksi berikutnya, nilai itu ikut dimaafkan dan Redo ke Versi B selamat
// walau Versi C sudah disimpan.
test('R1: chapter besar, kartu dibuka sesudah Undo lalu nilainya diset kode tanpa event: Simpan memotong cabang Redo lama', async (t) => {
    const { env, editor } = await openLarge(t);
    expandCard(editor, 'Isi 1');
    await branchAtA(editor, 'Isi 1');
    assert.equal(cardByText(editor, 'Versi A').dataset.compactEntry, 'true', 'Prasyarat: render Undo meringkas kartunya lagi.');

    expandCard(editor, 'Versi A');
    assert.deepEqual([doc(editor).undoDepth, doc(editor).redoDepth], [1, 1], 'Membuka kartu sendiri belum memotong Redo.');
    setByCode(editor, 'Versi A', 'Versi C, diset kode.');
    await savedThroughButton(editor);
    assert.equal(disk(env)[2].text, 'Versi C, diset kode.');
    assert.deepEqual([doc(editor).undoDepth, doc(editor).redoDepth, doc(editor).dirty], [1, 0, false]);
    const redo = button(editor, 'redo-script-btn');
    assert.equal(redo.disabled, true);
    redo.click();
    assert.equal(editor.kumpulkan()[2].text, 'Versi C, diset kode.', 'Versi B tidak kembali menimpa isi tersimpan.');
});

// Urutan kebalikannya: nilai diset kode lebih dulu, baru kartu lain yang bentuk
// ekstraksinya beda dibuka. Sinkron yang cuma ada SESUDAH pergantian akan menelan
// keduanya sebagai bentuk kartu.
test('R1: chapter besar, nilai yang diset kode sebelum kartu lain dibuka tetap memotong Redo; bentuk kartu yang dibuka tidak membuka langkah', async (t) => {
    const { env, editor } = await openLarge(t);
    expandCard(editor, 'Isi 1');
    await branchAtA(editor, 'Isi 1');

    editor.win.scriptEditorArea.querySelector('.phase-name-input').value = 'Pembuka, diset kode';
    expandCard(editor, 'Isi 5');
    assert.deepEqual([doc(editor).undoDepth, doc(editor).redoDepth, doc(editor).pending], [1, 0, false],
        'Nilai fase masuk sebagai isi baru sebelum kartunya berganti.');
    await savedThroughButton(editor);
    const saved = disk(env);
    assert.equal(saved[0].name, 'Pembuka, diset kode');
    assert.equal(saved[2].text, 'Versi A');
    assert.equal(saved[6].speaker, 'Rin');
    assert.deepEqual([doc(editor).undoDepth, doc(editor).redoDepth, doc(editor).dirty], [1, 0, false]);

    button(editor, 'undo-script-btn').click();
    const source = editor.kumpulkan();
    assert.deepEqual([source[0].name, source[2].text], ['Pembuka', 'Isi 1'], 'Satu Undo kembali ke isi saat dibuka.');
    assert.equal(button(editor, 'undo-script-btn').disabled, true);
});

test('pemulihan draft VN-07 A di atas dokumen: satu langkah di atas sumber; cadangan, Simpan, dan Undo membaca keadaan dokumen yang sama', async (t) => {
    const env = setup(t);
    const first = open(t, env);
    await first.open('Bab 1');
    first.ketikDi('Apa kabar?', 'Draft lama');
    await first.waitBackup();
    const [file] = draftFiles(env);

    const next = restart(env);
    const second = open(t, next.env, next.svc);
    await second.open('Bab 1');
    assert.equal(second.dialogOpen(), true);
    const beforeRestore = doc(second);
    second.click('script-draft-restore');
    await second.waitFor(() => !second.dialogOpen() && second.state().state === 'owner', 'pemulihan selesai');
    await wait(HISTORY_SETTLE_MS);
    const restored = doc(second);
    assert.equal(restored.generation, beforeRestore.generation, 'Pemulihan memakai dokumen yang sama, bukan memuat ulang.');
    assert.equal(restored.undoDepth, 1, 'Draft adalah satu langkah di atas sumber.');
    assert.equal(restored.redoDepth, 0);
    assert.equal(restored.dirty, true);
    assert.ok(restored.revision > beforeRestore.revision);

    // Ketikan sesudah dipulihkan: cadangan berikutnya dan Simpan membaca isi yang sama.
    second.ketikDi('Draft lama', 'Draft lama, ditambah.');
    await second.waitBackup();
    const backedUp = readDraftFile(env, file).content;
    assert.equal(backedUp[2].text, 'Draft lama, ditambah.');
    await savedThroughButton(second);
    assert.deepEqual(lastSavePayload(second).scriptContent, backedUp, 'Cadangan dan Simpan memotret keadaan dokumen yang sama.');
    await second.waitFor(() => draftFiles(env).length === 0, 'draft selesai sesudah Simpan');
    assert.equal(second.dirty(), false);

    const undo = button(second, 'undo-script-btn');
    undo.click();
    assert.deepEqual(texts(second), ['Halo dunia.', 'Draft lama', 'Selesai.']);
    undo.click();
    assert.deepEqual(texts(second), ['Halo dunia.', 'Apa kabar?', 'Selesai.'], 'Undo terakhir kembali ke sumber.');
    assert.equal(undo.disabled, true);
    assert.equal(second.dirty(), true, 'Sumber lama bukan lagi isi di disk.');
});
