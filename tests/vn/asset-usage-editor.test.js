// VN-07 C1: "Lihat pemakaian" lewat pengelola aset PRODUK (jsdom).
//
// Editor dibuka lewat loader produk (script-draft-dom.js) dengan chapter terbuka,
// daftar aset dirender assetManager.js dari handler produk `get-all-novel-assets`,
// dan tombol "Lihat pemakaian" memanggil handler produk `asset-usage:scan` dengan
// penjaga editor yang sama dengan perakitan. Semuanya di disk sementara.
//
// Yang dijaga: panel menampilkan sumber dan lokasi, status kosong/tidak lengkap/
// keterbatasan, membuang jawaban basi, dan membuka/menutupnya tidak mengubah
// dokumen naskah, history, draft, maupun disk. Tidak ada hapus/ganti yang dipanggil.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { engineDir, editorModulesDir } = require('./helpers/paths');
const { createDraftWorkspace, registerDraftService, cleanup } = require('./helpers/script-draft-fixture');
const { openDraftEditor } = require('./helpers/script-draft-dom');

const assetManager = require(path.join(engineDir, 'asset-manager.js'));
const assetUsage = require(path.join(engineDir, 'asset-usage.js'));
const renamePreview = require(path.join(engineDir, 'rename-preview.js'));

const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
const BAB_1 = [
    { type: 'phase', name: 'Pembuka', entryId: 'e_0000000000000001' },
    { type: 'dialogue', speaker: 'Rin', text: 'Halo dunia.', sprite: 'bg.png', entryId: 'e_0000000000000002' },
    { type: 'dialogue', speaker: 'Rin', text: 'Apa kabar?', entryId: 'e_0000000000000003' }
];
const BAB_2 = [
    { type: 'phase', name: 'Dua', entryId: 'e_0000000000000011' },
    { type: 'dialogue', speaker: 'Rin', text: 'Lagi.', sprite: '../Bab 1/bg.png', entryId: 'e_0000000000000012' }
];
const WRITE_CHANNELS = ['delete-asset-file', 'replace-asset-file', 'add-asset-file', 'open-file-dialog',
    'open-and-read-file', 'save-script-content'];

const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

function inventory(dir) {
    const out = {};
    const walk = (current) => {
        for (const name of fs.readdirSync(current).sort()) {
            const full = path.join(current, name);
            const stat = fs.statSync(full);
            const key = path.relative(dir, full).split(path.sep).join('/');
            if (stat.isDirectory()) { out[key + '/'] = stat.mtimeMs; walk(full); continue; }
            out[key] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex') + ':' + stat.mtimeMs;
        }
    };
    walk(dir);
    return out;
}

async function setup(t, options = {}) {
    const env = createDraftWorkspace();
    t.after(() => cleanup(env));
    env.ws.siapkanChapter('Novel A', 'Bab 1', options.bab1 || BAB_1);
    env.ws.siapkanChapter('Novel A', 'Bab 2', BAB_2);
    const novelDir = path.join(env.ws.akar, 'Novel A');
    fs.writeFileSync(path.join(novelDir, 'bg.png'), PNG);
    fs.writeFileSync(path.join(novelDir, 'Bab 1', 'bg.png'), PNG);

    // Sambungan main yang sama dengan vn-engine/index.js.
    const handlers = {};
    const ipcMain = { handle: (channel, fn) => { handlers[channel] = fn; } };
    assetManager.registerHandlers({ ipcMain, visualNovelsDirectory: env.ws.akar, getMainWindow: () => null,
        chapterCoordinator: env.ws.koordinator });
    const editorWindow = { isDestroyed: () => false, webContents: { id: env.ws.eventEditor.sender.id } };
    assetUsage.registerHandlers({
        ipcMain,
        isEditorSender: renamePreview.createEditorSenderGuard({ getMainWindow: () => editorWindow }),
        scanner: assetUsage.createAssetUsageScanner({ visualNovelsRoot: env.ws.akar })
    });

    const editor = openDraftEditor(env, registerDraftService(env), { novel: 'Novel A' });
    t.after(() => editor.tutup());
    await editor.open('Bab 1');
    const win = editor.win;
    win.eval(fs.readFileSync(path.join(editorModulesDir, 'assetUsagePanel.js'), 'utf8'));

    // Dua channel aset diteruskan ke handler produk; sisanya tetap jalur helper.
    const pendingScans = [];
    let holdScans = false;
    const base = win.ipcRenderer.invoke;
    win.ipcRenderer.invoke = function (channel, payload) {
        if (channel !== 'get-all-novel-assets' && channel !== 'asset-usage:scan') return base.call(this, channel, payload);
        const data = clone(payload);
        editor.calls.push({ channel, payload: data });
        const run = () => Promise.resolve().then(() => handlers[channel](env.ws.eventEditor, data)).then(clone);
        if (channel === 'asset-usage:scan' && holdScans) {
            return new Promise((resolve) => pendingScans.push({ payload: data, release: () => run().then(resolve) }));
        }
        return run();
    };

    const doc = win.document;
    const panel = () => doc.getElementById('asset-usage-dialog');
    const ui = {
        env, editor, win, doc, novelDir, pendingScans,
        hold(value) { holdScans = value; },
        panel,
        shown() {
            const node = panel();
            return !!node && !node.hidden && win.getComputedStyle(node).display !== 'none';
        },
        status() { return doc.querySelector('#asset-usage-dialog .asset-usage-status'); },
        text() { return panel() ? panel().textContent : ''; },
        async renderAssets() {
            await win.refreshUnifiedAssetView();
            await editor.waitFor(() => doc.querySelectorAll('#asset-explorer-new [data-path]').length >= 2, 'daftar aset dirender');
        },
        usageButton(assetPath) {
            const item = [...doc.querySelectorAll('#asset-explorer-new .asset-card, #asset-explorer-new .asset-row')]
                .find(node => node.dataset.path === assetPath);
            if (!item) throw new Error('Aset tidak ada di pengelola: ' + assetPath);
            return item.querySelector('.asset-card-usage, .asset-row-usage');
        },
        async settled() {
            await editor.waitFor(() => ui.status() && ui.status().dataset.state !== 'loading', 'hasil pemakaian tampil');
        },
        writeCalls() { return editor.calls.filter(c => WRITE_CHANNELS.includes(c.channel)); }
    };
    return ui;
}

test('tombol Lihat pemakaian di kartu pengelola aset menampilkan sumber dan lokasi tanpa membuka pratinjau, tanpa hapus/ganti, dan tanpa mengubah dokumen, draft, atau disk', async (t) => {
    const ui = await setup(t);
    const { win, editor } = ui;
    await ui.renderAssets();
    const docBefore = win._scriptDocumentState();
    const draftBefore = editor.state();
    const diskBefore = inventory(ui.env.ws.akar);
    const draftCalls = editor.calls.filter(c => c.channel.startsWith('script-draft:')).length;

    ui.usageButton('Bab 1/bg.png').click();
    assert.equal(ui.shown(), true);
    await ui.settled();
    assert.equal(ui.status().dataset.state, 'found');
    assert.equal(ui.status().textContent, 'Dipakai di 2 lokasi.');
    const items = [...ui.doc.querySelectorAll('#asset-usage-dialog .asset-usage-section li')].map(li => li.textContent);
    assert.equal(items.length, 2);
    assert.match(items[0], /^Bab 1\/script\.json/);
    assert.match(items[0], /entri ke-2 \(dialogue, e_0000000000000002\) · sprite/);
    assert.match(items[1], /^Bab 2\/script\.json/);
    assert.match(items[1], /Nilai: "\.\.\/Bab 1\/bg\.png"/);
    assert.match(ui.text(), /Aset folder "Bab 1"/);
    assert.match(ui.text(), /berkas yang tersimpan di disk/);
    assert.match(ui.text(), /tidak menjamin aset aman dihapus/);
    assert.notEqual(ui.doc.getElementById('asset-preview-container').style.display, 'block', 'Pratinjau tidak ikut terbuka.');
    assert.deepEqual(editor.callsOf('asset-usage:scan').map(c => c.payload), [{ novelTitle: 'Novel A', assetPath: 'Bab 1/bg.png' }]);

    ui.doc.querySelector('#asset-usage-dialog .asset-usage-close').click();
    assert.equal(ui.shown(), false);
    ui.usageButton('bg.png').click();
    await ui.settled();
    assert.equal(ui.status().dataset.state, 'empty');
    assert.match(ui.status().textContent, /Tidak ditemukan pemakaian dalam cakupan yang dianalisis/);
    assert.match(ui.text(), /Aset global novel/);
    ui.panel().dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assert.equal(ui.shown(), false, 'Esc menutup panel.');

    assert.deepEqual(ui.writeCalls(), []);
    assert.deepEqual(win._scriptDocumentState(), docBefore, 'Dokumen, revision, dan history tidak tersentuh.');
    assert.deepEqual(editor.state(), draftBefore);
    assert.equal(editor.calls.filter(c => c.channel.startsWith('script-draft:')).length, draftCalls);
    assert.deepEqual(inventory(ui.env.ws.akar), diskBefore);
});

test('tampilan list: hasil tidak lengkap dan keterbatasan dinamis tampil jelas, bukan dianggap tidak dipakai', async (t) => {
    const ui = await setup(t, {
        bab1: BAB_1.concat([{ type: 'custom', command: 'tampilkanGambar', params: '{"src":"bg.png"}', entryId: 'e_0000000000000004' }])
    });
    fs.writeFileSync(path.join(ui.novelDir, 'Bab 2', 'script.json'), '[{"type":"dialogue"');
    await ui.renderAssets();
    ui.doc.querySelector('#global-asset-view .asset-view-btn[data-view="list"]').click();
    assert.ok(ui.doc.querySelector('#asset-explorer-new .asset-row'), 'Tampilan list dirender assetManager.js.');

    ui.usageButton('Bab 1/bg.png').click();
    await ui.settled();
    assert.equal(ui.status().dataset.state, 'incomplete');
    assert.match(ui.status().textContent, /^Dipakai di 1 lokasi\. Hasil tidak lengkap: 1 dokumen atau folder tidak dapat dianalisis\.$/);
    const sections = [...ui.doc.querySelectorAll('#asset-usage-dialog .asset-usage-section')].map(s => s.textContent);
    assert.equal(sections.length, 3);
    assert.match(sections[1], /^Tidak dapat dianalisis/);
    assert.match(sections[1], /Bab 2\/script\.json bukan JSON yang sah/);
    assert.match(sections[2], /^Keterbatasan analisis/);
    assert.match(sections[2], /Entri custom dijalankan extension.*\(1\)/);
    assert.match(sections[2], /entri ke-4 \(custom, e_0000000000000004\)/);
    assert.deepEqual(ui.writeCalls(), []);
});

test('jawaban basi dibuang: aset lain diminta, panel ditutup, atau novel berganti sebelum jawaban datang', async (t) => {
    const ui = await setup(t);
    await ui.renderAssets();
    ui.hold(true);

    ui.usageButton('Bab 1/bg.png').click();
    ui.usageButton('bg.png').click();
    await ui.editor.waitFor(() => ui.pendingScans.length === 2, 'dua permintaan tertahan');
    await ui.pendingScans[1].release();
    await ui.settled();
    assert.equal(ui.status().dataset.state, 'empty');
    await ui.pendingScans[0].release();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(ui.status().dataset.state, 'empty', 'Jawaban untuk Bab 1/bg.png yang datang belakangan tidak menimpa.');
    assert.match(ui.doc.querySelector('#asset-usage-dialog .asset-usage-target').textContent, /^bg\.png/);

    ui.usageButton('Bab 1/bg.png').click();
    await ui.editor.waitFor(() => ui.pendingScans.length === 3, 'permintaan ketiga tertahan');
    ui.doc.querySelector('#asset-usage-dialog .asset-usage-close').click();
    await ui.pendingScans[2].release();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(ui.shown(), false);
    assert.equal(ui.doc.querySelector('#asset-usage-dialog .asset-usage-body').textContent, '', 'Panel tertutup tetap kosong.');

    ui.usageButton('Bab 1/bg.png').click();
    await ui.editor.waitFor(() => ui.pendingScans.length === 4, 'permintaan keempat tertahan');
    ui.win.currentlyEditing.novel = 'Novel Lain';
    await ui.pendingScans[3].release();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(ui.status().dataset.state, 'loading', 'Hasil novel lama tidak tampil untuk novel baru.');
    ui.win.currentlyEditing.novel = 'Novel A';
    assert.deepEqual(ui.writeCalls(), []);
});

test('perubahan naskah yang belum disimpan tidak diklaim dan tidak disinkronkan: hasil dari berkas tersimpan, keadaan dokumen tetap', async (t) => {
    const ui = await setup(t);
    await ui.renderAssets();
    ui.editor.ketikDi('bg.png', 'lain.png');
    const pending = ui.win._scriptDocumentState();
    assert.equal(pending.pending, true, 'Prasyarat: ketikan belum masuk dokumen.');

    ui.usageButton('Bab 1/bg.png').click();
    await ui.settled();
    assert.match(ui.text(), /punya perubahan yang belum disimpan/);
    assert.match(ui.status().textContent, /^Dipakai di 2 lokasi\./, 'Sprite tersimpan di disk masih bg.png.');
    assert.deepEqual(ui.win._scriptDocumentState(), pending, 'Membuka panel tidak menyinkronkan kanvas ke dokumen.');
    ui.doc.querySelector('#asset-usage-dialog .asset-usage-close').click();
    assert.deepEqual(ui.win._scriptDocumentState(), pending);
    assert.deepEqual(ui.writeCalls(), []);
});
