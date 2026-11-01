// VN-07 C3G: view Struktur Chapter PRODUK (editorPanelNav.js) dengan sesi dokumen renderer
// (editorDocumentSession.js) di jsdom, di atas handler produk sandbox: novel-crud, sesi
// dokumen, dan pintu rujukan aset C3F dengan koordinator yang sama.
//
// Yang dibuktikan di sini: baseline yang dipasang view, simpan yang menyebutnya, balasan
// simpan yang basi tidak menghapus atau membersihkan ketikan baru, konflik tampil dengan
// pilihan muat ulang eksplisit, dan draft Struktur Chapter menahan transaksi rujukan
// (sebelum dialog dan sesudahnya lewat flush). Profil (hubEditor.js/novelCrud.js) tidak
// dimuat helper ini; jalurnya milik smoke Electron.
//
// Stand-in eksplisit: VN.Documents (semantik hold produk, seperti test UI C3F),
// `_translationIsDirty`/`_profileIsDirty`, dan `get-chapter-list` (handler main.js aplikasi).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { engineDir, editorModulesDir } = require('./helpers/paths');
const { createDraftWorkspace, registerDraftService, cleanup } = require('./helpers/script-draft-fixture');
const { openDraftEditor } = require('./helpers/script-draft-dom');

const assetManager = require(path.join(engineDir, 'asset-manager.js'));
const assetUsage = require(path.join(engineDir, 'asset-usage.js'));
const renamePreview = require(path.join(engineDir, 'rename-preview.js'));
const { composeAssetReferenceTransactions } = require(path.join(engineDir, 'asset-reference-transaction.js'));
const { createAssetReferenceUndoStore } = require(path.join(engineDir, 'asset-reference-undo-store.js'));
const assetReferenceEditorIpc = require(path.join(engineDir, 'asset-reference-editor-ipc.js'));

const PNG = Buffer.from('89504e470d0a1a0a0000000d', 'hex');
const PNG_ALT = Buffer.from('89504e470d0a1a0a00000042', 'hex');
const FORWARD = new Set(['get-all-novel-assets', 'asset-usage:scan']);
const clone = value => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function installDocuments(win) {
    win.VN.Documents = Object.assign(win.VN.Documents || {}, {
        _saveAllPromise: null,
        _transactionHold: null,
        holdForTransaction(reason) {
            const token = { reason: String(reason), viewSwitch: false };
            this._transactionHold = token;
            return token;
        },
        allowViewSwitch(token, allowed) { if (this._transactionHold === token) token.viewSwitch = allowed === true; },
        releaseTransactionHold(token) { if (this._transactionHold === token) this._transactionHold = null; },
        transactionHold() { return this._transactionHold ? this._transactionHold.reason : null; }
    });
}

async function setup(t) {
    const env = createDraftWorkspace();
    t.after(() => cleanup(env));
    env.ws.siapkanChapter('Novel A', 'Bab 1', [{ type: 'dialogue', speaker: 'Rin', text: 'Halo dunia.' }]);
    env.ws.siapkanChapter('Novel A', 'Bab 2', [{ type: 'dialogue', speaker: 'Rin', text: 'Lagi.' }]);
    const novelDir = path.join(env.ws.akar, 'Novel A');
    fs.writeFileSync(path.join(novelDir, 'bg.png'), PNG);
    fs.writeFileSync(path.join(novelDir, 'alt.png'), PNG_ALT);
    fs.writeFileSync(path.join(novelDir, 'chapters.json'), JSON.stringify([
        { folder: 'Bab 1', order: 0, cover: 'bg.png', fieldMasaDepan: 'tetap' }, { folder: 'Bab 2', order: 1 }], null, 4));
    fs.writeFileSync(path.join(novelDir, 'hub-config.json'), JSON.stringify({ hubType: 'default', hubModeConfirmed: true,
        chapterConfig: { 'Bab 2': { hidden: true, spriteSlots: { kiri: 'a.png' } } } }, null, 2));

    const handlers = {};
    const ipcMain = { handle: (channel, fn) => { handlers[channel] = fn; } };
    assetManager.registerHandlers({ ipcMain, visualNovelsDirectory: env.ws.akar, getMainWindow: () => null,
        chapterCoordinator: env.ws.koordinator });
    const draft = registerDraftService(env);
    const editorWindow = { isDestroyed: () => false, webContents: draft.contents };
    const isEditorSender = renamePreview.createEditorSenderGuard({ getMainWindow: () => editorWindow });
    assetUsage.registerHandlers({ ipcMain, isEditorSender, scanner: assetUsage.createAssetUsageScanner({ visualNovelsRoot: env.ws.akar }) });
    const ids = assetReferenceEditorIpc.createTransactionIdSlot();
    const service = composeAssetReferenceTransactions({
        chapterServices: { coordinator: env.ws.koordinator, renameExecutor: env.ws.renameExecutor },
        artifactsRoot: path.join(env.ws.workDir, 'transaksi-aset'),
        newTransactionId: () => ids.take()
    });
    const undoStore = createAssetReferenceUndoStore({ root: path.join(env.ws.workDir, 'undo-aset'),
        forbiddenRoots: [env.ws.akar, env.ws.akarArtefak, service.artifactsRoot] });
    const answers = [];
    const dialogs = [];
    assetReferenceEditorIpc.registerHandlers({
        ipcMain, service, undoStore, ids, coordinator: env.ws.koordinator, visualNovelsRoot: env.ws.akar,
        draftService: draft.service, editorSessions: env.ws.editorSessions, isEditorSender, getMainWindow: () => editorWindow,
        stopPreview: () => {},
        dialog: {
            showMessageBox(_win, dialogOptions) {
                const entry = { options: dialogOptions };
                dialogs.push(entry);
                const answer = answers.shift();
                if (answer === 'hold') return new Promise((resolve) => { entry.resolve = ok => resolve({ response: ok ? 0 : 1 }); });
                if (answer === undefined) return Promise.reject(new Error('Dialog tidak diharapkan'));
                return Promise.resolve({ response: answer });
            }
        }
    });

    const editor = openDraftEditor(env, draft, { novel: 'Novel A' });
    t.after(() => editor.tutup());
    const win = editor.win;
    installDocuments(win);
    win._translationIsDirty = () => false;
    win._profileIsDirty = () => false;
    // Draft Hub renderer sengaja beda dari disk: view harus menampilkan hidden/badge disk.
    win.hubConfig = { chapterConfig: { 'Bab 1': { hidden: true, spriteSlots: { kanan: 'b.png' } } } };
    const bound = await win.VNEditorSession.bind('Novel A');
    assert.equal(bound && bound.success, true, JSON.stringify(bound));
    await editor.open('Bab 1');
    win.eval(fs.readFileSync(path.join(editorModulesDir, 'assetUsagePanel.js'), 'utf8'));
    win.eval(fs.readFileSync(path.join(editorModulesDir, 'assetReferencePanel.js'), 'utf8'));

    const base = win.ipcRenderer.invoke;
    win.ipcRenderer.invoke = function (channel, payload) {
        if (channel === 'get-chapter-list') {
            return Promise.resolve({ mainChapters: ['Bab 1', 'Bab 2'], sideStories: [], chapterMeta: {} });
        }
        if (!FORWARD.has(channel) && !channel.startsWith('asset-reference:')) return base.call(this, channel, payload);
        const data = clone(payload);
        editor.calls.push({ channel, payload: data });
        return Promise.resolve().then(() => handlers[channel](env.ws.eventEditor, data)).then(clone);
    };

    const doc = win.document;
    const ui = {
        env, editor, win, doc, novelDir, dialogs,
        answer(...values) { answers.push(...values); },
        el: id => doc.getElementById(id),
        bytes: name => fs.readFileSync(path.join(novelDir, name)),
        read: name => JSON.parse(fs.readFileSync(path.join(novelDir, name), 'utf8')),
        state: () => win.VNAssetReferencePanel.state(),
        text: () => (doc.getElementById('asset-reference-dialog') || {}).textContent || '',
        notes: () => editor.notifikasi.map(item => item.pesan),
        row: folder => [...doc.querySelectorAll('#manifest-rows .manifest-row')].find(node => node.dataset.folder === folder),
        type(folder, selector, value) {
            const input = ui.row(folder).querySelector(selector);
            input.value = value;
            input.dispatchEvent(new win.Event('input', { bubbles: true }));
            return input;
        },
        dirty: () => win._manifestIsDirty(),
        async render(force) {
            const shown = await win.renderChapterManifestView(force);
            await editor.waitFor(() => ui.row('Bab 1'), 'baris Struktur Chapter dirender');
            return shown;
        },
        async save() {
            const notesBefore = editor.notifikasi.length;
            ui.el('manifest-save-btn').click();
            await editor.waitFor(() => editor.notifikasi.length > notesBefore, 'hasil simpan Struktur Chapter');
            for (let i = 0; i < 5; i++) await new Promise(resolve => setTimeout(resolve, 5));
        },
        async settled() {
            await editor.waitFor(() => { const s = ui.state(); return s.open && !s.loading && !s.busy; }, 'panel rujukan tenang');
            for (let i = 0; i < 3; i++) await new Promise(resolve => setTimeout(resolve, 5));
        },
        async review() {
            await win.VNAssetReferencePanel.open('bg.png');
            await ui.settled();
            await editor.waitFor(() => doc.querySelectorAll('input[name="asset-reference-target"]').length > 0, 'daftar pengganti');
            doc.querySelector('input[name="asset-reference-target"][value="alt.png"]').click();
            ui.el('asset-reference-review').click();
            await editor.waitFor(() => ui.state().previewStatus, 'pratinjau');
            await ui.settled();
        },
        async outcome() {
            await editor.waitFor(() => ui.state().outcome && !ui.state().busy, 'hasil operasi');
            await ui.settled();
            return ui.state().outcome;
        }
    };
    return ui;
}

test('Struktur Chapter kotor menahan transaksi rujukan; simpan sah lalu pratinjau baru boleh diterapkan dan view dimuat ulang dari disk', async (t) => {
    const ui = await setup(t);
    const { win, editor } = ui;
    await ui.render();
    assert.equal(ui.row('Bab 2').querySelector('.manifest-hidden').checked, true, 'Hidden dari hub-config.json di disk.');
    assert.equal(ui.row('Bab 1').querySelector('.manifest-hidden').checked, false, 'Bukan dari draft Hub renderer.');
    const firstBaseline = win.VNEditorSession.baseline('manifest', 'Novel A');
    assert.match(firstBaseline || '', /^[0-9a-f]{48}$/);
    assert.equal(ui.el('manifest-conflict'), null);

    const seq = win.VNEditorSession.editSeq('manifest');
    ui.type('Bab 1', '.manifest-title-input', 'Judul diketik');
    assert.equal(ui.dirty(), true);
    assert.equal(win.VNEditorSession.editSeq('manifest'), seq + 1, 'Ketikan tercatat sebagai suntingan domain.');
    const manifestBefore = ui.bytes('chapters.json');

    await ui.review();
    assert.match(ui.text(), /Struktur Chapter/);
    const acknowledge = ui.el('asset-reference-ack');
    if (acknowledge) { acknowledge.checked = true; acknowledge.dispatchEvent(new win.Event('change', { bubbles: true })); }
    ui.el('asset-reference-apply').click();
    assert.equal(await ui.outcome(), 'ditahan', ui.text());
    assert.equal(ui.dialogs.length, 0, 'Ditahan main sebelum persetujuan diminta.');
    assert.equal(ui.bytes('chapters.json').equals(manifestBefore), true);
    win.VNAssetReferencePanel.close();

    await ui.save();
    assert.equal(ui.dirty(), false, ui.notes().join(' | '));
    const saved = ui.read('chapters.json');
    assert.deepEqual(saved[0], { folder: 'Bab 1', order: 0, cover: 'bg.png', fieldMasaDepan: 'tetap', title: 'Judul diketik' });
    assert.deepEqual(ui.read('hub-config.json').chapterConfig, { 'Bab 2': { hidden: true, spriteSlots: { kiri: 'a.png' } } });
    assert.notEqual(win.VNEditorSession.baseline('manifest', 'Novel A'), firstBaseline, 'Baseline diganti sesudah simpan.');
    assert.deepEqual(clone(win.hubConfig.chapterConfig), { 'Bab 1': { spriteSlots: { kanan: 'b.png' } },
        'Bab 2': { hidden: true } }, 'Draft Hub cuma menerima hidden/badge; kunci player di draft tetap.');

    await ui.review();
    const ack = ui.el('asset-reference-ack');
    if (ack) { ack.checked = true; ack.dispatchEvent(new win.Event('change', { bubbles: true })); }
    ui.answer(0);
    ui.el('asset-reference-apply').click();
    assert.equal(await ui.outcome(), 'berhasil', ui.text());
    assert.equal(ui.read('chapters.json')[0].cover, 'alt.png');
    await editor.waitFor(() => ui.row('Bab 1') && ui.row('Bab 1').querySelector('.manifest-cover').value === 'alt.png',
        'view dimuat ulang dari disk sesudah commit');
    assert.equal(ui.row('Bab 1').querySelector('.manifest-title-input').value, 'Judul diketik');
    assert.equal(ui.dirty(), false);
    win.VNAssetReferencePanel.close();
    ui.type('Bab 2', '.manifest-badge', 'NEW');
    await ui.save();
    assert.deepEqual(ui.read('hub-config.json').chapterConfig['Bab 2'], { hidden: true, spriteSlots: { kiri: 'a.png' }, badge: 'NEW' },
        'Baseline hasil muat ulang sesudah transaksi berlaku; simpan tidak ditolak basi.');
    assert.equal(ui.read('chapters.json')[0].cover, 'alt.png', 'Hasil transaksi tidak tertimpa.');
});

test('balasan simpan yang basi tidak menghapus dan tidak membersihkan ketikan baru; simpan kedua menunggu yang pertama', async (t) => {
    const ui = await setup(t);
    const { win, editor } = ui;
    await ui.render();
    ui.type('Bab 1', '.manifest-title-input', 'Versi A');
    editor.holdResponse('chapter-manifest:save');
    ui.el('manifest-save-btn').click();
    await editor.waitFor(() => editor.isHeld('chapter-manifest:save'), 'balasan simpan A tertahan');
    assert.equal(ui.read('chapters.json')[0].title, 'Versi A', 'Main sudah menulis A; balasannya belum sampai.');
    const baselineA = win.VNEditorSession.baseline('manifest', 'Novel A');
    ui.type('Bab 1', '.manifest-title-input', 'Versi B');
    assert.equal(await win.saveChapterManifestChanges(), false, 'Simpan kedua ditahan selama simpan pertama berjalan.');
    assert.equal(editor.callsOf('chapter-manifest:save').length, 1);
    assert.match(ui.notes().join(' | '), /masih berjalan/);
    editor.release('chapter-manifest:save');
    await editor.waitFor(() => editor.notifikasi.some(item => /tersimpan/.test(item.pesan)), 'balasan A diterapkan');
    for (let i = 0; i < 5; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(ui.row('Bab 1').querySelector('.manifest-title-input').value, 'Versi B', 'Ketikan B tidak dihapus balasan A.');
    assert.equal(ui.dirty(), true, 'B tetap kotor terhadap versi yang tersimpan.');
    assert.notEqual(win.VNEditorSession.baseline('manifest', 'Novel A'), baselineA, 'Baseline maju ke versi A yang sudah di disk.');
    assert.equal(ui.read('chapters.json')[0].title, 'Versi A');
    await ui.save();
    assert.equal(ui.read('chapters.json')[0].title, 'Versi B', ui.notes().join(' | '));
    assert.equal(ui.dirty(), false);
});

test('balasan simpan yang disusul muat ulang dari disk tidak menimpa baseline dan pembanding kotor muatan itu', async (t) => {
    const ui = await setup(t);
    const { win, editor } = ui;
    await ui.render();
    ui.type('Bab 1', '.manifest-title-input', 'Versi A');
    editor.holdResponse('chapter-manifest:save');
    ui.el('manifest-save-btn').click();
    await editor.waitFor(() => editor.isHeld('chapter-manifest:save'), 'balasan simpan A tertahan');
    assert.equal(ui.read('chapters.json')[0].title, 'Versi A');
    assert.equal(await win.renderChapterManifestView(true, { discardDraft: true }), true);
    const reloaded = win.VNEditorSession.baseline('manifest', 'Novel A');
    assert.match(reloaded || '', /^[0-9a-f]{48}$/);
    assert.equal(ui.row('Bab 1').querySelector('.manifest-title-input').value, 'Versi A', 'Muatan baru dari disk.');
    assert.equal(ui.dirty(), false);

    editor.release('chapter-manifest:save');
    await editor.waitFor(() => editor.notifikasi.some(item => /tersimpan/.test(item.pesan)), 'balasan A diterapkan');
    for (let i = 0; i < 5; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(win.VNEditorSession.baseline('manifest', 'Novel A'), reloaded, 'Baseline muatan ulang tidak ditimpa balasan A.');
    assert.equal(ui.dirty(), false);
    assert.equal(ui.el('manifest-conflict'), null);

    ui.type('Bab 1', '.manifest-title-input', 'Versi C');
    await ui.save();
    assert.equal(ui.read('chapters.json')[0].title, 'Versi C', ui.notes().join(' | '));
    assert.equal(ui.dirty(), false);
});

test('disk berubah sesudah view dimuat: simpan ditolak tanpa menimpa, draft tetap, konflik menawarkan muat ulang eksplisit', async (t) => {
    const ui = await setup(t);
    const { win, editor } = ui;
    await ui.render();
    ui.type('Bab 1', '.manifest-desc', 'Draft deskripsi');
    const outside = ui.read('chapters.json');
    outside[1].title = 'Diubah di luar editor';
    fs.writeFileSync(path.join(ui.novelDir, 'chapters.json'), JSON.stringify(outside, null, 4));
    const outsideBytes = ui.bytes('chapters.json');
    await ui.save();
    assert.equal(ui.bytes('chapters.json').equals(outsideBytes), true, 'Perubahan luar tidak ditimpa.');
    assert.match(ui.notes().join(' | '), /sudah berubah di disk/);
    assert.ok(ui.el('manifest-conflict'), 'Konflik ditampilkan di view.');
    assert.ok(ui.el('manifest-reload-btn'), 'Pilihan muat ulang tersedia, bukan force overwrite.');
    assert.equal(ui.row('Bab 1').querySelector('.manifest-desc').value, 'Draft deskripsi', 'Draft tetap di layar.');
    assert.equal(ui.dirty(), true);

    ui.el('manifest-reload-btn').click();
    await editor.waitFor(() => ui.row('Bab 2') && ui.row('Bab 2').querySelector('.manifest-title-input').value === 'Diubah di luar editor',
        'view dimuat ulang dari disk');
    assert.equal(ui.el('manifest-conflict'), null);
    assert.equal(ui.dirty(), false);
    ui.type('Bab 1', '.manifest-desc', 'Sesudah muat ulang');
    await ui.save();
    assert.equal(ui.read('chapters.json')[0].desc, 'Sesudah muat ulang');
    assert.equal(ui.read('chapters.json')[1].title, 'Diubah di luar editor');
    void win;
});

test('ketikan Struktur Chapter selagi dialog persetujuan tertahan menahan penerapan lewat flush; draft dan disk tidak disentuh', async (t) => {
    const ui = await setup(t);
    const { win, editor } = ui;
    await ui.render();
    const before = { chapters: ui.bytes('chapters.json'), config: ui.bytes('hub-config.json') };
    await ui.review();
    const ack = ui.el('asset-reference-ack');
    if (ack) { ack.checked = true; ack.dispatchEvent(new win.Event('change', { bubbles: true })); }
    ui.answer('hold');
    ui.el('asset-reference-apply').click();
    await editor.waitFor(() => ui.dialogs.length === 1 && ui.dialogs[0].resolve, 'dialog persetujuan tertahan');
    assert.equal(ui.el('editor-main-screen').inert, true);
    // inert menutup input pengguna; perubahan lewat kode tetap bisa terjadi.
    ui.type('Bab 2', '.manifest-badge', 'DIKETIK SELAMA DIALOG');
    const savesBefore = editor.callsOf('chapter-manifest:save').length;
    assert.equal(await win.saveChapterManifestChanges(), false, 'Simpan Struktur Chapter tertahan hold transaksi.');
    assert.equal(editor.callsOf('chapter-manifest:save').length, savesBefore, 'Tidak ada permintaan simpan ke main.');
    assert.match(ui.notes().join(' | '), /sedang diterapkan/);
    ui.dialogs[0].resolve(true);
    assert.equal(await ui.outcome(), 'ditahan', ui.text());
    assert.match(ui.text(), /Struktur Chapter/);
    assert.equal(ui.bytes('chapters.json').equals(before.chapters), true);
    assert.equal(ui.bytes('hub-config.json').equals(before.config), true);
    assert.equal(ui.row('Bab 2').querySelector('.manifest-badge').value, 'DIKETIK SELAMA DIALOG');
    assert.equal(ui.dirty(), true);
    assert.equal(sha(ui.bytes('chapters.json')), sha(before.chapters));
});
