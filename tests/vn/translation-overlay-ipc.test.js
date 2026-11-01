// VN-05 C5: pintu IPC pertukaran overlay terjemahan di atas perakitan produk.
//
// Yang dibuktikan: alur ekspor -> sunting -> impor -> diagnosis -> simpan berjalan
// lewat handler produk dan berujung pada reader C2; dialog hanya memilih path;
// handle/revisi berasal dari pembacaan yang melandasi kandidat; konflik, dialog
// batal, input rusak, dokumen yang berganti selama await, dan sumber tanpa ID
// tidak menulis apa pun. Semua fixture di direktori sementara milik test.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { buatWorkspaceNovel } = require('./helpers/novel-crud-sandbox');
const { sourceChapter } = require('./helpers/translation-overlay-fixture');
const {
    scriptedDialog, byteInventory, inventoryChanges, sourceWithoutIds, translateMaterial
} = require('./helpers/translation-exchange-fixture');
const { engineDir } = require('./helpers/paths');
const { readChapterScript } = require(path.join(engineDir, 'chapter-script-reader.js'));
const renamePreview = require(path.join(engineDir, 'rename-preview.js'));
const { pathToFileURL } = require('node:url');

const NOVEL = 'Novel Overlay';
const CHAPTER = 'Bab 1';
const OVERLAY_KEY = NOVEL + '/' + CHAPTER + '/locales/en.overlay.json';

const EDITS = {
    e_dlg1: { text: 'Hello world.' },
    e_dlg2: { text: 'Hi there.', speaker: 'Rin (EN)' },
    e_choice1: { text: 'Where to?', choicesText: ['Left', 'Right'] }
};

function legacyEnglish(source) {
    return source.map((entry) => {
        const copy = JSON.parse(JSON.stringify(entry));
        if (typeof copy.text === 'string') copy.text = '[LEGACY] ' + copy.text;
        return copy;
    });
}

function setup(t, options = {}) {
    const scripted = scriptedDialog();
    const workspace = buatWorkspaceNovel({ dialog: scripted.dialog });
    t.after(() => workspace.bersihkan());
    const source = options.source || sourceChapter();
    workspace.siapkanChapter(NOVEL, CHAPTER, source);
    workspace.siapkanTerjemahan(NOVEL, CHAPTER, 'en', legacyEnglish(source));
    const exchangeDir = path.join(workspace.workDir, 'pertukaran');
    fs.mkdirSync(exchangeDir, { recursive: true });
    const chapterDir = path.join(workspace.akar, NOVEL, CHAPTER);
    const call = (channel, payload, event) => workspace.handlers[channel](event || workspace.eventEditor, payload);
    return { workspace, scripted, exchangeDir, chapterDir, call };
}

async function open(ctx, lang = 'en') {
    const opened = await ctx.call('translation-overlay:open', { storyTitle: NOVEL, chapterName: CHAPTER, lang });
    assert.equal(opened.success, true, JSON.stringify(opened));
    return opened;
}

// Ekspor lewat handler produk, lalu sunting hasilnya seperti penerjemah dan
// simpan ke berkas lain yang nanti dipilih dialog impor.
async function exportAndTranslate(ctx, generation, edits, name) {
    const exportPath = path.join(ctx.exchangeDir, (name || 'bahan') + '.json');
    ctx.scripted.saveTo(exportPath);
    const exported = await ctx.call('translation-overlay:export', { generation });
    assert.equal(exported.success, true, JSON.stringify(exported));
    const material = JSON.parse(fs.readFileSync(exportPath, 'utf8'));
    const translated = translateMaterial(material, edits);
    const resultPath = path.join(ctx.exchangeDir, (name || 'bahan') + '-hasil.json');
    fs.writeFileSync(resultPath, JSON.stringify(translated, null, 2), 'utf8');
    return { exportPath, resultPath, material, translated };
}

async function importFile(ctx, generation, filePath) {
    ctx.scripted.openFrom(filePath);
    return ctx.call('translation-overlay:import', { generation });
}

test('alur ekspor, sunting, impor, diagnosis, simpan berakhir di reader C2 dengan terjemahan yang sama', async (t) => {
    const ctx = setup(t);
    const before = byteInventory(ctx.workspace.akar);
    const opened = await open(ctx);
    assert.equal(opened.material.overlayState, 'absent');
    assert.equal(opened.material.exchange.ready, true);
    const generation = opened.document.generation;

    // Path kiriman renderer diabaikan: yang menentukan lokasi cuma dialog.
    const exportPath = path.join(ctx.exchangeDir, 'bahan.json');
    ctx.scripted.saveTo(exportPath);
    const exported = await ctx.call('translation-overlay:export', {
        generation, filePath: path.join(ctx.chapterDir, 'locales', 'en.overlay.json')
    });
    assert.equal(exported.success, true, JSON.stringify(exported));
    assert.equal(exported.records, 3);
    assert.ok(fs.existsSync(exportPath));
    assert.deepEqual(inventoryChanges(before, byteInventory(ctx.workspace.akar)), [],
        'Ekspor tidak boleh menulis apa pun di pohon novel, termasuk overlay.');

    const material = JSON.parse(fs.readFileSync(exportPath, 'utf8'));
    const translated = translateMaterial(material, EDITS);
    const resultPath = path.join(ctx.exchangeDir, 'hasil.json');
    fs.writeFileSync(resultPath, JSON.stringify(translated, null, 2), 'utf8');

    const imported = await importFile(ctx, generation, resultPath);
    assert.equal(imported.success, true, JSON.stringify(imported));
    assert.ok(imported.candidate, 'Kandidat siap harus terbit.');
    assert.equal(imported.diagnosis.ready, true);
    assert.equal(imported.diagnosis.stats.valid, 3);
    assert.equal(imported.diagnosis.missingTranslatable, 0);
    const row = imported.diagnosis.rows.find(item => item.entryId === 'e_dlg1');
    assert.equal(row.source.text, 'Halo dunia.');
    assert.equal(row.candidate.text, 'Hello world.');
    assert.deepEqual(inventoryChanges(before, byteInventory(ctx.workspace.akar)), [],
        'Impor hanya menyiapkan kandidat; tidak ada yang tersimpan sebelum Simpan.');

    const saved = await ctx.call('translation-overlay:save', { generation, candidateId: imported.candidate.id });
    assert.equal(saved.success, true, JSON.stringify(saved));
    assert.equal(saved.reader.overlayUsed, true);
    assert.equal(saved.reader.provenance, 'overlay');
    assert.equal(saved.material.overlayState, 'present');
    assert.deepEqual(inventoryChanges(before, byteInventory(ctx.workspace.akar)), [OVERLAY_KEY],
        'Satu-satunya byte yang berubah adalah overlay yang disetujui; sumber dan legacy utuh.');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(ctx.chapterDir, 'locales', 'en.overlay.json'), 'utf8')),
        translated, 'Envelope yang ditinjau ditulis apa adanya.');

    const read = readChapterScript({ chapterDir: ctx.chapterDir, language: 'en' });
    assert.equal(read.provenance, 'overlay');
    const byId = new Map(read.script.map(entry => [entry.entryId, entry]));
    assert.equal(byId.get('e_dlg1').text, 'Hello world.');
    assert.equal(byId.get('e_dlg2').speaker, 'Rin (EN)');
    assert.deepEqual(byId.get('e_choice1').choices.map(option => option.text), ['Left', 'Right']);
    assert.equal(byId.get('e_choice1').choices[0].jump, 'kiri', 'Alur tetap milik sumber.');
});

test('pemanggil asing, dokumen yang sudah ditutup, dan generasi lama tidak bisa memakai pintu overlay', async (t) => {
    const ctx = setup(t);
    const editorUrl = pathToFileURL(renamePreview.EDITOR_PAGE_PATH).href;
    const iframe = Object.assign({}, ctx.workspace.eventEditor, { senderFrame: { parent: {}, routingId: 2 } });
    const foreignPage = {
        sender: { id: ctx.workspace.eventEditor.sender.id, isDestroyed: () => false, getURL: () => 'https://contoh.invalid/' },
        senderFrame: { parent: null, routingId: 1 }
    };
    const otherWindow = {
        sender: { id: 7, isDestroyed: () => false, getURL: () => editorUrl },
        senderFrame: { parent: null, routingId: 1 }
    };
    for (const event of [iframe, foreignPage, otherWindow]) {
        const rejected = await ctx.call('translation-overlay:open',
            { storyTitle: NOVEL, chapterName: CHAPTER, lang: 'en' }, event);
        assert.equal(rejected.success, false);
        assert.ok(rejected.issues.some(item => item.code === 'PEMANGGIL_BUKAN_EDITOR'), JSON.stringify(rejected));
    }

    const opened = await open(ctx);
    const generation = opened.document.generation;
    const { resultPath } = await exportAndTranslate(ctx, generation, EDITS);
    const imported = await importFile(ctx, generation, resultPath);
    const candidateId = imported.candidate.id;

    const foreignSave = await ctx.call('translation-overlay:save', { generation, candidateId }, iframe);
    assert.ok(foreignSave.issues.some(item => item.code === 'PEMANGGIL_BUKAN_EDITOR'));

    // Membuka bahasa lain menerbitkan generasi baru; permintaan generasi lama gugur.
    await open(ctx, 'ja');
    const stale = await ctx.call('translation-overlay:save', { generation, candidateId });
    assert.equal(stale.success, false);
    assert.ok(stale.issues.some(item => item.code === 'DOKUMEN_OVERLAY_BERGANTI'), JSON.stringify(stale));

    await ctx.call('translation-overlay:close');
    const closed = await ctx.call('translation-overlay:save', { generation, candidateId });
    assert.ok(closed.issues.some(item => item.code === 'KONTEKS_OVERLAY_BELUM_TERIKAT'), JSON.stringify(closed));
    assert.equal(fs.existsSync(path.join(ctx.chapterDir, 'locales')), false);
});

test('konflik sumber menahan kandidat sampai baca ulang eksplisit, dan sidik basi tidak disegarkan', async (t) => {
    const ctx = setup(t);
    const opened = await open(ctx);
    const generation = opened.document.generation;
    const { resultPath, translated } = await exportAndTranslate(ctx, generation, EDITS);
    const imported = await importFile(ctx, generation, resultPath);
    const candidateId = imported.candidate.id;

    // Penulis lain mengubah teks e_dlg1 di script.json setelah kandidat ditinjau.
    const changed = sourceChapter();
    changed[1].text = 'Halo dunia yang baru.';
    ctx.workspace.siapkanChapter(NOVEL, CHAPTER, changed);
    const afterExternal = byteInventory(ctx.workspace.akar);

    for (let attempt = 0; attempt < 2; attempt++) {
        const conflict = await ctx.call('translation-overlay:save', { generation, candidateId });
        assert.equal(conflict.success, false);
        assert.equal(conflict.needsReread, true);
        assert.equal(conflict.candidateId, candidateId);
        assert.ok(conflict.issues.some(item => item.code === 'REVISI_SUMBER_BERUBAH'), JSON.stringify(conflict));
    }
    assert.deepEqual(inventoryChanges(afterExternal, byteInventory(ctx.workspace.akar)), [],
        'Mengulang simpan tidak boleh diam-diam memakai revisi terbaru.');

    const reread = await ctx.call('translation-overlay:reread', { generation, candidateId });
    assert.equal(reread.success, true, JSON.stringify(reread));
    assert.equal(reread.candidate.id, candidateId);
    assert.notEqual(reread.material.readingId, opened.material.readingId);
    assert.equal(reread.diagnosis.stats.stale, 1);
    assert.equal(reread.diagnosis.rows.find(row => row.entryId === 'e_dlg1').status, 'stale');
    assert.deepEqual(inventoryChanges(afterExternal, byteInventory(ctx.workspace.akar)), [],
        'Baca ulang hanya meninjau ulang, tidak menyimpan.');

    const saved = await ctx.call('translation-overlay:save', { generation, candidateId });
    assert.equal(saved.success, true, JSON.stringify(saved));
    const onDisk = JSON.parse(fs.readFileSync(path.join(ctx.chapterDir, 'locales', 'en.overlay.json'), 'utf8'));
    assert.deepEqual(onDisk, translated, 'Hash basi ditulis apa adanya, bukan disegarkan.');
    const read = readChapterScript({ chapterDir: ctx.chapterDir, language: 'en' });
    const byId = new Map(read.script.map(entry => [entry.entryId, entry]));
    assert.equal(byId.get('e_dlg1').text, 'Halo dunia yang baru.', 'Entri basi memakai teks sumber.');
    assert.equal(byId.get('e_dlg2').text, 'Hi there.');
});

test('overlay yang lahir dari penulis lain sejak pembacaan tidak ditimpa sebelum baca ulang', async (t) => {
    const ctx = setup(t);
    const opened = await open(ctx);
    const generation = opened.document.generation;
    const { resultPath, material } = await exportAndTranslate(ctx, generation, EDITS);
    const imported = await importFile(ctx, generation, resultPath);

    // Penulis lain menyimpan overlay lewat layanan produk yang sama.
    const otherRead = ctx.workspace.overlayStore.readOverlayMaterial({ storyTitle: NOVEL, chapter: CHAPTER, lang: 'en' });
    const other = translateMaterial(material, { e_dlg1: { text: 'Other writer.' } });
    const otherSave = ctx.workspace.overlayStore.saveOverlay({
        storyTitle: NOVEL, chapter: CHAPTER, lang: 'en', overlay: other,
        sourceRevision: otherRead.source.revision, overlayRevision: otherRead.overlay.revision, handle: otherRead.handle
    });
    assert.equal(otherSave.ok, true, JSON.stringify(otherSave));
    const overlayPath = path.join(ctx.chapterDir, 'locales', 'en.overlay.json');
    const otherBytes = fs.readFileSync(overlayPath, 'utf8');

    const conflict = await ctx.call('translation-overlay:save', { generation, candidateId: imported.candidate.id });
    assert.equal(conflict.success, false);
    assert.equal(conflict.needsReread, true);
    assert.ok(conflict.issues.some(item => item.code === 'DOKUMEN_SUDAH_ADA'), JSON.stringify(conflict));
    assert.equal(fs.readFileSync(overlayPath, 'utf8'), otherBytes);

    const reread = await ctx.call('translation-overlay:reread', { generation, candidateId: imported.candidate.id });
    assert.equal(reread.material.overlayState, 'present');
    assert.equal(reread.material.current.stats.valid, 3, 'Tinjauan ulang memperlihatkan overlay yang sekarang ada.');
    const saved = await ctx.call('translation-overlay:save', { generation, candidateId: imported.candidate.id });
    assert.equal(saved.success, true, JSON.stringify(saved));
    assert.match(fs.readFileSync(overlayPath, 'utf8'), /Hello world\./);
});

test('dialog batal, JSON rusak, field asing, bahasa salah, dan ekspor ke folder novel tidak menulis apa pun', async (t) => {
    const ctx = setup(t);
    const before = byteInventory(ctx.workspace.akar);
    const opened = await open(ctx);
    const generation = opened.document.generation;
    const { resultPath, translated } = await exportAndTranslate(ctx, generation, EDITS);
    const exchangeBefore = byteInventory(ctx.exchangeDir);

    ctx.scripted.cancel();
    const exportCanceled = await ctx.call('translation-overlay:export', { generation });
    assert.equal(exportCanceled.canceled, true);
    ctx.scripted.cancel();
    const importCanceled = await ctx.call('translation-overlay:import', { generation });
    assert.equal(importCanceled.canceled, true);
    assert.deepEqual(inventoryChanges(exchangeBefore, byteInventory(ctx.exchangeDir)), []);

    const brokenPath = path.join(ctx.exchangeDir, 'rusak.json');
    fs.writeFileSync(brokenPath, '{ "overlayFormatVersion": 1, "lang": ', 'utf8');
    const broken = await importFile(ctx, generation, brokenPath);
    assert.equal(broken.success, false);
    assert.ok(broken.issues.some(item => item.code === 'IMPOR_JSON_RUSAK'));

    const foreign = JSON.parse(JSON.stringify(translated));
    foreign.records[0].jump = 'kanan';
    foreign.command = 'hapus';
    const foreignPath = path.join(ctx.exchangeDir, 'asing.json');
    fs.writeFileSync(foreignPath, JSON.stringify(foreign), 'utf8');
    const rejected = await importFile(ctx, generation, foreignPath);
    assert.equal(rejected.success, true);
    assert.equal(rejected.candidate, null, 'Field asing tidak boleh menerbitkan kandidat.');
    assert.equal(rejected.diagnosis.formatValid, false);
    const codes = rejected.diagnosis.errors.map(item => item.code);
    assert.ok(codes.includes('RECORD_FIELD_ASING') && codes.includes('ENVELOPE_FIELD_ASING'), JSON.stringify(codes));

    const wrongLang = Object.assign({}, translated, { lang: 'ja' });
    const wrongPath = path.join(ctx.exchangeDir, 'bahasa-salah.json');
    fs.writeFileSync(wrongPath, JSON.stringify(wrongLang), 'utf8');
    const mismatch = await importFile(ctx, generation, wrongPath);
    assert.equal(mismatch.candidate, null);
    assert.ok(mismatch.diagnosis.errors.some(item => item.code === 'IMPORT_LANG_TIDAK_COCOK'));

    const unknown = await ctx.call('translation-overlay:save', { generation, candidateId: 'karangan-renderer' });
    assert.ok(unknown.issues.some(item => item.code === 'KANDIDAT_TIDAK_DIKENAL'));

    const insideTree = path.join(ctx.chapterDir, 'locales', 'en.overlay.json');
    ctx.scripted.saveTo(insideTree);
    const intoNovel = await ctx.call('translation-overlay:export', { generation });
    assert.equal(intoNovel.success, false);
    assert.ok(intoNovel.issues.some(item => item.code === 'EKSPOR_DI_DALAM_FOLDER_NOVEL'));

    assert.deepEqual(inventoryChanges(before, byteInventory(ctx.workspace.akar)), []);
});

test('dokumen yang berganti selama dialog terbuka tidak menerima ekspor maupun kandidat', async (t) => {
    const ctx = setup(t);
    const first = await open(ctx);
    const { resultPath } = await exportAndTranslate(ctx, first.document.generation, EDITS);
    const exchangeBefore = byteInventory(ctx.exchangeDir);

    const heldExport = ctx.scripted.hold();
    const exportPending = ctx.call('translation-overlay:export', { generation: first.document.generation });
    await heldExport.opened;
    const second = await open(ctx, 'ja');
    heldExport.resolve({ canceled: false, filePath: path.join(ctx.exchangeDir, 'telat.json') });
    const exportLate = await exportPending;
    assert.equal(exportLate.success, false);
    assert.equal(exportLate.stale, true);
    assert.deepEqual(inventoryChanges(exchangeBefore, byteInventory(ctx.exchangeDir)), []);

    const heldImport = ctx.scripted.hold();
    const importPending = ctx.call('translation-overlay:import', { generation: second.document.generation });
    await heldImport.opened;
    await ctx.call('translation-overlay:close');
    heldImport.resolve({ canceled: false, filePaths: [resultPath] });
    const importLate = await importPending;
    assert.equal(importLate.success, false);
    assert.equal(importLate.stale, true);
    assert.equal(importLate.candidate, undefined);
    assert.equal(fs.existsSync(path.join(ctx.chapterDir, 'locales')), false);
});

test('sumber tanpa ID sah ditahan sebelum dialog, tanpa menerbitkan ID atau menulis berkas', async (t) => {
    const ctx = setup(t, { source: sourceWithoutIds() });
    const before = byteInventory(ctx.workspace.akar);
    const opened = await open(ctx);
    const exchange = opened.material.exchange;
    assert.equal(exchange.ready, false);
    assert.equal(exchange.identityRequired, true);
    assert.match(exchange.message, /penyiapan identitas/);
    assert.doesNotMatch(exchange.message, /satu per satu/);

    const exported = await ctx.call('translation-overlay:export', { generation: opened.document.generation });
    const imported = await ctx.call('translation-overlay:import', { generation: opened.document.generation });
    for (const held of [exported, imported]) {
        assert.equal(held.success, false);
        assert.equal(held.held, true);
        assert.equal(held.identityRequired, true);
    }
    assert.equal(ctx.scripted.calls.length, 0, 'Dialog tidak dibuka untuk sumber yang ditahan.');
    assert.deepEqual(inventoryChanges(before, byteInventory(ctx.workspace.akar)), [],
        'script.json tidak diberi ID dan overlay tidak dibuat.');
});

test('kandidat lain yang ditinjau sebelum simpan wajib dibaca ulang, bukan menumpang pembacaan baru', async (t) => {
    const ctx = setup(t);
    const opened = await open(ctx);
    const generation = opened.document.generation;
    const first = await exportAndTranslate(ctx, generation, EDITS, 'pertama');
    const second = await exportAndTranslate(ctx, generation, { e_dlg1: { text: 'Second version.' } }, 'kedua');
    const importedA = await importFile(ctx, generation, first.resultPath);
    const importedB = await importFile(ctx, generation, second.resultPath);
    assert.equal(importedA.candidate.readingId, importedB.candidate.readingId);

    const savedA = await ctx.call('translation-overlay:save', { generation, candidateId: importedA.candidate.id });
    assert.equal(savedA.success, true, JSON.stringify(savedA));
    const overlayPath = path.join(ctx.chapterDir, 'locales', 'en.overlay.json');
    const bytesA = fs.readFileSync(overlayPath, 'utf8');

    const staleB = await ctx.call('translation-overlay:save', { generation, candidateId: importedB.candidate.id });
    assert.equal(staleB.success, false);
    assert.equal(staleB.needsReread, true);
    assert.ok(staleB.issues.some(item => item.code === 'KANDIDAT_PEMBACAAN_LAMA'), JSON.stringify(staleB));
    assert.equal(fs.readFileSync(overlayPath, 'utf8'), bytesA);

    const reread = await ctx.call('translation-overlay:reread', { generation, candidateId: importedB.candidate.id });
    assert.equal(reread.candidate.readingId, reread.material.readingId);
    const savedB = await ctx.call('translation-overlay:save', { generation, candidateId: importedB.candidate.id });
    assert.equal(savedB.success, true, JSON.stringify(savedB));
    assert.match(fs.readFileSync(overlayPath, 'utf8'), /Second version\./);
});
