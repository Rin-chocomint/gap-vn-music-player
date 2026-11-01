// VN-07 C3F: pintu editor replace-reference lewat perakitan PRODUK (vn-engine/index.js).
//
// index.js dirakit di Node dengan Electron tiruan (pola test perakitan C3B-D): handler
// yang dipanggil di sini adalah handler yang dipasang initVNEngine, dengan koordinator,
// discovery, journal draft, dan writer novel-crud dari perakitan yang sama. Dialog
// persetujuan disuntik lewat `deps.dialog`, persis cara smoke mengganti pemilih berkas;
// jawabannya dikendalikan test, termasuk ditahan untuk menguji perubahan di tengahnya.
//
// Disk milik run: mkdtemp di direktori temp sistem, dihapus sesudah path-nya diperiksa
// lagi. Kegagalan IO disuntik ke catatan Undo dan layanan C3E dengan membungkus pabrik
// yang dimuat index.js, jadi jalur produknya tetap yang dijalankan. "Restart" = perakitan
// baru di atas disk yang sama; proses yang mati di antara receipt dan token disimulasikan
// dengan kegagalan tulis token lalu perakitan baru, bukan proses yang dibunuh.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { EventEmitter } = require('node:events');
const { pathToFileURL } = require('node:url');
const { engineDir } = require('./helpers/paths');

const renamePreview = require(path.join(engineDir, 'rename-preview.js'));

const PNG = Buffer.from('89504e470d0a1a0a0000000d', 'hex');
const PNG_ALT = Buffer.from('89504e470d0a1a0a00000042', 'hex');
const EXPECTED_CHANGES = [
    ['novel-meta.json', 'cover', 'bg.png', 'alt.png'],
    ['chapters.json', '[0].cover', 'bg.png', 'alt.png'],
    ['Bab 1/script.json', 'background', '../bg.png', '../alt.png'],
    ['Bab 1/script.json', 'sprite[0]', '../bg.png', '../alt.png'],
    ['Bab 1/script.en.json', 'background', '../bg.png', '../alt.png'],
    ['Bab 2/script.json', 'charSprites[0].src', '../bg.png', '../alt.png']
];

function sha(bytes) {
    return crypto.createHash('sha256').update(bytes).digest('hex');
}

function seedNovel(root, name) {
    const write = (relative, value, indent = 2) => {
        const target = path.join(root, name, ...relative.split('/'));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, Buffer.isBuffer(value) ? value : JSON.stringify(value, null, indent));
    };
    write('bg.png', PNG);
    write('alt.png', PNG_ALT);
    write('lain.png', PNG);
    write('novel-meta.json', { id: 'id-' + name, title: name, storyDesc: 'bg.png di sini cuma teks', cover: 'bg.png' });
    write('chapters.json', [{ folder: 'Bab 1', order: 0, cover: 'bg.png' }, { folder: 'Bab 2', order: 1, cover: 'alt.png' }], 4);
    write('Bab 1/script.json', [
        { type: 'scene', background: '../bg.png', entryId: 'e_0000000000000001' },
        { type: 'dialogue', speaker: 'Rin', text: 'bg.png bukan rujukan', sprite: ['../bg.png', 'rin.png'],
            entryId: 'e_0000000000000002' },
        { type: 'scene', background: '../alt.png', entryId: 'e_0000000000000003' },
        { type: 'dialogue', text: 'Data extension', muatanExtension: { path: '../bg.png' } }
    ]);
    write('Bab 1/script.en.json', [{ type: 'scene', background: '../bg.png', entryId: 'e_0000000000000001' }]);
    write('Bab 2/script.json', [
        { type: 'dialogue', text: 'Dua', charSprites: [{ src: '../bg.png', posisi: 'kiri' }] },
        { type: 'custom', command: 'efek', params: '{"src":"../bg.png"}' }
    ]);
    write('Bab 3/script.json', [{ type: 'dialogue', text: 'Tidak memakai aset itu.' }]);
}

function tree(dir) {
    const out = {};
    const walk = (current) => {
        for (const name of fs.readdirSync(current).sort()) {
            const full = path.join(current, name);
            const key = path.relative(dir, full).split(path.sep).join('/');
            const stat = fs.lstatSync(full);
            if (stat.isDirectory()) { out[key + '/'] = 'folder'; walk(full); continue; }
            out[key] = sha(fs.readFileSync(full));
        }
    };
    walk(dir);
    return out;
}

function list(dir) {
    try { return fs.readdirSync(dir).sort(); } catch (_) { return []; }
}

function holdCodes(result) {
    return ((result && result.holds) || []).map(item => item.code);
}

function changesOf(preview) {
    return preview.documents.flatMap(doc => doc.changes.map(change => [doc.document, change.fieldPath, change.before, change.after]));
}

const eio = () => Object.assign(new Error('EIO disuntik test'), { code: 'EIO' });

async function waitFor(predicate, label) {
    const end = Date.now() + 4000;
    while (Date.now() < end) {
        if (predicate()) return;
        await new Promise(resolve => setTimeout(resolve, 5));
    }
    throw new Error('Tidak pernah terjadi: ' + label);
}

// ============================================================================
// Perakitan produk dengan Electron tiruan
// ============================================================================

const route = { handlers: {}, undoFs: null, assetFs: null, services: null, assetService: null };

class FakeWindow extends EventEmitter {
    constructor() {
        super();
        this.webContents = new EventEmitter();
        this.webContents.id = 9900;
        this.webContents.send = () => {};
        this.webContents.isDestroyed = () => false;
    }
    loadFile() {}
    isDestroyed() { return false; }
    show() {}
    close() {}
}

const electron = {
    ipcMain: {
        handle: (channel, fn) => { route.handlers[channel] = fn; },
        on: (channel, fn) => { route.handlers[channel] = fn; },
        removeHandler() {}
    },
    dialog: {
        showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
        showSaveDialog: async () => ({ canceled: true }),
        showMessageBox: async () => { throw new Error('Dialog bawaan Electron tiruan tidak boleh dipakai.'); },
        showErrorBox() {}
    },
    shell: {},
    BrowserWindow: FakeWindow,
    webContents: { getAllWebContents: () => [], fromId: () => null }
};

const indexPath = path.join(engineDir, 'index.js');
const originalLoad = Module._load;
Module._load = function (request, parent) {
    if (request === 'electron') return electron;
    const loaded = originalLoad.apply(this, arguments);
    if (parent && parent.filename === indexPath) {
        if (request === './chapter-services') {
            return { createChapterServices: options => (route.services = loaded.createChapterServices(options)) };
        }
        if (request === './asset-reference-undo-store') {
            return Object.assign({}, loaded, { createAssetReferenceUndoStore: options =>
                loaded.createAssetReferenceUndoStore(route.undoFs ? Object.assign({}, options, { fsImpl: route.undoFs }) : options) });
        }
        if (request === './asset-reference-transaction') {
            return Object.assign({}, loaded, { composeAssetReferenceTransactions: options => (route.assetService =
                loaded.composeAssetReferenceTransactions(route.assetFs ? Object.assign({}, options, { fsImpl: route.assetFs }) : options)) });
        }
    }
    return loaded;
};
test.after(() => { Module._load = originalLoad; });
const engine = require(indexPath);

let nextContentsId = 8100;

function removeWork(work) {
    const absolute = path.resolve(work);
    if (!absolute.startsWith(path.resolve(os.tmpdir())) || !path.basename(absolute).startsWith('vn-uji-c3f-')) {
        throw new Error('Menolak menghapus direktori di luar temp milik test: ' + absolute);
    }
    fs.rmSync(absolute, { recursive: true, force: true });
}

function assemble(t, options = {}) {
    const work = options.work || fs.mkdtempSync(path.join(os.tmpdir(), 'vn-uji-c3f-'));
    const novels = path.join(work, 'visual_novels');
    if (!options.work) {
        t.after(() => removeWork(work));
        fs.mkdirSync(novels, { recursive: true });
        seedNovel(novels, 'Novel');
        seedNovel(novels, 'Novel2');
    }
    route.handlers = {};
    route.undoFs = options.undoFs || null;
    route.assetFs = options.assetFs || null;
    route.services = null;
    route.assetService = null;

    const contents = new EventEmitter();
    contents.id = nextContentsId++;
    contents.send = () => {};
    contents.isDestroyed = () => false;
    const win = { isDestroyed: () => false, webContents: contents, loadFile() {} };
    const answers = [];
    const dialogs = [];
    const dialog = Object.assign({}, electron.dialog, {
        showMessageBox(first, second) {
            const entry = { options: second || first, parent: second ? first : null };
            dialogs.push(entry);
            const answer = answers.length ? answers.shift() : 'unexpected';
            if (answer === 'unexpected') return Promise.reject(new Error('Dialog tidak diharapkan: ' + entry.options.title));
            if (answer === 'hold') {
                return new Promise((resolve) => { entry.resolve = accept => resolve({ response: accept ? 0 : 1 }); });
            }
            return Promise.resolve({ response: answer });
        }
    });
    const roots = {
        rename: path.join(work, 'transaksi-rename'),
        asset: options.assetRoot ? options.assetRoot(work) : path.join(work, 'transaksi-aset'),
        undo: path.join(work, 'undo-aset'),
        drafts: path.join(work, 'draft')
    };
    engine.initVNEngine({
        getMainWindow: () => win,
        ipcMain: electron.ipcMain,
        visualNovelsDirectory: novels,
        appDir: path.dirname(engineDir),
        chapterTransactionsRoot: roots.rename,
        scriptDraftsRoot: roots.drafts,
        assetReferenceTransactionsRoot: roots.asset,
        assetReferenceUndoRoot: roots.undo,
        editorSessionFlushTimeoutMs: options.flushTimeoutMs || 400,
        dialog
    });
    const handlers = route.handlers;
    // "Renderer" editor tiruan (VN-07 C3G): flush sesi dokumen yang diminta main dijawab
    // lewat pintu ack PRODUK dari frame yang sama. Tanpa perubahan, jawabannya keadaan
    // yang sama dengan permintaan terakhir (editor tidak disentuh selama dialog). Test
    // mengubah `renderer` untuk meniru ketikan selama dialog, renderer yang tidak
    // menjawab, atau sesi yang berganti.
    const renderer = { answer: true, state: undefined, session: undefined, generation: undefined, flushes: 0,
        requested: {} };
    let editorSession = null;
    const event = (overrides = {}) => {
        const from = {
            sender: { id: overrides.senderId || contents.id, isDestroyed: () => false,
                getURL: () => overrides.url || pathToFileURL(renamePreview.EDITOR_PAGE_PATH).href,
                send(channel, message) {
                    if (channel !== 'editor-session:flush') return;
                    renderer.flushes++;
                    if (renderer.answer === false) return;
                    setImmediate(() => handlers['editor-session:ack'](from, JSON.parse(JSON.stringify({
                        nonce: message.nonce,
                        generation: renderer.generation !== undefined ? renderer.generation
                            : (editorSession ? editorSession.generation : null),
                        editorState: fx.clean(renderer.state !== undefined ? renderer.state : renderer.requested.state),
                        session: fx.ack(renderer.session !== undefined ? renderer.session : renderer.requested.session)
                    }))));
                } },
            senderFrame: { parent: overrides.parent || null, routingId: overrides.routingId || 1 }
        };
        return from;
    };
    const dir = relative => path.join(novels, ...relative.split('/'));
    const fx = {
        work, novels, roots, contents, dialogs, dir, renderer,
        services: route.services,
        service: route.assetService,
        event,
        // Laporan sesi dokumen renderer: domain belum dimuat dan bersih, editor beku.
        ack(overrides = {}) {
            const domain = d => Object.assign({ loaded: false, baseline: null, dirty: false, saving: false, editSeq: 0 }, d || {});
            return { generation: overrides.generation !== undefined ? overrides.generation
                : (editorSession ? editorSession.generation : null),
            frozen: overrides.frozen !== undefined ? overrides.frozen : true,
            domains: { profile: domain(overrides.profile), manifest: domain(overrides.manifest) } };
        },
        editorSession: () => (editorSession ? Object.assign({}, editorSession) : null),
        answer(...values) { answers.push(...values); },
        tree: (name = 'Novel') => tree(dir(name)),
        artifacts: () => list(roots.asset),
        undoFiles: () => list(roots.undo),
        draftFiles: () => list(roots.drafts),
        async call(channel, payload, from) {
            assert.equal(typeof handlers[channel], 'function', 'Channel terpasang: ' + channel);
            const result = await handlers[channel](from || event(), JSON.parse(JSON.stringify(payload === undefined ? {} : payload)));
            return result === undefined ? result : JSON.parse(JSON.stringify(result));
        },
        clean(overrides) {
            return Object.assign({ novelTitle: 'Novel', chapter: null, script: { open: false, dirty: false, pending: false },
                translationDirty: false, manifestDirty: false, profileDirty: false, saving: false, transactionHold: false,
                reloadRequired: false }, overrides || {});
        },
        // Panel dan editor produk mengikat dua konteks dari frame yang sama: konteks
        // panel rujukan aset dan sesi dokumen editor (yang di produk diikat saat novel
        // dibuka). Keduanya ikut berganti saat novel berganti.
        async bind(novel = 'Novel', from) {
            const res = await fx.call('asset-reference:bind', { novelTitle: novel }, from);
            assert.equal(res.success, true, JSON.stringify(res));
            const session = await fx.call('editor-session:bind', { novelTitle: novel }, from);
            assert.equal(session.success, true, JSON.stringify(session));
            editorSession = { novel, generation: session.session.generation };
            return res.document.generation;
        },
        preview(generation, options2 = {}, from) {
            return fx.call('asset-reference:preview', Object.assign({ generation, source: 'bg.png', target: 'alt.png',
                editorState: fx.clean(options2.state), editorSession: fx.ack(options2.session) }, options2.payload || {}), from);
        },
        approval(preview, acknowledged = true) {
            return { planId: preview.planId, acknowledgedManualWork: acknowledged, manualFingerprint: preview.manualFingerprint };
        },
        apply(generation, preview, options2 = {}, from) {
            renderer.requested = { state: options2.state, session: options2.session };
            return fx.call('asset-reference:apply', Object.assign({ generation, handle: preview.handle, planId: preview.planId,
                approval: fx.approval(preview), editorState: fx.clean(options2.state), editorSession: fx.ack(options2.session) },
            options2.payload || {}), from);
        },
        undo(generation, transactionId, state, session) {
            renderer.requested = { state, session };
            return fx.call('asset-reference:undo', { generation, transactionId, editorState: fx.clean(state),
                editorSession: fx.ack(session) });
        },
        recover(generation, transactionId, state, session) {
            renderer.requested = { state, session };
            return fx.call('asset-reference:recover', { generation, transactionId, editorState: fx.clean(state),
                editorSession: fx.ack(session) });
        },
        status(generation) { return fx.call('asset-reference:status', { generation }); },
        // Penyimpanan naskah seperti editor yang baru memuat chapternya.
        saveScript(novel, chapter) {
            const file = dir(novel + '/' + chapter + '/script.json');
            const bytes = fs.readFileSync(file);
            const content = JSON.parse(bytes.toString('utf8'));
            content.push({ type: 'dialogue', text: 'Tambahan editor' });
            return fx.call('save-script-content', { storyTitle: novel, chapterName: chapter, scriptContent: content,
                baseRevision: sha(bytes) });
        },
        // Cadangan draft lewat pintu draft produk dari frame editor yang sama.
        async writeDraft(chapter, from) {
            const bytes = fs.readFileSync(dir('Novel/' + chapter + '/script.json'));
            const bound = await fx.call('script-draft:bind', { storyTitle: 'Novel', chapterName: chapter,
                sourceRevision: sha(bytes) }, from);
            assert.equal(bound.success, true, JSON.stringify(bound));
            const written = await fx.call('script-draft:write', { generation: bound.document.generation, sequence: 1,
                sourceRevision: sha(bytes), content: [{ type: 'dialogue', text: 'ketikan belum disimpan' }] }, from);
            assert.equal(written.success, true, JSON.stringify(written));
            return bound.document.generation;
        },
        restart(extra = {}) {
            return assemble(t, Object.assign({}, options, { undoFs: null, assetFs: null }, extra, { work }));
        }
    };
    return fx;
}

// ============================================================================
// 1. JALUR UTAMA
// ============================================================================

test('perakitan produk: pratinjau baca-saja, Terapkan cuma sesudah persetujuan aplikasi, Undo cuma field transaksi sendiri', async (t) => {
    const fx = assemble(t);
    assert.ok(fx.service, 'index.js merakit layanan transaksi aset di atas chapter-services yang sama.');
    assert.throws(() => require(path.join(engineDir, 'asset-reference-transaction.js')).composeAssetReferenceTransactions({
        chapterServices: fx.services, artifactsRoot: path.join(fx.work, 'lain') }), /sudah punya layanan/,
    'Koordinator produk sudah punya sumber pending asset-reference.');

    const original = fx.tree();
    const other = fx.tree('Novel2');
    const gen = await fx.bind();
    const preview = await fx.preview(gen);
    assert.equal(preview.success, true, JSON.stringify(preview));
    assert.equal(preview.preview.status, 'reviewable');
    assert.equal(typeof preview.handle, 'string');
    assert.deepEqual(changesOf(preview.preview), EXPECTED_CHANGES);
    assert.equal(preview.requiresAcknowledgement, true, 'Entri custom = pekerjaan manual yang wajib diakui.');
    assert.deepEqual(preview.preview.unknowns.map(item => item.code), ['ENTRI_CUSTOM']);
    assert.deepEqual(preview.holds, []);
    assert.deepEqual(preview.touches, { chapters: ['Bab 1', 'Bab 2'], metadata: true, manifest: true,
        documents: ['novel-meta.json', 'chapters.json', 'Bab 1/script.json', 'Bab 1/script.en.json', 'Bab 2/script.json'] });
    assert.equal(JSON.stringify(preview).includes('"candidate"'), false, 'Kandidat dokumen tidak pernah ke renderer.');
    assert.deepEqual(fx.tree(), original, 'Pratinjau tidak menulis apa pun.');
    assert.deepEqual([fx.artifacts(), fx.undoFiles()], [[], []]);

    // Tanpa persetujuan panel: dialog tidak pernah ditampilkan.
    for (const approval of [undefined, fx.approval(preview, false), Object.assign(fx.approval(preview), { manualFingerprint: 'lain' }),
        Object.assign(fx.approval(preview), { planId: 'a'.repeat(64) })]) {
        const refused = await fx.call('asset-reference:apply', { generation: gen, handle: preview.handle, planId: preview.planId,
            approval, editorState: fx.clean() });
        assert.equal(refused.code, 'PERSETUJUAN_BELUM_ADA', JSON.stringify(refused));
    }
    assert.equal(fx.dialogs.length, 0);

    fx.answer(1);
    const cancelled = await fx.apply(gen, preview);
    assert.equal(cancelled.outcome, 'dibatalkan');
    assert.equal(cancelled.success, false);
    assert.match(fx.dialogs[0].options.message, /"bg\.png" ke "alt\.png"/);
    assert.match(fx.dialogs[0].options.detail, /6 field di 5 dokumen/);
    assert.match(fx.dialogs[0].options.detail, /tidak dipindah, diganti, atau dihapus/);
    assert.ok(fx.dialogs[0].parent, 'Dialog dimiliki jendela editor.');
    assert.deepEqual(fx.tree(), original, 'Dialog yang dibatalkan tidak menulis.');
    assert.deepEqual([fx.artifacts(), fx.undoFiles()], [[], []]);

    fx.answer(0);
    const applied = await fx.apply(gen, preview);
    assert.equal(applied.success, true, JSON.stringify(applied));
    assert.equal(applied.outcome, 'berhasil');
    assert.equal(applied.approvalUsed, true);
    assert.deepEqual(applied.undo, { available: true, persisted: true, reason: null, message: null });
    assert.deepEqual(applied.reload, { chapters: ['Bab 1', 'Bab 2'], metadata: true, manifest: true });
    assert.match(applied.message, /6 rujukan di 5 dokumen dialihkan/);
    const record = JSON.parse(fs.readFileSync(path.join(fx.roots.undo, applied.transactionId + '.json'), 'utf8'));
    assert.equal(record.state, 'committed');
    assert.match(record.undoToken, /^[a-f0-9]{64}$/);
    assert.equal(JSON.stringify(applied).includes(record.undoToken), false, 'Token Undo tidak pernah keluar dari main.');

    const read = relative => JSON.parse(fs.readFileSync(fx.dir('Novel/' + relative), 'utf8'));
    assert.equal(read('novel-meta.json').cover, 'alt.png');
    assert.equal(read('novel-meta.json').storyDesc, 'bg.png di sini cuma teks');
    assert.deepEqual(read('chapters.json').map(item => item.cover), ['alt.png', 'alt.png']);
    const bab1 = read('Bab 1/script.json');
    assert.deepEqual([bab1[0].background, bab1[1].sprite, bab1[1].text, bab1[2].background, bab1[3].muatanExtension],
        ['../alt.png', ['../alt.png', 'rin.png'], 'bg.png bukan rujukan', '../alt.png', { path: '../bg.png' }]);
    assert.deepEqual(read('Bab 2/script.json')[1], { type: 'custom', command: 'efek', params: '{"src":"../bg.png"}' });
    assert.equal(sha(fs.readFileSync(fx.dir('Novel/bg.png'))), sha(PNG), 'Media asal tidak disentuh.');
    assert.equal(sha(fs.readFileSync(fx.dir('Novel/alt.png'))), sha(PNG_ALT));
    assert.deepEqual(fx.tree('Novel2'), other, 'Novel lain tidak tersentuh.');

    const again = await fx.apply(gen, preview);
    assert.equal(again.code, 'PERSETUJUAN_TIDAK_BERLAKU', 'Satu persetujuan, satu penerapan.');
    assert.equal(fx.artifacts().length, 1);

    const status = await fx.status(gen);
    assert.deepEqual(status.pending, []);
    assert.equal(status.history.entries[0].transactionId, applied.transactionId);
    assert.equal(status.history.entries[0].state, 'committed');
    assert.equal(status.history.entries[0].undo.available, true);

    fx.answer(0);
    const undone = await fx.undo(gen, applied.transactionId);
    assert.equal(undone.success, true, JSON.stringify(undone));
    assert.match(fx.dialogs[2].options.title, /Batalkan perubahan rujukan/);
    assert.deepEqual(undone.reload, { chapters: ['Bab 1', 'Bab 2'], metadata: true, manifest: true });
    assert.deepEqual(fx.tree(), original, 'Undo mengembalikan byte persis; rujukan lama ke alt.png tetap.');
    const afterUndo = await fx.status(gen);
    const entry = afterUndo.history.entries.find(item => item.transactionId === applied.transactionId);
    assert.equal(entry.undo.reason, 'SUDAH_DIBATALKAN');
    assert.equal(afterUndo.history.entries[0].operation, 'undo-replace-reference');
    const second = await fx.undo(gen, applied.transactionId);
    assert.equal(second.code, 'UNDO_TIDAK_TERSEDIA');
    assert.equal(fx.dialogs.length, 3, 'Undo kedua ditolak sebelum dialog.');
});

// ============================================================================
// 2. PEMILIK, PENGIRIM, HANDLE
// ============================================================================

test('pengirim bukan editor, frame lain, generasi basi, reload, tutup, dan pindah novel ditolak; payload berlebih bukan izin', async (t) => {
    const fx = assemble(t);
    const original = fx.tree();
    const gen = await fx.bind();
    const preview = await fx.preview(gen);

    for (const from of [fx.event({ senderId: 4321 }), fx.event({ parent: {} }), fx.event({ url: 'file:///lain/halaman.html' })]) {
        for (const channel of ['asset-reference:bind', 'asset-reference:status', 'asset-reference:preview', 'asset-reference:apply',
            'asset-reference:undo', 'asset-reference:recover']) {
            const res = await fx.call(channel, { generation: gen, novelTitle: 'Novel', handle: preview.handle }, from);
            assert.equal(res.code, 'PEMANGGIL_BUKAN_EDITOR', channel);
        }
    }
    assert.equal((await fx.apply(gen, preview, {}, fx.event({ routingId: 2 }))).code, 'KONTEKS_EDITOR_BELUM_TERIKAT');
    assert.equal((await fx.apply(gen + 50, preview)).code, 'KONTEKS_EDITOR_BERGANTI');

    // Rencana, kandidat, receipt, token, atau path kiriman renderer tidak dibaca sama sekali.
    const forged = await fx.apply(gen, preview, { payload: {
        approval: undefined, plan: { success: true, status: 'reviewable' }, documents: [{ document: 'Bab 1/script.json' }],
        target: fx.dir('Novel/Bab 1/script.json'), receipt: {}, undoToken: 'a'.repeat(64) } });
    assert.equal(forged.code, 'PERSETUJUAN_BELUM_ADA');
    assert.equal((await fx.apply(gen, Object.assign({}, preview, { handle: 'f'.repeat(48) }))).code, 'PERSETUJUAN_TIDAK_BERLAKU');

    const gen2 = await fx.bind('Novel2');
    assert.equal((await fx.apply(gen, preview)).code, 'KONTEKS_EDITOR_BERGANTI');
    assert.equal((await fx.apply(gen2, preview, { state: { novelTitle: 'Novel2' } })).code, 'PERSETUJUAN_TIDAK_BERLAKU',
        'Handle novel lama tidak berlaku di konteks novel baru.');

    const gen3 = await fx.bind();
    const preview3 = await fx.preview(gen3);
    const held = await fx.apply(gen3, preview3, { state: { novelTitle: 'Novel2' } });
    assert.deepEqual(holdCodes(held), ['KEADAAN_EDITOR_TIDAK_DIKETAHUI'], 'Renderer yang sudah pindah novel tidak menulis.');
    fx.contents.emit('did-start-navigation', {}, 'file:///x', false, true);
    assert.equal((await fx.apply(gen3, preview3)).code, 'KONTEKS_EDITOR_BELUM_TERIKAT', 'Reload melepas konteks.');
    const gen4 = await fx.bind();
    fx.contents.emit('destroyed');
    assert.equal((await fx.status(gen4)).code, 'KONTEKS_EDITOR_BELUM_TERIKAT', 'Jendela ditutup melepas konteks.');

    assert.equal(fx.dialogs.length, 0);
    assert.deepEqual(fx.tree(), original);
    assert.deepEqual([fx.artifacts(), fx.undoFiles()], [[], []]);
});

test('klik ganda dan permintaan serentak: satu persetujuan memicu tepat satu penerapan', async (t) => {
    const fx = assemble(t);
    const gen = await fx.bind();
    const preview = await fx.preview(gen);
    fx.answer('hold');
    const first = fx.apply(gen, preview);
    await waitFor(() => fx.dialogs.length === 1 && fx.dialogs[0].resolve, 'dialog persetujuan pertama');
    assert.equal((await fx.apply(gen, preview)).code, 'PERSETUJUAN_SEDANG_DIMINTA');
    const preview2 = await fx.preview(gen, { payload: { target: 'lain.png' } });
    assert.equal((await fx.apply(gen, preview2)).code, 'OPERASI_RUJUKAN_BERJALAN', 'Handle lain ditahan selama satu operasi tulis berjalan.');
    assert.equal((await fx.recover(gen, 'ar_tidak_ada')).code, 'OPERASI_RUJUKAN_BERJALAN');
    fx.dialogs[0].resolve(true);
    const done = await first;
    assert.equal(done.outcome, 'berhasil', JSON.stringify(done));
    assert.equal((await fx.apply(gen, preview)).code, 'PERSETUJUAN_TIDAK_BERLAKU');
    assert.equal((await fx.apply(gen, preview2)).code, 'PERSETUJUAN_TIDAK_BERLAKU', 'Commit menggugurkan pratinjau lain novel ini.');
    assert.equal(fx.artifacts().length, 1);
    assert.equal(fx.dialogs.length, 1);
});

test('perubahan selagi dialog persetujuan tertahan: reload, pindah novel, draft muncul, atau disk berubah tidak menulis', async (t) => {
    const fx = assemble(t);
    const original = fx.tree();
    async function whileHeld(change) {
        const gen = await fx.bind();
        const preview = await fx.preview(gen);
        const count = fx.dialogs.length;
        fx.answer('hold');
        const pending = fx.apply(gen, preview);
        await waitFor(() => fx.dialogs.length === count + 1 && fx.dialogs[count].resolve, 'dialog tertahan');
        await change();
        fx.dialogs[count].resolve(true);
        return pending;
    }

    const reloaded = await whileHeld(() => fx.contents.emit('did-start-navigation', {}, 'file:///x', false, true));
    assert.equal(reloaded.code, 'KONTEKS_EDITOR_BERGANTI');
    const moved = await whileHeld(() => fx.bind('Novel2'));
    assert.equal(moved.code, 'KONTEKS_EDITOR_BERGANTI');
    assert.deepEqual(fx.tree(), original);
    assert.deepEqual([fx.artifacts(), fx.undoFiles()], [[], []]);

    const drafted = await whileHeld(() => fx.writeDraft('Bab 1'));
    assert.equal(drafted.outcome, 'ditahan');
    assert.equal(drafted.approvalUsed, true, 'Persetujuan yang sudah diberikan tidak bisa dipakai ulang.');
    assert.ok(holdCodes(drafted).includes('DRAFT_NASKAH_BELUM_DISIMPAN'), JSON.stringify(drafted.holds));
    assert.deepEqual(fx.tree(), original);
    assert.equal(fx.draftFiles().length, 1, 'Draft yang muncul tidak dihapus.');
    await fx.call('script-draft:release', {});
    fs.rmSync(path.join(fx.roots.drafts, fx.draftFiles()[0]));

    const outside = Buffer.from(JSON.stringify([{ type: 'dialogue', text: 'Disunting editor teks luar',
        charSprites: [{ src: '../bg.png' }] }], null, 2));
    const stale = await whileHeld(() => fs.writeFileSync(fx.dir('Novel/Bab 2/script.json'), outside));
    assert.equal(stale.outcome, 'basi', JSON.stringify(stale));
    assert.equal(stale.success, false);
    assert.equal(fs.readFileSync(fx.dir('Novel/Bab 2/script.json')).equals(outside), true, 'Suntingan luar tidak ditimpa.');
    assert.deepEqual(fx.artifacts(), []);
    assert.deepEqual(fx.undoFiles(), [], 'Catatan Undo penerapan yang tidak terjadi dibuang.');
});

// ============================================================================
// 3. DRAFT DAN KEADAAN EDITOR
// ============================================================================

test('draft belum disimpan, ketikan tertunda, journal draft, dan keadaan editor tak konsisten menahan tanpa autosave atau hapus draft', async (t) => {
    const fx = assemble(t);
    const original = fx.tree();
    const gen = await fx.bind();
    const preview = await fx.preview(gen);
    const cases = [
        [{ chapter: 'Bab 1', script: { open: true, dirty: true, pending: false } }, 'NASKAH_BELUM_DISIMPAN'],
        [{ chapter: 'Bab 1', script: { open: true, dirty: false, pending: true } }, 'NASKAH_BELUM_DISIMPAN'],
        [{ chapter: 'Bab 1', script: null }, 'NASKAH_BELUM_DISIMPAN'],
        [{ chapter: 'Bab 2', translationDirty: null }, 'TERJEMAHAN_BELUM_DISIMPAN'],
        [{ manifestDirty: true }, 'MANIFEST_BELUM_DISIMPAN'],
        [{ profileDirty: null }, 'PROFIL_BELUM_DISIMPAN'],
        [{ saving: true }, 'PENYIMPANAN_BERJALAN'],
        [{ transactionHold: true }, 'TRANSAKSI_LAIN_BERJALAN'],
        [{ reloadRequired: true }, 'MUAT_ULANG_BELUM_SELESAI'],
        [{ chapter: 7 }, 'KEADAAN_EDITOR_TIDAK_DIKETAHUI']
    ];
    for (const [state, code] of cases) {
        const held = await fx.apply(gen, preview, { state });
        assert.equal(held.outcome, 'ditahan', JSON.stringify(state));
        assert.deepEqual(holdCodes(held), [code], JSON.stringify(state));
        assert.equal(held.approvalUsed, undefined, 'Penahan sebelum dialog tidak memakai persetujuan.');
    }
    const missing = await fx.call('asset-reference:apply', { generation: gen, handle: preview.handle, planId: preview.planId,
        approval: fx.approval(preview) });
    assert.deepEqual(holdCodes(missing), ['KEADAAN_EDITOR_TIDAK_DIKETAHUI', 'SESI_EDITOR_TIDAK_DIKETAHUI'],
        'Tanpa potret editor maupun laporan sesi dokumen, tidak ada yang diloloskan.');

    // Chapter yang tidak disentuh boleh kotor: penerapan sampai ke dialog.
    fx.answer(1);
    const unrelated = await fx.apply(gen, preview, { state: { chapter: 'Bab 3', script: { open: true, dirty: true, pending: true } } });
    assert.equal(unrelated.outcome, 'dibatalkan');
    assert.equal(fx.dialogs.length, 1);

    // Renderer bilang bersih, journal draft bilang ada ketikan: journal yang menang.
    await fx.writeDraft('Bab 1');
    const draftBytes = fs.readFileSync(path.join(fx.roots.drafts, fx.draftFiles()[0]));
    const journal = await fx.apply(gen, preview, { state: { chapter: 'Bab 1', script: { open: true, dirty: false, pending: false } } });
    assert.deepEqual(holdCodes(journal), ['DRAFT_NASKAH_BELUM_DISIMPAN']);
    const mismatch = await fx.apply(gen, preview, { state: { chapter: 'Bab 3' } });
    assert.deepEqual(holdCodes(mismatch).sort(), ['DRAFT_NASKAH_BELUM_DISIMPAN', 'KEADAAN_EDITOR_TIDAK_KONSISTEN']);
    const shown = await fx.preview(gen, { state: { chapter: 'Bab 1' } });
    assert.deepEqual(holdCodes(shown), ['DRAFT_NASKAH_BELUM_DISIMPAN'], 'Pratinjau menyebut penahannya, tetap baca-saja.');

    // Draft sesi lalu yang belum diputuskan (aplikasi dibuka ulang).
    const fx2 = fx.restart();
    const gen2 = await fx2.bind();
    const preview2 = await fx2.preview(gen2);
    const bound = await fx2.call('script-draft:bind', { storyTitle: 'Novel', chapterName: 'Bab 1',
        sourceRevision: sha(fs.readFileSync(fx.dir('Novel/Bab 1/script.json'))) });
    assert.equal(bound.draft && bound.draft.token ? 'ditawarkan' : 'tidak', 'ditawarkan');
    const awaiting = await fx2.apply(gen2, preview2, { state: { chapter: 'Bab 1' } });
    assert.deepEqual(holdCodes(awaiting).sort(), ['DRAFT_MENUNGGU_KEPUTUSAN', 'DRAFT_NASKAH_BELUM_DISIMPAN']);

    assert.equal(fs.readFileSync(path.join(fx.roots.drafts, fx.draftFiles()[0])).equals(draftBytes), true,
        'Draft tidak di-autosave, digeser, atau dihapus.');
    assert.deepEqual(fx.tree(), original);
    assert.deepEqual([fx.artifacts(), fx.undoFiles()], [[], []]);
});

// ============================================================================
// 4. TOKEN UNDO DAN RESTART
// ============================================================================

test('token Undo gagal disimpan: commit tetap dilaporkan, Undo cuma selama sesi, sesudah restart tidak diklaim tersedia', async (t) => {
    const failing = { mode: null };
    const undoFs = Object.assign(Object.create(fs), {
        renameSync(from, to) {
            const exists = fs.existsSync(to);
            if ((failing.mode === 'begin' && !exists) || (failing.mode === 'commit' && exists)) throw eio();
            return fs.renameSync(from, to);
        }
    });
    const fx = assemble(t, { undoFs });
    const original = fx.tree();
    const gen = await fx.bind();

    failing.mode = 'begin';
    fx.answer(0);
    const refused = await fx.apply(gen, await fx.preview(gen));
    assert.equal(refused.code, 'CATATAN_UNDO_TIDAK_DAPAT_DISIAPKAN', JSON.stringify(refused));
    assert.deepEqual(fx.tree(), original, 'Tanpa catatan Undo, penerapan tidak dijalankan.');
    assert.deepEqual(fx.artifacts(), []);

    failing.mode = 'commit';
    fx.answer(0);
    const applied = await fx.apply(gen, await fx.preview(gen));
    assert.equal(applied.success, true, JSON.stringify(applied));
    assert.equal(applied.undo.available, true);
    assert.equal(applied.undo.persisted, false);
    assert.equal(applied.undo.reason, 'TOKEN_TIDAK_TERSIMPAN');
    assert.match(applied.undo.message, /hanya tersedia sampai aplikasi ini ditutup/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(fx.roots.undo, applied.transactionId + '.json'), 'utf8')).state, 'applying');
    const inSession = (await fx.status(gen)).history.entries[0];
    assert.deepEqual([inSession.undo.available, inSession.undo.persisted], [true, false]);

    // Novel2 di sesi yang sama: token memori cukup untuk Undo selama aplikasi terbuka.
    const gen2 = await fx.bind('Novel2');
    const other = fx.tree('Novel2');
    fx.answer(0);
    const applied2 = await fx.apply(gen2, await fx.preview(gen2, { state: { novelTitle: 'Novel2' } }), { state: { novelTitle: 'Novel2' } });
    assert.equal(applied2.undo.persisted, false);
    fx.answer(0);
    const undone2 = await fx.undo(gen2, applied2.transactionId, { novelTitle: 'Novel2' });
    assert.equal(undone2.success, true, JSON.stringify(undone2));
    assert.deepEqual(fx.tree('Novel2'), other);

    const fx2 = fx.restart();
    const committedTree = fx2.tree();
    const gen3 = await fx2.bind();
    const entry = (await fx2.status(gen3)).history.entries.find(item => item.transactionId === applied.transactionId);
    assert.equal(entry.state, 'committed', 'Celah token tetap dilaporkan committed.');
    assert.equal(entry.undo.available, false);
    assert.equal(entry.undo.reason, 'TOKEN_TIDAK_TERSIMPAN');
    const undo = await fx2.undo(gen3, applied.transactionId);
    assert.equal(undo.code, 'UNDO_TIDAK_TERSEDIA');
    const replanned = await fx2.preview(gen3);
    assert.equal(replanned.preview.status, 'blocked', 'Bukan transaksi gagal yang boleh diterapkan ulang.');
    assert.equal(replanned.handle, null);
    assert.ok(replanned.preview.blockers.some(item => item.code === 'TIDAK_ADA_PERUBAHAN'));
    const gen4 = await fx2.bind('Novel2');
    const entry2 = (await fx2.status(gen4)).history.entries.find(item => item.transactionId === applied2.transactionId);
    assert.equal(entry2.undo.reason, 'SUDAH_DIBATALKAN');
    assert.equal(fx2.dialogs.length, 0);
    assert.deepEqual(fx2.tree(), committedTree);
});

test('restart dengan transaksi tertunda: writer langsung tertahan, tidak ada pemulihan otomatis, pemulihan cuma sesudah keputusan eksplisit, konflik luar tidak ditimpa', async (t) => {
    const failing = { receipt: false };
    const assetFs = Object.assign(Object.create(fs), {
        renameSync(from, to) {
            if (failing.receipt && path.basename(to) === 'receipt.json') throw eio();
            return fs.renameSync(from, to);
        }
    });
    const fx = assemble(t, { assetFs });
    const original = fx.tree();
    const gen = await fx.bind();
    const preview = await fx.preview(gen);
    failing.receipt = true;
    fx.answer(0);
    const ambiguous = await fx.apply(gen, preview);
    assert.equal(ambiguous.outcome, 'perlu-recovery', JSON.stringify(ambiguous));
    assert.equal(ambiguous.success, false);
    assert.equal(ambiguous.approvalUsed, true);
    assert.equal((await fx.apply(gen, preview)).code, 'PERSETUJUAN_TIDAK_BERLAKU', 'Hasil ambigu tidak membuka penerapan kedua.');
    assert.equal(fx.artifacts().length, 1);
    const transactionId = ambiguous.transactionId;
    const candidate = fx.tree();
    assert.notDeepEqual(candidate, original);

    const fx2 = fx.restart();
    assert.deepEqual(fx2.tree(), candidate, 'Membuka aplikasi tidak memulihkan atau me-Undo apa pun.');
    // Discovery terdaftar sebelum writer: tanpa panel dibuka, writer naskah dan novel tertahan.
    const save = await fx2.saveScript('Novel', 'Bab 1');
    assert.equal(save.success, false, JSON.stringify(save));
    assert.equal((await fx2.call('update-story-desc', { novelTitle: 'Novel', storyDesc: 'x' })).success, false);
    assert.equal((await fx2.saveScript('Novel2', 'Bab 1')).success, true, 'Novel lain tidak tertahan.');
    assert.deepEqual(fx2.tree(), candidate);

    const gen2 = await fx2.bind('Novel2');
    assert.deepEqual((await fx2.status(gen2)).pending, [], 'Transaksi novel lain tidak tampil di sini.');
    assert.equal((await fx2.recover(gen2, transactionId, { novelTitle: 'Novel2' })).code, 'TRANSAKSI_BUKAN_MILIK_NOVEL_INI');

    const gen3 = await fx2.bind();
    const status = await fx2.status(gen3);
    assert.deepEqual(status.pending.map(item => [item.transactionId, item.state]), [[transactionId, 'fully-applied']]);
    const blocked = await fx2.preview(gen3, { payload: { target: 'lain.png' } });
    assert.ok(holdCodes(blocked).includes('NOVEL_MENUNGGU_RECOVERY'), JSON.stringify(blocked.holds));

    fx2.answer(1);
    assert.equal((await fx2.recover(gen3, transactionId)).outcome, 'dibatalkan');
    assert.match(fx2.dialogs[0].options.title, /Pulihkan transaksi tertunda/);
    assert.deepEqual(fx2.tree(), candidate);

    const third = Buffer.from(JSON.stringify([{ type: 'dialogue', text: 'Versi ketiga dari luar' }], null, 2));
    fs.writeFileSync(fx2.dir('Novel/Bab 2/script.json'), third);
    fx2.answer(0);
    const conflict = await fx2.recover(gen3, transactionId);
    assert.equal(conflict.outcome, 'konflik', JSON.stringify(conflict));
    assert.equal(conflict.state, 'recovery-conflict');
    assert.deepEqual(conflict.conflicts.map(item => item.document), ['Bab 2/script.json']);
    assert.equal(fs.readFileSync(fx2.dir('Novel/Bab 2/script.json')).equals(third), true, 'Versi ketiga tidak ditimpa.');
    assert.equal((await fx2.status(gen3)).pending.length, 1, 'Masih tertunda dan tetap menahan.');

    const before = JSON.parse(fs.readFileSync(path.join(fx.roots.asset, transactionId, 'journal.json'), 'utf8'))
        .documents.find(doc => doc.document === 'Bab 2/script.json');
    fs.copyFileSync(path.join(fx.roots.asset, transactionId, before.backup), fx2.dir('Novel/Bab 2/script.json'));
    fx2.answer(0);
    const recovered = await fx2.recover(gen3, transactionId);
    assert.equal(recovered.success, true, JSON.stringify(recovered));
    assert.equal(recovered.outcome, 'dipulihkan');
    assert.deepEqual(fx2.tree(), original);
    assert.deepEqual((await fx2.status(gen3)).pending, []);
    assert.deepEqual(fx2.undoFiles(), [], 'Catatan Undo transaksi yang dipulihkan dibuang.');
    assert.equal((await fx2.saveScript('Novel', 'Bab 1')).success, true);
});

// ============================================================================
// 5. KOMPOSISI, LOCK, PEMILIK UNDO, ARTEFAK RUSAK
// ============================================================================

test('komposisi gagal menahan semua penulisan novel, bukan fallback ke penulisan tanpa transaksi aset', async (t) => {
    for (const assetRoot of [work => path.join(work, 'visual_novels', 'artefak'), work => path.join(work, 'transaksi-rename')]) {
        const fx = assemble(t, { assetRoot });
        assert.equal(fx.service, null);
        const original = fx.tree();
        const bound = await fx.call('asset-reference:bind', { novelTitle: 'Novel' });
        assert.equal(bound.success, true);
        assert.equal(bound.available.service, false);
        assert.match(bound.message, /tidak terpasang/);
        assert.equal((await fx.preview(bound.document.generation)).code, 'LAYANAN_TRANSAKSI_ASET_TIDAK_TERPASANG');
        for (const novel of ['Novel', 'Novel2']) {
            const save = await fx.saveScript(novel, 'Bab 1');
            assert.equal(save.success, false, novel + ': ' + JSON.stringify(save));
            assert.equal((await fx.call('update-story-desc', { novelTitle: novel, storyDesc: 'x' })).success, false);
        }
        assert.deepEqual(fx.tree(), original);
    }
});

test('lock dan pending rename ikut menahan penerapan sebelum dialog; Undo dari konteks novel lain dan catatan Undo rusak ditolak', async (t) => {
    const fx = assemble(t);
    const original = fx.tree();
    const gen = await fx.bind();
    const preview = await fx.preview(gen);
    const k = fx.services.coordinator;
    const lease = k.acquire(k.chapterKey(fx.dir('Novel/Bab 2')));
    assert.ok(lease);
    assert.deepEqual(holdCodes(await fx.apply(gen, preview)), ['NOVEL_SEDANG_DIPAKAI']);
    lease.release();
    // Entri asing di akar artefak rename: discovery rename tidak pasti, semua tertahan.
    fs.mkdirSync(path.join(fx.roots.rename, 'asing'), { recursive: true });
    fs.writeFileSync(path.join(fx.roots.rename, 'asing', 'isi.bin'), 'x');
    assert.deepEqual(holdCodes(await fx.apply(gen, preview)), ['KEADAAN_TRANSAKSI_TIDAK_PASTI']);
    fs.rmSync(path.join(fx.roots.rename, 'asing'), { recursive: true });
    assert.equal(fx.dialogs.length, 0);
    assert.deepEqual(fx.tree(), original);

    fx.answer(0);
    const applied = await fx.apply(gen, preview);
    assert.equal(applied.success, true, JSON.stringify(applied));
    const committed = fx.tree();
    const gen2 = await fx.bind('Novel2');
    const foreign = await fx.undo(gen2, applied.transactionId, { novelTitle: 'Novel2' });
    assert.equal(foreign.code, 'TRANSAKSI_BUKAN_MILIK_NOVEL_INI');

    const gen3 = await fx.bind();
    const recordFile = path.join(fx.roots.undo, applied.transactionId + '.json');
    const record = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
    fs.writeFileSync(recordFile, JSON.stringify(Object.assign({}, record, { undoToken: 'f'.repeat(64) }), null, 2));
    fx.answer(0);
    const wrongToken = await fx.undo(gen3, applied.transactionId);
    assert.equal(wrongToken.code, 'TOKEN_TIDAK_COCOK', JSON.stringify(wrongToken));
    const tampered = Buffer.from(JSON.stringify(Object.assign({}, record, { ekstra: true }), null, 2));
    fs.writeFileSync(recordFile, tampered);
    const corrupt = await fx.undo(gen3, applied.transactionId);
    assert.equal(corrupt.code, 'UNDO_TIDAK_TERSEDIA');
    assert.match(corrupt.message, /rusak/);
    const status = await fx.status(gen3);
    assert.equal(status.history.corrupt, 1);
    assert.equal(fs.readFileSync(recordFile).equals(tampered), true, 'Catatan rusak tidak dihapus atau ditimpa.');

    // Receipt rusak: bukan committed, Undo ditolak sebelum dialog, novel tertahan.
    fs.writeFileSync(recordFile, JSON.stringify(record, null, 2));
    const receiptFile = path.join(fx.roots.asset, applied.transactionId, 'receipt.json');
    const receipt = JSON.parse(fs.readFileSync(receiptFile, 'utf8'));
    fs.writeFileSync(receiptFile, JSON.stringify(Object.assign({}, receipt, { planId: 'b'.repeat(64) }), null, 2));
    const dialogs = fx.dialogs.length;
    assert.equal((await fx.undo(gen3, applied.transactionId)).code, 'UNDO_TIDAK_TERSEDIA');
    assert.equal(fx.dialogs.length, dialogs);
    assert.equal((await fx.status(gen3)).pending.length, 1, 'Receipt rusak tampil sebagai transaksi yang menahan.');
    assert.deepEqual(fx.tree(), committed);
});
