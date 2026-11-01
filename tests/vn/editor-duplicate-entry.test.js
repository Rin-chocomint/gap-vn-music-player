// VN-05: tombol "Duplikat Entri ini" di editor naskah dan identitas salinannya.
//
// Kriteria roadmap-nya "duplicate mendapat ID baru", dan yang diuji di sini tombol
// produknya, bukan duplicateEntry() langsung: celahnya justru tombol yang tidak
// pernah memanggil helper itu. Kartu dirender editor asli, tombolnya ditekan lewat
// event click sungguhan sehingga listener delegasi assetManager.js yang menangani,
// lalu hasilnya dibaca collectScriptDataFromEditor() dan payload save-script-content.
//
// Dua jalur kartu yang memang berbeda kodenya: kartu penuh (chapter biasa) dan
// kartu ringkas chapter besar, yang baru punya tombol duplikat sesudah dibuka.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { engineDir, fixturesDir, sharedModulesDir } = require('./helpers/paths');
const { buatEditorDom } = require('./helpers/editor-dom');

const identity = require(path.join(engineDir, 'story-identity.js'));
const { planIdentityMigration } = require(path.join(engineDir, 'identity-migrator.js'));
const { lintScriptParity } = require(path.join(engineDir, 'translation-parity.js'));
const overlayModule = require(path.join(engineDir, 'translation-overlay.js'));

const { ENTRY_ID_FIELD } = identity;
// Entri nomor 9 fixture: dialogue di dalam label "Blok Ulang" yang membawa field
// milik extension. Nomor 7 dialogue ber-Unicode (kanji, emoji, combining mark).
const EXTENSION_INDEX = 9;
const UNICODE_INDEX = 7;

function legacyFixture() {
    return JSON.parse(fs.readFileSync(path.join(fixturesDir, 'identitas-legacy.json'), 'utf8'));
}

function stableScript() {
    let counter = 0;
    const plan = planIdentityMigration({ script: legacyFixture() }, {
        generateEntryId: () => 'e_' + String(++counter).padStart(16, '0'),
        generateChapterId: () => 'c_0000000000000001'
    });
    assert.equal(plan.safeToApply, true, 'Fixture ini harus bisa direncanakan.');
    return plan.candidate.script;
}

function idsOf(script) {
    return script.map(entry => entry && entry[ENTRY_ID_FIELD]);
}

function wait(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// Snapshot history editor ditunda 280 ms sesudah mutasi terakhir (scriptEditor.js).
const HISTORY_SETTLE_MS = 400;

function openEditor(options) {
    return buatEditorDom(Object.assign({ novel: 'Novel Uji', chapter: 'Bab Duplikat', withAssetManager: true }, options));
}

/**
 * Buka chapter lewat loadChapterScript() PRODUK, bukan editor.buka(). Hanya loader
 * yang memasang MutationObserver penanda kotor dan history, jadi test history wajib
 * lewat sini. Tiga global di bawah aslinya jembatan VN.DOM ke window di state.js;
 * state.js sendiri tidak dimuat (lihat editor-dom.js).
 */
async function openThroughLoader(editor, script) {
    const win = editor.win;
    const doc = win.document;
    win.scriptEditorOverlay = doc.getElementById('script-editor-overlay');
    win.editingChapterName = doc.getElementById('editing-chapter-name');
    win.workspaceControlsBar = doc.getElementById('workspace-controls-bar');
    // Editor naskah yang sedang terbuka; openScriptEditor() memasang ini.
    win.scriptEditorOverlay.style.display = 'flex';
    win.eval(fs.readFileSync(path.join(sharedModulesDir, 'mediaPreview.js'), 'utf8'));

    const invoke = win.ipcRenderer.invoke;
    win.ipcRenderer.invoke = function (channel, payload) {
        if (channel === 'get-script-content') {
            editor.permintaanIpc.push({ channel, payload });
            return Promise.resolve({
                success: true, data: JSON.parse(JSON.stringify(script)), revision: 'revisi-dimuat', issues: []
            });
        }
        if (channel === 'get-chapter-assets') {
            // Bentuk jawaban handler produk (asset-manager.js) untuk chapter tanpa aset.
            editor.permintaanIpc.push({ channel, payload });
            return Promise.resolve({ images: [], audios: [], videos: [] });
        }
        return invoke.call(this, channel, payload);
    };
    await win.loadChapterScript(win.currentlyEditing.chapter);
    await wait(HISTORY_SETTLE_MS);
    assert.equal(win._scriptLoadedChapter, win.currentlyEditing.chapter, 'Loader produk harus selesai merender.');
}

function cardById(editor, entryId) {
    return [...editor.win.scriptEditorArea.querySelectorAll('.dialogue-entry-card')]
        .find(card => JSON.parse(card.dataset.rawEntry || '{}')[ENTRY_ID_FIELD] === entryId);
}

function cardByText(editor, text) {
    return [...editor.win.scriptEditorArea.querySelectorAll('.dialogue-entry-card')]
        .find(card => JSON.parse(card.dataset.rawEntry || '{}').text === text);
}

function pressDuplicate(card) {
    const button = card.querySelector('.clone-dialogue-btn');
    assert.ok(button, 'Kartu ini harus punya tombol Duplikat Entri.');
    button.click();
}

function undoSteps(editor) {
    const button = editor.win.document.getElementById('undo-script-btn');
    if (button.disabled) return 0;
    const match = /(\d+) langkah/.exec(button.title);
    return match ? Number(match[1]) : 0;
}

function savePayloads(editor) {
    return editor.permintaanIpc.filter(item => item.channel === 'save-script-content');
}

/** Sumber tetap, salinan tepat sesudahnya dengan isi sama dan entryId baru yang unik. */
function assertFreshCopy(before, after, sourceIndex) {
    assert.equal(after.length, before.length + 1, 'Satu klik menambah tepat satu entri.');
    const source = after[sourceIndex];
    const copy = after[sourceIndex + 1];
    assert.equal(source[ENTRY_ID_FIELD], before[sourceIndex][ENTRY_ID_FIELD], 'Identitas sumber tidak boleh berubah.');
    assert.deepEqual(after.slice(0, sourceIndex + 1), before.slice(0, sourceIndex + 1));
    assert.deepEqual(after.slice(sourceIndex + 2), before.slice(sourceIndex + 1),
        'Entri lain tidak boleh ikut berubah atau diberi identitas baru.');

    assert.ok(identity.isValidEntryId(copy[ENTRY_ID_FIELD]), 'Salinan harus membawa entryId yang sah.');
    assert.notEqual(copy[ENTRY_ID_FIELD], source[ENTRY_ID_FIELD], 'Salinan tidak boleh memakai identitas sumber.');
    assert.equal(idsOf(after).filter(id => id === copy[ENTRY_ID_FIELD]).length, 1,
        'entryId salinan harus unik di seluruh dokumen.');

    const { [ENTRY_ID_FIELD]: sourceId, ...sourceRest } = source;
    const { [ENTRY_ID_FIELD]: copyId, ...copyRest } = copy;
    assert.deepEqual(copyRest, sourceRest, 'Di luar entryId, salinan harus sama persis dengan sumber.');

    const check = identity.validateScriptIdentity(after);
    assert.equal(check.valid, true, check.issues.map(issue => issue.code).join(','));
    assert.equal(check.status, 'stable');
    return copy[ENTRY_ID_FIELD];
}

test('kartu penuh: salinan mendapat entryId baru sampai payload simpan, sumber dan field extension utuh', async () => {
    const script = stableScript();
    const editor = openEditor();
    try {
        await openThroughLoader(editor, script);
        const before = editor.kumpulkan();
        const sourceId = script[EXTENSION_INDEX][ENTRY_ID_FIELD];

        pressDuplicate(cardById(editor, sourceId));
        const after = editor.kumpulkan();
        const copyId = assertFreshCopy(before, after, EXTENSION_INDEX);
        assert.deepEqual(after[EXTENSION_INDEX + 1].muatanExtension, { versi: 2, data: [1, 2, 3] });
        assert.ok(editor.notifikasi.some(n => n.jenis === 'success' && /diduplikasi/.test(n.pesan)));

        const pending = editor.mulaiSimpan();
        const saves = savePayloads(editor);
        assert.equal(saves.length, 1);
        const payload = JSON.parse(JSON.stringify(saves[0].payload));
        assert.equal(payload.baseRevision, 'revisi-dimuat');
        assert.deepEqual(payload.scriptContent, after, 'Payload simpan harus sama dengan isi editor.');
        assert.equal(payload.scriptContent[EXTENSION_INDEX][ENTRY_ID_FIELD], sourceId);
        assert.equal(payload.scriptContent[EXTENSION_INDEX + 1][ENTRY_ID_FIELD], copyId);
        editor.selesaikanSave({ success: true, message: 'Tersimpan.', revision: 'revisi-berikutnya' });
        await pending;
    } finally {
        editor.tutup();
    }
});

test('kartu penuh: satu klik duplikat adalah satu langkah Undo dan menandai kotor; Redo tidak menerbitkan ID lain', async () => {
    const script = stableScript();
    const editor = openEditor();
    try {
        await openThroughLoader(editor, script);
        const before = editor.kumpulkan();
        const stepsBefore = undoSteps(editor);
        assert.equal(editor.dirty(), false, 'Chapter yang baru dimuat belum kotor.');

        pressDuplicate(cardById(editor, script[UNICODE_INDEX][ENTRY_ID_FIELD]));
        await wait(HISTORY_SETTLE_MS);
        const after = editor.kumpulkan();
        const copyId = assertFreshCopy(before, after, UNICODE_INDEX);
        assert.equal(after[UNICODE_INDEX + 1].text, legacyFixture()[UNICODE_INDEX].text, 'Teks Unicode harus utuh.');
        assert.equal(undoSteps(editor), stepsBefore + 1, 'Satu klik duplikat harus tercatat sebagai satu langkah.');
        assert.equal(editor.dirty(), true);

        editor.win.document.getElementById('undo-script-btn').click();
        await wait(HISTORY_SETTLE_MS);
        assert.deepEqual(editor.kumpulkan(), before, 'Undo mengembalikan naskah persis sebelum duplikat.');
        assert.equal(undoSteps(editor), stepsBefore);
        assert.equal(editor.dirty(), false);

        editor.win.document.getElementById('redo-script-btn').click();
        await wait(HISTORY_SETTLE_MS);
        const redone = editor.kumpulkan();
        assert.deepEqual(redone, after, 'Redo memulihkan salinan yang sama, bukan menduplikasi ulang.');
        assert.equal(redone[UNICODE_INDEX + 1][ENTRY_ID_FIELD], copyId);
        assert.equal(editor.dirty(), true);
    } finally {
        editor.tutup();
    }
});

test('kartu ringkas chapter besar: tombol duplikat baru ada sesudah kartu dibuka, salinan ber-ID baru, satu langkah Undo', async () => {
    // Mode ringkas dipilih loader produk sendiri dari jumlah entri (ambang
    // AMBANG_BERTAHAP di scriptEditor.js), bukan dipaksa lewat flag oleh test.
    const script = stableScript();
    for (let i = 0; i < 200; i++) {
        script.push({ type: 'dialogue', speaker: 'Narator', text: 'Isi tambahan ' + i,
            [ENTRY_ID_FIELD]: 'e_1' + String(i).padStart(15, '0') });
    }
    const editor = openEditor();
    try {
        await openThroughLoader(editor, script);
        const area = editor.win.scriptEditorArea;
        assert.equal(editor.win._vnEditorCompactMode, true, 'Loader produk harus memilih mode ringkas.');
        assert.ok(area.querySelectorAll('.compact-entry-card').length > 200);
        assert.equal(area.querySelectorAll('.compact-entry-card .clone-dialogue-btn').length, 0,
            'Kartu ringkas memang tidak punya tombol duplikat.');
        const initial = editor.kumpulkan();
        const stepsBefore = undoSteps(editor);
        const sourceId = script[EXTENSION_INDEX][ENTRY_ID_FIELD];

        cardById(editor, sourceId).querySelector('.compact-entry-open').click();
        const opened = cardById(editor, sourceId);
        assert.equal(opened.dataset.largeHydrated, 'true', 'Kartu harus terbuka sebagai editor lengkap.');
        await wait(HISTORY_SETTLE_MS);
        assert.equal(undoSteps(editor), stepsBefore, 'Membuka kartu bukan langkah Undo.');
        // Diambil sesudah kartu dibuka: yang dibandingkan efek duplikat, bukan
        // perbedaan ekstraksi kartu penuh dengan payload ringkas.
        const before = editor.kumpulkan();
        pressDuplicate(opened);
        await wait(HISTORY_SETTLE_MS);

        const after = editor.kumpulkan();
        assertFreshCopy(before, after, EXTENSION_INDEX);
        const copyCard = cardById(editor, after[EXTENSION_INDEX + 1][ENTRY_ID_FIELD]);
        assert.equal(copyCard.dataset.compactEntry, 'true', 'Salinan di chapter besar lahir sebagai kartu ringkas.');
        assert.equal(undoSteps(editor), stepsBefore + 1);
        assert.equal(editor.dirty(), true);

        editor.win.document.getElementById('undo-script-btn').click();
        await wait(HISTORY_SETTLE_MS);
        assert.deepEqual(editor.kumpulkan(), initial);
        assert.equal(editor.dirty(), false);
    } finally {
        editor.tutup();
    }
});

test('chapter legacy: salinan tanpa entryId, tidak ada identitas yang diterbitkan', () => {
    const script = legacyFixture();
    const editor = openEditor();
    const createEntryId = identity.createEntryId;
    let generated = 0;
    identity.createEntryId = (...args) => { generated++; return createEntryId(...args); };
    try {
        editor.buka(script);
        const before = editor.kumpulkan();
        pressDuplicate(cardByText(editor, script[EXTENSION_INDEX].text));
        const after = editor.kumpulkan();

        assert.equal(after.length, before.length + 1);
        assert.deepEqual(after[EXTENSION_INDEX + 1], after[EXTENSION_INDEX]);
        assert.equal(Object.prototype.hasOwnProperty.call(after[EXTENSION_INDEX + 1], ENTRY_ID_FIELD), false,
            'Duplikat bukan jalan memasang identitas di chapter legacy.');
        assert.equal(generated, 0);
        assert.equal(identity.validateScriptIdentity(after).status, 'legacy');
    } finally {
        identity.createEntryId = createEntryId;
        editor.tutup();
    }
});

test('entryId yang bukan identitas (milik extension) disalin apa adanya, tidak ditimpa ID baru', () => {
    const script = legacyFixture();
    const foreign = { pemilik: 'extension-uji', versi: 2 };
    script[EXTENSION_INDEX][ENTRY_ID_FIELD] = foreign;
    const editor = openEditor();
    const createEntryId = identity.createEntryId;
    let generated = 0;
    identity.createEntryId = (...args) => { generated++; return createEntryId(...args); };
    try {
        editor.buka(script);
        pressDuplicate(cardByText(editor, script[EXTENSION_INDEX].text));
        const after = editor.kumpulkan();

        assert.deepEqual(after[EXTENSION_INDEX + 1][ENTRY_ID_FIELD], foreign);
        assert.deepEqual(after[EXTENSION_INDEX][ENTRY_ID_FIELD], foreign);
        assert.equal(generated, 0);
        // Laporannya sama dengan sebelum duplikat: milik pihak lain, bukan bentrok.
        const codes = identity.validateScriptIdentity(after).issues
            .filter(issue => issue.severity === 'error').map(issue => issue.code);
        assert.deepEqual(codes, ['ENTRY_ID_MILIK_LAIN', 'ENTRY_ID_MILIK_LAIN']);
    } finally {
        identity.createEntryId = createEntryId;
        editor.tutup();
    }
});

test('entryId salinan dicek terhadap seluruh dokumen, termasuk phase dan sumbernya sendiri', () => {
    const script = stableScript();
    const editor = openEditor();
    const createEntryId = identity.createEntryId;
    const phaseId = script[0][ENTRY_ID_FIELD];
    const sourceId = script[EXTENSION_INDEX][ENTRY_ID_FIELD];
    assert.equal(script[0].type, 'phase');
    const sequence = [phaseId, sourceId, 'e_00000000000000ff'];
    let generated = 0;
    identity.createEntryId = () => sequence[generated++];
    try {
        editor.buka(script);
        const before = editor.kumpulkan();
        pressDuplicate(cardById(editor, sourceId));
        const after = editor.kumpulkan();

        assert.equal(assertFreshCopy(before, after, EXTENSION_INDEX), 'e_00000000000000ff');
        assert.equal(generated, 3, 'Dua kandidat yang sudah dipakai dokumen harus ditolak.');
    } finally {
        identity.createEntryId = createEntryId;
        editor.tutup();
    }
});

test('identitas salinan yang tidak bisa dibuat menolak duplikat tanpa mengubah naskah; entri legacy tetap bisa', () => {
    // Naskah campuran: entri ber-ID dan satu dialogue tanpa ID. Modul identitas
    // diblokir, jadi entri ber-ID wajib ditolak sementara entri tanpa ID tetap
    // tersalin. Itu sekaligus bukti cabang mana yang benar-benar berjalan.
    const script = stableScript();
    const legacyText = 'Entri tanpa identitas.';
    script.splice(2, 0, { type: 'dialogue', speaker: 'Narator', text: legacyText });
    const editor = openEditor();
    const requireProduct = editor.win.require;
    editor.win.require = (name) => {
        if (String(name).endsWith('story-identity.js')) throw new Error('diblokir test');
        return requireProduct(name);
    };
    try {
        editor.buka(script);
        const before = editor.kumpulkan();
        const cardsBefore = editor.win.scriptEditorArea.querySelectorAll('.dialogue-entry-card').length;

        pressDuplicate(cardById(editor, script[EXTENSION_INDEX + 1][ENTRY_ID_FIELD]));
        assert.deepEqual(editor.kumpulkan(), before, 'Naskah tidak boleh berubah saat duplikat ditolak.');
        assert.equal(editor.win.scriptEditorArea.querySelectorAll('.dialogue-entry-card').length, cardsBefore);
        const notice = editor.notifikasi[editor.notifikasi.length - 1];
        assert.equal(notice.jenis, 'error');
        assert.match(notice.pesan, /tidak diduplikasi/);

        pressDuplicate(cardByText(editor, legacyText));
        const after = editor.kumpulkan();
        assert.equal(after.length, before.length + 1);
        assert.deepEqual(after[3], { type: 'dialogue', speaker: 'Narator', text: legacyText });
    } finally {
        editor.win.require = requireProduct;
        editor.tutup();
    }
});

test('generator yang terus bertabrakan menolak duplikat, bukan berputar atau memakai ID ganda', () => {
    const script = stableScript();
    const editor = openEditor();
    const createEntryId = identity.createEntryId;
    const sourceId = script[EXTENSION_INDEX][ENTRY_ID_FIELD];
    let generated = 0;
    identity.createEntryId = () => { generated++; return sourceId; };
    try {
        editor.buka(script);
        const before = editor.kumpulkan();
        pressDuplicate(cardById(editor, sourceId));

        assert.deepEqual(editor.kumpulkan(), before);
        assert.ok(generated > 1 && generated < 100, 'Percobaan harus dibatasi: ' + generated);
        assert.equal(editor.notifikasi[editor.notifikasi.length - 1].jenis, 'error');
    } finally {
        identity.createEntryId = createEntryId;
        editor.tutup();
    }
});

test('terjemahan tidak disentuh: overlay sumber tetap berlaku, salinan jatuh ke teks sumber, paritas berkas lama tetap mengeluh', async () => {
    const script = stableScript();
    const editor = openEditor();
    try {
        editor.buka(script);
        const sourceId = script[EXTENSION_INDEX][ENTRY_ID_FIELD];
        pressDuplicate(cardById(editor, sourceId));
        const pending = editor.mulaiSimpan();
        const saved = JSON.parse(JSON.stringify(savePayloads(editor)[0].payload.scriptContent));
        editor.selesaikanSave({ success: true, message: 'Tersimpan.', revision: 'revisi-berikutnya' });
        await pending;

        const channels = editor.permintaanIpc.map(item => item.channel);
        assert.equal(channels.filter(c => /i18n|translation|overlay/i.test(c)).length, 0,
            'Duplikat dan simpan naskah tidak boleh menulis berkas terjemahan: ' + channels.join(','));

        const overlay = {
            overlayFormatVersion: overlayModule.OVERLAY_FORMAT_VERSION,
            lang: 'en',
            records: [{
                [ENTRY_ID_FIELD]: sourceId,
                sourceHash: overlayModule.sourceEntryHash(script[EXTENSION_INDEX]),
                text: 'This entry carries an extension field.'
            }]
        };
        const composed = overlayModule.composeTranslation(saved, overlay);
        assert.equal(composed.ok, true);
        assert.equal(composed.records[EXTENSION_INDEX].status, 'valid', 'Terjemahan sumber tidak boleh hilang.');
        assert.equal(composed.entries[EXTENSION_INDEX].text, 'This entry carries an extension field.');
        assert.equal(composed.records[EXTENSION_INDEX + 1].status, 'missing');
        assert.equal(composed.entries[EXTENSION_INDEX + 1].text, script[EXTENSION_INDEX].text);

        // Berkas script.<kode>.json lama sejajar per posisi. Duplikat menambah satu
        // entri di dasar saja, dan penjaga paritas yang ada harus tetap melihatnya.
        const legacyTranslation = JSON.parse(JSON.stringify(script));
        assert.deepEqual(lintScriptParity(script, legacyTranslation), []);
        assert.ok(lintScriptParity(saved, legacyTranslation).some(message => /Jumlah entri beda/.test(message)));
    } finally {
        editor.tutup();
    }
});
