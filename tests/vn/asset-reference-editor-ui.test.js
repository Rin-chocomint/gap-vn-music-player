// VN-07 C3F: panel "Alihkan rujukan aset" lewat editor PRODUK (jsdom).
//
// Editor dibuka lewat loader naskah produk (script-draft-dom.js) dengan journal draft
// VN-07 A produk, daftar aset dirender assetManager.js dari handler produk, panel
// "Lihat pemakaian" dan panel rujukan dimuat dari berkas produk. Pintu main
// asset-reference-editor-ipc.js dirakit dengan sambungan yang sama dengan index.js:
// koordinator chapter-services yang sama dengan writer novel-crud, layanan C3E dari
// adapter komposisinya, catatan Undo, dan adapter draft milik editor ini. Perakitan
// index.js sendiri diuji asset-reference-editor-ipc.test.js; jalur Electron sungguhan
// (state.js, hubEditor, translationEditor, dialog asli) milik smoke.
//
// Dua stand-in, sengaja eksplisit: VN.Documents (state.js tidak dimuat helper ini;
// stand-in-nya menyalin semantik hold produk) dan `_translationIsDirty`/`_profileIsDirty`
// (translationEditor.js dan hubEditor.js tidak dimuat). Dialog persetujuan main disuntik.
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
const BAB_1 = [
    { type: 'phase', name: 'Pembuka', entryId: 'e_0000000000000001' },
    { type: 'dialogue', speaker: 'Rin', text: 'Halo dunia.', sprite: '../bg.png', entryId: 'e_0000000000000002' },
    { type: 'dialogue', speaker: 'Rin', text: 'bg.png cuma teks.', entryId: 'e_0000000000000003' }
];
const BAB_2 = [
    { type: 'dialogue', speaker: 'Rin', text: 'Lagi.', sprite: '../bg.png', entryId: 'e_0000000000000011' },
    { type: 'custom', command: 'efek', params: '{"src":"../bg.png"}', entryId: 'e_0000000000000012' }
];
// chapter-manifest:* dan editor-session:* diteruskan helper editor ke handler produk sandbox.
const FORWARD = new Set(['get-all-novel-assets', 'asset-usage:scan']);

const clone = value => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function tree(dir) {
    const out = {};
    const walk = (current) => {
        for (const name of fs.readdirSync(current).sort()) {
            const full = path.join(current, name);
            const key = path.relative(dir, full).split(path.sep).join('/');
            if (fs.statSync(full).isDirectory()) { out[key + '/'] = 'folder'; walk(full); continue; }
            out[key] = sha(fs.readFileSync(full));
        }
    };
    walk(dir);
    return out;
}

// Semantik hold dokumen produk (state.js VN.Documents) yang dipakai panel dan editor.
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

async function setup(t, options = {}) {
    const env = createDraftWorkspace();
    t.after(() => cleanup(env));
    env.ws.siapkanChapter('Novel A', 'Bab 1', BAB_1);
    env.ws.siapkanChapter('Novel A', 'Bab 2', BAB_2);
    const novelDir = path.join(env.ws.akar, 'Novel A');
    fs.writeFileSync(path.join(novelDir, 'bg.png'), PNG);
    fs.writeFileSync(path.join(novelDir, 'alt.png'), PNG_ALT);
    fs.writeFileSync(path.join(novelDir, 'chapters.json'), JSON.stringify([{ folder: 'Bab 1', order: 0, cover: 'bg.png' },
        { folder: 'Bab 2', order: 1 }], null, 4));

    // Sambungan main yang sama dengan vn-engine/index.js.
    const handlers = {};
    const ipcMain = { handle: (channel, fn) => { handlers[channel] = fn; } };
    assetManager.registerHandlers({ ipcMain, visualNovelsDirectory: env.ws.akar, getMainWindow: () => null,
        chapterCoordinator: env.ws.koordinator });
    const draft = registerDraftService(env);
    const editorWindow = { isDestroyed: () => false, webContents: draft.contents };
    const isEditorSender = renamePreview.createEditorSenderGuard({ getMainWindow: () => editorWindow });
    assetUsage.registerHandlers({ ipcMain, isEditorSender,
        scanner: assetUsage.createAssetUsageScanner({ visualNovelsRoot: env.ws.akar }) });
    const ids = assetReferenceEditorIpc.createTransactionIdSlot();
    const service = composeAssetReferenceTransactions({
        chapterServices: { coordinator: env.ws.koordinator, renameExecutor: env.ws.renameExecutor },
        artifactsRoot: path.join(env.ws.workDir, 'transaksi-aset'),
        fsImpl: options.assetFs,
        newTransactionId: () => ids.take()
    });
    const undoStore = createAssetReferenceUndoStore({ root: path.join(env.ws.workDir, 'undo-aset'),
        forbiddenRoots: [env.ws.akar, env.ws.akarArtefak, service.artifactsRoot] });
    const answers = [];
    const dialogs = [];
    let stops = 0;
    assetReferenceEditorIpc.registerHandlers({
        ipcMain, service, undoStore, ids, coordinator: env.ws.koordinator, visualNovelsRoot: env.ws.akar,
        draftService: draft.service, editorSessions: env.ws.editorSessions, isEditorSender, getMainWindow: () => editorWindow,
        stopPreview: () => { stops++; },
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
    // Di produk sesi dokumen diikat loadNovelForEditing saat novel dibuka (VN-07 C3G).
    const bound = await win.VNEditorSession.bind('Novel A');
    assert.equal(bound && bound.success, true, JSON.stringify(bound));
    await editor.open('Bab 1');
    win.eval(fs.readFileSync(path.join(editorModulesDir, 'assetUsagePanel.js'), 'utf8'));
    win.eval(fs.readFileSync(path.join(editorModulesDir, 'assetReferencePanel.js'), 'utf8'));

    const base = win.ipcRenderer.invoke;
    let afterAck = null;
    win.ipcRenderer.invoke = function (channel, payload) {
        if (channel === 'editor-session:ack' && afterAck) {
            // Jawaban flush sudah dikirim (payload disalin saat ini); yang terjadi sesudahnya
            // tidak terlihat oleh main.
            const sent = base.call(this, channel, payload);
            const hook = afterAck;
            afterAck = null;
            hook();
            return sent;
        }
        if (!FORWARD.has(channel) && !channel.startsWith('asset-reference:')) return base.call(this, channel, payload);
        const data = clone(payload);
        editor.calls.push({ channel, payload: data });
        return Promise.resolve().then(() => handlers[channel](env.ws.eventEditor, data)).then(clone);
    };

    const doc = win.document;
    const ui = {
        env, editor, win, doc, novelDir, dialogs, service, undoStore,
        stops: () => stops,
        answer(...values) { answers.push(...values); },
        afterAck(fn) { afterAck = fn; },
        panel: () => doc.getElementById('asset-reference-dialog'),
        state: () => win.VNAssetReferencePanel.state(),
        text: () => (doc.getElementById('asset-reference-dialog') || {}).textContent || '',
        el: id => doc.getElementById(id),
        tree: () => tree(novelDir),
        read: relative => JSON.parse(fs.readFileSync(path.join(novelDir, ...relative.split('/')), 'utf8')),
        artifacts: () => { try { return fs.readdirSync(service.artifactsRoot); } catch (_) { return []; } },
        async renderAssets() {
            await win.refreshUnifiedAssetView();
            await editor.waitFor(() => doc.querySelectorAll('#asset-explorer-new [data-path]').length >= 2, 'daftar aset');
        },
        async openFromUsage(assetPath) {
            const item = [...doc.querySelectorAll('#asset-explorer-new .asset-card')].find(node => node.dataset.path === assetPath);
            item.querySelector('.asset-card-usage').click();
            await editor.waitFor(() => doc.getElementById('asset-usage-replace'), 'tombol alihkan rujukan di panel pemakaian');
            doc.getElementById('asset-usage-replace').click();
            await ui.settled();
        },
        async settled() {
            await editor.waitFor(() => { const s = ui.state(); return s.open && !s.loading && !s.busy; }, 'panel rujukan tenang');
            for (let i = 0; i < 3; i++) await new Promise(resolve => setTimeout(resolve, 5));
        },
        targets: () => [...doc.querySelectorAll('input[name="asset-reference-target"]')].map(node => node.value),
        async choose(target) {
            await editor.waitFor(() => ui.targets().length > 0, 'daftar aset pengganti');
            doc.querySelector('input[name="asset-reference-target"][value="' + target + '"]').click();
            assert.equal(ui.state().target, target);
            ui.el('asset-reference-review').click();
            await editor.waitFor(() => ui.state().previewStatus || /tidak dapat/.test(ui.state().status.text), 'pratinjau');
            await ui.settled();
        },
        acknowledge() {
            const box = ui.el('asset-reference-ack');
            box.checked = true;
            box.dispatchEvent(new win.Event('change', { bubbles: true }));
        },
        async outcome() {
            await editor.waitFor(() => ui.state().outcome && !ui.state().busy, 'hasil operasi');
            await ui.settled();
            return ui.state().outcome;
        }
    };
    return ui;
}

test('alur editor: pemakaian aset ke pratinjau, Terapkan sesudah pengakuan dan persetujuan, editor dibekukan lalu dimuat ulang, Undo dari riwayat', async (t) => {
    const ui = await setup(t);
    const { win, doc, editor } = ui;
    const original = ui.tree();
    assert.ok(ui.el('asset-reference-history-btn'), 'Pintu riwayat ada di bilah filter pengelola aset.');
    await ui.renderAssets();
    await ui.openFromUsage('bg.png');
    assert.equal(ui.state().mode, 'replace');
    assert.equal(ui.state().source, 'bg.png');
    await editor.waitFor(() => ui.targets().length > 0, 'daftar aset pengganti');
    assert.deepEqual(ui.targets(), ['alt.png'], 'Pengganti cuma aset yang sudah ada dengan jenis yang sama, bukan aset asal.');
    assert.equal(ui.el('asset-reference-review').disabled, true, 'Tinjau menunggu aset pengganti dipilih.');

    await ui.choose('alt.png');
    assert.equal(ui.state().previewStatus, 'reviewable');
    assert.match(ui.text(), /3 rujukan di 3 dokumen akan dialihkan dari "bg\.png" ke "alt\.png"/);
    assert.match(ui.text(), /Bab 1\/script\.json/);
    assert.match(ui.text(), /sprite: "\.\.\/bg\.png" → "\.\.\/alt\.png"/);
    assert.match(ui.text(), /Pekerjaan manual/);
    assert.equal(ui.el('asset-reference-apply').disabled, true, 'Terapkan tertahan sampai pekerjaan manual diakui.');
    assert.deepEqual(ui.tree(), original, 'Pratinjau tidak menulis.');
    assert.deepEqual(ui.artifacts(), []);

    ui.acknowledge();
    assert.equal(ui.el('asset-reference-apply').disabled, false);
    const generationBefore = win._scriptDocumentState().generation;
    const loadsBefore = editor.callsOf('get-script-content').length;
    ui.answer('hold');
    ui.el('asset-reference-apply').click();
    await editor.waitFor(() => ui.dialogs.length === 1 && ui.dialogs[0].resolve, 'dialog persetujuan main');
    assert.equal(doc.getElementById('editor-main-screen').inert, true, 'Editor dibekukan selama operasi.');
    assert.match(win.VN.Documents.transactionHold(), /rujukan aset/);
    assert.equal(ui.state().busy, 'apply');
    assert.equal(doc.querySelector('#asset-reference-dialog .asset-reference-close').disabled, true);
    assert.equal(await win.saveScriptChanges(), false, 'Simpan produk tertahan hold selama operasi.');
    assert.deepEqual(ui.tree(), original, 'Belum ada yang ditulis selagi persetujuan diminta.');
    ui.dialogs[0].resolve(true);

    assert.equal(await ui.outcome(), 'berhasil', ui.text());
    assert.equal(doc.getElementById('editor-main-screen').inert, false);
    assert.equal(win.VN.Documents.transactionHold(), null);
    assert.equal(ui.stops(), 1, 'Preview player dihentikan sebelum menulis.');
    assert.equal(ui.read('Bab 1/script.json')[1].sprite, '../alt.png');
    assert.equal(ui.read('Bab 1/script.json')[2].text, 'bg.png cuma teks.');
    assert.equal(ui.read('chapters.json')[0].cover, 'alt.png');
    assert.equal(ui.read('Bab 2/script.json')[1].params, '{"src":"../bg.png"}');
    assert.ok(editor.callsOf('get-script-content').length > loadsBefore, 'Chapter yang terbuka dimuat ulang lewat loader produk.');
    assert.ok(win._scriptDocumentState().generation > generationBefore, 'Dokumen baru, bukan dokumen lama yang ditambal.');
    assert.equal(win._scriptDocumentState().dirty, false);
    assert.ok([...doc.querySelectorAll('#script-editor-area input')].some(node => node.value === '../alt.png'),
        'Kanvas menampilkan isi sesudah commit.');
    assert.match(ui.text(), /Undo tersedia di Riwayat/);

    const undoButton = doc.querySelector('#asset-reference-history [data-action="undo"]');
    assert.ok(undoButton, 'Riwayat menawarkan Undo transaksi ini.');
    ui.answer(0);
    undoButton.click();
    assert.equal(await ui.outcome(), 'berhasil', ui.text());
    assert.deepEqual(ui.tree(), original, 'Undo mengembalikan byte persis.');
    assert.ok([...doc.querySelectorAll('#script-editor-area input')].some(node => node.value === '../bg.png'));
    assert.match(doc.querySelector('#asset-reference-history').textContent, /sudah dibatalkan/);
    assert.equal(doc.querySelector('#asset-reference-history [data-action="undo"]'), null);
    assert.equal(editor.callsOf('save-script-content').length, 0, 'Tidak ada autosave.');
});

// Regresi smoke reviewer76: Esc lewat keyboard sungguhan dikirim ke elemen yang sedang
// fokus. Klik mouse memfokuskan tombolnya, lalu render ulang membuang tombol itu; tanpa
// pemulihan fokus Esc jatuh ke body dan panel tidak pernah tertutup.
test('Esc dari elemen yang sedang fokus tetap menutup panel sesudah pratinjau dirender ulang dan sesudah commit memuat ulang editor', async (t) => {
    const ui = await setup(t);
    const { win, doc, editor } = ui;
    const press = (node) => { node.focus(); node.click(); };
    const escape = () => doc.activeElement.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    // Pengganti kedua supaya ganti pilihan sesudah commit memicu render ulang.
    fs.writeFileSync(path.join(ui.novelDir, 'lain.png'), PNG);

    await win.VNAssetReferencePanel.open('bg.png');
    await ui.settled();
    await editor.waitFor(() => ui.targets().length > 0, 'daftar aset pengganti');
    press(doc.querySelector('input[name="asset-reference-target"][value="alt.png"]'));
    press(ui.el('asset-reference-review'));
    await editor.waitFor(() => ui.state().previewStatus, 'pratinjau');
    await ui.settled();
    assert.ok(ui.panel().contains(doc.activeElement), 'Fokus tetap di dalam panel sesudah render ulang.');
    escape();
    assert.equal(ui.state().open, false, 'Esc menutup panel sesudah pratinjau dirender ulang.');

    await win.VNAssetReferencePanel.open('bg.png');
    await ui.settled();
    await ui.choose('alt.png');
    ui.acknowledge();
    ui.answer(0);
    press(ui.el('asset-reference-apply'));
    assert.equal(await ui.outcome(), 'berhasil', ui.text());
    assert.ok(ui.panel().contains(doc.activeElement), 'Fokus kembali ke panel sesudah editor dimuat ulang.');
    const undo = doc.querySelector('#asset-reference-history [data-action="undo"]');
    undo.focus();
    doc.querySelector('input[name="asset-reference-target"][value="lain.png"]').click();
    assert.equal(ui.state().target, 'lain.png');
    assert.notEqual(doc.activeElement, undo, 'Render ulang membuat tombol baru.');
    assert.equal(doc.activeElement.dataset.action, 'undo', 'Tombol riwayat yang tadi difokus tetap difokus sesudah render ulang.');
    assert.equal(doc.activeElement.dataset.transactionId, undo.dataset.transactionId);
    escape();
    assert.equal(ui.state().open, false, 'Esc menutup panel sesudah commit dan muat ulang editor.');
    assert.equal(doc.getElementById('editor-main-screen').inert, false);
});

test('naskah yang belum disimpan menahan Terapkan tanpa dialog, tanpa autosave, dan tanpa menyentuh dokumen editor', async (t) => {
    const ui = await setup(t);
    const { win, editor } = ui;
    const original = ui.tree();
    editor.ketikDi('Halo dunia.', 'Halo dunia, belum disimpan.');
    await editor.waitBackup();
    const docBefore = win._scriptDocumentState();
    assert.equal(docBefore.dirty || docBefore.pending, true);
    await win.VNAssetReferencePanel.open('bg.png');
    await ui.settled();
    await ui.choose('alt.png');
    assert.match(ui.text(), /Ditahan sebelum diterapkan/);
    assert.match(ui.text(), /belum disimpan/);
    ui.acknowledge();
    ui.el('asset-reference-apply').click();
    assert.equal(await ui.outcome(), 'ditahan', ui.text());
    assert.equal(ui.dialogs.length, 0, 'Penahan diperiksa main sebelum persetujuan diminta.');
    assert.deepEqual(ui.tree(), original);
    assert.deepEqual(win._scriptDocumentState(), docBefore, 'Dokumen, revision, dan history tidak disentuh.');
    assert.equal(editor.callsOf('save-script-content').length, 0);
    assert.equal(editor.state().state, 'owner');
});

// VN-07 C3G: sesudah dialog main kembali, yang dinilai keadaan TERBARU editor lewat flush
// sesi dokumen, bukan potret permintaan. Ketikan selama persetujuan diminta menahan
// penerapan; sebelumnya ketikan itu baru terlihat sesudah dokumennya ditulis.
test('ketikan selagi dialog persetujuan tertahan: main menilai keadaan terbaru lewat flush dan menahan tanpa menulis', async (t) => {
    const ui = await setup(t);
    const { win, editor } = ui;
    const original = ui.tree();
    await win.VNAssetReferencePanel.open('bg.png');
    await ui.settled();
    await ui.choose('alt.png');
    ui.acknowledge();
    ui.answer('hold');
    ui.el('asset-reference-apply').click();
    await editor.waitFor(() => ui.dialogs.length === 1 && ui.dialogs[0].resolve, 'dialog persetujuan main');
    const loads = editor.callsOf('get-script-content').length;
    // inert cuma menutup input pengguna; perubahan lewat kode tetap bisa terjadi.
    editor.ketikDi('Halo dunia.', 'Ketikan di tengah operasi.');
    const ackBefore = editor.callsOf('editor-session:ack').length;
    ui.dialogs[0].resolve(true);
    assert.equal(await ui.outcome(), 'ditahan', ui.text());
    assert.equal(editor.callsOf('editor-session:ack').length, ackBefore + 1, 'Main meminta keadaan terbaru sesudah dialog.');
    assert.match(ui.text(), /belum disimpan/);
    assert.deepEqual(ui.tree(), original, 'Tidak ada dokumen yang ditulis.');
    assert.deepEqual(ui.artifacts(), [], 'Layanan transaksi tidak dipanggil.');
    assert.equal(ui.state().hasHandle, false, 'Persetujuan yang sudah diberikan tidak dapat dipakai ulang.');
    assert.equal(editor.callsOf('get-script-content').length, loads, 'Chapter tidak dimuat ulang.');
    assert.ok([...win.document.querySelectorAll('#script-editor-area textarea')].some(node => node.value === 'Ketikan di tengah operasi.'),
        'Ketikan tetap di kanvas.');
    assert.equal(editor.callsOf('save-script-content').length, 0, 'Tidak ada autosave.');
});

test('ketikan sesudah editor mengonfirmasi keadaannya tidak ditimpa reload: editor ditandai perlu dimuat ulang dan simpan basi ditolak gerbang revisi', async (t) => {
    const ui = await setup(t);
    const { win, editor } = ui;
    await win.VNAssetReferencePanel.open('bg.png');
    await ui.settled();
    await ui.choose('alt.png');
    ui.acknowledge();
    ui.answer('hold');
    ui.el('asset-reference-apply').click();
    await editor.waitFor(() => ui.dialogs.length === 1 && ui.dialogs[0].resolve, 'dialog persetujuan main');
    const loads = editor.callsOf('get-script-content').length;
    // Batas yang dinyatakan C3G: main tidak dapat melihat ketikan yang lahir SESUDAH
    // renderer menjawab flush. Jalur pelindung C3F (tidak memuat ulang, menandai perlu
    // muat ulang, simpan basi ditolak) yang menangkapnya.
    ui.afterAck(() => editor.ketikDi('Halo dunia.', 'Ketikan di tengah operasi.'));
    ui.dialogs[0].resolve(true);
    assert.equal(await ui.outcome(), 'berhasil', ui.text());
    const committed = fs.readFileSync(path.join(ui.novelDir, 'Bab 1', 'script.json'));
    assert.equal(JSON.parse(committed.toString('utf8'))[1].sprite, '../alt.png');
    assert.equal(editor.callsOf('get-script-content').length, loads, 'Chapter yang berubah tidak dimuat ulang.');
    assert.ok([...win.document.querySelectorAll('#script-editor-area textarea')].some(node => node.value === 'Ketikan di tengah operasi.'),
        'Ketikan tetap di kanvas.');
    assert.deepEqual(clone(ui.state().reloadRequired), { novel: 'Novel A', chapter: 'Bab 1' });
    assert.match(ui.text(), /tidak dimuat ulang supaya ketikan itu tidak hilang/);

    const saved = await win.saveScriptChanges();
    assert.notEqual(saved, true, 'Simpan atas revisi lama ditolak.');
    assert.equal(fs.readFileSync(path.join(ui.novelDir, 'Bab 1', 'script.json')).equals(committed), true,
        'Hasil transaksi tidak tertimpa isi editor yang basi.');
    ui.el('asset-reference-reload').click();
    await ui.settled();
    assert.match(ui.state().status.text, /belum disimpan/, 'Muat ulang menolak membuang ketikan.');
    assert.equal(editor.callsOf('get-script-content').length, loads);
});

test('transaksi gagal di tengah tampil sebagai tertunda; Pulihkan cuma sesudah persetujuan, lalu dokumen kembali dan editor dimuat ulang', async (t) => {
    const failing = { receipt: true };
    const assetFs = Object.assign(Object.create(fs), {
        renameSync(from, to) {
            if (failing.receipt && path.basename(to) === 'receipt.json') throw Object.assign(new Error('EIO'), { code: 'EIO' });
            return fs.renameSync(from, to);
        }
    });
    const ui = await setup(t, { assetFs });
    const { doc, editor } = ui;
    const original = ui.tree();
    await ui.renderAssets();
    ui.el('asset-reference-history-btn').click();
    await ui.settled();
    assert.equal(ui.state().mode, 'history');
    assert.match(ui.text(), /Belum ada perubahan rujukan yang tercatat/);
    ui.win.VNAssetReferencePanel.close();

    await ui.win.VNAssetReferencePanel.open('bg.png');
    await ui.settled();
    await ui.choose('alt.png');
    ui.acknowledge();
    ui.answer(0);
    ui.el('asset-reference-apply').click();
    assert.equal(await ui.outcome(), 'perlu-recovery', ui.text());
    assert.match(ui.text(), /Gunakan tombol Pulihkan/);
    assert.equal(ui.state().hasHandle, false, 'Persetujuan yang sudah dipakai tidak bisa diklik lagi.');
    assert.notDeepEqual(ui.tree(), original);
    const recover = doc.querySelector('#asset-reference-pending [data-action="recover"]');
    assert.ok(recover, 'Transaksi tertunda tampil dengan tombol Pulihkan.');

    failing.receipt = false;
    ui.answer(1);
    recover.click();
    assert.equal(await ui.outcome(), 'dibatalkan');
    assert.notDeepEqual(ui.tree(), original, 'Batal di dialog tidak memulihkan.');
    const loads = editor.callsOf('get-script-content').length;
    ui.answer(0);
    doc.querySelector('#asset-reference-pending [data-action="recover"]').click();
    assert.equal(await ui.outcome(), 'dipulihkan', ui.text());
    assert.deepEqual(ui.tree(), original);
    assert.equal(doc.querySelector('#asset-reference-pending'), null, 'Tidak ada lagi transaksi tertunda.');
    assert.ok(editor.callsOf('get-script-content').length > loads, 'Chapter yang terbuka dimuat ulang sesudah pemulihan.');
    assert.equal(ui.dialogs.length, 3);
});
