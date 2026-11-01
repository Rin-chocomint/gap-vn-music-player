// VN-07 C3G: baseline Profil/Struktur Chapter milik main dan sesi dokumen editor, lewat
// perakitan PRODUK (vn-engine/index.js) dengan Electron tiruan.
//
// Pola harness sama dengan asset-reference-editor-ipc.test.js: handler yang dipanggil di
// sini dipasang initVNEngine, dengan koordinator, discovery transaksi, sesi dokumen, dan
// writer novel-crud dari perakitan yang sama. Dialog persetujuan C3F disuntik lewat
// `deps.dialog`. Frame editor tiruan menjawab flush main lewat pintu ack produk; test
// mengubah jawabannya untuk meniru ketikan selama dialog atau renderer yang diam.
//
// Disk milik run: mkdtemp di temp sistem, dihapus sesudah path-nya diperiksa lagi.
// Bukti tiap penolakan adalah byte disk (sha), bukan cuma `success:false`.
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
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function seedNovel(root, name) {
    const write = (relative, value, indent = 2) => {
        const target = path.join(root, name, ...relative.split('/'));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, Buffer.isBuffer(value) || typeof value === 'string' ? value : JSON.stringify(value, null, indent));
    };
    write('bg.png', PNG);
    write('alt.png', PNG_ALT);
    write('novel-meta.json', { id: 'id-' + name, title: name, cover: 'bg.png', description: 'Deskripsi asli', genre: 'Drama',
        fieldMasaDepan: { tetap: true }, editorState: { newNovelOnboarding: { createdForId: 'id-' + name, shownAt: null } } });
    write('chapters.json', [{ folder: 'Bab 1', order: 0, cover: 'bg.png', fieldMasaDepan: 'tetap' }, { folder: 'Bab 2', order: 1 }], 4);
    write('hub-config.json', { hubType: 'default', hubModeConfirmed: true, menu: { bgm: 'lagu.mp3' },
        chapterConfig: { 'Bab 2': { hidden: true, spriteSlots: { kiri: 'a.png' }, fieldMasaDepan: 'x' } } });
    write('Bab 1/script.json', [{ type: 'dialogue', text: 'Satu' }]);
    write('Bab 2/script.json', [{ type: 'dialogue', text: 'Dua' }]);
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

const codeOf = result => (result && result.code) || null;
const holdCodes = result => ((result && result.holds) || []).map(item => item.code);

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

const route = { handlers: {}, assetFs: null, services: null };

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
    BrowserWindow: class extends EventEmitter {},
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
        if (request === './asset-reference-transaction') {
            return Object.assign({}, loaded, { composeAssetReferenceTransactions: options =>
                loaded.composeAssetReferenceTransactions(route.assetFs ? Object.assign({}, options, { fsImpl: route.assetFs }) : options) });
        }
    }
    return loaded;
};
test.after(() => { Module._load = originalLoad; });
const engine = require(indexPath);

let nextContentsId = 7100;

function removeWork(work) {
    const absolute = path.resolve(work);
    if (!absolute.startsWith(path.resolve(os.tmpdir())) || !path.basename(absolute).startsWith('vn-uji-c3g-')) {
        throw new Error('Menolak menghapus direktori di luar temp milik test: ' + absolute);
    }
    fs.rmSync(absolute, { recursive: true, force: true });
}

function assemble(t, options = {}) {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'vn-uji-c3g-'));
    const novels = path.join(work, 'visual_novels');
    t.after(() => removeWork(work));
    fs.mkdirSync(novels, { recursive: true });
    seedNovel(novels, 'Novel');
    seedNovel(novels, 'Novel2');
    route.handlers = {};
    route.assetFs = options.assetFs || null;
    route.services = null;

    const contents = new EventEmitter();
    contents.id = nextContentsId++;
    contents.send = () => {};
    contents.isDestroyed = () => false;
    const win = { isDestroyed: () => false, webContents: contents, loadFile() {} };
    const answers = [];
    const dialogs = [];
    const dialog = Object.assign({}, electron.dialog, {
        showMessageBox(first, second) {
            const entry = { options: second || first };
            dialogs.push(entry);
            const answer = answers.length ? answers.shift() : 'unexpected';
            if (answer === 'unexpected') return Promise.reject(new Error('Dialog tidak diharapkan: ' + entry.options.title));
            if (answer === 'hold') return new Promise((resolve) => { entry.resolve = ok => resolve({ response: ok ? 0 : 1 }); });
            return Promise.resolve({ response: answer });
        }
    });
    const roots = {
        rename: path.join(work, 'transaksi-rename'),
        asset: path.join(work, 'transaksi-aset'),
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
        editorSessionFlushTimeoutMs: 300,
        dialog
    });
    const handlers = route.handlers;

    // Frame editor tiruan. Flush main dijawab dari `renderer` lewat pintu ack produk.
    // Default: keadaan yang sama dengan permintaan terakhir (editor tidak disentuh).
    const renderer = { answer: true, state: undefined, session: undefined, generation: undefined, requested: {} };
    let session = null;
    const event = (overrides = {}) => {
        const from = {
            sender: { id: overrides.senderId || contents.id, isDestroyed: () => false,
                getURL: () => overrides.url || pathToFileURL(renamePreview.EDITOR_PAGE_PATH).href,
                send(channel, message) {
                    if (channel !== 'editor-session:flush' || renderer.answer === false) return;
                    setImmediate(() => handlers['editor-session:ack'](from, JSON.parse(JSON.stringify({
                        nonce: message.nonce,
                        generation: renderer.generation !== undefined ? renderer.generation : (session ? session.generation : null),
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
        work, novels, roots, contents, dialogs, dir, renderer, event,
        services: () => route.services,
        answer(...values) { answers.push(...values); },
        tree: (name = 'Novel') => tree(dir(name)),
        bytes: relative => fs.readFileSync(dir(relative)),
        json: relative => JSON.parse(fs.readFileSync(dir(relative), 'utf8')),
        artifacts: () => { try { return fs.readdirSync(roots.asset); } catch (_) { return []; } },
        async call(channel, payload, from, extra) {
            assert.equal(typeof handlers[channel], 'function', 'Channel terpasang: ' + channel);
            const args = [from || event(), JSON.parse(JSON.stringify(payload === undefined ? {} : payload))];
            if (extra !== undefined) args.push(JSON.parse(JSON.stringify(extra)));
            const result = await handlers[channel](...args);
            return result === undefined ? result : JSON.parse(JSON.stringify(result));
        },
        // Novel dibuka di editor: sesi dokumen (produk: loadNovelForEditing) dan konteks panel
        // rujukan aset (produk: panel dibuka) dari frame yang sama.
        async open(novel = 'Novel', from) {
            const bound = await fx.call('editor-session:bind', { novelTitle: novel }, from);
            assert.equal(bound.success, true, JSON.stringify(bound));
            session = { novel, generation: bound.session.generation };
            return session.generation;
        },
        async panel(novel = 'Novel', from) {
            const res = await fx.call('asset-reference:bind', { novelTitle: novel }, from);
            assert.equal(res.success, true, JSON.stringify(res));
            return res.document.generation;
        },
        session: () => (session ? Object.assign({}, session) : null),
        async loadProfile(novel = 'Novel', from, generation) {
            return fx.call('get-hub-details', novel, from, { session: { generation: generation !== undefined ? generation : session.generation } });
        },
        async loadManifest(novel = 'Novel', from, generation) {
            return fx.call('chapter-manifest:get', { novelTitle: novel,
                session: { generation: generation !== undefined ? generation : session.generation } }, from);
        },
        saveProfile(novel, baseline, fields, from) {
            return fx.call('update-novel-details', Object.assign({ novelTitle: novel, baseline }, fields || {}), from);
        },
        saveManifest(novel, baseline, payload, from) {
            return fx.call('chapter-manifest:save', Object.assign({ novelTitle: novel, baseline,
                entries: [{ folder: 'Bab 1', title: 'Judul baru', cover: 'bg.png' }, { folder: 'Bab 2' }],
                chapterMeta: { 'Bab 1': { hidden: false, badge: '' }, 'Bab 2': { hidden: true, badge: '' } } }, payload || {}), from);
        },
        clean(overrides) {
            return Object.assign({ novelTitle: session ? session.novel : 'Novel', chapter: null,
                script: { open: false, dirty: false, pending: false }, translationDirty: false, manifestDirty: false,
                profileDirty: false, saving: false, transactionHold: false, reloadRequired: false }, overrides || {});
        },
        ack(overrides = {}) {
            const domain = d => Object.assign({ loaded: false, baseline: null, dirty: false, saving: false, editSeq: 0 }, d || {});
            return { generation: overrides.generation !== undefined ? overrides.generation : (session ? session.generation : null),
                frozen: overrides.frozen !== undefined ? overrides.frozen : true,
                domains: { profile: domain(overrides.profile), manifest: domain(overrides.manifest) } };
        },
        preview(generation, opts = {}) {
            return fx.call('asset-reference:preview', { generation, source: 'bg.png', target: 'alt.png',
                editorState: fx.clean(opts.state), editorSession: fx.ack(opts.session) });
        },
        apply(generation, preview, opts = {}) {
            renderer.requested = { state: opts.state, session: opts.session };
            return fx.call('asset-reference:apply', { generation, handle: preview.handle, planId: preview.planId,
                approval: { planId: preview.planId, acknowledgedManualWork: true, manualFingerprint: preview.manualFingerprint },
                editorState: fx.clean(opts.state), editorSession: fx.ack(opts.session) });
        },
        undo(generation, transactionId, opts = {}) {
            renderer.requested = { state: opts.state, session: opts.session };
            return fx.call('asset-reference:undo', { generation, transactionId, editorState: fx.clean(opts.state),
                editorSession: fx.ack(opts.session) });
        },
        recover(generation, transactionId, opts = {}) {
            renderer.requested = { state: opts.state, session: opts.session };
            return fx.call('asset-reference:recover', { generation, transactionId, editorState: fx.clean(opts.state),
                editorSession: fx.ack(opts.session) });
        }
    };
    return fx;
}

const ENTRIES = (title = 'Judul baru') => [{ folder: 'Bab 1', title, cover: 'bg.png' }, { folder: 'Bab 2' }];

// ============================================================================
// 1. SIMPAN SAH DAN FORMAT LOSSLESS
// ============================================================================

test('simpan sah dengan baseline: field tak dikenal, editorState, kunci player, dan config Hub lain utuh; baseline lama gugur', async (t) => {
    const fx = assemble(t);
    await fx.open();
    const profile = await fx.loadProfile();
    assert.equal(profile.success, true, JSON.stringify(profile));
    assert.match(profile.profileBaseline.handle, /^[0-9a-f]{48}$/, 'Handle opaque, bukan revisi atau path.');
    assert.equal(JSON.stringify(profile).includes('ok:'), false, 'Token revisi tidak keluar dari main.');
    const manifest = await fx.loadManifest();
    assert.equal(manifest.success, true, JSON.stringify(manifest));
    assert.deepEqual(manifest.chapterMeta, { 'Bab 2': { hidden: true } }, 'Hidden/badge dari disk, bukan draft Hub renderer.');

    // editorState ditulis handler onboarding sesudah Profil dimuat: bukan konflik.
    const meta = fx.json('Novel/novel-meta.json');
    meta.editorState.newNovelOnboarding.shownAt = '2026-10-23T00:00:00.000Z';
    fs.writeFileSync(fx.dir('Novel/novel-meta.json'), JSON.stringify(meta, null, 2));
    const savedProfile = await fx.saveProfile('Novel', profile.profileBaseline.handle, { description: 'Baru', genre: 'Misteri' });
    assert.equal(savedProfile.success, true, JSON.stringify(savedProfile));
    const metaAfter = fx.json('Novel/novel-meta.json');
    assert.deepEqual([metaAfter.description, metaAfter.genre, metaAfter.id, metaAfter.title], ['Baru', 'Misteri', 'id-Novel', 'Novel']);
    assert.deepEqual(metaAfter.fieldMasaDepan, { tetap: true }, 'Field tak dikenal utuh.');
    assert.equal(metaAfter.editorState.newNovelOnboarding.shownAt, '2026-10-23T00:00:00.000Z', 'editorState onboarding utuh.');
    assert.notEqual(savedProfile.profileBaseline.handle, profile.profileBaseline.handle);
    const replay = fx.bytes('Novel/novel-meta.json');
    const again = await fx.saveProfile('Novel', profile.profileBaseline.handle, { description: 'Simpan kedua antre' });
    assert.equal(codeOf(again), 'BASELINE_TIDAK_BERLAKU', 'Baseline yang sudah dipakai tidak bisa menimpa simpan pertama.');
    assert.equal(again.conflict, true);
    assert.equal(fx.bytes('Novel/novel-meta.json').equals(replay), true);
    const third = await fx.saveProfile('Novel', savedProfile.profileBaseline.handle, { description: 'Pakai baseline baru' });
    assert.equal(third.success, true, JSON.stringify(third));

    // Struktur Chapter: config Hub lain berubah sesudah dimuat (Simpan Hub), bukan konflik.
    const config = fx.json('Novel/hub-config.json');
    config.menu.bgm = 'lagu-baru.mp3';
    fs.writeFileSync(fx.dir('Novel/hub-config.json'), JSON.stringify(config, null, 2));
    const savedManifest = await fx.saveManifest('Novel', manifest.baseline.handle, {
        chapterMeta: { 'Bab 1': { hidden: false, badge: 'BARU' }, 'Bab 2': { hidden: false, badge: '' } } });
    assert.equal(savedManifest.success, true, JSON.stringify(savedManifest));
    const chapters = fx.json('Novel/chapters.json');
    assert.deepEqual(chapters[0], { folder: 'Bab 1', order: 0, cover: 'bg.png', fieldMasaDepan: 'tetap', title: 'Judul baru' });
    const hub = fx.json('Novel/hub-config.json');
    assert.equal(hub.menu.bgm, 'lagu-baru.mp3', 'Config Hub dari disk, bukan dari renderer.');
    assert.deepEqual(hub.chapterConfig, { 'Bab 1': { badge: 'BARU' }, 'Bab 2': { spriteSlots: { kiri: 'a.png' }, fieldMasaDepan: 'x' } },
        'Melepas hidden tidak membuang kunci player maupun field tak dikenal.');
    assert.deepEqual(savedManifest.chapterMeta, { 'Bab 1': { badge: 'BARU' } });
    const twice = await fx.saveManifest('Novel', manifest.baseline.handle, { entries: ENTRIES('Antre kedua') });
    assert.equal(codeOf(twice), 'BASELINE_TIDAK_BERLAKU');
    assert.equal(fx.json('Novel/chapters.json')[0].title, 'Judul baru');
    assert.equal((await fx.saveManifest('Novel', savedManifest.baseline.handle, { entries: ENTRIES('Ketiga') })).success, true);
});

// ============================================================================
// 2. DISK BERUBAH SESUDAH DIMUAT
// ============================================================================

test('disk berubah sesudah dimuat (luar editor, hidden/badge, berkas dihapus atau dibuat) ditolak tanpa perubahan byte', async (t) => {
    const fx = assemble(t);
    await fx.open();
    const expectStale = async (label, run, document) => {
        const before = fx.tree();
        const result = await run();
        assert.equal(result.success, false, label + ': ' + JSON.stringify(result));
        assert.equal(codeOf(result), 'REVISI_BERUBAH', label);
        assert.equal(result.conflict, true, label);
        assert.equal(result.document, document, label);
        assert.deepEqual(fx.tree(), before, label + ': tidak ada byte yang berubah.');
    };

    let profile = await fx.loadProfile();
    const meta = fx.json('Novel/novel-meta.json');
    fs.writeFileSync(fx.dir('Novel/novel-meta.json'), JSON.stringify(Object.assign(meta, { description: 'Dari luar' }), null, 2));
    await expectStale('profil disunting di luar', () => fx.saveProfile('Novel', profile.profileBaseline.handle, { description: 'Basi' }),
        'novel-meta.json');
    await expectStale('update-story-desc basi', () => fx.call('update-story-desc', { novelTitle: 'Novel', storyDesc: 'Basi',
        baseline: profile.profileBaseline.handle }), 'novel-meta.json');

    let manifest = await fx.loadManifest();
    const chapters = fx.json('Novel/chapters.json');
    chapters[1].title = 'Dari luar';
    fs.writeFileSync(fx.dir('Novel/chapters.json'), JSON.stringify(chapters, null, 4));
    await expectStale('chapters.json disunting di luar', () => fx.saveManifest('Novel', manifest.baseline.handle), 'chapters.json');
    await expectStale('hapus manifest basi', () => fx.call('chapter-manifest:delete', { novelTitle: 'Novel',
        baseline: manifest.baseline.handle }), 'chapters.json');

    manifest = await fx.loadManifest();
    const config = fx.json('Novel/hub-config.json');
    config.chapterConfig['Bab 1'] = { badge: 'DARI LUAR' };
    fs.writeFileSync(fx.dir('Novel/hub-config.json'), JSON.stringify(config, null, 2));
    await expectStale('hidden/badge berubah di hub-config.json', () => fx.saveManifest('Novel', manifest.baseline.handle), 'hub-config.json');
    // Dependency kedua cuma diperiksa bila memang ditulis.
    const orderOnly = await fx.saveManifest('Novel', manifest.baseline.handle, { chapterMeta: undefined, entries: ENTRIES('Urutan saja') });
    assert.equal(orderOnly.success, true, JSON.stringify(orderOnly));
    assert.deepEqual(fx.json('Novel/hub-config.json'), config, 'hub-config.json tidak ditulis tanpa chapterMeta.');

    manifest = await fx.loadManifest();
    fs.unlinkSync(fx.dir('Novel/chapters.json'));
    const removed = await fx.saveManifest('Novel', manifest.baseline.handle);
    assert.equal(codeOf(removed), 'REVISI_BERUBAH');
    assert.match(removed.message, /dihapus/);
    assert.equal(fs.existsSync(fx.dir('Novel/chapters.json')), false, 'Berkas yang dihapus tidak dibuat ulang dari isi basi.');
    manifest = await fx.loadManifest();
    assert.equal(manifest.exists, false);
    fs.writeFileSync(fx.dir('Novel/chapters.json'), JSON.stringify([{ folder: 'Bab 2', order: 0 }]));
    const created = await fx.saveManifest('Novel', manifest.baseline.handle);
    assert.equal(codeOf(created), 'REVISI_BERUBAH');
    assert.match(created.message, /dibuat penulis lain/);

    profile = await fx.loadProfile();
    assert.equal((await fx.saveProfile('Novel', profile.profileBaseline.handle, { genre: 'Sah' })).success, true,
        'Sesudah dimuat ulang, simpan berjalan lagi.');
});

// ============================================================================
// 3. BASELINE, PENGIRIM, SESI
// ============================================================================

test('baseline hilang, palsu, milik frame/generasi/novel lain, atau sesudah reload dan tutup ditolak; alias di dalam akar berbagi pemilik, alias ke luar akar tidak dapat diikat', async (t) => {
    const fx = assemble(t);
    const original = fx.tree();
    const original2 = fx.tree('Novel2');
    await fx.open();
    const handle = (await fx.loadManifest()).baseline.handle;
    const profileHandle = (await fx.loadProfile()).profileBaseline.handle;
    const cases = [
        ['tanpa baseline', () => fx.saveManifest('Novel', undefined), 'BASELINE_WAJIB'],
        ['baseline bukan teks', () => fx.saveManifest('Novel', 42), 'BASELINE_TIDAK_SAH'],
        ['baseline palsu', () => fx.saveManifest('Novel', 'f'.repeat(48)), 'BASELINE_TIDAK_BERLAKU'],
        ['baseline Profil untuk Struktur Chapter', () => fx.saveManifest('Novel', profileHandle), 'BASELINE_TIDAK_BERLAKU'],
        ['frame lain', () => fx.saveManifest('Novel', handle, {}, fx.event({ routingId: 2 })), 'SESI_EDITOR_BELUM_TERIKAT'],
        ['pengirim bukan editor', () => fx.saveManifest('Novel', handle, {}, fx.event({ url: 'file:///lain.html' })), 'PEMANGGIL_BUKAN_EDITOR'],
        ['subframe', () => fx.saveManifest('Novel', handle, {}, fx.event({ parent: {} })), 'PEMANGGIL_BUKAN_EDITOR'],
        ['novel lain', () => fx.saveManifest('Novel2', handle), 'BASELINE_BUKAN_UNTUK_NOVEL_INI'],
        ['Profil tanpa baseline', () => fx.saveProfile('Novel', undefined, { genre: 'X' }), 'BASELINE_WAJIB'],
        ['update-story-desc tanpa baseline', () => fx.call('update-story-desc', { novelTitle: 'Novel', storyDesc: 'X' }), 'BASELINE_WAJIB']
    ];
    for (const [label, run, code] of cases) {
        const result = await run();
        assert.equal(codeOf(result), code, label + ': ' + JSON.stringify(result));
    }
    // Pembaca lain tidak menerbitkan atau menggugurkan baseline; permintaan generasi basi ditolak.
    const plain = await fx.call('chapter-manifest:get', { novelTitle: 'Novel' });
    assert.equal(plain.baseline, undefined);
    assert.equal((await fx.call('get-hub-details', 'Novel')).profileBaseline, undefined);
    const staleRequest = await fx.loadManifest('Novel', undefined, fx.session().generation + 9);
    assert.deepEqual([staleRequest.baseline, staleRequest.baselineIssue.code], [null, 'SESI_EDITOR_BERGANTI']);
    assert.equal((await fx.saveManifest('Novel', handle)).success, true, 'Baseline sah tetap berlaku sesudah semua penolakan.');

    // Pindah novel, reload, dan tutup jendela menggugurkan sesi frame itu.
    const next = (await fx.loadManifest()).baseline.handle;
    await fx.open('Novel2');
    assert.equal(codeOf(await fx.saveManifest('Novel', next)), 'BASELINE_BUKAN_UNTUK_NOVEL_INI');
    assert.equal(codeOf(await fx.saveManifest('Novel2', next)), 'BASELINE_TIDAK_BERLAKU');
    const novel2 = (await fx.loadManifest('Novel2')).baseline.handle;
    fx.contents.emit('did-start-navigation', {}, 'file:///x', true, true);
    assert.equal((await fx.saveManifest('Novel2', novel2, { entries: ENTRIES('Hash') })).success, true,
        'Navigasi di tempat tidak memuat ulang halaman.');
    const novel2b = (await fx.loadManifest('Novel2')).baseline.handle;
    fx.contents.emit('did-start-navigation', {}, 'file:///x', false, true);
    assert.equal(codeOf(await fx.saveManifest('Novel2', novel2b)), 'SESI_EDITOR_BELUM_TERIKAT', 'Reload melepas sesi.');
    await fx.open('Novel2');
    const novel2c = (await fx.loadManifest('Novel2')).baseline.handle;
    fx.contents.emit('destroyed');
    assert.equal(codeOf(await fx.saveManifest('Novel2', novel2c)), 'SESI_EDITOR_BELUM_TERIKAT', 'Jendela ditutup melepas sesi.');
    assert.deepEqual(fx.tree(), Object.assign({}, original, { 'chapters.json': fx.tree()['chapters.json'] }));
    assert.equal(fx.json('Novel/chapters.json')[0].title, 'Judul baru', 'Cuma simpan sah yang mendarat.');

    // Alias di dalam akar = novel fisik yang sama; alias ke luar akar tidak dapat diikat.
    fs.symlinkSync(fx.dir('Novel2'), fx.dir('Novel2 Alias'), 'junction');
    const outside = path.join(fx.work, 'luar');
    seedNovel(fx.work, 'luar');
    fs.symlinkSync(outside, fx.dir('Luar'), 'junction');
    await fx.open('Novel2');
    const alias = (await fx.loadManifest('Novel2 Alias')).baseline.handle;
    const viaAlias = await fx.saveManifest('Novel2 Alias', alias, { entries: ENTRIES('Lewat alias') });
    assert.equal(viaAlias.success, true, JSON.stringify(viaAlias));
    assert.equal(fx.json('Novel2/chapters.json')[0].title, 'Lewat alias', 'Tulisan lewat alias mendarat di pemiliknya.');
    const outsideBefore = tree(outside);
    const refused = await fx.call('editor-session:bind', { novelTitle: 'Luar' });
    assert.equal(codeOf(refused), 'NOVEL_DI_LUAR_AKAR');
    assert.equal(codeOf(await fx.saveManifest('Luar', alias)), 'NOVEL_DI_LUAR_AKAR');
    assert.deepEqual(tree(outside), outsideBefore);
    assert.notDeepEqual(fx.tree('Novel2'), original2);
});

// ============================================================================
// 4. DOKUMEN HILANG, RUSAK, TIDAK TERBACA
// ============================================================================

test('dokumen hilang, rusak, dan tidak terbaca dibedakan: berkas rusak tidak pernah ditimpa menjadi kosong', async (t) => {
    const fx = assemble(t);
    await fx.open();
    const profile = await fx.loadProfile();
    const manifest = await fx.loadManifest();

    fs.writeFileSync(fx.dir('Novel/novel-meta.json'), '{ "title": "Novel", rusak');
    const corruptMeta = fx.bytes('Novel/novel-meta.json');
    const readCorrupt = await fx.loadProfile();
    assert.deepEqual([readCorrupt.success, codeOf(readCorrupt)], [false, 'DOKUMEN_RUSAK']);
    assert.equal(readCorrupt.profileBaseline, undefined, 'Dokumen rusak tidak mendapat baseline.');
    const savedCorrupt = await fx.saveProfile('Novel', profile.profileBaseline.handle, { genre: 'X' });
    assert.equal(codeOf(savedCorrupt), 'DOKUMEN_RUSAK', JSON.stringify(savedCorrupt));
    assert.equal(fx.bytes('Novel/novel-meta.json').equals(corruptMeta), true);
    fs.writeFileSync(fx.dir('Novel/novel-meta.json'), JSON.stringify(['bukan objek']));
    assert.equal(codeOf(await fx.saveProfile('Novel', profile.profileBaseline.handle, { genre: 'X' })), 'DOKUMEN_RUSAK');

    fs.rmSync(fx.dir('Novel/novel-meta.json'));
    fs.mkdirSync(fx.dir('Novel/novel-meta.json'));
    const unreadable = await fx.loadProfile();
    assert.equal(codeOf(unreadable), 'DOKUMEN_TIDAK_TERBACA', JSON.stringify(unreadable));
    assert.equal(codeOf(await fx.saveProfile('Novel', profile.profileBaseline.handle, { genre: 'X' })), 'DOKUMEN_TIDAK_TERBACA');
    assert.equal(fs.statSync(fx.dir('Novel/novel-meta.json')).isDirectory(), true);
    fs.rmdirSync(fx.dir('Novel/novel-meta.json'));

    // Hilang sama sekali (tanpa index.html lama): editor mendapat profil kosong dengan baseline
    // "belum ada", dan simpan pertama boleh membuatnya. Pemanggil lain tetap jawaban lama.
    assert.equal((await fx.call('get-hub-details', 'Novel')).success, false);
    const missing = await fx.loadProfile();
    assert.deepEqual([missing.success, missing.metaMissing, missing.description], [true, true, '']);
    const createdMeta = await fx.saveProfile('Novel', missing.profileBaseline.handle, { description: 'Dibuat dari editor' });
    assert.equal(createdMeta.success, true, JSON.stringify(createdMeta));
    assert.equal(fx.json('Novel/novel-meta.json').description, 'Dibuat dari editor');

    fs.writeFileSync(fx.dir('Novel/chapters.json'), '[ { "folder": "Bab 1", rusak');
    const corruptManifest = fx.bytes('Novel/chapters.json');
    assert.equal(codeOf(await fx.loadManifest()), 'DOKUMEN_RUSAK');
    assert.equal(codeOf(await fx.saveManifest('Novel', manifest.baseline.handle)), 'DOKUMEN_RUSAK');
    assert.equal(codeOf(await fx.call('chapter-manifest:delete', { novelTitle: 'Novel', baseline: manifest.baseline.handle })),
        'DOKUMEN_RUSAK');
    assert.equal(fx.bytes('Novel/chapters.json').equals(corruptManifest), true, 'Manifest rusak tidak "dimulai bersih".');
    fs.writeFileSync(fx.dir('Novel/chapters.json'), JSON.stringify({ bukan: 'daftar' }));
    assert.equal(codeOf(await fx.loadManifest()), 'DOKUMEN_RUSAK', 'JSON yang bukan daftar juga rusak, bukan "tidak ada".');
    fs.writeFileSync(fx.dir('Novel/chapters.json'), JSON.stringify([{ folder: 'Bab 1', order: 0 }]));

    const fresh = await fx.loadManifest();
    fs.writeFileSync(fx.dir('Novel/hub-config.json'), '{ rusak');
    const corruptConfig = fx.bytes('Novel/hub-config.json');
    const withMeta = await fx.saveManifest('Novel', fresh.baseline.handle);
    assert.equal(codeOf(withMeta), 'DOKUMEN_RUSAK');
    assert.equal(withMeta.document, 'hub-config.json');
    assert.equal(fx.bytes('Novel/hub-config.json').equals(corruptConfig), true);
    assert.equal(codeOf(await fx.loadManifest()), 'DOKUMEN_RUSAK', 'View Struktur Chapter tidak dimuat tanpa hidden/badge yang sah.');
    const reader = await fx.call('chapter-manifest:get', { novelTitle: 'Novel' });
    assert.deepEqual([reader.success, reader.chapterMeta], [true, null], 'Pembaca lain tetap dijawab.');
    const orderOnly = await fx.saveManifest('Novel', fresh.baseline.handle, { chapterMeta: undefined });
    assert.equal(orderOnly.success, true, 'Tanpa chapterMeta, hub-config.json tidak ditulis dan tidak diperiksa.');
    assert.equal(fx.bytes('Novel/hub-config.json').equals(corruptConfig), true);
});

// ============================================================================
// 5. KOORDINATOR, TRANSAKSI, PEMULIHAN
// ============================================================================

test('lock dan transaksi tertunda menahan simpan; transaksi committed, Undo, dan pemulihan menggugurkan baseline yang beredar', async (t) => {
    const failing = { receipt: false };
    const assetFs = Object.assign(Object.create(fs), {
        renameSync(from, to) {
            if (failing.receipt && path.basename(to) === 'receipt.json') throw Object.assign(new Error('EIO disuntik'), { code: 'EIO' });
            return fs.renameSync(from, to);
        }
    });
    const fx = assemble(t, { assetFs });
    await fx.open();
    const k = fx.services().coordinator;
    let manifest = await fx.loadManifest();
    const lease = k.acquireNovel(k.novelKey(fx.dir('Novel')));
    const before = fx.tree();
    assert.equal(codeOf(await fx.saveManifest('Novel', manifest.baseline.handle)), 'NOVEL_SEDANG_DIPAKAI');
    lease.release();
    assert.deepEqual(fx.tree(), before);
    assert.equal((await fx.saveManifest('Novel', manifest.baseline.handle)).success, true, 'Penolakan lock tidak menghabiskan baseline.');

    // Transaksi rujukan aset lewat pintu editor: baseline Profil dan Struktur Chapter gugur.
    manifest = await fx.loadManifest();
    const profile = await fx.loadProfile();
    const gen = await fx.panel();
    const preview = await fx.preview(gen);
    assert.deepEqual(preview.touches.documents, ['novel-meta.json', 'chapters.json']);
    // Laporan renderer jujur: kedua domain tampil bersih dengan baseline terkini.
    const shown = { profile: { loaded: true, baseline: profile.profileBaseline.handle },
        manifest: { loaded: true, baseline: manifest.baseline.handle } };
    fx.answer(0);
    const applied = await fx.apply(gen, preview, { session: shown });
    assert.equal(applied.success, true, JSON.stringify(applied));
    const committed = fx.tree();
    const staleManifest = await fx.saveManifest('Novel', manifest.baseline.handle);
    assert.equal(codeOf(staleManifest), 'BASELINE_DIGUGURKAN', JSON.stringify(staleManifest));
    assert.equal(staleManifest.conflict, true);
    assert.match(staleManifest.message, new RegExp(applied.transactionId));
    assert.equal(codeOf(await fx.saveProfile('Novel', profile.profileBaseline.handle, { genre: 'Basi' })), 'BASELINE_DIGUGURKAN');
    assert.deepEqual(fx.tree(), committed, 'Hasil transaksi tidak ditimpa isi editor sebelum transaksi.');
    assert.equal(fx.json('Novel/chapters.json')[0].cover, 'alt.png');

    // Muat ulang = baseline baru; Undo menggugurkannya lagi. Baseline Profil sudah gugur dan
    // belum dimuat ulang: domain itu dilaporkan tidak termuat.
    manifest = await fx.loadManifest();
    const afterReload = { manifest: { loaded: true, baseline: manifest.baseline.handle } };
    fx.answer(0);
    const undone = await fx.undo(gen, applied.transactionId, { session: afterReload });
    assert.equal(undone.success, true, JSON.stringify(undone));
    assert.equal(codeOf(await fx.saveManifest('Novel', manifest.baseline.handle)), 'BASELINE_DIGUGURKAN');

    // Transaksi tertunda: simpan tertahan; pemulihan menggugurkan baseline yang terbit selama tertunda.
    manifest = await fx.loadManifest();
    const preview2 = await fx.preview(gen);
    failing.receipt = true;
    fx.answer(0);
    const ambiguous = await fx.apply(gen, preview2, { session: { manifest: { loaded: true, baseline: manifest.baseline.handle } } });
    assert.equal(ambiguous.outcome, 'perlu-recovery', JSON.stringify(ambiguous));
    failing.receipt = false;
    const pendingTree = fx.tree();
    const fresh = await fx.loadManifest();
    assert.equal(codeOf(await fx.saveManifest('Novel', fresh.baseline.handle)), 'NOVEL_MENUNGGU_RECOVERY');
    assert.deepEqual(fx.tree(), pendingTree);
    fx.answer(0);
    const recovered = await fx.recover(gen, ambiguous.transactionId,
        { session: { manifest: { loaded: true, baseline: fresh.baseline.handle } } });
    assert.equal(recovered.success, true, JSON.stringify(recovered));
    assert.equal(codeOf(await fx.saveManifest('Novel', fresh.baseline.handle)), 'BASELINE_DIGUGURKAN');
    const reloaded = await fx.loadManifest();
    assert.equal((await fx.saveManifest('Novel', reloaded.baseline.handle)).success, true);
});

// ============================================================================
// 6. PENAHAN C3F DARI SESI DOKUMEN MAIN
// ============================================================================

test('penahan transaksi rujukan dari sesi dokumen main: draft domain, baseline basi, laporan tak konsisten, editor tidak beku, sesi lain', async (t) => {
    const fx = assemble(t);
    const original = fx.tree();
    await fx.open();
    const manifest = await fx.loadManifest();
    const gen = await fx.panel();
    const preview = await fx.preview(gen);
    const handle = manifest.baseline.handle;
    const loaded = (extra) => ({ manifest: Object.assign({ loaded: true, baseline: handle }, extra || {}) });
    const cases = [
        [{ session: loaded({ dirty: true }) }, ['MANIFEST_BELUM_DISIMPAN']],
        [{ session: loaded({ dirty: null }) }, ['MANIFEST_BELUM_DISIMPAN']],
        [{ session: loaded({ saving: true }) }, ['PENYIMPANAN_BERJALAN']],
        [{ session: loaded({ baseline: 'a'.repeat(48) }) }, ['DOKUMEN_EDITOR_BASI']],
        [{ session: { manifest: { loaded: false } } }, ['KEADAAN_EDITOR_TIDAK_KONSISTEN']],
        [{ session: { manifest: { loaded: null } } }, ['KEADAAN_EDITOR_TIDAK_DIKETAHUI']],
        [{ session: Object.assign(loaded(), { frozen: false }) }, ['EDITOR_BELUM_DIBEKUKAN']],
        [{ session: Object.assign(loaded(), { generation: 9999 }) }, ['SESI_EDITOR_TIDAK_COCOK']],
        [{ session: Object.assign(loaded(), { profile: { loaded: true, baseline: null, dirty: true } }) }, ['PROFIL_BELUM_DISIMPAN']]
    ];
    for (const [opts, codes] of cases) {
        const held = await fx.apply(gen, preview, opts);
        assert.equal(held.outcome, 'ditahan', JSON.stringify(opts));
        assert.deepEqual(holdCodes(held), codes, JSON.stringify(opts));
        assert.equal(held.approvalUsed, undefined, 'Ditahan sebelum dialog.');
    }
    // Renderer melaporkan editorState bersih, sesi dokumen main menyebut draftnya: yang menahan menang.
    const lying = await fx.apply(gen, preview, { state: { manifestDirty: false }, session: loaded({ dirty: true }) });
    assert.deepEqual(holdCodes(lying), ['MANIFEST_BELUM_DISIMPAN']);
    const shown = await fx.preview(gen, { session: Object.assign(loaded(), { frozen: false }) });
    assert.deepEqual(shown.holds, [], 'Pratinjau tidak menuntut editor beku.');
    // Sesi editor frame ini milik novel lain, walau potret editorState masih menyebut novel panel.
    // (Pratinjau di atas menggantikan handle sebelumnya: satu handle aktif per frame.)
    await fx.open('Novel2');
    assert.deepEqual(holdCodes(await fx.apply(gen, shown, { state: { novelTitle: 'Novel' } })), ['SESI_EDITOR_TIDAK_COCOK']);
    assert.equal(fx.dialogs.length, 0);
    assert.deepEqual(fx.tree(), original);
    assert.deepEqual(fx.artifacts(), []);
});

test('ketikan baru, simpan berjalan, atau sesi berganti selama dialog persetujuan menahan sesudah persetujuan tanpa menulis; flush tanpa jawaban fail closed', async (t) => {
    const fx = assemble(t);
    const original = fx.tree();
    await fx.open();
    const manifest = await fx.loadManifest();
    const gen = await fx.panel();
    const clean = { manifest: { loaded: true, baseline: manifest.baseline.handle, editSeq: 3 } };
    async function whileHeld(change, run) {
        const preview = await fx.preview(gen);
        const count = fx.dialogs.length;
        fx.answer('hold');
        const pending = (run || (() => fx.apply(gen, preview, { session: clean })))();
        await waitFor(() => fx.dialogs.length === count + 1 && fx.dialogs[count].resolve, 'dialog tertahan');
        change();
        fx.dialogs[count].resolve(true);
        const result = await pending;
        Object.assign(fx.renderer, { answer: true, state: undefined, session: undefined, generation: undefined });
        return result;
    }
    const expectHeld = (result, code, label) => {
        assert.equal(result.outcome, 'ditahan', label + ': ' + JSON.stringify(result));
        assert.equal(result.approvalUsed, true, label + ': persetujuan yang sudah diberikan tidak dipakai ulang.');
        assert.ok(holdCodes(result).includes(code), label + ': ' + JSON.stringify(holdCodes(result)));
        assert.deepEqual(fx.tree(), original, label + ': tidak ada yang ditulis.');
        assert.deepEqual(fx.artifacts(), [], label + ': layanan tidak dipanggil.');
    };

    expectHeld(await whileHeld(() => { fx.renderer.session = { manifest: { loaded: true, baseline: manifest.baseline.handle,
        dirty: true, editSeq: 4 } }; }), 'SUNTINGAN_BARU_SELAMA_PERSETUJUAN', 'ketikan Struktur Chapter');
    expectHeld(await whileHeld(() => { fx.renderer.session = { manifest: { loaded: true, baseline: manifest.baseline.handle,
        dirty: false, editSeq: 5 } }; }), 'SUNTINGAN_BARU_SELAMA_PERSETUJUAN', 'diketik lalu dikembalikan');
    expectHeld(await whileHeld(() => { fx.renderer.session = { manifest: { loaded: true, baseline: manifest.baseline.handle,
        saving: true, editSeq: 3 } }; }), 'PENYIMPANAN_BERJALAN', 'simpan dimulai selama dialog');
    expectHeld(await whileHeld(() => { fx.renderer.state = { saving: true }; }), 'PENYIMPANAN_BERJALAN',
        'editorState TERBARU dipakai, bukan salinan permintaan');
    expectHeld(await whileHeld(() => { fx.renderer.session = Object.assign({}, clean, { frozen: false }); }),
        'EDITOR_BELUM_DIBEKUKAN', 'editor lepas beku');
    expectHeld(await whileHeld(() => { fx.renderer.answer = false; }), 'KEADAAN_EDITOR_TIDAK_DAPAT_DIPASTIKAN',
        'renderer tidak menjawab flush');
    expectHeld(await whileHeld(() => { fx.renderer.generation = 777; }), 'KEADAAN_EDITOR_TIDAK_DAPAT_DIPASTIKAN',
        'jawaban flush dari sesi lain');

    // Muat ulang Struktur Chapter selama dialog = baseline lain dari yang dilaporkan sebelum dialog.
    const reload = await whileHeld(() => { fx.renderer.session = { manifest: { loaded: true, baseline: 'b'.repeat(48), editSeq: 3 } }; });
    expectHeld(reload, 'DOKUMEN_EDITOR_BASI', 'baseline berganti selama dialog');
    assert.ok(holdCodes(reload).includes('SUNTINGAN_BARU_SELAMA_PERSETUJUAN'));

    // Undo dan pemulihan memakai flush yang sama.
    fx.answer(0);
    const applied = await fx.apply(gen, await fx.preview(gen), { session: clean });
    assert.equal(applied.success, true, JSON.stringify(applied));
    const committed = fx.tree();
    const heldUndo = await whileHeld(() => { fx.renderer.session = { profile: { loaded: true, baseline: null, dirty: true } }; },
        () => fx.undo(gen, applied.transactionId));
    assert.equal(heldUndo.outcome, 'ditahan', JSON.stringify(heldUndo));
    assert.ok(holdCodes(heldUndo).includes('PROFIL_BELUM_DISIMPAN'));
    assert.deepEqual(fx.tree(), committed, 'Undo yang ditahan tidak menulis.');
    fx.answer(0);
    assert.equal((await fx.undo(gen, applied.transactionId)).success, true, 'Sesudah penahannya hilang, Undo berjalan.');
    assert.deepEqual(fx.tree(), original);
});
