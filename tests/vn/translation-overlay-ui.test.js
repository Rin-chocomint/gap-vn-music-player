// VN-05 C5: panel overlay terjemahan lewat callback tombol produk sampai byte di
// disk. DOM dari vnManager.html asli (jsdom), IPC diteruskan ke handler produk di
// direktori sementara milik test; dialog hanya memilih path.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { buatWorkspaceNovel } = require('./helpers/novel-crud-sandbox');
const { sourceChapter } = require('./helpers/translation-overlay-fixture');
const {
    scriptedDialog, byteInventory, inventoryChanges, sourceWithoutIds, translateMaterial
} = require('./helpers/translation-exchange-fixture');
const { createOverlayEditor } = require('./helpers/translation-overlay-dom');
const { engineDir } = require('./helpers/paths');
const { readChapterScript } = require(path.join(engineDir, 'chapter-script-reader.js'));

const NOVEL = 'Novel Panel';
const CHAPTER = 'Bab 1';
const CHAPTER_TWO = 'Bab 2';
const HOSTILE = '<img src=x onerror="window.__overlayXss = 1">Hello world.';

function setup(t, options = {}) {
    const scripted = scriptedDialog();
    const workspace = buatWorkspaceNovel({ dialog: scripted.dialog });
    t.after(() => workspace.bersihkan());
    const source = options.source || sourceChapter();
    workspace.siapkanChapter(NOVEL, CHAPTER, source);
    workspace.siapkanChapter(NOVEL, CHAPTER_TWO, source);
    workspace.siapkanTerjemahan(NOVEL, CHAPTER, 'en', source.map((entry) => {
        const copy = JSON.parse(JSON.stringify(entry));
        if (typeof copy.text === 'string') copy.text = '[LEGACY] ' + copy.text;
        return copy;
    }));
    const exchangeDir = path.join(workspace.workDir, 'pertukaran');
    fs.mkdirSync(exchangeDir, { recursive: true });
    const editor = createOverlayEditor({ workspace, novel: NOVEL, chapter: CHAPTER });
    t.after(() => editor.close());
    return { workspace, scripted, exchangeDir, editor };
}

// Ekspor lewat tombol, lalu sunting bahannya seperti penerjemah ke berkas hasil.
async function exportThroughPanel(ctx, edits, name) {
    const exportPath = path.join(ctx.exchangeDir, name + '.json');
    ctx.scripted.saveTo(exportPath);
    ctx.editor.click('trans-overlay-export');
    await ctx.editor.waitFor(() => /diekspor/.test(ctx.editor.statusText()), 'status ekspor ' + name);
    const translated = translateMaterial(JSON.parse(fs.readFileSync(exportPath, 'utf8')), edits);
    const resultPath = path.join(ctx.exchangeDir, name + '-hasil.json');
    fs.writeFileSync(resultPath, JSON.stringify(translated, null, 2), 'utf8');
    return { resultPath, translated };
}

async function importThroughPanel(ctx, resultPath) {
    ctx.scripted.openFrom(resultPath);
    ctx.editor.click('trans-overlay-import');
    const name = path.basename(resultPath);
    await ctx.editor.waitFor(() => {
        const candidate = ctx.editor.state().candidate;
        return candidate && candidate.fileName === name;
    }, 'kandidat ' + name + ' tampil');
}

test('panel menjalankan ekspor, impor, tinjau, dan simpan; teks impor tampil sebagai teks dan draft legacy utuh', async (t) => {
    const ctx = setup(t);
    const { editor } = ctx;
    const chapterDir = path.join(ctx.workspace.akar, NOVEL, CHAPTER);

    // Draft legacy yang belum disimpan, di tabel yang sama-sama tampil di view ini.
    await editor.win.renderTranslationView();
    const legacyInput = editor.el('trans-tbody').querySelector('textarea, input');
    legacyInput.value = 'Draft legacy belum disimpan';
    legacyInput.dispatchEvent(new editor.win.Event('input', { bubbles: true }));
    assert.equal(editor.win._translationIsDirty(), true);
    const before = byteInventory(ctx.workspace.akar);

    assert.equal(editor.el('trans-overlay-export').disabled, true, 'Ekspor mati sebelum dokumen overlay dibuka.');
    await editor.openLanguage('en');
    assert.match(editor.stateText(), /belum ada untuk chapter ini/);
    assert.equal(editor.el('trans-overlay-export').disabled, false);

    const { resultPath } = await exportThroughPanel(ctx, {
        e_dlg1: { text: HOSTILE },
        e_choice1: { text: 'Where to?', choicesText: ['Left', 'Right'] }
    }, 'bahan');
    assert.deepEqual(inventoryChanges(before, byteInventory(ctx.workspace.akar)), []);

    await importThroughPanel(ctx, resultPath);
    const review = editor.el('trans-overlay-review');
    assert.equal(review.querySelector('img'), null, 'Teks impor tidak boleh dirender sebagai HTML.');
    assert.ok(review.textContent.includes(HOSTILE));
    assert.equal(editor.win.__overlayXss, undefined);
    assert.match(review.textContent, /Belum ada yang disimpan/);
    assert.deepEqual(inventoryChanges(before, byteInventory(ctx.workspace.akar)), [],
        'Impor tidak menyimpan apa pun sebelum Simpan ditekan.');

    editor.click('trans-overlay-save');
    await editor.waitFor(() => editor.state().lastSave && !editor.state().candidate, 'simpan selesai');
    assert.deepEqual(inventoryChanges(before, byteInventory(ctx.workspace.akar)),
        [NOVEL + '/' + CHAPTER + '/locales/en.overlay.json']);
    assert.equal(editor.state().overlayState, 'present');
    assert.match(editor.stateText(), /memakai overlay ini/);

    const read = readChapterScript({ chapterDir, language: 'en' });
    const byId = new Map(read.script.map(entry => [entry.entryId, entry]));
    assert.equal(read.provenance, 'overlay');
    assert.equal(byId.get('e_dlg1').text, HOSTILE);
    assert.deepEqual(byId.get('e_choice1').choices.map(option => option.text), ['Left', 'Right']);

    assert.equal(editor.win._translationIsDirty(), true, 'Draft legacy tetap kotor.');
    assert.equal(legacyInput.value, 'Draft legacy belum disimpan');
});

test('jawaban yang terlambat tidak menyentuh dokumen berikutnya, dan menutup dokumen tidak menulis', async (t) => {
    const ctx = setup(t);
    const { editor } = ctx;
    await editor.openLanguage('en');
    const { resultPath } = await exportThroughPanel(ctx, { e_dlg1: { text: 'Hello world.' } }, 'bahan');
    await importThroughPanel(ctx, resultPath);
    const before = byteInventory(ctx.workspace.akar);

    // Dialog impor menggantung, chapter berganti, lalu dialognya baru dijawab.
    const held = ctx.scripted.hold();
    editor.click('trans-overlay-import');
    await held.opened;
    editor.changeChapter(CHAPTER_TWO);
    held.resolve({ canceled: false, filePaths: [resultPath] });
    await editor.settle();
    assert.equal(editor.state().doc, null);
    assert.equal(editor.state().candidate, null);
    assert.ok(editor.notifications.some(item => /ditutup tanpa disimpan/.test(item.message)));
    assert.deepEqual(inventoryChanges(before, byteInventory(ctx.workspace.akar)), []);

    // Meninggalkan view Terjemahan dengan kandidat terbuka juga tidak menulis.
    await editor.openLanguage('en');
    await importThroughPanel(ctx, resultPath);
    editor.leaveTranslationView();
    assert.equal(editor.state().doc, null);
    assert.deepEqual(inventoryChanges(before, byteInventory(ctx.workspace.akar)), []);

    // Jawaban simpan tertahan, bahasa berganti, lalu jawabannya tiba.
    await editor.openLanguage('en');
    await importThroughPanel(ctx, resultPath);
    editor.holdNextResponse('translation-overlay:save');
    editor.click('trans-overlay-save');
    await editor.waitFor(() => editor.responseHeld('translation-overlay:save'), 'jawaban simpan tertahan');
    await editor.openLanguage('ja');
    editor.releaseResponse('translation-overlay:save');
    await editor.settle();
    const state = editor.state();
    assert.equal(state.doc.lang, 'ja');
    assert.equal(state.overlayState, 'absent');
    assert.equal(state.lastSave, null, 'Hasil simpan "en" tidak dipasang di dokumen "ja".');
    assert.doesNotMatch(editor.stateText(), /Tersimpan dari/);
    assert.ok(editor.notifications.some(item => /tersimpan, tetapi panel sudah berpindah/.test(item.message)));
    assert.deepEqual(inventoryChanges(before, byteInventory(ctx.workspace.akar)),
        [NOVEL + '/' + CHAPTER_TWO + '/locales/en.overlay.json'],
        'Yang tertulis cuma overlay yang disetujui, di chapter yang menyetujuinya.');
});

test('simpan yang selesai hanya mengubah kandidat yang dikirim; impor yang lebih baru tetap ditinjau', async (t) => {
    const ctx = setup(t);
    const { editor } = ctx;
    const overlayPath = path.join(ctx.workspace.akar, NOVEL, CHAPTER, 'locales', 'en.overlay.json');
    await editor.openLanguage('en');
    const first = await exportThroughPanel(ctx, { e_dlg1: { text: 'First version.' } }, 'pertama');
    const second = await exportThroughPanel(ctx, { e_dlg1: { text: 'Second version.' } }, 'kedua');
    await importThroughPanel(ctx, first.resultPath);

    editor.holdNextResponse('translation-overlay:save');
    editor.click('trans-overlay-save');
    await editor.waitFor(() => editor.responseHeld('translation-overlay:save'), 'jawaban simpan tertahan');
    await importThroughPanel(ctx, second.resultPath);
    editor.releaseResponse('translation-overlay:save');
    await editor.waitFor(() => editor.state().lastSave, 'hasil simpan pertama terpasang');

    const state = editor.state();
    assert.equal(state.lastSave.fileName, 'pertama-hasil.json');
    assert.equal(state.candidate.fileName, 'kedua-hasil.json', 'Impor yang lebih baru tetap ditinjau.');
    assert.equal(state.candidate.state, 'review');
    assert.match(fs.readFileSync(overlayPath, 'utf8'), /First version\./);

    editor.click('trans-overlay-save');
    await editor.waitFor(() => !editor.state().candidate, 'kandidat kedua tersimpan');
    assert.match(fs.readFileSync(overlayPath, 'utf8'), /Second version\./);
});

test('konflik sumber menampilkan Baca ulang yang eksplisit dan kandidat tidak hilang', async (t) => {
    const ctx = setup(t);
    const { editor } = ctx;
    const overlayPath = path.join(ctx.workspace.akar, NOVEL, CHAPTER, 'locales', 'en.overlay.json');
    await editor.openLanguage('en');
    const { resultPath } = await exportThroughPanel(ctx, { e_dlg1: { text: 'Hello world.' } }, 'bahan');
    await importThroughPanel(ctx, resultPath);

    const changed = sourceChapter();
    changed[2].text = 'Halo lagi.';
    ctx.workspace.siapkanChapter(NOVEL, CHAPTER, changed);

    editor.click('trans-overlay-save');
    await editor.waitFor(() => editor.state().candidate && editor.state().candidate.needsReread, 'konflik tampil');
    assert.equal(fs.existsSync(overlayPath), false);
    assert.equal(editor.el('trans-overlay-save').disabled, true, 'Simpan dikunci sampai baca ulang.');
    assert.match(editor.reviewText(), /REVISI_SUMBER_BERUBAH/);
    assert.match(editor.reviewText(), /Kandidat ini tetap dipegang/);

    editor.click('trans-overlay-reread');
    await editor.waitFor(() => editor.state().candidate && !editor.state().candidate.needsReread, 'tinjauan ulang');
    assert.equal(fs.existsSync(overlayPath), false, 'Baca ulang tidak menyimpan.');
    assert.equal(editor.el('trans-overlay-review').querySelector('tr[data-status="stale"] td:nth-child(2)').textContent,
        'e_dlg2', 'Entri yang sumbernya berubah tampil basi.');

    editor.click('trans-overlay-save');
    await editor.waitFor(() => !editor.state().candidate, 'kandidat tersimpan sesudah tinjau ulang');
    assert.match(fs.readFileSync(overlayPath, 'utf8'), /Hello world\./);
});

test('sumber tanpa ID menahan ekspor dan impor di panel tanpa menulis apa pun', async (t) => {
    const ctx = setup(t, { source: sourceWithoutIds() });
    const { editor } = ctx;
    const before = byteInventory(ctx.workspace.akar);
    await editor.openLanguage('en');
    assert.match(editor.stateText(), /penyiapan identitas chapter/);
    assert.equal(editor.el('trans-overlay-export').disabled, true);
    assert.equal(editor.el('trans-overlay-import').disabled, true);
    editor.el('trans-overlay-export').click();
    editor.el('trans-overlay-import').click();
    await editor.settle();
    assert.equal(ctx.scripted.calls.length, 0);
    assert.equal(editor.invocations.filter(item => /translation-overlay:(export|import)/.test(item.channel)).length, 0);
    assert.deepEqual(inventoryChanges(before, byteInventory(ctx.workspace.akar)), []);
});
