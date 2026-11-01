// VN-07 C3D: definisi achievement (`achievements:save-defs`) dan materialisasi hub novel
// generated lama (`hubScaffolder.ensureLocalHub`, dipanggil runtime saat hub dibuka dan
// preview hub) ikut koordinator chapter yang SAMA dengan writer novel C3B/C3C.
//
// Tiga lapis bukti. Handler produk achievement-manager.js di disk sementara dengan
// koordinator dari perakitan chapter-services.js; helper scaffolder lewat scope dari
// koordinator yang sama; lalu perakitan vn-engine/index.js dengan electron tiruan, di mana
// kanal runtime `vn-engine:open-novel-hub` dan preview `vn-engine:preview-hub` produk yang
// memanggil helper itu, bukan test. Yang dibuktikan: lock novel/chapter dan transaksi
// tertunda menahan simpan, hapus daftar kosong, dan materialisasi tanpa byte berubah;
// novel lain jalan; owner tak dikenal dan discovery gagal menahan semua; alias internal
// berbagi lock, novel dan folder partial ke luar akar ditolak, folder partial junction ke
// novel lain bentrok dengan pemiliknya; exception tidak meninggalkan lock; hub/index yang
// sudah ada tetap no-op tanpa lock; runtime dan preview jatuh ke renderer global yang
// baca-saja saat ditahan, lalu memmaterialisasi sesudah lepas; dependency yang hilang gagal
// dirakit. State achievement pemain sengaja tidak ikut.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { EventEmitter } = require('node:events');
const { buatWorkspaceNovel } = require('./helpers/novel-crud-sandbox');
const { naskahDasar } = require('./helpers/rename-fixture');
const { engineDir } = require('./helpers/paths');

const achievementManager = require(path.join(engineDir, 'achievement-manager.js'));
const hubScaffolder = require(path.join(engineDir, 'hub-scaffolder.js'));
const { createChapterCoordinator } = require(path.join(engineDir, 'chapter-coordinator.js'));
const { createNovelWriteScope } = require(path.join(engineDir, 'novel-write-scope.js'));

const GLOBAL_HUB = path.join(path.dirname(engineDir), 'aset', 'game', 'hub-templates', '_global', 'novel-hub.html');
// Hub "Generated" lama: belum ada hub.html maupun index.html, cuma config.
const LEGACY_HUB_CONFIG = {
    hubType: 'default',
    menu: { items: [{ label: 'Mulai', action: 'start_game' }, { label: 'Kredit', action: 'credits' }] },
    credits: { lines: ['Uji'] }
};
// Yang ditulis materialisasi config di atas.
const MATERIALIZED = ['hub.html', 'hub.css', 'hub.js', 'hub/scenes/hub_scene_main_menu.html',
    'hub/scenes/hub_scene_credits.html'];
// `futureField` di luar model editor: harus selamat lewat merge.
const DEFS = [{ id: 'a', title: 'A', desc: 'Lama', futureField: { v: 1 } }];
const PLAYER_STATE = { unlocked: { a: '2026-10-01T00:00:00.000Z' } };

function codes(result) {
    return ((result && result.issues) || []).map(item => item.code);
}

function writeTree(base, files) {
    for (const [relative, content] of Object.entries(files)) {
        const file = path.join(base, ...relative.split('/'));
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content);
    }
}

function seedNovel(parent, name, extra) {
    const dir = path.join(parent, name);
    writeTree(dir, Object.assign({
        'novel-meta.json': JSON.stringify({ id: 'id-' + name, title: name }, null, 2),
        'hub-config.json': JSON.stringify(LEGACY_HUB_CONFIG, null, 2),
        'achievements.json': JSON.stringify(DEFS, null, 2),
        'achievements-state.json': JSON.stringify(PLAYER_STATE, null, 2),
        'Bab 1/script.json': JSON.stringify(naskahDasar(), null, 2),
        'Bab 2/script.json': JSON.stringify(naskahDasar(), null, 2)
    }, extra || {}));
    return dir;
}

// Isi pohon apa adanya: hash dan mtime berkas, mtime folder, target tautan. Tautan
// tidak diikuti, jadi junction ke luar tercatat sebagai tautan, bukan isinya.
function inventory(dir) {
    const out = {};
    const walk = (current) => {
        for (const name of fs.readdirSync(current).sort()) {
            const full = path.join(current, name);
            const key = path.relative(dir, full).split(path.sep).join('/');
            const stat = fs.lstatSync(full);
            if (stat.isSymbolicLink()) { out[key] = 'link:' + fs.readlinkSync(full); continue; }
            if (stat.isDirectory()) { out[key + '/'] = stat.mtimeMs; walk(full); continue; }
            out[key] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex') + ':' + stat.mtimeMs;
        }
    };
    walk(dir);
    return out;
}

function makeJunction(target, link) {
    try {
        fs.symlinkSync(target, link, 'junction');
    } catch (error) {
        throw new Error('Prasyarat lingkungan tidak terpenuhi: junction tidak dapat dibuat (' + error.code + ').');
    }
}

const materialized = (dir) => MATERIALIZED.every(file => fs.existsSync(path.join(dir, ...file.split('/'))));
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

function expectRefused(label, result, code) {
    assert.equal(result && result.success, false, label + ': ' + JSON.stringify(result));
    assert.ok(codes(result).includes(code), label + ': ' + JSON.stringify(codes(result)) + ' ' + (result && result.message));
    assert.equal(typeof result.message, 'string', label + ': pesan penolakan tetap ada.');
    return result;
}

// Runtime dan preview tidak punya jawaban IPC untuk penolakan materialisasi: alasannya
// cuma ditulis ke log. Yang dicatat di sini warn/error selama satu panggilan.
async function captureWarnings(run) {
    const messages = [];
    const { warn, error } = console;
    console.warn = console.error = (...args) => {
        messages.push(args.map(arg => (arg && arg.message) || String(arg)).join(' '));
    };
    try {
        await run();
    } finally {
        console.warn = warn;
        console.error = error;
    }
    return messages;
}

// ============================================================================
// achievements:save-defs
// ============================================================================

function setupAchievements(t, options = {}) {
    const ws = buatWorkspaceNovel();
    t.after(() => ws.bersihkan());
    seedNovel(ws.akar, 'Novel');
    seedNovel(ws.akar, 'Novel2');
    const k = options.chapterCoordinator || ws.koordinator;
    achievementManager.registerHandlers({
        ipcMain: { handle: (channel, fn) => { ws.handlers[channel] = fn; } },
        visualNovelsDirectory: ws.akar,
        chapterCoordinator: k
    });
    const dir = (relative) => path.join(ws.akar, ...relative.split('/'));
    return {
        ws, k, dir,
        novelKey: (name) => k.novelKey(dir(name)),
        call: (channel, payload) => ws.handlers[channel](null, payload),
        save: (novel, defs) => ws.handlers['achievements:save-defs'](null, { novelTitle: novel, defs })
    };
}

test('save-defs: lock novel dan lock chapter menahan simpan maupun hapus daftar kosong; Novel2 jalan; sesudah lepas merge dan hapus jalan', async (t) => {
    const fx = setupAchievements(t);
    const file = fx.dir('Novel/achievements.json');
    const before = inventory(fx.dir('Novel'));
    const edited = [{ id: 'a', title: 'A Baru' }, { id: 'b', desc: 'Kedua' }];

    for (const [label, acquire] of [
        ['lock novel', () => fx.k.acquireNovel(fx.novelKey('Novel'))],
        ['lock chapter', () => fx.k.acquire(fx.k.chapterKey(fx.dir('Novel/Bab 1')))]
    ]) {
        const lease = acquire();
        assert.ok(lease, 'Prasyarat: ' + label + ' didapat.');
        expectRefused(label + ' simpan', await fx.save('Novel', edited), 'NOVEL_SEDANG_DIPAKAI');
        expectRefused(label + ' hapus', await fx.save('Novel', []), 'NOVEL_SEDANG_DIPAKAI');
        assert.deepEqual(inventory(fx.dir('Novel')), before, label + ': achievements.json utuh dan tidak terhapus.');
        const neighbour = await fx.save('Novel2', edited);
        assert.equal(neighbour.success, true, label + ' Novel2: ' + JSON.stringify(neighbour));
        lease.release();
    }
    assert.equal(fx.k.isNovelBusy(fx.novelKey('Novel')), false, 'Penolakan tidak meninggalkan lock.');

    const saved = await fx.save('Novel', edited);
    assert.deepEqual([saved.success, saved.count, saved.message], [true, 2, '2 achievement tersimpan.']);
    assert.deepEqual(readJson(file), [
        { id: 'a', title: 'A Baru', futureField: { v: 1 } },
        { id: 'b', title: 'b', desc: 'Kedua' }
    ], 'Field di luar model editor selamat, judul minimal = id.');
    const removed = await fx.save('Novel', []);
    assert.deepEqual([removed.success, removed.count, removed.message],
        [true, 0, 'achievements.json dihapus (daftar kosong).']);
    assert.equal(fs.existsSync(file), false);
    assert.deepEqual(readJson(fx.dir('Novel/achievements-state.json')), PLAYER_STATE, 'State pemain tidak disentuh.');
    assert.equal(fx.k.isNovelBusy(fx.novelKey('Novel')), false);

    // State pemain di luar C3D: tidak bertanya ke lock, perilakunya seperti dulu.
    const lease = fx.k.acquireNovel(fx.novelKey('Novel2'));
    const unlocked = await fx.call('achievements:unlock', { novelTitle: 'Novel2', id: 'b' });
    assert.deepEqual([unlocked.success, unlocked.newlyUnlocked], [true, true], JSON.stringify(unlocked));
    const listed = await fx.call('achievements:list', { novelTitle: 'Novel2', sweep: false });
    assert.deepEqual(listed.achievements.map(d => [d.id, d.unlocked]), [['a', true], ['b', true]]);
    lease.release();
});

test('save-defs: alias internal berbagi lock, alias ke luar akar ditolak; id duplikat dan exception di dalam lease tidak meninggalkan lock', async (t) => {
    const fx = setupAchievements(t);
    const outside = seedNovel(fx.ws.workDir, 'novel-luar');
    makeJunction(fx.dir('Novel'), fx.dir('Novel Alias'));
    makeJunction(outside, fx.dir('Luar'));
    assert.equal(fx.novelKey('Novel Alias'), fx.novelKey('Novel'), 'Prasyarat: alias internal satu kunci dengan pemiliknya.');

    const lease = fx.k.acquireNovel(fx.novelKey('Novel'));
    const before = inventory(fx.dir('Novel'));
    expectRefused('alias simpan', await fx.save('Novel Alias', DEFS), 'NOVEL_SEDANG_DIPAKAI');
    expectRefused('alias hapus', await fx.save('Novel Alias', []), 'NOVEL_SEDANG_DIPAKAI');
    assert.deepEqual(inventory(fx.dir('Novel')), before);
    lease.release();
    assert.equal((await fx.save('Novel Alias', [{ id: 'lewat-alias' }])).success, true);
    assert.deepEqual(readJson(fx.dir('Novel/achievements.json')).map(d => d.id), ['lewat-alias']);

    const outsideBefore = inventory(outside);
    expectRefused('luar simpan', await fx.save('Luar', DEFS), 'NOVEL_DI_LUAR_AKAR');
    expectRefused('luar hapus', await fx.save('Luar', []), 'NOVEL_DI_LUAR_AKAR');
    assert.deepEqual(inventory(outside), outsideBefore, 'Isi di luar akar tidak tersentuh.');

    const novel2 = fx.novelKey('Novel2');
    const novel2Before = inventory(fx.dir('Novel2'));
    const duplicate = await fx.save('Novel2', [{ id: 'x' }, { id: 'x' }]);
    assert.deepEqual([duplicate.success, duplicate.message], [false, 'id duplikat: "x".']);
    assert.equal(fx.k.isNovelBusy(novel2), false, 'Duplikat ditolak di dalam lease, lalu lease lepas.');
    assert.deepEqual(inventory(fx.dir('Novel2')), novel2Before);

    // achievements.json berupa folder: rename atomic (simpan) dan unlink (hapus) melempar
    // sesudah lease diambil.
    fs.rmSync(fx.dir('Novel2/achievements.json'));
    fs.mkdirSync(fx.dir('Novel2/achievements.json'));
    const broken = inventory(fx.dir('Novel2'));
    for (const [label, defs] of [['simpan', DEFS], ['hapus', []]]) {
        // Pembaca baseline mencatat berkas yang tidak terbaca; yang diuji jawabannya.
        let answer;
        await captureWarnings(async () => { answer = await fx.save('Novel2', defs); });
        assert.equal(answer.success, false, label + ': ' + JSON.stringify(answer));
        assert.deepEqual(codes(answer), [], label + ': kegagalan IO bukan penolakan lock.');
        assert.equal(fx.k.isNovelBusy(novel2), false, label + ': lock tidak tertinggal.');
    }
    assert.deepEqual(inventory(fx.dir('Novel2')), broken);
});

test('save-defs: tanpa koordinator, bentuk lama, atau tanpa isHeld gagal dirakit; koordinator tanpa layanan transaksi menahan simpan dan hapus, pembaca tetap menjawab', async (t) => {
    const bare = createChapterCoordinator({});
    const fx = setupAchievements(t, { chapterCoordinator: bare });

    const registered = {};
    const base = { ipcMain: { handle: (channel, fn) => { registered[channel] = fn; } }, visualNovelsDirectory: fx.ws.akar };
    const old = createChapterCoordinator({});
    const oldShape = { chapterKey: old.chapterKey, acquire: old.acquire, isBusy: old.isBusy, pendingFor: old.pendingFor };
    const withoutIsHeld = { chapterKey: old.chapterKey, novelKey: old.novelKey, acquireGroup: old.acquireGroup,
        pendingForNovel: old.pendingForNovel };
    assert.throws(() => achievementManager.registerHandlers(base), /chapterCoordinator wajib/);
    assert.throws(() => achievementManager.registerHandlers(Object.assign({ chapterCoordinator: oldShape }, base)),
        /novelKey, acquireGroup, pendingForNovel/);
    assert.throws(() => achievementManager.registerHandlers(Object.assign({ chapterCoordinator: withoutIsHeld }, base)),
        /isHeld/);
    assert.deepEqual(Object.keys(registered), [], 'Tidak ada handler yang terpasang setengah, termasuk state pemain.');

    // Koordinator cadangan index.js saat layanan transaksi gagal dirakit.
    const before = inventory(fx.ws.akar);
    for (const defs of [DEFS, []]) {
        const refused = expectRefused('save-defs', await fx.save('Novel', defs), 'ARTEFAK_TIDAK_DAPAT_DIPERIKSA');
        assert.ok(codes(refused).includes('LAYANAN_TRANSAKSI_TIDAK_TERPASANG'), JSON.stringify(codes(refused)));
    }
    assert.deepEqual(inventory(fx.ws.akar), before);
    const listed = await fx.call('achievements:list', { novelTitle: 'Novel', sweep: false });
    assert.deepEqual(listed.achievements.map(d => d.id), ['a'], JSON.stringify(listed));
});

// ============================================================================
// Helper ensureLocalHub
// ============================================================================

test('ensureLocalHub: tanpa scope melempar; hub yang ada no-op tanpa lock; ditahan tanpa menulis; keberadaan hub diperiksa ulang di bawah lease; novel hilang ditolak; exception melepas lease', async (t) => {
    const ws = buatWorkspaceNovel();
    t.after(() => ws.bersihkan());
    const k = ws.koordinator;
    const scope = createNovelWriteScope({ coordinator: k, visualNovelsRoot: ws.akar });
    const dir = (name) => path.join(ws.akar, name);
    const busy = (name) => k.isNovelBusy(k.novelKey(dir(name)));
    seedNovel(ws.akar, 'Novel');
    seedNovel(ws.akar, 'Kode', { 'hub.html': '<p>milik kreator</p>\n' });
    seedNovel(ws.akar, 'Indeks', { 'index.html': '<p>hub lama</p>\n' });
    const ensure = (name, opts) => hubScaffolder.ensureLocalHub(dir(name), LEGACY_HUB_CONFIG,
        Object.assign({ title: name }, opts));

    // Tidak ada jalur tanpa scope, termasuk untuk hub yang sudah ada.
    const before = inventory(ws.akar);
    for (const name of ['Novel', 'Kode']) {
        assert.throws(() => ensure(name), /scope penulis novel dari perakitan wajib/);
        assert.throws(() => ensure(name, { scope: { hold: true } }), /scope penulis novel dari perakitan wajib/);
    }
    assert.deepEqual(inventory(ws.akar), before);

    const lease = k.acquireGroup({ novels: ['Novel', 'Kode', 'Indeks'].map(name => k.novelKey(dir(name))) });
    for (const name of ['Kode', 'Indeks']) {
        assert.deepEqual(ensure(name, { scope }), { materialized: false }, name + ': no-op tanpa bertanya ke lock.');
    }
    const held = ensure('Novel', { scope });
    assert.equal(held.materialized, false);
    expectRefused('ditahan', held.refusal, 'NOVEL_SEDANG_DIPAKAI');
    assert.match(held.refusal.message, /^Hub lokal novel lama tidak dibuat karena/);
    assert.deepEqual(inventory(ws.akar), before, 'Ditahan = tidak ada byte yang ditulis.');
    lease.release();

    assert.deepEqual(ensure('Novel', { scope }), { materialized: true });
    assert.ok(materialized(dir('Novel')));
    assert.equal(busy('Novel'), false);
    const after = inventory(dir('Novel'));
    assert.deepEqual(ensure('Novel', { scope }), { materialized: false }, 'Panggilan kedua no-op.');
    assert.deepEqual(inventory(dir('Novel')), after);

    // Hub yang muncul sesudah pemeriksaan pertama tapi sebelum lease: dibaca ulang di bawah
    // lease, tidak ditimpa, dan lease-nya tetap dilepas.
    seedNovel(ws.akar, 'Balapan');
    const racing = {
        hold(prefix, request) {
            const result = scope.hold(prefix, request);
            fs.writeFileSync(path.join(dir('Balapan'), 'hub.html'), '<p>duluan</p>\n');
            return result;
        }
    };
    assert.deepEqual(ensure('Balapan', { scope: racing }), { materialized: false });
    assert.equal(fs.readFileSync(path.join(dir('Balapan'), 'hub.html'), 'utf8'), '<p>duluan</p>\n');
    assert.equal(fs.existsSync(path.join(dir('Balapan'), 'hub')), false);
    assert.equal(busy('Balapan'), false);

    // Novel yang tidak ada bukan novel lama: mkdir rekursif partial tidak membuatnya ulang.
    const gone = ensure('Hilang', { scope });
    assert.equal(gone.materialized, false);
    expectRefused('hilang', gone.refusal, 'NOVEL_TIDAK_DITEMUKAN');
    assert.equal(fs.existsSync(dir('Hilang')), false);
    assert.equal(busy('Hilang'), false);

    // Partial berupa folder: rename atomic melempar di tengah materialisasi.
    seedNovel(ws.akar, 'Rusak');
    fs.mkdirSync(path.join(dir('Rusak'), 'hub', 'scenes', 'hub_scene_main_menu.html'), { recursive: true });
    assert.throws(() => ensure('Rusak', { scope }));
    assert.equal(busy('Rusak'), false, 'Exception tidak meninggalkan lock.');
    assert.equal(fs.existsSync(path.join(dir('Rusak'), 'hub.html')), false);
});

// ============================================================================
// Perakitan produk
// ============================================================================

// Electron tiruan untuk SEMUA perakitan di bawah. ipc-handlers dan preview-manager
// mengambil ipcMain dan BrowserWindow saat pertama dimuat, dan index.js mengambil pabrik
// chapter-services saat itu juga, jadi perakitan berikutnya diarahkan lewat `route`.
const route = { handlers: {}, windows: [], services: null, fsImpl: null };
let nextWindowId = 7100;

class FakeWindow extends EventEmitter {
    constructor() {
        super();
        this.destroyed = false;
        this.loaded = [];
        this.webContents = new EventEmitter();
        this.webContents.id = nextWindowId++;
        this.webContents.send = () => {};
        this.webContents.isDestroyed = () => this.destroyed;
        this.webContents.executeJavaScript = async () => {};
        route.windows.push(this);
    }
    loadFile(file) { this.loaded.push(file); }
    isDestroyed() { return this.destroyed; }
    show() {}
    focus() {}
    close() { this.destroyed = true; this.emit('closed'); }
}

const electron = {
    ipcMain: {
        handle: (channel, fn) => { route.handlers[channel] = fn; },
        on: (channel, fn) => { route.handlers[channel] = fn; },
        removeHandler() {}
    },
    dialog: {
        showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
        showMessageBox: async () => ({ response: 0 }),
        showErrorBox: () => {}
    },
    shell: {},
    BrowserWindow: FakeWindow,
    webContents: { getAllWebContents: () => [], fromId: () => null }
};

// Jendela game: hub runtime dimuat ke sini, bukan ke jendela baru.
function gameWindow() {
    return {
        loaded: [],
        isDestroyed: () => false,
        loadFile(file) { this.loaded.push(file); },
        webContents: { id: 7000, once() {}, send() {}, isDestroyed: () => false, executeJavaScript: async () => {} }
    };
}

// Muat ipc-handlers.js tersendiri, untuk test dependency: instance perakitan tidak boleh
// ikut tertimpa. Sub-modulnya dari cache yang sudah dimuat index.js.
function loadRuntimeModule(registered) {
    const file = path.join(engineDir, 'ipc-handlers.js');
    const mod = new Module(file, module);
    mod.filename = file;
    mod.paths = Module._nodeModulePaths(engineDir);
    mod.require = (id) => id === 'electron'
        ? { ipcMain: { on: (n, fn) => { registered[n] = fn; }, handle: (n, fn) => { registered[n] = fn; } }, dialog: {}, shell: {} }
        : require(id.startsWith('.') ? path.resolve(engineDir, id) : id);
    mod._compile(fs.readFileSync(file, 'utf8'), file);
    return mod.exports;
}

// Terakhir di berkas ini: Module._load diganti sementara supaya index.js bisa dirakit di
// Node tanpa Electron. Pabrik layanan tetap yang asli; test cuma mencatat hasilnya, dan
// subtest pending menyuntik kegagalan IO ke layanan transaksinya seperti workspace test.
test('perakitan index.js: runtime, preview hub, dan save-defs memakai koordinator yang sama', async (t) => {
    const indexPath = path.join(engineDir, 'index.js');
    const originalLoad = Module._load;
    Module._load = function (request, parent) {
        if (request === 'electron') return electron;
        const loaded = originalLoad.apply(this, arguments);
        if (request === './chapter-services' && parent && parent.filename === indexPath) {
            return {
                createChapterServices: (options) => (route.services = loaded.createChapterServices(
                    route.fsImpl ? Object.assign({}, options, { fsImpl: route.fsImpl }) : options))
            };
        }
        return loaded;
    };
    t.after(() => { Module._load = originalLoad; });
    const engine = require(indexPath);

    function assemble(st, options = {}) {
        const ws = buatWorkspaceNovel();
        st.after(() => ws.bersihkan());
        for (const name of ['Novel', 'Novel2', 'Novel3', 'Novel4']) seedNovel(ws.akar, name);
        seedNovel(ws.akar, 'Kode', { 'hub.html': '<!doctype html><p>milik kreator</p>\n' });
        seedNovel(ws.akar, 'Indeks', { 'index.html': '<!doctype html><p>hub lama</p>\n' });
        route.handlers = {};
        const windows = route.windows = [];
        route.services = null;
        route.fsImpl = options.fsImpl || null;
        // Jendela preview hub disimpan di tingkat modul preview-manager: yang dibuka
        // subtest ini ditutup supaya subtest berikutnya tidak memakainya ulang.
        st.after(() => { for (const win of windows) if (!win.isDestroyed()) win.close(); });
        const game = gameWindow();
        const artifacts = path.join(ws.workDir, 'transaksi-perakitan');
        engine.initVNEngine({
            getMainWindow: () => game,
            ipcMain: electron.ipcMain,
            visualNovelsDirectory: ws.akar,
            appDir: path.dirname(engineDir),
            chapterTransactionsRoot: options.withoutTransactions ? undefined : artifacts,
            scriptDraftsRoot: path.join(ws.workDir, 'draft-perakitan'),
            dialog: electron.dialog
        });
        const handlers = route.handlers;
        const services = route.services;
        const dir = (relative) => path.join(ws.akar, ...relative.split('/'));
        return {
            ws, dir, artifacts, services,
            k: services && services.coordinator,
            novelKey: (name) => services.coordinator.novelKey(dir(name)),
            async openHub(novel) {
                const from = game.loaded.length;
                const messages = await captureWarnings(() => handlers['vn-engine:open-novel-hub'](
                    { sender: game.webContents }, { storyTitle: novel }));
                return { loads: game.loaded.slice(from), messages };
            },
            async previewHub(novel) {
                let answer;
                const messages = await captureWarnings(async () => {
                    answer = await handlers['vn-engine:preview-hub']({ sender: { id: 9100 } },
                        { novelTitle: novel, hubConfig: LEGACY_HUB_CONFIG, metaData: {} });
                });
                assert.deepEqual(answer, { success: true }, 'success = jendela preview terbuka, tanpa klaim lain.');
                const win = windows[windows.length - 1];
                return { loaded: win && win.loaded[win.loaded.length - 1], messages };
            },
            save: (novel, defs) => handlers['achievements:save-defs'](null, { novelTitle: novel, defs }),
            call: (channel, payload) => handlers[channel](null, payload)
        };
    }

    const refusedLog = (messages, pattern) => messages.some(m => /Hub lokal novel lama tidak dibuat/.test(m) && pattern.test(m));
    const quiet = (messages) => !messages.some(m => /tidak dibuat|ensureLocalHub gagal/.test(m));

    await t.test('lock dari koordinator perakitan menahan materialisasi runtime dan preview, save-defs, dan writer C3B; hub yang ada tetap dibuka; novel lain jalan; sesudah lepas menulis', async (st) => {
        const fx = assemble(st);
        assert.ok(fx.k, 'Prasyarat: perakitan memanggil chapter-services.');
        const lease = fx.k.acquireGroup({ novels: ['Novel', 'Novel2', 'Kode', 'Indeks'].map(fx.novelKey) });
        assert.ok(lease, 'Prasyarat: lock didapat.');
        const before = { Novel: inventory(fx.dir('Novel')), Novel2: inventory(fx.dir('Novel2')) };

        for (const novel of ['Novel', 'Novel2']) {
            const runtime = await fx.openHub(novel);
            assert.deepEqual(runtime.loads, [GLOBAL_HUB], novel + ': runtime jatuh ke renderer global.');
            assert.ok(refusedLog(runtime.messages, /sedang dipakai operasi lain/), JSON.stringify(runtime.messages));
            const preview = await fx.previewHub(novel);
            assert.equal(preview.loaded, GLOBAL_HUB, novel + ': preview jatuh ke renderer global.');
            assert.ok(refusedLog(preview.messages, /sedang dipakai operasi lain/), JSON.stringify(preview.messages));
        }
        expectRefused('save-defs', await fx.save('Novel', DEFS), 'NOVEL_SEDANG_DIPAKAI');
        expectRefused('save-defs hapus', await fx.save('Novel', []), 'NOVEL_SEDANG_DIPAKAI');
        expectRefused('update-story-desc', await fx.call('update-story-desc', { novelTitle: 'Novel', storyDesc: 'x' }),
            'NOVEL_SEDANG_DIPAKAI');
        assert.deepEqual(inventory(fx.dir('Novel')), before.Novel, 'Tidak ada byte yang berubah selagi ditahan.');
        assert.deepEqual(inventory(fx.dir('Novel2')), before.Novel2);

        // Hub milik novel sendiri: no-op, dibuka apa adanya walau novelnya dipegang.
        for (const [name, file] of [['Kode', 'hub.html'], ['Indeks', 'index.html']]) {
            const own = inventory(fx.dir(name));
            const runtime = await fx.openHub(name);
            assert.deepEqual(runtime.loads, [fx.dir(name + '/' + file)]);
            assert.ok(quiet(runtime.messages), JSON.stringify(runtime.messages));
            assert.equal((await fx.previewHub(name)).loaded, fx.dir(name + '/' + file));
            assert.deepEqual(inventory(fx.dir(name)), own);
        }

        // Novel lain tidak tertahan.
        assert.deepEqual((await fx.openHub('Novel3')).loads, [fx.dir('Novel3/hub.html')]);
        assert.ok(materialized(fx.dir('Novel3')));
        assert.equal((await fx.previewHub('Novel4')).loaded, fx.dir('Novel4/hub.html'));
        assert.ok(materialized(fx.dir('Novel4')));
        assert.equal((await fx.save('Novel3', [{ id: 'b' }])).success, true);

        lease.release();
        const runtime = await fx.openHub('Novel');
        assert.deepEqual(runtime.loads, [fx.dir('Novel/hub.html')], 'Sesudah lepas runtime memmaterialisasi lagi.');
        assert.ok(quiet(runtime.messages), JSON.stringify(runtime.messages));
        assert.ok(materialized(fx.dir('Novel')));
        assert.equal((await fx.previewHub('Novel2')).loaded, fx.dir('Novel2/hub.html'));
        assert.ok(materialized(fx.dir('Novel2')));
        assert.equal((await fx.save('Novel', [{ id: 'sesudah' }])).success, true);
        assert.deepEqual(readJson(fx.dir('Novel/achievements.json')).map(d => d.id), ['sesudah']);
        assert.equal((await fx.save('Novel', [])).success, true);
        assert.equal(fs.existsSync(fx.dir('Novel/achievements.json')), false);
        assert.equal(fx.k.isNovelBusy(fx.novelKey('Novel')), false);
        assert.equal(fx.k.isNovelBusy(fx.novelKey('Novel2')), false);
    });

    await t.test('alias internal berbagi lock; novel dan folder partial ke luar akar ditolak; partial junction ke novel lain bentrok dengan pemiliknya; novel hilang tidak dibuat', async (st) => {
        const fx = assemble(st);
        const outsideNovel = seedNovel(fx.ws.workDir, 'novel-luar');
        const outsideDir = path.join(fx.ws.workDir, 'folder-luar');
        fs.mkdirSync(path.join(outsideDir, 'scenes'), { recursive: true });
        makeJunction(fx.dir('Novel'), fx.dir('Novel Alias'));
        makeJunction(outsideNovel, fx.dir('Luar'));
        assert.equal(fx.novelKey('Novel Alias'), fx.novelKey('Novel'), 'Prasyarat: alias internal satu kunci.');

        const lease = fx.k.acquireNovel(fx.novelKey('Novel'));
        const before = inventory(fx.dir('Novel'));
        assert.deepEqual((await fx.openHub('Novel Alias')).loads, [GLOBAL_HUB]);
        assert.equal((await fx.previewHub('Novel Alias')).loaded, GLOBAL_HUB);
        expectRefused('save-defs alias', await fx.save('Novel Alias', []), 'NOVEL_SEDANG_DIPAKAI');
        assert.deepEqual(inventory(fx.dir('Novel')), before);
        lease.release();
        assert.deepEqual((await fx.openHub('Novel Alias')).loads, [fx.dir('Novel Alias/hub.html')]);
        assert.ok(materialized(fx.dir('Novel')), 'Ditulis ke folder fisik pemiliknya.');

        const outsideBefore = inventory(outsideNovel);
        const runtime = await fx.openHub('Luar');
        assert.deepEqual(runtime.loads, [GLOBAL_HUB]);
        assert.ok(refusedLog(runtime.messages, /folder novel menunjuk ke luar/), JSON.stringify(runtime.messages));
        const preview = await fx.previewHub('Luar');
        assert.equal(preview.loaded, GLOBAL_HUB);
        assert.ok(refusedLog(preview.messages, /folder novel menunjuk ke luar/), JSON.stringify(preview.messages));
        expectRefused('save-defs luar', await fx.save('Luar', DEFS), 'NOVEL_DI_LUAR_AKAR');
        expectRefused('save-defs luar hapus', await fx.save('Luar', []), 'NOVEL_DI_LUAR_AKAR');
        assert.deepEqual(inventory(outsideNovel), outsideBefore, 'Novel di luar akar tidak tersentuh.');

        // Folder hub/ novel di dalam akar yang menunjuk ke luar akar.
        makeJunction(outsideDir, fx.dir('Novel3/hub'));
        const outsideDirBefore = inventory(outsideDir);
        const novel3Before = inventory(fx.dir('Novel3'));
        const partialOut = await fx.openHub('Novel3');
        assert.deepEqual(partialOut.loads, [GLOBAL_HUB]);
        assert.ok(refusedLog(partialOut.messages, /tujuannya menunjuk ke luar/), JSON.stringify(partialOut.messages));
        assert.equal((await fx.previewHub('Novel3')).loaded, GLOBAL_HUB);
        assert.deepEqual(inventory(outsideDir), outsideDirBefore, 'Folder luar tidak ditulisi partial.');
        assert.deepEqual(inventory(fx.dir('Novel3')), novel3Before);

        // Folder hub/ yang junction ke novel lain: kuncinya milik Novel4.
        fs.mkdirSync(fx.dir('Novel4/hub/scenes'), { recursive: true });
        makeJunction(fx.dir('Novel4/hub'), fx.dir('Novel2/hub'));
        const borrowed = fx.k.acquireNovel(fx.novelKey('Novel4'));
        const novel2Before = inventory(fx.dir('Novel2'));
        assert.deepEqual((await fx.openHub('Novel2')).loads, [GLOBAL_HUB]);
        assert.equal((await fx.previewHub('Novel2')).loaded, GLOBAL_HUB);
        assert.deepEqual(inventory(fx.dir('Novel2')), novel2Before);
        assert.deepEqual(fs.readdirSync(fx.dir('Novel4/hub/scenes')), []);
        borrowed.release();
        assert.equal((await fx.previewHub('Novel2')).loaded, fx.dir('Novel2/hub.html'));
        assert.ok(fs.existsSync(fx.dir('Novel4/hub/scenes/hub_scene_main_menu.html')),
            'Partial mendarat di folder fisik pemiliknya.');

        // Novel yang tidak ada: tidak dibuat ulang lewat mkdir rekursif partial.
        assert.deepEqual((await fx.openHub('Hilang')).loads, [GLOBAL_HUB]);
        assert.equal((await fx.previewHub('Hilang')).loaded, GLOBAL_HUB);
        assert.equal(fs.existsSync(fx.dir('Hilang')), false);
    });

    await t.test('transaksi tertunda menahan novel pemiliknya saja; owner tak dikenal dan discovery gagal menahan semua; sesudah pulih menulis', async (st) => {
        let failReceipt = true;
        const unlisted = new Set();
        const fsImpl = Object.assign({}, fs, {
            openSync(target, ...rest) {
                if (failReceipt && String(target).includes('.receipt.json.')) {
                    throw Object.assign(new Error('Receipt sengaja gagal.'), { code: 'EIO' });
                }
                return fs.openSync(target, ...rest);
            },
            readdirSync(target, ...rest) {
                if (unlisted.has(path.resolve(String(target)))) {
                    throw Object.assign(new Error('Folder sengaja tidak dapat dibaca.'), { code: 'EACCES' });
                }
                return fs.readdirSync(target, ...rest);
            }
        });
        const fx = assemble(st, { fsImpl });
        const executor = fx.services.renameExecutor;
        const snapshot = executor.readChapterSnapshot({ storyTitle: 'Novel', chapter: 'Bab 2' });
        const prepared = executor.prepareRenameTransaction({
            snapshot: snapshot.snapshot, selection: { kind: 'label', index: 0, name: 'Lama' }, newName: 'Baru'
        });
        const applied = executor.applyRenameTransaction(prepared.transaction);
        assert.equal(applied.state, 'perlu-recovery', JSON.stringify(applied.issues));
        const pendingId = prepared.transaction.transactionId;
        failReceipt = false;

        const before = inventory(fx.dir('Novel'));
        const pendingLog = (messages) => refusedLog(messages, /menunggu pemulihan/) && messages.some(m => m.includes(pendingId));
        const runtime = await fx.openHub('Novel');
        assert.deepEqual(runtime.loads, [GLOBAL_HUB]);
        assert.ok(pendingLog(runtime.messages), JSON.stringify(runtime.messages));
        const preview = await fx.previewHub('Novel');
        assert.equal(preview.loaded, GLOBAL_HUB);
        assert.ok(pendingLog(preview.messages), JSON.stringify(preview.messages));
        for (const defs of [DEFS, []]) {
            const refused = expectRefused('save-defs', await fx.save('Novel', defs), 'NOVEL_MENUNGGU_RECOVERY');
            assert.ok(refused.message.includes(pendingId), refused.message);
        }
        assert.deepEqual(inventory(fx.dir('Novel')), before, 'Byte parsial yang akan dipulihkan tetap utuh.');
        assert.equal(fx.k.isNovelBusy(fx.novelKey('Novel')), false, 'Penolakan pending melepas lease-nya.');
        assert.deepEqual((await fx.openHub('Novel2')).loads, [fx.dir('Novel2/hub.html')], 'Novel lain jalan.');
        assert.equal((await fx.save('Novel2', [{ id: 'b' }])).success, true);

        // Jurnal tanpa owner: tidak ada alamat, semua novel tertahan.
        const journal = path.join(fx.artifacts, pendingId, 'journal.json');
        const original = fs.readFileSync(journal, 'utf8');
        const stripped = JSON.parse(original);
        delete stripped.chapter.canonicalKey;
        fs.writeFileSync(journal, JSON.stringify(stripped));
        const unknown = await fx.openHub('Novel3');
        assert.deepEqual(unknown.loads, [GLOBAL_HUB]);
        assert.ok(refusedLog(unknown.messages, /tidak dapat dipastikan/), JSON.stringify(unknown.messages));
        assert.equal((await fx.previewHub('Novel4')).loaded, GLOBAL_HUB);
        expectRefused('save-defs owner tak dikenal', await fx.save('Novel2', []), 'ARTEFAK_TIDAK_DAPAT_DIPERIKSA');
        fs.writeFileSync(journal, original);

        // Enumerasi akar artefak gagal: semua tertahan.
        unlisted.add(path.resolve(fx.artifacts));
        assert.deepEqual((await fx.openHub('Novel3')).loads, [GLOBAL_HUB]);
        assert.equal((await fx.previewHub('Novel4')).loaded, GLOBAL_HUB);
        expectRefused('save-defs discovery gagal', await fx.save('Novel2', DEFS), 'ARTEFAK_TIDAK_DAPAT_DIPERIKSA');
        unlisted.clear();
        assert.equal(fs.existsSync(fx.dir('Novel3/hub.html')) || fs.existsSync(fx.dir('Novel4/hub.html')), false);
        assert.ok(fs.existsSync(fx.dir('Novel2/achievements.json')), 'Hapus daftar kosong tadi tertahan.');

        const recovered = executor.recoverTransaction(pendingId);
        assert.equal(recovered.ok, true, JSON.stringify(recovered));
        assert.deepEqual((await fx.openHub('Novel')).loads, [fx.dir('Novel/hub.html')]);
        assert.equal((await fx.previewHub('Novel4')).loaded, fx.dir('Novel4/hub.html'));
        assert.equal((await fx.save('Novel', [])).success, true);
        assert.equal(fs.existsSync(fx.dir('Novel/achievements.json')), false);
    });

    await t.test('exception di tengah materialisasi runtime dan preview tidak meninggalkan lock; renderer global tetap dibuka', async (st) => {
        const fx = assemble(st);
        const blocker = fx.dir('Novel/hub/scenes/hub_scene_main_menu.html');
        fs.mkdirSync(blocker, { recursive: true });
        const runtime = await fx.openHub('Novel');
        assert.deepEqual(runtime.loads, [GLOBAL_HUB]);
        assert.ok(runtime.messages.some(m => /ensureLocalHub gagal/.test(m)), JSON.stringify(runtime.messages));
        assert.equal(fx.k.isNovelBusy(fx.novelKey('Novel')), false, 'runtime: lock tidak tertinggal.');
        const preview = await fx.previewHub('Novel');
        assert.equal(preview.loaded, GLOBAL_HUB);
        assert.ok(preview.messages.some(m => /ensureLocalHub gagal/.test(m)), JSON.stringify(preview.messages));
        assert.equal(fx.k.isNovelBusy(fx.novelKey('Novel')), false, 'preview: lock tidak tertinggal.');
        assert.equal(fs.existsSync(fx.dir('Novel/hub.html')), false);

        fs.rmSync(blocker, { recursive: true });
        assert.deepEqual((await fx.openHub('Novel')).loads, [fx.dir('Novel/hub.html')]);
        assert.ok(materialized(fx.dir('Novel')));
    });

    await t.test('perakitan tanpa layanan transaksi: koordinator cadangan menahan materialisasi dan save-defs; hub yang ada dan pembaca tetap menjawab', async (st) => {
        const fx = assemble(st, { withoutTransactions: true });
        assert.equal(fx.services, null, 'Prasyarat: chapter-services tidak dirakit.');
        const before = inventory(fx.ws.akar);
        const runtime = await fx.openHub('Novel');
        assert.deepEqual(runtime.loads, [GLOBAL_HUB]);
        assert.ok(refusedLog(runtime.messages, /tidak dapat dipastikan/), JSON.stringify(runtime.messages));
        const preview = await fx.previewHub('Novel2');
        assert.equal(preview.loaded, GLOBAL_HUB);
        assert.ok(refusedLog(preview.messages, /tidak dapat dipastikan/), JSON.stringify(preview.messages));
        for (const defs of [DEFS, []]) {
            const refused = expectRefused('save-defs', await fx.save('Novel', defs), 'ARTEFAK_TIDAK_DAPAT_DIPERIKSA');
            assert.ok(codes(refused).includes('LAYANAN_TRANSAKSI_TIDAK_TERPASANG'), JSON.stringify(codes(refused)));
        }
        assert.deepEqual((await fx.openHub('Kode')).loads, [fx.dir('Kode/hub.html')]);
        assert.equal((await fx.call('achievements:list', { novelTitle: 'Novel', sweep: false })).success, true);
        assert.deepEqual(inventory(fx.ws.akar), before);
    });

    await t.test('ipc-handlers tanpa koordinator, bentuk lama, atau tanpa isHeld gagal dirakit sebelum satu handler pun', async (st) => {
        const ws = buatWorkspaceNovel();
        st.after(() => ws.bersihkan());
        const registered = {};
        const runtime = loadRuntimeModule(registered);
        const base = { getMainWindow: () => null, visualNovelsDirectory: ws.akar, versionsManifest: {} };
        const old = createChapterCoordinator({});
        const oldShape = { chapterKey: old.chapterKey, acquire: old.acquire, isBusy: old.isBusy, pendingFor: old.pendingFor };
        const withoutIsHeld = { chapterKey: old.chapterKey, novelKey: old.novelKey, acquireGroup: old.acquireGroup,
            pendingForNovel: old.pendingForNovel };
        assert.throws(() => runtime.registerHandlers(base), /ipc-handlers.registerHandlers: chapterCoordinator wajib/);
        assert.throws(() => runtime.registerHandlers(Object.assign({ chapterCoordinator: oldShape }, base)),
            /novelKey, acquireGroup, pendingForNovel/);
        assert.throws(() => runtime.registerHandlers(Object.assign({ chapterCoordinator: withoutIsHeld }, base)),
            /isHeld/);
        assert.deepEqual(Object.keys(registered), [], 'Runtime tidak terpasang setengah tanpa koordinator.');
    });
});
