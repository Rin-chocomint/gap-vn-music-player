// VN-06 C2: player global terisolasi yang dirakit host produk.
//
// Yang dirakit dari produk: player-isolated-host.js beserta pintu capability,
// adapter core, story-continuation, potret state extension, protokol resource, dan
// rencana extension; core.js terisolasi (engine-sandbox) dan save-system.js yang
// menulis SUNGGUHAN ke akar novel milik test di temp sistem. Electron ditiru di
// batasnya saja: WebContentsView, session/protocol/webRequest/net, jendela game, dan dokumen
// yang menyapa lewat handler invoke yang benar-benar dipasang host ke ipcMain tiruan.
// Chapter berikutnya juga lewat layanan canonical ipc-handlers.js (pemindai keamanan
// asli terhadap fixture di disk, dialog keamanan ditahan test).
//
// Renderer: engine-port.js dijalankan di vm TANPA `require` (adapter tertutup), dan
// cabang terisolasi extension-loader.js dijalankan di sandbox player dengan context
// buatan host produk itu sendiri, script extension diambil lewat handler protokol
// host. Sandbox Chromium, contextBridge, CSP, dan protokol pada session sungguhan
// cuma dibuktikan smoke Electron, bukan di sini.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { fileURLToPath, pathToFileURL } = require('node:url');
const { engineDir, productRoot, playerJsDir } = require('./helpers/paths');
const { muatCoreTerisolasi, muatSaveSystem, muatIpcHandlers, loadIpcRuntime } = require('./helpers/engine-sandbox');
const { buatPlayer } = require('./helpers/player-sandbox');
const { elemenTiruan } = require('./helpers/dom-sandbox');

const capability = require(path.join(engineDir, 'player-capability.js'));
const hostModule = require(path.join(engineDir, 'player-isolated-host.js'));
const resourceProtocol = require(path.join(engineDir, 'player-resource-protocol.js'));
const windowModule = require(path.join(engineDir, 'player-capability-window.js'));
const extensionValidator = require(path.join(engineDir, 'extension-validator.js'));
const legacyTrust = require(path.join(engineDir, 'legacy-player-trust.js'));

const { INVOKE_CHANNEL, EVENT_CHANNEL, CAPABILITY_API_VERSION, DIAGNOSIS } = capability;
const { PLAYER_URL } = resourceProtocol;
const silentLogger = { log() {}, warn() {}, error() {} };

const NOVEL = 'Novel C2';
const CHAPTER = 'Bab 1';
const NAMESPACE = 'novel.skor-c2';
const OWNER_MARKER = '.vn-test-owner.json';

const SCRIPT = [
    { type: 'dialogue', speaker: 'Rin', text: 'Pembuka C2' },
    {
        type: 'choice', text: 'Ke mana?', choices: [
            { text: 'Kiri', jump: 'kiri' },
            { text: 'Kanan', jump: 'kanan', setVariable: { name: 'arah', op: '=', value: 'kanan' } }
        ]
    },
    { type: 'label', name: 'kiri' },
    { type: 'dialogue', text: 'Cabang kiri' },
    { type: 'jump', target: 'tanya' },
    { type: 'label', name: 'kanan' },
    { type: 'dialogue', text: 'Cabang {arah}' },
    { type: 'label', name: 'tanya' },
    { type: 'choice', inputType: 'text', text: 'Siapa namamu?', variable: 'nama', maxLength: 5 },
    { type: 'dialogue', text: 'Halo {nama}' },
    { type: 'label', name: 'latar', background: 'bg/langit.png' },
    { type: 'dialogue', text: 'Sesudah transisi' }
];

// Extension SDK murni: tanpa require, tanpa ipcRenderer, state lewat define().
const SDK_EXTENSION = [
    '(function () {',
    "    'use strict';",
    '    var skor = 0;',
    "    VNRegistry.register('command', 'skor_c2', function (data, vnapi) {",
    '        skor += 1;',
    "        vnapi.ipc.send('vn-engine:request-next-line');",
    '    });',
    '    VNExtension.define({',
    '        state: {',
    "            namespace: '" + NAMESPACE + "',",
    '            version: 1,',
    '            initial: { skor: 0 },',
    '            serialize: function () { return { skor: skor }; },',
    '            restore: function (data) { skor = data.skor; }',
    '        },',
    '        init: function () {}',
    '    });',
    '})();',
    ''
].join('\n');
const LEGACY_PURE = "VNRegistry.register('effect', 'kedip_c2', function () {});\n";
const LEGACY_NODE = "var jalur = require('path');\nVNRegistry.register('effect', 'node_c2', function () { return jalur.sep; });\n";
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SHIM_HTML = '<!DOCTYPE html><html><head><meta name="vn-player" content="engine-shim"></head><body></body></html>\n';
const CUSTOM_HTML = '<!DOCTYPE html><html><head><title>Custom</title></head><body></body></html>\n';

// =============================================
// Direktori milik test
// =============================================

function createOwnedRoot() {
    const runId = crypto.randomUUID();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vn06c2-host-'));
    fs.writeFileSync(path.join(root, OWNER_MARKER), JSON.stringify({ runId, harness: 'tests/vn/player-isolated.test.js' }));
    return { root, runId };
}

function comparable(p) {
    return process.platform === 'win32' ? p.toLowerCase() : p;
}

// Hapus hanya bila tepat sebelum penghapusan terbukti: direktori biasa, realpath
// langsung di bawah temp sistem, penanda milik eksekusi ini.
function removeOwnedRoot(owned) {
    const stat = fs.lstatSync(owned.root);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('Akar test bukan direktori biasa lagi: ' + owned.root);
    const real = fs.realpathSync(owned.root);
    if (comparable(path.dirname(real)) !== comparable(fs.realpathSync(os.tmpdir()))) {
        throw new Error('Menolak menghapus direktori di luar temp: ' + real);
    }
    const marker = JSON.parse(fs.readFileSync(path.join(real, OWNER_MARKER), 'utf8'));
    if (marker.runId !== owned.runId) throw new Error('Penanda bukan milik test ini: ' + real);
    fs.rmSync(real, { recursive: true, force: true });
}

function writeFile(root, rel, content) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
}

function writeJson(root, rel, value) {
    return writeFile(root, rel, JSON.stringify(value, null, 2));
}

function writeFixture(root, script) {
    writeJson(root, NOVEL + '/novel-meta.json', { title: NOVEL });
    writeFile(root, NOVEL + '/theme.css', '.vn-c2 { color: red; }\n');
    writeJson(root, NOVEL + '/extensions/extension.json', {
        name: 'Skor C2', version: '1.0.0', main: 'main.js', permissions: ['command', 'hook']
    });
    writeFile(root, NOVEL + '/extensions/main.js', SDK_EXTENSION);
    writeJson(root, NOVEL + '/extensions/data.json', { boleh: true });
    writeJson(root, NOVEL + '/' + CHAPTER + '/script.json', script);
    writeFile(root, NOVEL + '/' + CHAPTER + '/bg/langit.png', PNG_BYTES);
    writeFile(root, NOVEL + '/' + CHAPTER + '/extensions/aman.js', LEGACY_PURE);
    writeFile(root, NOVEL + '/' + CHAPTER + '/extensions/pakai-node.js', LEGACY_NODE);
    writeFile(root, NOVEL + '/Bab Shim/player.html', SHIM_HTML);
    writeJson(root, NOVEL + '/Bab Shim/script.json', script);
    writeFile(root, NOVEL + '/Bab Custom/player.html', CUSTOM_HTML);
    writeJson(root, NOVEL + '/Bab Custom/script.json', script);

    writeJson(root, 'Novel Izin/novel-meta.json', { title: 'Novel Izin' });
    writeJson(root, 'Novel Izin/extensions/extension.json', {
        name: 'Jaringan C2', version: '1.0.0', main: 'main.js', permissions: ['network']
    });
    writeFile(root, 'Novel Izin/extensions/main.js', "VNRegistry.register('effect', 'jaringan_c2', function () {});\n");
    writeJson(root, 'Novel Izin/' + CHAPTER + '/script.json', script);

    writeJson(root, 'Novel Lain/novel-meta.json', { title: 'Novel Lain' });
    writeJson(root, 'Novel Lain/saves/save_slot_3.json', { penanda: 'milik novel lain' });
    writeFile(root, 'luar/rahasia.png', PNG_BYTES);
}

function plain(value) {
    return JSON.parse(JSON.stringify(value));
}

function flush(rounds = 12) {
    let chain = Promise.resolve();
    for (let i = 0; i < rounds; i++) chain = chain.then(() => new Promise((resolve) => setImmediate(resolve)));
    return chain;
}

// =============================================
// Tiruan Electron
// =============================================

function fakeIpcMain() {
    const handlers = new Map();
    return {
        handlers,
        handle(channel, fn) {
            if (handlers.has(channel)) throw new Error('handler ganda: ' + channel);
            handlers.set(channel, fn);
        },
        removeHandler(channel) { handlers.delete(channel); }
    };
}

let frameCounter = 0;
function fakeFrame(url, parent = null) {
    frameCounter += 1;
    return {
        processId: 9,
        routingId: frameCounter,
        parent,
        url,
        detached: false,
        destroyed: false,
        sent: [],
        isDestroyed() { return this.destroyed; },
        send(channel, message) { this.sent.push({ channel, message }); }
    };
}

let contentsCounter = 100;
function fakeViewContents(electron) {
    const c = new EventEmitter();
    c.setMaxListeners(50);
    c.id = ++contentsCounter;
    c.mainFrame = fakeFrame('about:blank');
    c.destroyed = false;
    c.isDestroyed = () => c.destroyed;
    c.getURL = () => c.mainFrame.url;
    c.loaded = [];
    c.loadURL = (url) => {
        c.loaded.push(url);
        // Urutan Electron 33: navigasi dimulai lebih dulu, commit menyusul.
        c.emit('did-start-navigation', { url, isMainFrame: true, isSameDocument: false });
        if (electron && typeof electron.onLoad === 'function') electron.onLoad(c, url);
        return Promise.resolve();
    };
    c.setWindowOpenHandler = (fn) => { c.openHandler = fn; };
    c.focus = () => {};
    c.close = () => {
        if (c.destroyed) return;
        c.destroyed = true;
        c.emit('destroyed');
    };
    // Commit dokumen di frame utama. Frame host dipakai ulang, seperti reload ke
    // URL yang sama di Electron (processId/routingId tetap).
    c.commit = (url) => {
        c.mainFrame.url = url;
        c.emit('did-navigate', {}, url, 200, 'OK');
    };
    return c;
}

// webRequest tiruan dengan aturan Electron: satu listener per event per session,
// memasang yang baru menggantikan yang lama, null melepasnya.
function fakeWebRequest() {
    const listeners = { beforeRequest: null, completed: null, errorOccurred: null };
    const installs = [];
    const set = (name) => (listener) => {
        installs.push([name, listener]);
        listeners[name] = listener;
    };
    return {
        listeners,
        installs,
        onBeforeRequest: set('beforeRequest'),
        onCompleted: set('completed'),
        onErrorOccurred: set('errorOccurred')
    };
}

function fakeElectron() {
    const electron = {
        created: [],
        partitions: [],
        fetched: [],
        defaultSessionReads: 0,
        onLoad: null
    };
    class FakeWebContentsView {
        constructor(options) {
            this.options = options;
            this.webContents = fakeViewContents(electron);
            this.bounds = null;
            electron.created.push(this);
        }
        setBounds(bounds) { this.bounds = bounds; }
        setBackgroundColor(color) { this.background = color; }
    }
    const handlers = new Map();
    electron.ses = {
        protocol: {
            handlers,
            handle(scheme, fn) { handlers.set(scheme, fn); },
            unhandle(scheme) { handlers.delete(scheme); },
            isProtocolHandled(scheme) { return handlers.has(scheme); }
        },
        webRequest: fakeWebRequest()
    };
    // Session milik mode internet aplikasi (main.js). Host tidak boleh membacanya.
    electron.defaultSession = { webRequest: fakeWebRequest() };
    electron.WebContentsView = FakeWebContentsView;
    electron.session = {
        fromPartition(name) { electron.partitions.push(name); return electron.ses; },
        get defaultSession() { electron.defaultSessionReads += 1; return electron.defaultSession; }
    };
    electron.protocol = { registered: [], registerSchemesAsPrivileged(list) { this.registered.push(list); } };
    electron.net = {
        async fetch(url, init) {
            electron.fetched.push({ url, method: init && init.method });
            return new Response(fs.readFileSync(fileURLToPath(url)), { status: 200 });
        }
    };
    return electron;
}

function fakeMainWindow() {
    const win = new EventEmitter();
    win.setMaxListeners(50);
    const wc = new EventEmitter();
    wc.setMaxListeners(50);
    wc.id = 1;
    wc.url = pathToFileURL(path.join(os.tmpdir(), 'hub-tiruan.html')).href;
    wc.getURL = () => wc.url;
    wc.loadURL = (url) => {
        wc.url = url;
        wc.emit('did-navigate', {}, url);
        return Promise.resolve();
    };
    wc.sent = [];
    wc.send = (channel, payload) => { wc.sent.push({ channel, payload }); };
    wc.once = () => {};
    wc.isDestroyed = () => false;
    win.webContents = wc;
    win.loadedFiles = [];
    win.loadFile = (file) => {
        win.loadedFiles.push(String(file));
        wc.url = pathToFileURL(String(file)).href;
        wc.emit('did-navigate', {}, wc.url);
        return Promise.resolve();
    };
    win.children = [];
    win.contentView = {
        addChildView(view) { win.children.push(view); },
        removeChildView(view) {
            const i = win.children.indexOf(view);
            if (i >= 0) win.children.splice(i, 1);
        }
    };
    win.getContentBounds = () => ({ x: 0, y: 0, width: 1280, height: 720 });
    win.isDestroyed = () => false;
    win.fullscreen = false;
    win.isFullScreen = () => win.fullscreen;
    win.setFullScreen = (on) => { win.fullscreen = !!on; };
    win.getBrowserViews = () => [];
    win.setTopBrowserView = () => {};
    return win;
}

function fakeServices(env) {
    const calls = [];
    return {
        calls,
        playNextChapter: async () => { calls.push(['playNextChapter']); return true; },
        returnToHub: (title) => {
            calls.push(['returnToHub', title]);
            env.mainWindow.loadFile(path.join(os.tmpdir(), 'hub-tiruan.html'));
            return true;
        },
        exitToManager: () => {
            calls.push(['exitToManager']);
            env.mainWindow.loadFile(path.join(os.tmpdir(), 'vnManager-tiruan.html'));
            return true;
        },
        setStoryFlag: async (event, payload) => { calls.push(['setStoryFlag', event.sender, payload]); return { success: true }; },
        unlockAchievement: async (event, payload) => {
            calls.push(['unlockAchievement', event.sender, payload]);
            return { success: true, newlyUnlocked: true, def: { title: 'Akhir' } };
        },
        getHubConfig: (title) => {
            calls.push(['getHubConfig', title]);
            return {
                success: true,
                config: {
                    playerProfile: { spriteSlots: 3 },
                    chapterConfig: { [CHAPTER]: { spriteSlots: 4 }, 'Bab Lain': { spriteSlots: 9 } },
                    rahasia: 'tidak ikut ke dokumen'
                }
            };
        },
        updateRpcActivity: (activity) => { calls.push(['rpc', activity.details, activity.state]); }
    };
}

function fakeDialog() {
    const dialog = {
        calls: [],
        answer: 0,
        async showMessageBox(parent, options) {
            dialog.calls.push({ parent, options });
            return { response: dialog.answer };
        }
    };
    return dialog;
}

/**
 * Host produk di atas core/save-system produk dengan akar novel milik test.
 * @param {object} [options]
 * @param {object[]} [options.script] naskah yang dijalankan core (dan ditulis ke disk)
 * @param {boolean} [options.appLayout] akar novel di `<temp>/app/aset/game/visual_novels`
 *   dan core dirakit di `<temp>/app`, supaya resolver player core membaca player.html
 *   fixture (VN-06 D2). Tanpa ini core selalu melihat chapter fixture sebagai global.
 */
function createEnv(options = {}) {
    const owned = createOwnedRoot();
    const appRoot = options.appLayout ? path.join(owned.root, 'app') : null;
    const root = appRoot ? path.join(appRoot, 'aset', 'game', 'visual_novels') : owned.root;
    fs.mkdirSync(root, { recursive: true });
    const script = options.script || SCRIPT;
    writeFixture(root, script);
    const { core } = muatCoreTerisolasi({ naskah: script, appRoot });
    const mainWindow = fakeMainWindow();
    core.init(() => mainWindow, root);
    // Dialog persetujuan kode proyek untuk muat save ke shim/custom (VN-06 D2). Diteruskan
    // ke `env.loadDialog` supaya test bisa menggantinya; bawaannya env.dialog.
    const loadDialog = { showMessageBox: (...args) => env.loadDialog.showMessageBox(...args) };
    const saveSystem = muatSaveSystem({ core, rootData: root, naskahJson: null, getMainWindow: () => mainWindow, dialog: loadDialog });
    const electron = fakeElectron();
    const ipc = fakeIpcMain();
    const env = {
        owned, root, core, mainWindow, electron, ipc,
        save: saveSystem.save,
        saveHandlers: saveSystem.handlers,
        refusals: [],
        resources: [],
        network: [],
        loads: []
    };
    env.services = fakeServices(env);
    env.dialog = fakeDialog();
    env.loadDialog = env.dialog;
    electron.onLoad = (contents, url) => {
        env.loads.push({ contents, url, registration: env.host.status().registration });
    };
    env.host = hostModule.createIsolatedPlayerHost({
        electron,
        ipcMain: ipc,
        engineCore: core,
        saveSystem: env.save,
        getMainWindow: () => mainWindow,
        visualNovelsDirectory: root,
        appRoot: productRoot,
        services: env.services,
        dialog: env.dialog,
        extensionValidator,
        logger: silentLogger,
        onRefusal: (reply) => env.refusals.push(reply),
        onResourceRequest: (info) => env.resources.push(info),
        onNetworkRequest: (info) => env.network.push(info)
    });
    env.host.registerScheme();
    core.setGlobalPlayerHost(env.host);
    env.save.setGlobalPlayerHost(env.host);
    env.cleanup = () => {
        env.host.dispose();
        removeOwnedRoot(owned);
    };
    return env;
}

function play(env, chapter = CHAPTER, novel = NOVEL) {
    env.core.proceedToPlayChapter(novel, chapter);
    return env.host.contents();
}

// Satu dokumen: nonce dan frame yang tampil saat dokumen itu lahir. Memanggil
// handler invoke produk persis seperti preload memanggilnya.
function fakeDocument(ipc, contents, opts = {}) {
    const frame = opts.frame !== undefined ? opts.frame : contents.mainFrame;
    const doc = { nonce: crypto.randomBytes(16).toString('hex'), frame, contents };
    doc.raw = (envelope, ...extra) => ipc.handlers.get(INVOKE_CHANNEL)({ sender: contents, senderFrame: frame }, envelope, ...extra);
    doc.call = (op, args = {}) => doc.raw({ apiVersion: CAPABILITY_API_VERSION, op, nonce: doc.nonce, args });
    return doc;
}

// Main memuat player.html, commit-nya terlihat, lalu preload dokumen itu menyapa.
async function openDoc(env) {
    const contents = env.host.contents();
    contents.commit(PLAYER_URL);
    const doc = fakeDocument(env.ipc, contents);
    const reply = await doc.call('hello');
    assert.equal(reply.ok, true, JSON.stringify(reply));
    return doc;
}

function events(frame) {
    return frame.sent.filter((m) => m.channel === EVENT_CHANNEL).map((m) => m.message);
}

function lastEvent(frame) {
    const list = events(frame);
    return list[list.length - 1];
}

// Yang benar-benar sampai ke halaman satu dokumen. Dokumen berurutan di view yang
// sama berbagi frame host, dan preload membuang amplop bernonce lain.
function seen(doc) {
    return events(doc.frame).filter((e) => e.nonce === doc.nonce);
}

function requestResource(env, url, method = 'GET') {
    const handler = env.electron.ses.protocol.handlers.get(resourceProtocol.SCHEME);
    return handler({ url, method, headers: new Headers() });
}

function saveFile(env, slot, novel = NOVEL) {
    return path.join(env.root, novel, 'saves', 'save_slot_' + slot + '.json');
}

async function waitForFile(file) {
    for (let i = 0; i < 40 && !fs.existsSync(file); i++) await flush(2);
    return fs.existsSync(file);
}

// =============================================
// 1. Alur produk
// =============================================

test('kontrol: chapter dari pintu produk tampil di view terisolasi milik main, lalu dialog -> pilihan -> cabang -> input teks -> transisi -> akhir chapter lewat core produk', async (t) => {
    const env = createEnv();
    t.after(env.cleanup);

    assert.deepEqual(env.electron.protocol.registered, [[{ scheme: 'vn-player', privileges: resourceProtocol.SCHEME_PRIVILEGES }]]);
    const contents = play(env);
    assert.equal(env.electron.created.length, 1);
    const view = env.electron.created[0];
    const prefs = view.options.webPreferences;
    assert.deepEqual(
        [prefs.nodeIntegration, prefs.contextIsolation, prefs.sandbox, prefs.nodeIntegrationInSubFrames, prefs.nodeIntegrationInWorker, prefs.webviewTag, prefs.webSecurity],
        [false, true, true, false, false, false, true]);
    assert.equal(prefs.preload, windowModule.PLAYER_CAPABILITY_PRELOAD);
    assert.equal(prefs.session, env.electron.ses);
    assert.deepEqual(env.electron.partitions, [hostModule.PARTITION]);
    assert.ok(env.electron.ses.protocol.handlers.has('vn-player'));
    assert.deepEqual(env.mainWindow.children, [view], 'view ditempel di jendela game');
    assert.equal(env.mainWindow.webContents.url, hostModule.PLACEHOLDER_URL, 'hub di jendela game diganti halaman kosong');
    assert.deepEqual(env.mainWindow.loadedFiles, [], 'player global tidak dimuat ke jendela ber-Node');
    // Pendaftaran SEBELUM load: saat loadURL dipanggil, pendaftaran dokumen ini sudah ada.
    assert.deepEqual(env.loads.map((l) => [l.contents === contents, l.url, l.registration && l.registration.state]),
        [[true, PLAYER_URL, 'awaiting']]);
    assert.equal(env.core.hasSessionSink(), true);

    const doc = await openDoc(env);
    const ctx = (await doc.call('getContext')).data;
    assert.equal(ctx.storyTitle, NOVEL);
    assert.equal(ctx.chapter, CHAPTER);
    assert.equal(ctx.basePath, 'vn-player://player/novel/Bab%201/');
    assert.equal(ctx.novelPath, 'vn-player://player/novel/');
    assert.equal(ctx.language, 'default');
    assert.equal(ctx.novelContext, true);
    assert.deepEqual(ctx.hubConfig, { success: true, config: { playerProfile: { spriteSlots: 3 }, chapterConfig: { [CHAPTER]: { spriteSlots: 4 } } } });
    assert.deepEqual(ctx.css.layers, [
        { label: 'Font Novel', href: null },
        { label: 'Novel Theme', href: 'vn-player://player/novel/theme.css' },
        { label: 'Chapter Theme', href: null }
    ]);
    assert.deepEqual(ctx.extensions.map((e) => [e.scope, e.name, e.legacy, e.failure && e.failure.kind, e.files]), [
        ['novel', 'Skor C2', false, null, [{ file: 'main.js', url: 'vn-player://player/novel/extensions/main.js' }]],
        ['chapter', 'aman.js', true, null, [{ file: 'aman.js', url: 'vn-player://player/novel/Bab%201/extensions/aman.js' }]],
        ['chapter', 'pakai-node.js', true, 'isolation-refused', []]
    ]);
    const json = JSON.stringify(ctx);
    assert.equal(json.includes(path.basename(env.root)), false, 'context tidak membawa path berkas');
    assert.equal(json.includes('file:'), false);

    assert.equal((await doc.call('ready', { namespaces: [] })).ok, true);
    const first = events(doc.frame);
    assert.deepEqual(first.map((e) => [e.event, e.data.seq, e.data.payload.text, e.nonce]), [['display', 1, 'Pembuka C2', doc.nonce]]);
    assert.equal('sessionToken' in first[0].data.payload, false);
    assert.ok(env.services.calls.some((c) => c[0] === 'rpc' && c[1] === 'Membaca: ' + NOVEL && c[2] === CHAPTER));

    assert.equal((await doc.call('next', { seq: 1 })).ok, true);
    const choice = lastEvent(doc.frame);
    assert.equal(choice.data.seq, 2);
    assert.equal(choice.data.payload.type, 'choice');
    assert.deepEqual(choice.data.payload.choices.map((c) => c.text), ['Kiri', 'Kanan']);
    const token = choice.data.payload.choiceToken;

    // Intent palsu atau di luar daftar ditolak SEBELUM core disentuh, dan baris
    // itu tidak terkunci: pilihan sah sesudahnya tetap jalan.
    assert.equal((await doc.call('choose', { seq: 2, choiceToken: 'choice-palsu', optionIndex: 1 })).code, DIAGNOSIS.REFUSED);
    assert.equal((await doc.call('choose', { seq: 2, choiceToken: token, optionIndex: 7 })).code, DIAGNOSIS.REFUSED);
    assert.equal((await doc.call('choose', { seq: 2, choiceToken: token, optionIndex: 1, jump: 'kiri' })).code, DIAGNOSIS.INVALID_PAYLOAD);
    assert.equal((await doc.call('choose', { seq: 2, choiceToken: token, optionIndex: 1 })).ok, true);
    assert.deepEqual([lastEvent(doc.frame).data.seq, lastEvent(doc.frame).data.payload.text], [3, 'Cabang kanan']);
    assert.equal((await doc.call('choose', { seq: 2, choiceToken: token, optionIndex: 0 })).code, DIAGNOSIS.STALE_DISPLAY);

    assert.equal((await doc.call('next', { seq: 3 })).ok, true);
    const input = lastEvent(doc.frame);
    assert.deepEqual([input.data.seq, input.data.payload.type, input.data.payload.inputType], [4, 'choice', 'text']);
    assert.equal((await doc.call('submitText', { seq: 4, value: 'Rinrinrin' })).ok, true);
    assert.deepEqual([lastEvent(doc.frame).data.seq, lastEvent(doc.frame).data.payload.text], [5, 'Halo Rinri']);
    assert.equal(env.core.getState().currentVNState.variables.nama, 'Rinri', 'maxLength dijaga main');

    assert.equal((await doc.call('next', { seq: 5 })).ok, true);
    const transition = lastEvent(doc.frame);
    assert.deepEqual([transition.event, transition.data.seq, transition.data.payload.effect, transition.data.payload.payload.background],
        ['transition', 6, 'cut', 'bg/langit.png']);
    assert.equal((await doc.call('next', { seq: 6 })).ok, true);
    assert.deepEqual([lastEvent(doc.frame).data.seq, lastEvent(doc.frame).data.payload.text], [7, 'Sesudah transisi']);
    assert.equal((await doc.call('next', { seq: 7 })).ok, true);
    assert.equal(lastEvent(doc.frame).event, 'chapter-end');

    assert.deepEqual(events(doc.frame).map((e) => e.event),
        ['display', 'display', 'display', 'display', 'display', 'transition', 'display', 'chapter-end']);
    assert.deepEqual(env.mainWindow.webContents.sent, [], 'tidak satu pun keluaran core lewat kanal lama ke jendela game');
});

test('pintu: jendela asing, subframe, field owner dari renderer, dan payload di luar skema ditolak sebelum efek apa pun', async (t) => {
    const env = createEnv();
    t.after(env.cleanup);
    const contents = play(env);
    const doc = await openDoc(env);
    assert.equal((await doc.call('ready', { namespaces: [] })).ok, true);
    const before = { index: env.core.getState().currentVNIndex, marker: env.core.sessionMarker() };

    const stranger = fakeViewContents(env.electron);
    stranger.commit(PLAYER_URL);
    const strangerDoc = fakeDocument(env.ipc, stranger);
    assert.equal((await strangerDoc.call('hello')).code, DIAGNOSIS.UNREGISTERED_SENDER);
    assert.equal((await strangerDoc.call('next', { seq: 1 })).code, DIAGNOSIS.UNREGISTERED_SENDER);

    const subDoc = fakeDocument(env.ipc, contents, { frame: fakeFrame(PLAYER_URL, contents.mainFrame) });
    assert.equal((await subDoc.call('save', { slot: 1 })).code, DIAGNOSIS.SUBFRAME);
    assert.equal((await subDoc.call('next', { seq: 1 })).code, DIAGNOSIS.SUBFRAME);

    const ownerFields = [
        ['getContext', { storyTitle: 'Novel Lain' }],
        ['save', { slot: 1, storyTitle: 'Novel Lain' }],
        ['load', { slot: 1, chapter: 'Bab Lain' }],
        ['listSaves', { storyTitle: 'Novel Lain' }],
        ['deleteSave', { slot: 3, storyTitle: 'Novel Lain' }],
        ['setHubFlag', { key: 'a', value: 1, novelTitle: 'Novel Lain' }],
        ['unlockAchievement', { id: 'x', novelTitle: 'Novel Lain' }],
        ['returnToHub', { storyTitle: 'Novel Lain' }],
        ['ready', { session: 1 }]
    ];
    for (const [op, args] of ownerFields) {
        assert.equal((await doc.call(op, args)).code, DIAGNOSIS.INVALID_PAYLOAD, op + ' ' + JSON.stringify(args));
    }
    const outOfSchema = [
        ['save', { slot: 'abc' }], ['save', { slot: 100 }], ['save', { slot: -1 }], ['save', { slot: '1' }], ['save', { slot: 1.5 }],
        ['save', { slot: 1, previewImage: '../../luar/rahasia.png' }], ['save', { slot: 1, previewImage: 'C:\\luar\\x.png' }],
        ['save', { slot: 1, previewType: 'html' }],
        ['save', { slot: 1, playerPreferences: { bgm: 2 } }], ['save', { slot: 1, playerPreferences: { path: 'x' } }],
        ['load', { slot: '../save_slot_1' }], ['deleteSave', { slot: 'auto/../../x' }],
        ['setHubFlag', { key: '' }], ['setHubFlag', { key: 'a'.repeat(129) }],
        ['submitText', { seq: 1, value: 'x'.repeat(2001) }], ['submitText', { seq: 1, value: 5 }],
        ['next', { seq: 0 }], ['next', {}], ['choose', { seq: 1, choiceToken: 'x', optionIndex: 1.5 }],
        ['approveExtension', { scope: 'global' }], ['setFullscreen', { on: 'ya' }],
        ['snapshotReply', { requestId: 'r', ok: true, context: { storyTitle: NOVEL, path: 'x' } }]
    ];
    for (const [op, args] of outOfSchema) {
        assert.equal((await doc.call(op, args)).code, DIAGNOSIS.INVALID_PAYLOAD, op + ' ' + JSON.stringify(args));
    }
    const envelope = { apiVersion: 1, op: 'next', nonce: doc.nonce, args: { seq: 1 } };
    assert.equal((await doc.raw(Object.assign({}, envelope, { channel: 'vn-engine:request-next-line' }))).code, DIAGNOSIS.INVALID_PAYLOAD);
    assert.equal((await doc.raw(envelope, { lebih: true })).code, DIAGNOSIS.INVALID_PAYLOAD);
    assert.equal((await doc.raw(Object.assign({}, envelope, { apiVersion: 2 }))).code, DIAGNOSIS.UNSUPPORTED_API_VERSION);
    assert.equal((await doc.call('invoke', { channel: 'vn-engine:request-next-line' })).code, DIAGNOSIS.UNKNOWN_OPERATION);
    assert.equal((await doc.call('send', {})).code, DIAGNOSIS.UNKNOWN_OPERATION);

    await flush();
    assert.equal(env.core.getState().currentVNIndex, before.index);
    assert.equal(env.core.sessionMarker(), before.marker);
    assert.equal(fs.existsSync(path.join(env.root, NOVEL, 'saves')), false, 'tidak ada save yang ditulis');
    assert.deepEqual(JSON.parse(fs.readFileSync(saveFile(env, 3, 'Novel Lain'), 'utf8')), { penanda: 'milik novel lain' });
    assert.equal(env.services.calls.some((c) => c[0] === 'setStoryFlag' || c[0] === 'unlockAchievement' || c[0] === 'returnToHub'), false);
    assert.equal(events(doc.frame).length, 1, 'tidak ada payload baru');
    assert.equal(env.host.status().registration.state, 'bound', 'penolakan tidak menjatuhkan hak dokumen sah');
});

test('kanal lama digerbang selama sesi dipegang player terisolasi; sesudah player ditutup kanal yang sama berlaku lagi', async (t) => {
    const env = createEnv();
    t.after(env.cleanup);
    play(env);
    const doc = await openDoc(env);
    assert.equal((await doc.call('ready', { namespaces: [] })).ok, true);
    const legacy = muatIpcHandlers({ core: env.core, jendela: env.mainWindow, rootData: env.root });
    const oldSender = { id: 77, sent: [], isDestroyed: () => false, send(channel, payload) { this.sent.push([channel, payload]); } };
    const event = { sender: oldSender };
    const before = { index: env.core.getState().currentVNIndex, marker: env.core.sessionMarker() };

    legacy['vn-engine:request-next-line'](event, {});
    legacy['vn-engine:choice-made'](event, { choiceToken: 'x', optionIndex: 0 }, {});
    legacy['vn-engine:text-input-submitted'](event, { value: 'x' }, {});
    legacy['vn-engine:transition-done'](event, {});
    legacy['vn-engine:request-prev-line'](event, {});
    legacy['vn-engine:ready'](event, {});
    assert.deepEqual(await legacy['vn-engine:set-variable'](event, { name: 'curang', value: 1 }), { ok: false, reason: 'sesi kedaluwarsa' });
    legacy['vn-engine:replay-chapter'](event);
    await legacy['vn-engine:play-next-chapter'](event);
    env.saveHandlers['vn-engine:save-game'](event, { slotId: 4 });
    env.saveHandlers['vn-engine:load-game'](event, { slotId: 1 });
    await flush();

    assert.equal(env.core.getState().currentVNIndex, before.index);
    assert.equal(env.core.sessionMarker(), before.marker, 'Ulangi Chapter kanal lama tidak mereset sesi terisolasi');
    assert.equal('curang' in env.core.getState().currentVNState.variables, false);
    assert.equal(events(doc.frame).length, 1);
    assert.equal(fs.existsSync(saveFile(env, 4)), false, 'save kanal lama tidak ditulis tanpa potret dokumen terisolasi');
    assert.deepEqual(oldSender.sent.map(([channel, payload]) => [channel, payload.slotId]),
        [['vn-engine:save-error', 4], ['vn-engine:load-error', 1]]);
    assert.equal(env.host.status().registration.state, 'bound');
    assert.equal(env.core.getState().currentChapter, CHAPTER, 'chapter berikutnya kanal lama tidak dibuka');

    // Kontrol: gerbangnya terikat sesi milik player terisolasi, bukan mati selamanya.
    await doc.call('returnToHub');
    assert.equal(env.core.hasSessionSink(), false);
    assert.deepEqual(await legacy['vn-engine:set-variable'](event, { name: 'sesudah', value: 2 }), { ok: true });
    assert.equal(env.core.getState().currentVNState.variables.sesudah, 2);
});

test('lifecycle: kembali ke hub mencabut dokumen, sink, view, dan langganan; masuk lagi tanpa listener atau maju ganda', async (t) => {
    const env = createEnv();
    t.after(env.cleanup);
    const counts = () => ({
        resize: env.mainWindow.listenerCount('resize'),
        closed: env.mainWindow.listenerCount('closed'),
        navigate: env.mainWindow.webContents.listenerCount('did-navigate')
    });
    const base = counts();

    const c1 = play(env);
    const d1 = await openDoc(env);
    assert.equal((await d1.call('ready', { namespaces: [] })).ok, true);
    assert.deepEqual(counts(), { resize: base.resize + 1, closed: base.closed + 1, navigate: base.navigate + 1 });

    const back = await d1.call('returnToHub');
    // Dokumen yang meminta pulang sudah dibongkar saat jawabannya siap.
    assert.equal(back.code, DIAGNOSIS.OWNER_CHANGED);
    assert.deepEqual(env.services.calls.filter((c) => c[0] === 'returnToHub'), [['returnToHub', NOVEL]]);
    assert.equal(c1.isDestroyed(), true);
    assert.deepEqual(env.mainWindow.children, []);
    assert.equal(env.core.hasSessionSink(), false);
    assert.equal(env.host.status().open, false);
    assert.deepEqual(counts(), base, 'langganan jendela game dilepas');
    assert.equal((await d1.call('next', { seq: 1 })).code, DIAGNOSIS.UNREGISTERED_SENDER);
    assert.equal(env.ipc.handlers.size, 1);

    const c2 = play(env);
    assert.notEqual(c2, c1);
    const d2 = await openDoc(env);
    assert.equal((await d2.call('ready', { namespaces: [] })).ok, true);
    assert.equal((await d2.call('next', { seq: 1 })).ok, true);
    assert.deepEqual(events(d2.frame).map((e) => [e.event, e.data.seq]), [['display', 1], ['display', 2]]);
    assert.equal(events(d1.frame).length, 1, 'dokumen lama tidak menerima apa pun lagi');
    assert.deepEqual(counts(), { resize: base.resize + 1, closed: base.closed + 1, navigate: base.navigate + 1 });

    // Jendela game pindah halaman lewat pintu lain (VN Manager): player ikut ditutup.
    env.mainWindow.loadFile(path.join(os.tmpdir(), 'vnManager-tiruan.html'));
    assert.equal(c2.isDestroyed(), true);
    assert.equal(env.core.hasSessionSink(), false);
    assert.deepEqual(counts(), base);
    assert.equal((await d2.call('next', { seq: 2 })).code, DIAGNOSIS.UNREGISTERED_SENDER);
});

test('Coba Lagi di URL sama: dokumen pengganti didaftarkan main lebih dulu, tidak mewarisi ready/seq, dokumen lama tidak lagi menggerakkan core', async (t) => {
    const env = createEnv();
    t.after(env.cleanup);
    const contents = play(env);
    const d1 = await openDoc(env);

    const retry = await d1.call('retryBoot');
    assert.deepEqual(retry, { ok: true, apiVersion: 1, data: { ok: true } });
    assert.equal(env.loads.length, 1, 'dokumen diganti sesudah jawaban terkirim');
    await flush();
    assert.equal(env.host.contents(), contents, 'view yang sama, dokumen baru');
    assert.deepEqual(env.loads.map((l) => [l.url, l.registration.state]), [[PLAYER_URL, 'awaiting'], [PLAYER_URL, 'awaiting']]);
    assert.ok(env.loads[1].registration.generation > env.loads[0].registration.generation);

    assert.equal((await d1.call('ready')).code, DIAGNOSIS.NOT_BOUND);
    contents.commit(PLAYER_URL);
    const d2 = fakeDocument(env.ipc, contents);
    assert.equal((await d2.call('hello')).ok, true);
    assert.equal((await d1.call('ready')).code, DIAGNOSIS.DOCUMENT_MISMATCH);
    assert.equal((await d1.call('next', { seq: 1 })).code, DIAGNOSIS.DOCUMENT_MISMATCH);
    assert.equal((await d2.call('next', { seq: 1 })).code, DIAGNOSIS.NOT_READY, 'tidak mewarisi seq');

    assert.equal((await d2.call('ready', { namespaces: [] })).ok, true);
    assert.deepEqual(seen(d2).map((e) => [e.data.seq, e.data.payload.text]), [[1, 'Pembuka C2']]);
    assert.equal(seen(d1).length, 0, 'tidak ada amplop untuk dokumen lama');
    assert.equal(events(contents.mainFrame).length, 1);
    assert.equal((await d2.call('retryBoot')).code, DIAGNOSIS.REFUSED, 'Coba Lagi cuma untuk boot yang belum siap');
});

// =============================================
// 2. Save, muat, ulang, dan state extension B
// =============================================

test('save/muat dengan state extension B lewat potret host: slot milik novel pendaftaran, kelanjutan ditahan, muat memulihkan blok dan preferensi', async (t) => {
    const env = createEnv();
    t.after(env.cleanup);
    play(env);
    const d1 = await openDoc(env);
    assert.equal((await d1.call('ready', { namespaces: [NAMESPACE] })).ok, true);
    const block = (skor) => ({ format: 1, namespaces: { [NAMESPACE]: { version: 1, data: { skor } } } });
    const reply = (request, skor, overrides = {}) => d1.call('snapshotReply', Object.assign({
        requestId: request.data.requestId, ok: true, block: block(skor), context: { storyTitle: NOVEL, chapter: CHAPTER }
    }, overrides));

    assert.deepEqual((await d1.call('save', { slot: 'auto' })).ok, true);
    await flush();
    assert.equal(lastEvent(d1.frame).data.kind, 'save-error', 'slot otomatis tidak ditimpa pemain');

    assert.deepEqual((await d1.call('save', { slot: 1, previewType: 'image', previewImage: 'langit.png', playerPreferences: { bgm: 0.5 } })).data,
        { accepted: true });
    const request = lastEvent(d1.frame);
    assert.deepEqual([request.event, request.data.storyTitle, request.data.chapter], ['snapshot-request', NOVEL, CHAPTER]);
    // Jawaban yang menyebut chapter lain atau namespace yang tak dinyatakan siap gagal.
    assert.equal((await reply(request, 7, { context: { storyTitle: NOVEL, chapter: 'Bab Lain' } })).ok, true);
    await flush();
    assert.equal(lastEvent(d1.frame).data.kind, 'save-error');
    assert.equal(fs.existsSync(saveFile(env, 1)), false);

    assert.equal((await d1.call('save', { slot: 1, previewType: 'image', previewImage: 'langit.png', playerPreferences: { bgm: 0.5 } })).ok, true);
    assert.equal((await reply(lastEvent(d1.frame), 7)).ok, true);
    assert.equal(await waitForFile(saveFile(env, 1)), true);
    await flush();
    const saved = JSON.parse(fs.readFileSync(saveFile(env, 1), 'utf8'));
    assert.deepEqual([saved.storyTitle, saved.chapter, saved.index, saved.savedBy, saved.previewImage], [NOVEL, CHAPTER, 0, 'manual', 'langit.png']);
    assert.deepEqual(saved.extensionState, block(7));
    assert.deepEqual(saved.playerPreferences, { bgm: 0.5 });
    assert.deepEqual(lastEvent(d1.frame).data, { kind: 'save-success', data: 1 });
    assert.deepEqual((await d1.call('listSaves')).data.map((s) => [s.slotId, s.storyTitle]), [[1, NOVEL]]);

    // Kelanjutan selama potret berjalan ditahan, lalu potret diulang di posisi baru.
    assert.equal((await d1.call('save', { slot: 2 })).ok, true);
    const pending = lastEvent(d1.frame);
    const nextHeld = d1.call('next', { seq: 1 });
    await flush();
    assert.equal(events(d1.frame).filter((e) => e.event === 'display').length, 1, 'next ditahan selama potret');
    assert.equal((await reply(pending, 8)).ok, true);
    assert.equal((await nextHeld).ok, true);
    const retried = lastEvent(d1.frame);
    assert.equal(retried.event, 'snapshot-request');
    assert.notEqual(retried.data.requestId, pending.data.requestId);
    assert.deepEqual(events(d1.frame).filter((e) => e.event === 'display').map((e) => e.data.seq), [1, 2]);
    assert.equal((await reply(retried, 9)).ok, true);
    assert.equal(await waitForFile(saveFile(env, 2)), true);
    const second = JSON.parse(fs.readFileSync(saveFile(env, 2), 'utf8'));
    assert.deepEqual([second.index, second.extensionState], [1, block(9)]);

    // Muat: dokumen baru, blok dan preferensi dari save dipulihkan sebelum ready.
    assert.equal((await d1.call('load', { slot: 1 })).code, DIAGNOSIS.OWNER_CHANGED, 'dokumen peminta sudah diganti');
    assert.equal(env.loads.length, 2);
    const d2 = await openDoc(env);
    const ctx = (await d2.call('getContext')).data;
    assert.deepEqual(ctx.extensionState, block(7));
    assert.deepEqual(ctx.playerPreferences, { bgm: 0.5 });
    assert.equal(env.core.getState().currentVNIndex, 0);
    assert.equal((await d1.call('next', { seq: 2 })).code, DIAGNOSIS.DOCUMENT_MISMATCH);

    // Coba Lagi sesudah muat membawa blok yang sama ke dokumen baru.
    assert.equal((await d2.call('retryBoot')).ok, true);
    await flush();
    const d3 = await openDoc(env);
    assert.deepEqual((await d3.call('getContext')).data.extensionState, block(7));

    // Hapus slot: hanya milik novel pendaftaran.
    assert.equal((await d3.call('ready', { namespaces: [NAMESPACE] })).ok, true);
    assert.deepEqual((await d3.call('deleteSave', { slot: 3 })).data, { success: false, error: 'slot tidak ada' });
    assert.ok(fs.existsSync(saveFile(env, 3, 'Novel Lain')));
    assert.deepEqual((await d3.call('deleteSave', { slot: 2 })).data, { success: true });
    assert.equal(fs.existsSync(saveFile(env, 2)), false);
});

test('Ulangi Chapter dan jawaban potret terlambat: dokumen baru tanpa blok extension, jawaban dokumen lama tidak menulis apa pun', async (t) => {
    const env = createEnv();
    t.after(env.cleanup);
    const contents = play(env);
    const d1 = await openDoc(env);
    assert.equal((await d1.call('ready', { namespaces: [NAMESPACE] })).ok, true);
    assert.equal((await d1.call('next', { seq: 1 })).ok, true);
    assert.equal((await d1.call('save', { slot: 3 })).ok, true);
    const request = lastEvent(d1.frame);
    assert.equal(request.event, 'snapshot-request');
    const sentBeforeReplay = events(contents.mainFrame).length;

    assert.equal((await d1.call('replayChapter')).code, DIAGNOSIS.OWNER_CHANGED);
    assert.equal(env.core.getState().currentVNIndex, 0);
    assert.deepEqual(env.core.getState().currentVNState.variables, {});
    const d2 = await openDoc(env);
    const ctx = (await d2.call('getContext')).data;
    assert.equal('extensionState' in ctx, false, 'putaran baru mulai dari initial');

    const late = await d1.call('snapshotReply', {
        requestId: request.data.requestId, ok: true,
        block: { format: 1, namespaces: { [NAMESPACE]: { version: 1, data: { skor: 99 } } } },
        context: { storyTitle: NOVEL, chapter: CHAPTER }
    });
    assert.equal(late.code, DIAGNOSIS.DOCUMENT_MISMATCH);
    await flush(30);
    assert.equal(fs.existsSync(saveFile(env, 3)), false);
    assert.deepEqual(events(contents.mainFrame).slice(sentBeforeReplay), [],
        'gagalnya save lama tidak dikirim ke frame itu sama sekali, untuk nonce mana pun');
    assert.ok(env.refusals.some((r) => r.code === DIAGNOSIS.OWNER_CHANGED && /notice/.test(r.message)),
        'notice save-error milik dokumen lama dibuang di pintu');

    assert.equal((await d2.call('ready', { namespaces: [NAMESPACE] })).ok, true);
    assert.deepEqual(seen(d2).map((e) => [e.data.seq, e.data.payload.text]), [[1, 'Pembuka C2']]);
});

test('muat save chapter shim atau custom menutup player terisolasi dan memuat berkas chapter di jendela game (jalur kompatibilitas)', async (t) => {
    const env = createEnv();
    t.after(env.cleanup);
    play(env);
    const d1 = await openDoc(env);
    assert.equal((await d1.call('ready', { namespaces: [] })).ok, true);
    assert.equal((await d1.call('save', { slot: 1 })).ok, true);
    assert.equal(await waitForFile(saveFile(env, 1)), true);
    const base = JSON.parse(fs.readFileSync(saveFile(env, 1), 'utf8'));
    writeJson(env.root, NOVEL + '/saves/save_slot_5.json', Object.assign({}, base, { chapter: 'Bab Shim' }));
    writeJson(env.root, NOVEL + '/saves/save_slot_6.json', Object.assign({}, base, { chapter: 'Bab Custom' }));

    // Sejak VN-06 D2 muat ke shim/custom menunggu persetujuan kode proyek. env.dialog
    // langsung menjawab tombol 0 "Jalankan Proyek Tepercaya"; batal dan jawaban basi
    // diuji di bagian D2. Sisa oracle jalur kompatibilitas tidak berubah.
    assert.equal((await d1.call('load', { slot: 5 })).code, DIAGNOSIS.OWNER_CHANGED);
    assert.deepEqual(env.dialog.calls.map((c) => [c.options.title, c.parent]), [[legacyTrust.TRUST_TITLE, env.mainWindow]]);
    assert.equal(env.host.status().open, false);
    assert.equal(env.core.hasSessionSink(), false);
    assert.deepEqual(env.mainWindow.loadedFiles, [path.join(env.root, NOVEL, 'Bab Shim', 'player.html')]);
    assert.deepEqual([env.core.getState().currentChapter, env.core.getState().playerAuthorityMode], ['Bab Shim', 'engine']);

    // Dari shim (jendela ber-Node), muat custom lewat kanal lama: sesi bukan milik
    // player terisolasi lagi, jadi kanal lama berlaku.
    const sender = { id: 5, sent: [], isDestroyed: () => false, send(channel, payload) { this.sent.push([channel, payload]); } };
    env.saveHandlers['vn-engine:load-game']({ sender }, { slotId: 6 });
    await flush();
    assert.equal(env.dialog.calls.length, 2, 'dokumen custom baru ditanya lagi');
    assert.deepEqual(sender.sent, []);
    assert.equal(env.mainWindow.loadedFiles[1], path.join(env.root, NOVEL, 'Bab Custom', 'player.html'));
    assert.deepEqual([env.core.getState().currentChapter, env.core.getState().playerAuthorityMode], ['Bab Custom', 'legacy-custom']);
    assert.equal(env.electron.created.length, 1, 'tidak ada view baru untuk shim atau custom');
});

test('rollback dan riwayat lewat operasi bernama: prev memakai seq payload terakhir dan tidak memajukan cerita', async (t) => {
    const env = createEnv({
        script: [
            { type: 'dialogue', speaker: 'Rin', text: 'Satu' },
            { type: 'dialogue', speaker: 'Rin', text: 'Dua' },
            { type: 'dialogue', speaker: 'Rin', text: 'Tiga' }
        ]
    });
    t.after(env.cleanup);
    play(env);
    const doc = await openDoc(env);
    assert.equal((await doc.call('prev', { seq: 1 })).code, DIAGNOSIS.NOT_READY);
    assert.equal((await doc.call('ready', { namespaces: [] })).ok, true);
    assert.equal((await doc.call('next', { seq: 1 })).ok, true);
    assert.equal((await doc.call('prev', { seq: 1 })).code, DIAGNOSIS.STALE_DISPLAY);
    const back = await doc.call('prev', { seq: 2 });
    assert.equal(back.data.rolledBack, true);
    const replay = lastEvent(doc.frame);
    assert.deepEqual([replay.data.seq, replay.data.payload.text, replay.data.payload.isRollback], [3, 'Satu', true]);
    assert.equal((await doc.call('next', { seq: 3 })).ok, true);
    assert.deepEqual([lastEvent(doc.frame).data.seq, lastEvent(doc.frame).data.payload.text], [4, 'Dua']);
    const history = (await doc.call('getHistory')).data;
    assert.ok(Array.isArray(history));
    assert.notEqual(history, env.core.getState().vnDialogueHistory);
});

// =============================================
// 3. Operasi aplikasi dan command bawaan
// =============================================

test('command bawaan dan operasi aplikasi: judul novel dari pendaftaran main, persetujuan sekali per dokumen, fullscreen, chapter berikutnya', async (t) => {
    const env = createEnv();
    t.after(env.cleanup);
    const contents = play(env);
    const doc = await openDoc(env);
    assert.equal((await doc.call('setHubFlag', { key: 'rute', value: 'kanan' })).code, DIAGNOSIS.NOT_READY, 'cerita belum mulai');
    assert.equal((await doc.call('ready', { namespaces: [] })).ok, true);

    assert.deepEqual((await doc.call('setHubFlag', { key: 'rute', value: 'kanan' })).data, { success: true });
    const flag = env.services.calls.find((c) => c[0] === 'setStoryFlag');
    assert.equal(flag[1], contents, 'pengirim yang dinilai gerbang preview = dokumen terikat');
    assert.deepEqual(flag[2], { novelTitle: NOVEL, key: 'rute', value: 'kanan' });
    assert.equal((await doc.call('unlockAchievement', { id: 'akhir' })).data.newlyUnlocked, true);
    assert.deepEqual(env.services.calls.find((c) => c[0] === 'unlockAchievement')[2], { novelTitle: NOVEL, id: 'akhir' });

    assert.deepEqual((await doc.call('setFullscreen', { on: true })).data, { on: true });
    assert.equal(env.mainWindow.fullscreen, true);
    assert.deepEqual((await doc.call('getFullscreen')).data, { on: true });
    assert.equal((await doc.call('approveExtension', { scope: 'novel' })).code, DIAGNOSIS.REFUSED, 'tidak ada yang menunggu persetujuan');
    assert.deepEqual((await doc.call('playNextChapter')).data, { started: true });
    assert.equal(env.services.calls.filter((c) => c[0] === 'playNextChapter').length, 1);

    // Novel dengan izin network: script extension baru boleh dimuat sesudah pemain setuju.
    play(env, CHAPTER, 'Novel Izin');
    const d2 = await openDoc(env);
    const ctx = (await d2.call('getContext')).data;
    assert.deepEqual(ctx.extensions.map((e) => [e.name, e.approval]), [['Jaringan C2', { permissions: ['network'] }]]);
    const scriptUrl = 'vn-player://player/novel/extensions/main.js';
    assert.equal((await requestResource(env, scriptUrl)).status, 403);
    const [a1, a2] = await Promise.all([d2.call('approveExtension', { scope: 'novel' }), d2.call('approveExtension', { scope: 'novel' })]);
    assert.deepEqual([a1.data, a2.data], [{ approved: true }, { approved: true }]);
    assert.equal(env.dialog.calls.length, 1, 'ditanya sekali per dokumen');
    assert.equal(env.dialog.calls[0].parent, env.mainWindow);
    assert.equal((await requestResource(env, scriptUrl)).status, 200);

    // Dokumen baru (Coba Lagi) tidak mewarisi jawaban lama.
    assert.equal((await d2.call('retryBoot')).ok, true);
    await flush();
    const d3 = await openDoc(env);
    assert.equal((await requestResource(env, scriptUrl)).status, 403);
    env.dialog.answer = 1;
    assert.deepEqual((await d3.call('approveExtension', { scope: 'novel' })).data, { approved: false });
    assert.equal(env.dialog.calls.length, 2);
    assert.equal((await requestResource(env, scriptUrl)).status, 403);
});

// Chapter berikutnya lewat layanan canonical PRODUK (registerHandlers ipc-handlers.js),
// bukan fakeServices: pemindai keamanan asli membaca fixture di disk, dialog keamanan
// ditahan sampai test menjawab, lalu startPlayChapter -> core.proceedToPlayChapter ->
// host.openChapter berjalan apa adanya. customHtml di Bab 2 membuat pemindai meminta
// persetujuan: tombol 0 "Lanjutkan Tetap", 1 "Batalkan".
function createCanonicalEnv() {
    const env = createEnv();
    writeJson(env.root, NOVEL + '/Bab 2/script.json', [
        { type: 'dialogue', text: 'Bab dua' },
        { type: 'dialogue', text: 'Penutup', customHtml: '<b>tebal</b>' }
    ]);
    writeJson(env.root, 'Novel B/novel-meta.json', { title: 'Novel B' });
    writeJson(env.root, 'Novel B/Bab Baru/script.json', [{ type: 'dialogue', text: 'Baru' }]);
    const waiting = [];
    env.securityDialog = {
        calls: [],
        showMessageBox(parent, options) {
            env.securityDialog.calls.push({ parent, options });
            return new Promise((resolve) => waiting.push(resolve));
        },
        showErrorBox() {}
    };
    env.answerDialog = (response) => {
        assert.equal(waiting.length, 1, 'tepat satu dialog keamanan menunggu jawaban');
        waiting.shift()({ response });
    };
    // returnToNovelHub membaca novel di akar test; scaffold hub-nya diganti tiruan
    // supaya jalur batal tidak menulis apa pun ke fixture.
    env.runtime = loadIpcRuntime({
        core: env.core, jendela: env.mainWindow, rootData: env.root,
        dialog: env.securityDialog, hubScaffolder: { ensureLocalHub: () => false }
    });
    env.services.playNextChapter = env.runtime.services.playNextChapter;
    return env;
}

// Dokumen meminta chapter berikutnya; jawabannya baru datang sesudah test menjawab
// dialog. Dibungkus objek supaya `await` pemanggil tidak ikut menunggu jawaban itu.
async function requestNext(env, doc) {
    const before = env.securityDialog.calls.length;
    const reply = doc.call('playNextChapter');
    await flush();
    assert.equal(env.securityDialog.calls.length, before + 1, 'pemindai produk meminta persetujuan untuk Bab 2');
    return { reply };
}

async function readyDoc(env) {
    const doc = await openDoc(env);
    assert.equal((await doc.call('ready', { namespaces: [] })).ok, true);
    return doc;
}

test('chapter berikutnya lewat layanan canonical: jawaban dari dokumen dan sesi yang masih sama membuka Bab 2, atau kembali ke hub', async (t) => {
    const env = createCanonicalEnv();
    t.after(env.cleanup);
    play(env);
    const doc = await readyDoc(env);
    const seed = env.core.getState().currentVNState.rng.semai;
    const generation = env.host.status().generation;

    const next = await requestNext(env, doc);
    const asked = env.securityDialog.calls[0];
    assert.equal(asked.parent, env.mainWindow);
    assert.match(asked.options.title, /Peringatan Keamanan Novel/);
    assert.deepEqual(asked.options.buttons, ['Lanjutkan Tetap', 'Batalkan']);
    assert.deepEqual([env.core.getState().currentChapter, env.host.status().generation], [CHAPTER, generation],
        'belum ada yang dibuka selama dialog terbuka');
    env.answerDialog(0);
    const reply = await next.reply;
    const state = env.core.getState();
    assert.deepEqual([state.currentStoryTitle, state.currentChapter], [NOVEL, 'Bab 2']);
    assert.equal(state.currentVNState.rng.semai, seed, 'urutan undian diteruskan: opsi lanjutkanUrutan sampai ke core');
    assert.deepEqual([env.host.status().chapter, env.host.status().generation], ['Bab 2', generation + 1]);
    assert.equal(reply.code, DIAGNOSIS.OWNER_CHANGED, 'dokumen peminta sudah diganti dokumen Bab 2 saat jawabannya siap');
    const d2 = await openDoc(env);
    assert.equal((await d2.call('getContext')).data.chapter, 'Bab 2');

    // Batalkan dari dokumen yang masih sama: kembali ke hub novel ini, seperti dulu.
    play(env);
    const d3 = await readyDoc(env);
    const loaded = env.mainWindow.loadedFiles.length;
    const cancel = await requestNext(env, d3);
    env.answerDialog(1);
    assert.equal((await cancel.reply).code, DIAGNOSIS.OWNER_CHANGED, 'jendela game bernavigasi ke hub, dokumen ditutup');
    assert.equal(env.mainWindow.loadedFiles.length, loaded + 1);
    assert.ok(['novel-hub.html', 'vnManager.html'].includes(path.basename(env.mainWindow.loadedFiles.at(-1))),
        env.mainWindow.loadedFiles.at(-1));
    assert.equal(env.host.status().open, false);
    assert.equal(env.core.getState().currentChapter, CHAPTER);
});

test('chapter berikutnya: jawaban dialog yang tiba sesudah sesi berganti dibuang tanpa efek, Lanjutkan maupun Batalkan', async (t) => {
    const env = createCanonicalEnv();
    t.after(env.cleanup);
    for (const [response, label] of [[0, 'Lanjutkan'], [1, 'Batalkan']]) {
        play(env);
        const a = await readyDoc(env);
        const next = await requestNext(env, a);

        // Selagi dialog terbuka, hub membuka novel lain: sesi dan dokumen baru.
        play(env, 'Bab Baru', 'Novel B');
        const b = await readyDoc(env);
        const marker = env.core.sessionMarker();
        const status = env.host.status();
        const loaded = env.mainWindow.loadedFiles.length;

        env.answerDialog(response);
        const reply = await next.reply;
        await flush();
        const state = env.core.getState();
        assert.deepEqual([state.currentStoryTitle, state.currentChapter], ['Novel B', 'Bab Baru'], label + ': A/Bab 2 tidak dibuka');
        assert.equal(env.core.sessionMarker(), marker, label + ': sesi B tidak diganti');
        assert.deepEqual(env.host.status(), status, label + ': dokumen B tetap terdaftar dan terikat');
        assert.equal(env.mainWindow.loadedFiles.length, loaded, label + ': tidak ada hub yang dimuat');
        assert.equal(reply.code, DIAGNOSIS.OWNER_CHANGED, label);
        assert.equal((await b.call('next', { seq: 1 })).ok, true, label + ': dokumen B tetap menggerakkan sesinya');
    }
});

test('chapter berikutnya: dokumen pengganti atau player yang ditutup pada sesi yang sama membuat jawaban lama dibuang', async (t) => {
    const env = createCanonicalEnv();
    t.after(env.cleanup);
    play(env);
    const a = await readyDoc(env);
    const marker = env.core.sessionMarker();
    const next = await requestNext(env, a);

    // Main memasang dokumen baru untuk sesi yang SAMA (pintu yang dipakai Coba Lagi).
    env.host.openChapter({ storyTitle: NOVEL, chapter: CHAPTER, reason: 'retry' });
    const a2 = await openDoc(env);
    assert.equal(env.core.sessionMarker(), marker, 'sesinya masih sesi yang sama');
    const status = env.host.status();
    env.answerDialog(0);
    assert.equal((await next.reply).code, DIAGNOSIS.OWNER_CHANGED);
    await flush();
    assert.equal(env.core.getState().currentChapter, CHAPTER, 'Bab 2 tidak dibuka dari jawaban dokumen lama');
    assert.equal(env.core.sessionMarker(), marker);
    assert.deepEqual(env.host.status(), status);
    assert.equal((await a2.call('ready', { namespaces: [] })).ok, true, 'dokumen pengganti tetap pemilik sah');

    // Sesi sama, tetapi player sudah ditutup (kembali hub lewat pintu lain) saat jawaban
    // datang: tidak ada chapter yang dibuka di atas hub.
    const again = await requestNext(env, a2);
    env.host.close('uji');
    const loaded = env.mainWindow.loadedFiles.length;
    const views = env.electron.created.length;
    env.answerDialog(0);
    assert.equal((await again.reply).code, DIAGNOSIS.OWNER_CHANGED);
    await flush();
    assert.equal(env.core.getState().currentChapter, CHAPTER);
    assert.equal(env.core.sessionMarker(), marker);
    assert.deepEqual([env.host.status().open, env.electron.created.length, env.mainWindow.loadedFiles.length], [false, views, loaded]);
});

test('kanal lama vn-engine:play-next-chapter: jawaban dibuang bila dokumen pengirim sudah berganti pada sesi yang sama; dokumen yang sama tetap membuka chapter berikutnya', async (t) => {
    const env = createCanonicalEnv();
    t.after(env.cleanup);
    // Tanpa host: player dimuat ke jendela game ber-Node, jalur yang dipakai shim.
    env.core.setGlobalPlayerHost(null);
    const sender = env.mainWindow.webContents;
    const legacyNext = env.runtime.handlers['vn-engine:play-next-chapter'];

    for (const [response, label] of [[0, 'Lanjutkan'], [1, 'Batalkan']]) {
        env.core.proceedToPlayChapter(NOVEL, CHAPTER);
        const marker = env.core.sessionMarker();
        const before = env.securityDialog.calls.length;
        const stale = legacyNext({ sender });
        await flush();
        assert.equal(env.securityDialog.calls.length, before + 1, label);
        // Sesi sama, dokumen lain: jendela game sudah pindah halaman.
        env.mainWindow.loadFile(path.join(os.tmpdir(), 'hub-tiruan.html'));
        const loaded = env.mainWindow.loadedFiles.length;
        env.answerDialog(response);
        await stale;
        assert.equal(env.core.getState().currentChapter, CHAPTER, label);
        assert.equal(env.core.sessionMarker(), marker, label);
        assert.equal(env.mainWindow.loadedFiles.length, loaded, label + ': tidak ada player atau hub yang dimuat');
    }

    // Kontrol: dokumen pengirim masih tampil saat jawaban datang.
    env.core.proceedToPlayChapter(NOVEL, CHAPTER);
    const playerFile = env.mainWindow.loadedFiles.at(-1);
    const fresh = legacyNext({ sender });
    await flush();
    env.answerDialog(0);
    await fresh;
    assert.equal(env.core.getState().currentChapter, 'Bab 2');
    assert.deepEqual(env.mainWindow.loadedFiles.slice(-2), [playerFile, playerFile], 'player dimuat lagi untuk Bab 2');
    assert.equal(env.electron.created.length, 0, 'tanpa host tidak ada view terisolasi');
});

test('host: dispose melepas handler invoke dan menutup player; host baru bisa dirakit di ipcMain yang sama', async (t) => {
    const env = createEnv();
    t.after(() => removeOwnedRoot(env.owned));
    const contents = play(env);
    await openDoc(env);
    env.host.dispose();
    env.host.dispose();
    assert.equal(env.ipc.handlers.size, 0);
    assert.equal(contents.isDestroyed(), true);
    assert.equal(env.core.hasSessionSink(), false);
    assert.throws(() => env.host.openChapter({ storyTitle: NOVEL, chapter: CHAPTER }), /dibongkar/);
    const again = hostModule.createIsolatedPlayerHost({
        electron: env.electron, ipcMain: env.ipc, engineCore: env.core, saveSystem: env.save,
        getMainWindow: () => env.mainWindow, visualNovelsDirectory: env.root, appRoot: productRoot,
        services: env.services, dialog: env.dialog, extensionValidator, logger: silentLogger
    });
    assert.equal(env.ipc.handlers.size, 1);
    again.dispose();
});

test('core: sink keluaran terikat penanda sesi; sesi yang diganti melepaskannya sendiri', () => {
    const { core } = muatCoreTerisolasi({ naskah: [{ type: 'dialogue', text: 'A' }] });
    const sent = [];
    const sink = { isDestroyed: () => false, webContents: { send: (channel) => sent.push(channel) } };
    core.setState({
        currentStoryTitle: NOVEL, currentChapter: CHAPTER, currentVNIndex: 0, vnDialogueHistory: [],
        currentVNScript: [{ type: 'dialogue', text: 'A' }],
        currentVNState: { backgroundStack: [{ type: null, src: null }], bgmState: { src: null, volume: undefined }, lastSpeaker: null, variables: {} }
    });
    core.setSessionSink(sink, core.sessionMarker());
    assert.equal(core.hasSessionSink(), true);
    core.processAndSendVNUpdate();
    assert.deepEqual(sent, ['vn-engine:update-display']);
    core.setState({ currentVNState: { backgroundStack: [{ type: null, src: null }], variables: {} } });
    assert.equal(core.hasSessionSink(), false, 'muat save/preview mengganti penanda sesi');
    core.setSessionSink(sink);
    core.resetState();
    assert.equal(core.hasSessionSink(), false, 'Ulangi Chapter mengganti penanda sesi');
});

// =============================================
// 4. Protokol resource dan rencana extension
// =============================================

test('protokol resource: hanya akar engine, novel aktif, dan font; traversal, encoding, junction, MIME, dan data di luar extensions ditolak', (t) => {
    const owned = createOwnedRoot();
    t.after(() => removeOwnedRoot(owned));
    writeFixture(owned.root, SCRIPT);
    const novelRoot = fs.realpathSync(path.join(owned.root, NOVEL));
    fs.symlinkSync(path.join(owned.root, 'luar'), path.join(novelRoot, 'tautan'), 'junction');
    const roots = {
        engine: () => fs.realpathSync(path.join(productRoot, 'vn-player')),
        novel: () => novelRoot,
        fonts: () => fs.realpathSync(path.join(productRoot, 'aset', 'fonts'))
    };
    const at = (url) => resourceProtocol.resolveRequest(url, roots);
    const ok = (url) => { const r = at(url); assert.equal(r.ok, true, url + ' ' + JSON.stringify(r)); return r; };
    const refused = (url, status) => { const r = at(url); assert.equal(r.ok, false, url); assert.equal(r.status, status, url + ' ' + r.reason); };

    assert.equal(ok(PLAYER_URL).isDocument, true);
    assert.equal(ok('vn-player://player/engine/js/init.js').mime, 'text/javascript; charset=utf-8');
    assert.equal(ok('vn-player://player/novel/Bab%201/bg/langit.png').mime, 'image/png');
    assert.equal(ok('vn-player://player/novel/extensions/data.json').mime, 'application/json; charset=utf-8');
    assert.equal(ok('vn-player://player/novel/extensions/main.js').root, 'novel');

    refused('vn-player://player/engine/templates/vn_player_shim.html', 403);
    refused('vn-player://player/novel/Bab%20Shim/player.html', 403);
    refused('vn-player://player/novel/Bab%201/script.json', 403);
    refused('vn-player://player/novel/novel-meta.json', 403);
    refused('vn-player://player/novel/..%2f..%2fluar%2frahasia.png', 403);
    // `%2e%2e` sudah dinormalkan parser URL jadi `..` lalu dibuang bersama segmen
    // sebelumnya; yang tersisa `/luar/...`, bukan akar mana pun.
    refused('vn-player://player/novel/%2e%2e/luar/rahasia.png', 404);
    refused('vn-player://player/novel/Bab%201%5c..%5c..%5cluar%5crahasia.png', 403);
    refused('vn-player://player/novel/C:%2fWindows%2fwin.ini', 403);
    refused('vn-player://player/novel/x.png%00.js', 403);
    refused('vn-player://player/novel/%E0%A4%A.png', 400);
    refused('vn-player://player/novel/tautan/rahasia.png', 403);
    refused('vn-player://player/novel/Bab%201/', 403);
    refused('vn-player://player/novel/program.exe', 403);
    refused('vn-player://player/fonts/novel-font.css', 403);
    refused('vn-player://lain/engine/player.html', 404);
    refused('vn-player://player/rahasia/x.png', 404);
    refused(pathToFileURL(path.join(novelRoot, 'theme.css')).href, 404);
    refused('vn-player://player/novel/tidak-ada.png', 404);
    assert.equal(resourceProtocol.resolveRequest('vn-player://player/novel/theme.css', Object.assign({}, roots, { novel: () => null })).status, 404,
        'tanpa sesi, akar novel tidak aktif');
});

test('handler protokol milik host: jenis berkas, nosniff, no-store, CSP cuma untuk player.html, script novel dinilai rencana, akar novel ikut sesi', async (t) => {
    const env = createEnv();
    t.after(env.cleanup);
    play(env);
    await openDoc(env);

    const page = await requestResource(env, PLAYER_URL);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.equal(page.headers.get('content-security-policy'), resourceProtocol.PLAYER_CSP);
    assert.match(resourceProtocol.PLAYER_CSP, /script-src 'self'(;|$)/);
    assert.doesNotMatch(resourceProtocol.PLAYER_CSP, /unsafe-eval|script-src[^;]*unsafe-inline/);

    const image = await requestResource(env, 'vn-player://player/novel/Bab%201/bg/langit.png');
    assert.deepEqual([image.status, image.headers.get('content-type'), image.headers.get('x-content-type-options'), image.headers.get('cache-control')],
        [200, 'image/png', 'nosniff', 'no-store']);
    assert.equal(image.headers.get('content-security-policy'), null);
    assert.deepEqual(Buffer.from(await image.arrayBuffer()), PNG_BYTES);

    assert.equal((await requestResource(env, 'vn-player://player/novel/extensions/main.js')).status, 200, 'extension dalam rencana');
    assert.equal((await requestResource(env, 'vn-player://player/novel/Bab%201/extensions/aman.js')).status, 200);
    assert.equal((await requestResource(env, 'vn-player://player/novel/Bab%201/extensions/pakai-node.js')).status, 403, 'ditolak isolasi');
    writeFile(env.root, NOVEL + '/extensions/selundupan.js', 'VNRegistry.register("effect", "selundup", function () {});\n');
    assert.equal((await requestResource(env, 'vn-player://player/novel/extensions/selundupan.js')).status, 403, 'di luar rencana dokumen');
    assert.equal((await requestResource(env, 'vn-player://player/novel/Bab%201/bg/langit.png', 'POST')).status, 405);
    assert.ok(env.resources.some((r) => !r.ok && r.status === 403 && /rencana/.test(r.reason)));

    env.host.close('uji');
    assert.equal((await requestResource(env, 'vn-player://player/novel/Bab%201/bg/langit.png')).status, 404, 'tanpa sesi player');
    assert.equal((await requestResource(env, PLAYER_URL)).status, 200, 'akar engine tetap');
});

test('rencana extension: izin ipc/fs dan berkas yang memakai require atau fs ditolak dengan alasan isolasi; SDK murni lolos; izin network menunggu persetujuan', (t) => {
    const owned = createOwnedRoot();
    t.after(() => removeOwnedRoot(owned));
    const root = owned.root;
    const plan = (novel) => hostModule.buildExtensionPlan({
        novelDir: path.join(root, novel), chapterDir: path.join(root, novel, CHAPTER), validator: extensionValidator
    }).entries;

    writeJson(root, 'Murni/extensions/extension.json', { name: 'Murni', version: '1.0.0', main: 'main.js', files: ['extra.js'] });
    writeFile(root, 'Murni/extensions/main.js', SDK_EXTENSION);
    writeFile(root, 'Murni/extensions/extra.js', LEGACY_PURE);
    const murni = plan('Murni');
    assert.deepEqual(murni.map((e) => [e.name, e.failure, e.approval, e.files.map((f) => [f.file, f.url])]), [
        ['Murni', null, null, [['main.js', 'vn-player://player/novel/extensions/main.js'], ['extra.js', 'vn-player://player/novel/extensions/extra.js']]]
    ]);
    assert.ok(murni[0].files.every((f) => typeof f.real === 'string'), 'path pembanding cuma untuk main');

    for (const permission of ['ipc', 'fs']) {
        writeJson(root, 'Izin ' + permission + '/extensions/extension.json', { name: 'Butuh ' + permission, version: '1.0.0', main: 'main.js', permissions: [permission] });
        writeFile(root, 'Izin ' + permission + '/extensions/main.js', LEGACY_PURE);
        const [entry] = plan('Izin ' + permission);
        assert.equal(entry.failure.kind, 'isolation-refused', permission);
        assert.match(entry.failure.reason, new RegExp('meminta izin ' + permission));
        assert.deepEqual(entry.files, []);
    }

    writeJson(root, 'Manifest Node/extensions/extension.json', { name: 'Diam-diam', version: '1.0.0', main: 'main.js' });
    writeFile(root, 'Manifest Node/extensions/main.js', LEGACY_NODE);
    const [hidden] = plan('Manifest Node');
    assert.equal(hidden.failure.kind, 'isolation-refused');
    assert.match(hidden.failure.reason, /require\(\) atau fs/);

    writeFile(root, 'Legacy/' + CHAPTER + '/extensions/baca.js', "var isi = fs.readFileSync('x');\n");
    writeFile(root, 'Legacy/' + CHAPTER + '/extensions/aman.js', LEGACY_PURE);
    writeFile(root, 'Legacy/' + CHAPTER + '/extensions/jahat.js', "eval('1');\n");
    assert.deepEqual(plan('Legacy').map((e) => [e.name, e.failure && e.failure.kind, e.files.length]), [
        ['aman.js', null, 1], ['baca.js', 'isolation-refused', 0], ['jahat.js', 'blocked', 0]
    ]);

    writeJson(root, 'Jaringan/extensions/extension.json', { name: 'Jaringan', version: '1.0.0', main: 'main.js', permissions: ['network'] });
    writeFile(root, 'Jaringan/extensions/main.js', LEGACY_PURE);
    const [network] = plan('Jaringan');
    assert.deepEqual([network.failure, network.approval, network.files.length], [null, { permissions: ['network'] }, 1]);

    writeJson(root, 'Rusak/extensions/extension.json', { name: 'Rusak', version: '1.0.0', main: 'hilang.js' });
    const [broken] = plan('Rusak');
    assert.equal(broken.failure.kind, 'missing-file');
    assert.deepEqual(plan('Kosong'), []);
});

// =============================================
// 5. Renderer: engine-port dan loader terisolasi
// =============================================

function fakePlayerApi(context) {
    const calls = [];
    const subs = new Map();
    const answer = (data) => Promise.resolve({ ok: true, apiVersion: 1, data });
    const op = (name, data) => (...args) => { calls.push([name, ...args]); return answer(typeof data === 'function' ? data(...args) : data); };
    const subscribe = (name) => (cb) => {
        if (!subs.has(name)) subs.set(name, new Set());
        subs.get(name).add(cb);
        return () => subs.get(name).delete(cb);
    };
    return {
        calls,
        emit(name, data) { (subs.get(name) || new Set()).forEach((cb) => cb(data)); },
        api: {
            apiVersion: 1,
            getContext: op('getContext', context),
            ready: op('ready', {}), next: op('next', {}), transitionDone: op('transitionDone', {}),
            choose: op('choose', {}), submitText: op('submitText', {}), prev: op('prev', {}),
            setVariable: op('setVariable', { ok: true }), getHistory: op('getHistory', []),
            snapshotReply: op('snapshotReply', null), listSaves: op('listSaves', []),
            save: op('save', { accepted: true }), load: op('load', { loaded: true }), deleteSave: op('deleteSave', { success: true }),
            setHubFlag: op('setHubFlag', { success: true }), unlockAchievement: op('unlockAchievement', { success: true }),
            approveExtension: op('approveExtension', { approved: true }), retryBoot: op('retryBoot', { ok: true }),
            replayChapter: op('replayChapter', {}), playNextChapter: op('playNextChapter', { started: true }),
            returnToHub: op('returnToHub', {}), exitToManager: op('exitToManager', {}),
            getFullscreen: op('getFullscreen', { on: true }), setFullscreen: op('setFullscreen', { on: false }),
            onDisplay: subscribe('display'), onChapterEnd: subscribe('chapter-end'), onTransition: subscribe('transition'),
            onNotice: subscribe('notice'), onSnapshotRequest: subscribe('snapshot-request'), onVolume: subscribe('volume')
        }
    };
}

function loadEnginePort(options = {}) {
    const body = elemenTiruan('body');
    const sandbox = {
        console: silentLogger,
        URL, Promise, setTimeout, clearTimeout,
        window: {},
        document: {
            body,
            createElement: (tag) => elemenTiruan(tag),
            addEventListener() {}
        }
    };
    if (options.api) sandbox.window.vnPlayerCapability = options.api;
    if (options.require) sandbox.require = options.require;
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(path.join(playerJsDir, 'engine-port.js'), 'utf8') + ';globalThis.__port = VNEnginePort;',
        sandbox, { filename: 'engine-port.js' });
    return { port: sandbox.__port, sandbox, body };
}

const PORT_CONTEXT = {
    storyTitle: NOVEL, chapter: CHAPTER, language: 'en',
    basePath: 'vn-player://player/novel/Bab%201/', novelPath: 'vn-player://player/novel/',
    hubConfig: { success: true, config: { playerProfile: {} } },
    css: { cascadeMode: 'replace-novel', layers: [{ label: 'Novel Theme', href: null }, { label: 'Chapter Theme', href: 'vn-player://player/novel/Bab%201/theme.css' }] }
};

test('engine-port di dokumen tanpa Node: adapter kanal tertutup, argumen di luar operasi bernama tidak ikut, judul novel bukan otoritas', async () => {
    const fake = fakePlayerApi(PORT_CONTEXT);
    const { port, sandbox } = loadEnginePort({ api: fake.api });
    assert.equal(port.isolated, true);
    assert.equal(typeof sandbox.require, 'undefined');
    assert.equal(sandbox.window.__vnSuppressPreviewFallback, true);
    const ipc = port.ipcRenderer;
    assert.equal(typeof ipc.sendSync, 'undefined');
    assert.equal(Object.keys(port).sort().join(','), 'approveExtension,assetUrl,context,contextReady,ipcRenderer,isolated,novelAssetUrl');

    const shown = [];
    ipc.on('vn-engine:update-display', (event, payload) => shown.push([Object.keys(event).length, payload.text]));
    ipc.on('vn-engine:execute-transition', () => {});
    fake.emit('display', { seq: 4, payload: { text: 'Baris empat' } });
    assert.deepEqual(shown, [[0, 'Baris empat']], 'callback cuma menerima data, bukan objek event');
    ipc.send('vn-engine:choice-made', { choiceToken: 'choice-7', optionIndex: 1, text: 'palsu', jump: 'akhir' }, { sessionToken: { sessionId: 3 } });
    ipc.send('vn-engine:request-next-line', { sessionToken: { sessionId: 3 } });
    ipc.send('vn-engine:text-input-submitted', { value: 'Rin', variable: 'lain' });
    ipc.send('vn-engine:save-game', { slotId: 2, previewImage: '../../x.png', previewType: 'video', storyTitle: 'Novel Lain' });
    ipc.send('window:toggle-fullscreen', true);
    fake.emit('transition', { seq: 5, payload: { effect: 'fade', payload: {} } });
    ipc.send('vn-engine:transition-done', {});
    // Salinan JSON: objek buatan port lahir di realm vm, prototipenya bukan milik test.
    assert.deepEqual(plain(fake.calls), [
        ['choose', 4, 'choice-7', 1],
        ['next', 4],
        ['submitText', 4, 'Rin'],
        ['save', 2, { previewType: 'video' }],
        ['setFullscreen', true],
        ['transitionDone', 5]
    ]);
    assert.equal(fake.calls[3][2].previewImage, undefined, 'nama berkas berfolder tidak diteruskan');

    for (const channel of ['vn-engine:set-hub-context', 'vn-hub:get-story-flags', 'security:approve-extension', 'custom:mentah']) {
        assert.throws(() => ipc.send(channel, {}), /tidak tersedia di player global terisolasi/, channel);
        await assert.rejects(ipc.invoke(channel, {}), /tidak tersedia di player global terisolasi/, channel);
        assert.throws(() => ipc.on(channel, () => {}), /tidak tersedia di player global terisolasi/, channel);
    }

    await port.contextReady();
    const before = fake.calls.length;
    await assert.rejects(ipc.invoke('vn-hub:set-story-flag', { novelTitle: 'Novel Lain', key: 'a', value: 1 }), /bukan novel dokumen ini/);
    await assert.rejects(ipc.invoke('achievements:unlock', { novelTitle: 'Novel Lain', id: 'x' }), /bukan novel dokumen ini/);
    // Kanal kirim-saja tidak punya penerima jawaban: penolakannya dicatat, tidak dilempar.
    assert.equal(ipc.send('vn-engine:return-to-hub', { storyTitle: 'Novel Lain' }), undefined);
    assert.equal(fake.calls.length, before, 'judul asing tidak sampai ke main');
    assert.deepEqual(await ipc.invoke('vn-hub:set-story-flag', { novelTitle: NOVEL, key: 'a', value: 1 }), { success: true });
    assert.deepEqual(fake.calls[fake.calls.length - 1], ['setHubFlag', 'a', 1]);
    assert.equal(await ipc.invoke('vn-engine:get-language'), 'en');
    assert.deepEqual(await ipc.invoke('get-hub-config', NOVEL), PORT_CONTEXT.hubConfig);
    assert.deepEqual(plain(await ipc.invoke('vn-engine:resolve-effective-css', { storyTitle: 'apa pun' })),
        { cascadeMode: 'replace-novel', novelUrl: null, chapterUrl: 'vn-player://player/novel/Bab%201/theme.css' });
    assert.equal(await ipc.invoke('window:is-fullscreen'), true);
    assert.equal(port.assetUrl('bg/langit.png'), 'vn-player://player/novel/Bab%201/bg/langit.png');
    assert.equal(port.novelAssetUrl('cover.png'), 'vn-player://player/novel/cover.png');
    assert.equal(port.assetUrl('https://contoh.invalid/a.png'), 'https://contoh.invalid/a.png');
    assert.equal(port.assetUrl('data:image/png;base64,AA=='), 'data:image/png;base64,AA==');
});

test('engine-port tanpa layanan player berhenti dengan pesan, bukan mencoba require; di dokumen ber-Node ipcRenderer asli dipakai apa adanya', () => {
    const { port, body } = loadEnginePort({});
    assert.equal(port.isolated, true);
    const fatal = body.children.find((el) => el.id === 'vn-engine-port-fatal');
    assert.ok(fatal, 'pesan fatal tampil');
    assert.equal(fatal.dataset.bootState, 'failed');
    assert.throws(() => port.ipcRenderer.send('vn-engine:ready', {}), /layanan player tidak tersedia/);

    const realIpc = { send() {}, invoke() {}, on() {} };
    const asked = [];
    const nodeWorld = loadEnginePort({ require: (name) => { asked.push(name); return { ipcRenderer: realIpc }; } });
    assert.equal(nodeWorld.port.isolated, false);
    assert.equal(nodeWorld.port.ipcRenderer, realIpc);
    assert.deepEqual(asked, ['electron']);
});

test('loader terisolasi menjalankan rencana dari host: SDK murni lewat URL protokol, berkas ber-Node gagal dengan alasan tanpa fallback, Coba Lagi di dokumen baru memulihkan state extension', async (t) => {
    const env = createEnv();
    t.after(env.cleanup);
    const contents = play(env);
    const d1 = await openDoc(env);

    async function bootLoader(doc, options = {}) {
        const context = (await doc.call('getContext')).data;
        const player = buatPlayer();
        const s = player.sandbox;
        delete s.require;
        s.window.vnPlayerCapability = {
            apiVersion: 1,
            getContext: () => Promise.resolve({ ok: true, apiVersion: 1, data: context }),
            approveExtension: (scope) => doc.call('approveExtension', { scope })
        };
        s.document.head = elemenTiruan('head');
        const requested = [];
        const appendToBody = s.document.body.appendChild.bind(s.document.body);
        s.document.body.appendChild = (el) => {
            appendToBody(el);
            if (el.tagName !== 'SCRIPT') return el;
            requested.push(el.src);
            // Berkasnya diambil lewat handler protokol host, persis jalur Chromium.
            requestResource(env, el.src).then(async (res) => {
                if (res.status !== 200) { if (el.onerror) el.onerror({ type: 'error' }); return; }
                const code = await res.text();
                s.document.currentScript = el;
                try {
                    vm.runInContext(code, s, { filename: el.src });
                } catch (error) {
                    player.picuJendela('error', { message: String(error.message), filename: el.src, error });
                } finally {
                    s.document.currentScript = null;
                }
                if (el.onload) el.onload({ type: 'load' });
            });
            return el;
        };
        const port = player.muat('engine-port.js', 'VNEnginePort');
        delete s.VNRegistry;
        player.muat('engine-bus.js', 'VNBus');
        const registry = player.muat('registry.js', 'VNRegistry');
        player.muat('extension-state.js', 'VNExtensionState');
        const loader = player.muat('extension-loader.js', 'VNExtensionLoader');
        await port.contextReady();
        const result = await loader.loadAll(options);
        return { result, loader, registry, requested, sandbox: s };
    }

    const first = await bootLoader(d1);
    const firstResult = plain(first.result);
    assert.equal(firstResult.status, 'failed');
    assert.deepEqual(firstResult.failures.map((f) => [f.kind, f.name]), [['isolation-refused', 'pakai-node.js']]);
    assert.match(firstResult.failures[0].reason, /require\(\) atau fs/);
    assert.deepEqual(firstResult.loaded.map((e) => e.name).sort(), ['Skor C2', 'aman.js']);
    assert.ok(first.registry.get('command', 'skor_c2'), 'command SDK terdaftar');
    assert.deepEqual(first.requested.map((src) => src.split('?')[0]), [
        'vn-player://player/novel/extensions/main.js',
        'vn-player://player/novel/Bab%201/extensions/aman.js'
    ], 'berkas yang ditolak tidak pernah diminta');
    assert.equal(typeof first.sandbox.require, 'undefined', 'tidak ada jalan pulang ke Node');

    // Kreator membetulkan chapter-nya lalu menekan Coba Lagi: dokumen baru, rencana baru.
    fs.rmSync(path.join(env.root, NOVEL, CHAPTER, 'extensions', 'pakai-node.js'));
    assert.equal((await d1.call('retryBoot')).ok, true);
    await flush();
    assert.equal(env.host.contents(), contents);
    const d2 = await openDoc(env);
    const saved = { format: 1, namespaces: { [NAMESPACE]: { version: 1, data: { skor: 7 } } } };
    const second = await bootLoader(d2, { extensionState: saved });
    assert.equal(second.result.status, 'ready', JSON.stringify(second.result.failures));
    assert.deepEqual(plain(second.loader.captureState()), { ok: true, block: saved });
    assert.equal((await d2.call('ready', { namespaces: [NAMESPACE] })).ok, true);
    assert.equal((await d1.call('ready', { namespaces: [] })).code, DIAGNOSIS.DOCUMENT_MISMATCH);
});

// =============================================
// 6. Kebijakan jaringan player terisolasi (VN-06 D1)
// =============================================
// Yang dinilai adalah listener onBeforeRequest yang benar-benar dipasang host produk
// di session partition player (webRequest tiruan di atas, aturan Electron: satu
// listener per event). Request disusun seperti details Electron: hop redirect
// membawa id yang sama, webContentsId milik pengirim. Bahwa Chromium memang
// memanggil penyaring itu untuk subresource, fetch, redirect, dan WebSocket cuma
// dibuktikan smoke Electron.

const NETWORK_CHAPTER = 'Bab Jaringan';
const CLEAN_CHAPTER = 'Bab Bersih';
const NETWORK_URLS = ['http://127.0.0.1:9/latar.png', 'https://contoh.invalid/data.json', 'ws://127.0.0.1:9/soket', 'wss://contoh.invalid/soket'];
const ALL_REFUSED = ['tolak', 'tolak', 'tolak', 'tolak'];
const ALL_ALLOWED = ['lolos', 'lolos', 'lolos', 'lolos'];
let networkRequestId = 0;

// Naskah yang memuat URL luar: pemindai produk menawarkan "Jalankan Tanpa Internet".
function writeNetworkChapters(root) {
    writeJson(root, NOVEL + '/' + NETWORK_CHAPTER + '/script.json', [
        { type: 'dialogue', text: 'Latar dari luar', background: 'http://127.0.0.1:9/latar.png' }
    ]);
    writeJson(root, NOVEL + '/' + CLEAN_CHAPTER + '/script.json', [{ type: 'dialogue', text: 'Tanpa URL luar' }]);
}

// Satu hop request lewat penyaring yang dipasang host. `id` sama = hop redirect.
function networkRequest(env, url, options = {}) {
    const listener = env.electron.ses.webRequest.listeners.beforeRequest;
    assert.equal(typeof listener, 'function', 'penyaring jaringan terpasang di session player');
    const contents = env.host.contents();
    const details = {
        id: options.id !== undefined ? options.id : ++networkRequestId,
        url,
        method: 'GET',
        resourceType: options.resourceType || 'xhr',
        webContentsId: 'webContentsId' in options ? options.webContentsId : (contents ? contents.id : undefined)
    };
    return new Promise((resolve) => listener(details, resolve))
        .then((response) => ({ id: details.id, cancel: response.cancel === true }));
}

async function networkVerdicts(env, options) {
    const out = [];
    for (const url of NETWORK_URLS) out.push((await networkRequest(env, url, options)).cancel ? 'tolak' : 'lolos');
    return out;
}

function lastNetworkReason(env) {
    return env.network[env.network.length - 1].reason;
}

test('jaringan: jawaban dialog keamanan sampai ke session player; "Jalankan Tanpa Internet" menolak http/https/ws/wss dokumen itu, "Izinkan Akses Internet" meloloskan request yang sama; pergantian online ke offline di view yang sama tidak mewarisi izin', async (t) => {
    const env = createCanonicalEnv();
    t.after(env.cleanup);
    writeNetworkChapters(env.root);
    const playFromHub = async (chapter, response) => {
        const before = env.securityDialog.calls.length;
        const pending = env.runtime.handlers['play-chapter']({}, { storyTitle: NOVEL, chapter });
        await flush();
        if (response === undefined) {
            assert.equal(env.securityDialog.calls.length, before, chapter + ': tanpa dialog keamanan');
        } else {
            env.answerDialog(response);
        }
        await pending;
        return env.securityDialog.calls[before];
    };

    const asked = await playFromHub(NETWORK_CHAPTER, 0);
    assert.deepEqual(asked.options.buttons, ['Izinkan Akses Internet', 'Jalankan Tanpa Internet', 'Batalkan']);
    assert.deepEqual([env.host.status().chapter, env.host.status().allowInternet], [NETWORK_CHAPTER, true]);
    const contents = env.host.contents();
    await openDoc(env);
    const online = await networkRequest(env, 'http://127.0.0.1:9/lambat');
    assert.equal(online.cancel, false);
    assert.deepEqual(await networkVerdicts(env), ALL_ALLOWED, 'kontrol: dokumen yang diizinkan main');

    // Hub membuka chapter yang sama dengan "Jalankan Tanpa Internet". View dan
    // webContents-nya dipakai ulang; yang membedakan cuma catatan dokumen di main.
    await playFromHub(NETWORK_CHAPTER, 1);
    assert.equal(env.host.contents(), contents, 'view yang sama');
    assert.equal(env.host.status().allowInternet, false);
    const offline = await openDoc(env);
    assert.deepEqual(await networkVerdicts(env), ALL_REFUSED, 'request yang sama, sekarang tanpa internet');
    assert.equal(lastNetworkReason(env), 'tanpa internet');
    assert.equal((await networkRequest(env, 'http://127.0.0.1:9/redirect', { id: online.id })).cancel, true,
        'hop redirect request dokumen online yang lama ikut ditolak');
    assert.equal(lastNetworkReason(env), 'pemilik sudah berganti');

    // Resource lokal tetap: vn-player: dan data: tidak dinilai sebagai jaringan.
    assert.equal((await networkRequest(env, 'vn-player://player/novel/Bab%201/bg/langit.png', { resourceType: 'image' })).cancel, false);
    assert.equal((await requestResource(env, 'vn-player://player/novel/Bab%201/bg/langit.png')).status, 200);
    assert.equal((await networkRequest(env, 'data:image/png;base64,AA==')).cancel, false);
    assert.equal((await offline.call('ready', { namespaces: [] })).ok, true, 'cerita tetap jalan tanpa internet');
    assert.equal(seen(offline).filter((e) => e.event === 'display').length, 1);

    // Batalkan: kembali ke hub, tidak ada dokumen yang memegang izin.
    await playFromHub(NETWORK_CHAPTER, 2);
    assert.deepEqual([env.host.status().open, env.host.status().allowInternet], [false, null]);
    assert.deepEqual(await networkVerdicts(env, { webContentsId: contents.id }), ALL_REFUSED);
    assert.equal(lastNetworkReason(env), 'tanpa pemilik');

    // Chapter tanpa URL luar tidak ditanya; kebijakan produk untuknya boleh internet.
    await playFromHub(CLEAN_CHAPTER);
    assert.equal(env.host.status().allowInternet, true);
    await openDoc(env);
    assert.deepEqual(await networkVerdicts(env), ALL_ALLOWED);
});

test('jaringan: pemilik diikat saat request pertama terlihat; hop redirect dokumen lama sesudah dokumen baru terikat ditolak walau dokumen baru boleh internet; dokumen belum terikat, webContents lain, sesi diganti, dan player tertutup tanpa izin', async (t) => {
    const env = createEnv();
    t.after(env.cleanup);
    env.core.proceedToPlayChapter(NOVEL, CHAPTER, true);
    const contents = env.host.contents();
    assert.equal((await networkRequest(env, 'http://127.0.0.1:9/awal')).cancel, true);
    assert.equal(lastNetworkReason(env), 'dokumen belum terikat');
    const d1 = await openDoc(env);
    const first = await networkRequest(env, 'http://127.0.0.1:9/lambat');
    assert.equal(first.cancel, false);
    assert.equal((await networkRequest(env, 'http://127.0.0.1:9/lain', { webContentsId: contents.id + 1000 })).cancel, true,
        'webContents lain di partition yang sama');
    assert.equal((await networkRequest(env, 'http://127.0.0.1:9/tanpa-pengirim', { webContentsId: undefined })).cancel, true);
    assert.equal(lastNetworkReason(env), 'tanpa pemilik');

    // Ulangi Chapter: dokumen baru di view yang sama dengan keputusan yang sama.
    assert.equal((await d1.call('ready', { namespaces: [] })).ok, true);
    assert.equal((await d1.call('replayChapter')).code, DIAGNOSIS.OWNER_CHANGED);
    assert.equal(env.host.contents(), contents);
    assert.equal((await networkRequest(env, 'http://127.0.0.1:9/selagi-dimuat', { id: first.id })).cancel, true);
    await openDoc(env);
    assert.equal(env.host.status().allowInternet, true, 'Ulangi Chapter mempertahankan keputusan');
    assert.equal((await networkRequest(env, 'http://127.0.0.1:9/tujuan-terlambat', { id: first.id })).cancel, true,
        'hop redirect request dokumen lama tidak menumpang izin dokumen baru');
    assert.equal(lastNetworkReason(env), 'pemilik sudah berganti');
    const fresh = await networkRequest(env, 'http://127.0.0.1:9/baru');
    assert.equal(fresh.cancel, false, 'kontrol: request baru dokumen baru');
    assert.equal((await networkRequest(env, 'http://127.0.0.1:9/baru-tujuan', { id: fresh.id })).cancel, false,
        'kontrol: hop redirect request dokumen yang sama');

    // Request yang selesai dilupakan; id yang sama sesudahnya dinilai sebagai request baru.
    env.electron.ses.webRequest.listeners.completed({ id: fresh.id });
    env.electron.ses.webRequest.listeners.errorOccurred({ id: first.id });

    // Sesi core diganti di luar host: tidak ada izin sampai host membuka dokumen baru.
    env.core.resetState();
    assert.equal((await networkRequest(env, 'http://127.0.0.1:9/sesi-lama')).cancel, true);
    assert.equal(lastNetworkReason(env), 'sesi sudah diganti');

    env.host.close('uji');
    assert.equal((await networkRequest(env, 'http://127.0.0.1:9/sesudah-tutup', { webContentsId: contents.id })).cancel, true);
    assert.equal(lastNetworkReason(env), 'tanpa pemilik');
});

test('jaringan: Coba Lagi, Ulangi Chapter, dan muat save memakai keputusan main; isi save dan args renderer tidak menaikkan izin; muat dari hub memakai jawaban canonical tanpa dialog', async (t) => {
    const env = createCanonicalEnv();
    t.after(env.cleanup);
    writeNetworkChapters(env.root);
    // Jawaban "Jalankan Tanpa Internet" sampai ke core dalam bentuk ini (startPlayChapter).
    env.core.proceedToPlayChapter(NOVEL, CHAPTER, false);
    const d1 = await openDoc(env);
    assert.equal(env.host.status().allowInternet, false);

    assert.equal((await d1.call('retryBoot')).ok, true);
    await flush();
    const d2 = await openDoc(env);
    assert.equal(env.loads.length, 2);
    assert.equal(env.host.status().allowInternet, false, 'Coba Lagi');
    assert.deepEqual(await networkVerdicts(env), ALL_REFUSED);

    assert.equal((await d2.call('ready', { namespaces: [] })).ok, true);
    assert.equal((await d2.call('replayChapter')).code, DIAGNOSIS.OWNER_CHANGED);
    const d3 = await openDoc(env);
    assert.equal(env.host.status().allowInternet, false, 'Ulangi Chapter');
    assert.deepEqual(await networkVerdicts(env), ALL_REFUSED);

    assert.equal((await d3.call('ready', { namespaces: [] })).ok, true);
    assert.equal((await d3.call('save', { slot: 1 })).ok, true);
    assert.equal(await waitForFile(saveFile(env, 1)), true);
    const saved = JSON.parse(fs.readFileSync(saveFile(env, 1), 'utf8'));
    assert.equal(/allowInternet|internet/i.test(JSON.stringify(saved)), false, 'keputusan tidak ditulis ke save');
    const forged = { allowInternet: true, network: 'online', security: { allowInternet: true } };
    writeJson(env.root, NOVEL + '/saves/save_slot_2.json', Object.assign({}, saved, forged));
    writeJson(env.root, NOVEL + '/saves/save_slot_3.json', Object.assign({}, saved, forged, { chapter: NETWORK_CHAPTER }));

    assert.equal((await d3.call('load', { slot: 2, allowInternet: true })).code, DIAGNOSIS.INVALID_PAYLOAD, 'renderer tidak punya field izin');
    assert.equal((await d3.call('load', { slot: 2 })).code, DIAGNOSIS.OWNER_CHANGED);
    await openDoc(env);
    assert.deepEqual([env.host.status().chapter, env.host.status().allowInternet], [CHAPTER, false],
        'muat di player mewarisi keputusan chapter yang sama, bukan isi save');
    assert.deepEqual(await networkVerdicts(env), ALL_REFUSED);

    // Kontrol: main mengizinkan chapter itu, muat di player tetap boleh internet.
    env.core.proceedToPlayChapter(NOVEL, CHAPTER, true);
    const d5 = await openDoc(env);
    assert.equal((await d5.call('ready', { namespaces: [] })).ok, true);
    assert.equal((await d5.call('load', { slot: 1 })).code, DIAGNOSIS.OWNER_CHANGED);
    const d6 = await openDoc(env);
    assert.equal(env.host.status().allowInternet, true);
    assert.deepEqual(await networkVerdicts(env), ALL_ALLOWED);
    // Muat di player ke chapter LAIN novel yang sama: izin chapter asal tidak ikut.
    assert.equal((await d6.call('ready', { namespaces: [] })).ok, true);
    assert.equal((await d6.call('load', { slot: 3 })).code, DIAGNOSIS.OWNER_CHANGED);
    await openDoc(env);
    assert.deepEqual([env.host.status().chapter, env.host.status().allowInternet], [NETWORK_CHAPTER, false],
        'izin chapter asal tidak diwariskan ke chapter lain');
    assert.deepEqual(await networkVerdicts(env), ALL_REFUSED);

    // Muat dari hub: player sudah ditutup, tidak ada keputusan yang bisa diwarisi.
    const fromHub = (slotId) => {
        env.host.close('uji');
        const sender = { id: 1, sent: [], isDestroyed: () => false, send(channel, payload) { this.sent.push([channel, payload]); } };
        env.saveHandlers['vn-engine:load-game-from-hub']({ sender }, { storyTitle: NOVEL, slotId });
        assert.deepEqual(sender.sent, [], 'muat berhasil');
        return openDoc(env);
    };
    await fromHub(2);
    assert.equal(env.host.status().allowInternet, false, 'perakitan tanpa penilai canonical gagal tertutup');
    env.services.networkAllowedWithoutPrompt = env.runtime.services.networkAllowedWithoutPrompt;
    await fromHub(2);
    assert.deepEqual([env.host.status().chapter, env.host.status().allowInternet], [CHAPTER, true],
        'chapter yang tidak memicu tawaran internet: sama dengan jawaban canonical tanpa dialog');
    assert.deepEqual(await networkVerdicts(env), ALL_ALLOWED);
    await fromHub(3);
    assert.deepEqual([env.host.status().chapter, env.host.status().allowInternet], [NETWORK_CHAPTER, false],
        'chapter yang memicu tawaran internet: tanpa internet walau save mengaku online');
    assert.deepEqual(await networkVerdicts(env), ALL_REFUSED);
    assert.equal(env.securityDialog.calls.length, 0, 'muat tidak memunculkan dialog');
});

test('jaringan: penyaring cuma di partition player, satu listener per event; defaultSession milik mode internet aplikasi tidak dibaca dan tidak membuka VN; dispose meninggalkan penolak tanpa state, host baru memasang penyaringnya sendiri', async (t) => {
    const env = createEnv();
    t.after(() => removeOwnedRoot(env.owned));
    const web = env.electron.ses.webRequest;
    const appWeb = env.electron.defaultSession.webRequest;
    // Mode internet aplikasi "terhubung" (main.js): defaultSession meloloskan semuanya.
    appWeb.onBeforeRequest((details, callback) => callback({ cancel: false }));
    const appListener = appWeb.listeners.beforeRequest;

    env.core.proceedToPlayChapter(NOVEL, CHAPTER, false);
    await openDoc(env);
    assert.deepEqual(await networkVerdicts(env), ALL_REFUSED, 'mode internet aplikasi tidak membuka VN');
    // Mode aplikasi "putus": tidak menutup VN yang diizinkan main.
    appWeb.onBeforeRequest((details, callback) => callback({ cancel: /^https?:/.test(details.url) }));
    env.core.proceedToPlayChapter(NOVEL, CHAPTER, true);
    await openDoc(env);
    assert.deepEqual(await networkVerdicts(env), ALL_ALLOWED);

    assert.deepEqual(web.installs.map(([name]) => name), ['beforeRequest', 'completed', 'errorOccurred'],
        'dipasang sekali sebelum dokumen pertama, dokumen berikutnya tidak menambah listener');
    assert.deepEqual(env.electron.partitions, [hostModule.PARTITION]);
    assert.equal(env.electron.defaultSessionReads, 0, 'host tidak membaca defaultSession');
    assert.equal(appWeb.installs.length, 2, 'listener aplikasi cuma dipasang test');
    assert.notEqual(appWeb.listeners.beforeRequest, appListener);

    env.host.dispose();
    const refuse = web.listeners.beforeRequest;
    assert.deepEqual(web.installs.slice(3).map(([name, fn]) => [name, fn === null]),
        [['beforeRequest', false], ['completed', true], ['errorOccurred', true]]);
    const refuseVerdict = (url) => new Promise((resolve) => refuse({ id: 1, url, webContentsId: 1 }, resolve));
    assert.deepEqual(await refuseVerdict('https://contoh.invalid/'), { cancel: true });
    assert.deepEqual(await refuseVerdict('wss://contoh.invalid/'), { cancel: true });
    assert.deepEqual(await refuseVerdict('vn-player://player/engine/player.html'), { cancel: false });

    const again = hostModule.createIsolatedPlayerHost({
        electron: env.electron, ipcMain: env.ipc, engineCore: env.core, saveSystem: env.save,
        getMainWindow: () => env.mainWindow, visualNovelsDirectory: env.root, appRoot: productRoot,
        services: env.services, dialog: env.dialog, extensionValidator, logger: silentLogger
    });
    t.after(() => again.dispose());
    again.openChapter({ storyTitle: NOVEL, chapter: CHAPTER, allowInternet: true });
    assert.equal(web.installs.length, 9);
    assert.notEqual(web.listeners.beforeRequest, refuse, 'host baru menggantikan penolak, bukan menumpuk');
    assert.equal(again.status().allowInternet, true);
});

test('jaringan: keputusan tanpa dialog dari layanan canonical = jawaban pipeline saat pemain tidak ditawari pilihan internet; pindai yang tidak utuh tanpa internet', (t) => {
    const owned = createOwnedRoot();
    t.after(() => removeOwnedRoot(owned));
    const root = owned.root;
    writeFixture(root, SCRIPT);
    writeNetworkChapters(root);
    writeJson(root, 'Novel Halaman/Bab/script.json', [{ type: 'dialogue', text: 'Bersih' }]);
    writeFile(root, 'Novel Halaman/Lain/index.html', '<img src="https://contoh.invalid/a.png">\n');
    writeFile(root, NOVEL + '/Bab Rusak/script.json', '[{ "type": ');
    const { core } = muatCoreTerisolasi({ naskah: SCRIPT });
    const decide = loadIpcRuntime({ core, rootData: root }).services.networkAllowedWithoutPrompt;

    assert.equal(decide(NOVEL, CHAPTER), true);
    assert.equal(decide(NOVEL, CLEAN_CHAPTER), true);
    assert.equal(decide(NOVEL, NETWORK_CHAPTER), false, 'URL luar di naskah');
    assert.equal(decide('Novel Halaman', 'Bab'), false, 'URL luar di halaman chapter lain novel itu');
    assert.equal(decide(NOVEL, 'Tidak Ada'), false, 'naskah hilang');
    assert.equal(decide(NOVEL, 'Bab Rusak'), false, 'naskah rusak');
    assert.throws(() => decide('..', CHAPTER), 'judul di luar akar novel ditolak resolver path');
});

// =============================================
// 7. Persetujuan kode proyek legacy (VN-06 D2)
// =============================================
// Core dirakit di akar aplikasi tiruan (createEnv appLayout), jadi resolver player
// core benar-benar membaca player.html fixture. Yang dilewati pintu produk: handler
// `play-chapter` hub, layanan canonical (pemindai asli), kanal lama, handler muat
// save, operasi `load`/`playNextChapter` dokumen terisolasi, Ulangi Chapter dan
// Coba Lagi. Satu dialog tiruan dipakai ipc-handlers dan save-system, ditahan sampai
// test menjawab: tombol 0 "Jalankan Proyek Tepercaya", 1 "Batalkan".

const GLOBAL_CLEAN = 'Bab Global';
const SHIM_URL_CHAPTER = 'Bab Shim Luar';

function createTrustEnv() {
    const env = createEnv({ appLayout: true });
    writeJson(env.root, NOVEL + '/' + GLOBAL_CLEAN + '/script.json', [{ type: 'dialogue', text: 'Global bersih' }]);
    // URL luar di naskah: pemindai punya temuan untuk shim ini.
    writeFile(env.root, NOVEL + '/' + SHIM_URL_CHAPTER + '/player.html', SHIM_HTML);
    writeJson(env.root, NOVEL + '/' + SHIM_URL_CHAPTER + '/script.json', [
        { type: 'dialogue', text: 'Latar dari luar', background: 'http://127.0.0.1:9/latar.png' }
    ]);
    // player.html novel (custom) berlaku untuk chapter tanpa player.html sendiri;
    // player.html chapter (shim) menang atas milik novel.
    writeJson(env.root, 'Novel Lapis/novel-meta.json', { title: 'Novel Lapis' });
    writeFile(env.root, 'Novel Lapis/player.html', CUSTOM_HTML);
    writeJson(env.root, 'Novel Lapis/Bab Umum/script.json', SCRIPT);
    writeFile(env.root, 'Novel Lapis/Bab Khusus/player.html', SHIM_HTML);
    writeJson(env.root, 'Novel Lapis/Bab Khusus/script.json', SCRIPT);
    // Urutan canonical: Bab 1 (global) -> Bab 2 (shim) -> Bab 3 (shim).
    writeJson(env.root, 'Novel Lanjut/novel-meta.json', { title: 'Novel Lanjut' });
    writeJson(env.root, 'Novel Lanjut/Bab 1/script.json', [{ type: 'dialogue', text: 'Lanjut satu' }]);
    for (const bab of ['Bab 2', 'Bab 3']) {
        writeFile(env.root, 'Novel Lanjut/' + bab + '/player.html', SHIM_HTML);
        writeJson(env.root, 'Novel Lanjut/' + bab + '/script.json', [{ type: 'dialogue', text: bab }]);
    }

    const waiting = [];
    env.trust = {
        calls: [],
        errors: [],
        showMessageBox(parent, options) {
            env.trust.calls.push({ parent, options });
            return new Promise((resolve) => waiting.push(resolve));
        },
        showErrorBox(title, message) { env.trust.errors.push([title, message]); }
    };
    env.waitingTrust = () => waiting.length;
    // Menjawab dialog yang PALING LAMA menunggu.
    env.answer = (response) => {
        assert.ok(waiting.length > 0, 'ada dialog yang menunggu jawaban');
        waiting.shift()({ response });
    };
    env.loadDialog = env.trust;
    // returnToNovelHub membaca novel di akar test; scaffold hub diganti tiruan baca-saja.
    env.runtime = loadIpcRuntime({
        core: env.core, jendela: env.mainWindow, rootData: env.root,
        dialog: env.trust, hubScaffolder: { ensureLocalHub: () => false }
    });
    env.services.playNextChapter = env.runtime.services.playNextChapter;
    // Hub hidup di jendela game: dokumen itulah pengirim `play-chapter`.
    env.playFromHub = (chapter, novel = NOVEL, extra = {}) => env.runtime.handlers['play-chapter'](
        { sender: env.mainWindow.webContents }, Object.assign({ storyTitle: novel, chapter }, extra));
    return env;
}

function playerFileOf(env, novel, chapter) {
    return chapter ? path.join(env.root, novel, chapter, 'player.html') : path.join(env.root, novel, 'player.html');
}

function lastTrust(env) {
    return env.trust.calls[env.trust.calls.length - 1].options;
}

test('D2: resolver core memilih global/engine-shim/custom dengan precedence chapter -> novel; chapter global dari hub tetap lewat host terisolasi tanpa dialog legacy, termasuk saat pemindai punya temuan', async (t) => {
    const env = createTrustEnv();
    t.after(env.cleanup);
    const classify = (novel, chapter) => {
        const s = env.core.resolveChapterPlayerSource(novel, chapter);
        return [s.kind, s.scope, s.kind === 'global' ? null : path.relative(env.root, s.filePath)];
    };
    assert.deepEqual(classify(NOVEL, GLOBAL_CLEAN), ['global', 'global', null]);
    assert.deepEqual(classify(NOVEL, 'Bab Shim'), ['engine-shim', 'chapter', path.join(NOVEL, 'Bab Shim', 'player.html')]);
    assert.deepEqual(classify(NOVEL, 'Bab Custom'), ['custom', 'chapter', path.join(NOVEL, 'Bab Custom', 'player.html')]);
    assert.deepEqual(classify('Novel Lapis', 'Bab Umum'), ['custom', 'novel', path.join('Novel Lapis', 'player.html')]);
    assert.deepEqual(classify('Novel Lapis', 'Bab Khusus'), ['engine-shim', 'chapter', path.join('Novel Lapis', 'Bab Khusus', 'player.html')]);

    await env.playFromHub(GLOBAL_CLEAN);
    assert.equal(env.trust.calls.length, 0, 'player global bersih: tanpa dialog apa pun');
    assert.deepEqual([env.host.status().open, env.host.status().chapter], [true, GLOBAL_CLEAN]);
    assert.deepEqual(env.mainWindow.loadedFiles, [], 'player global tidak dimuat ke jendela ber-Node');
    assert.equal((await (await openDoc(env)).call('ready', { namespaces: [] })).ok, true);

    // Bab 1 punya extension ber-require(): pemindai bertanya dengan dialog lamanya, bukan
    // dialog kode proyek, dan chapter tetap dibuka di host terisolasi.
    const pending = env.playFromHub(CHAPTER);
    await flush();
    assert.equal(env.trust.calls.length, 1);
    assert.match(lastTrust(env).title, /Peringatan Keamanan Novel/);
    assert.deepEqual(lastTrust(env).buttons, ['Lanjutkan Tetap', 'Batalkan']);
    env.answer(0);
    await pending;
    assert.deepEqual([env.host.status().open, env.host.status().chapter], [true, CHAPTER]);
    assert.deepEqual(env.mainWindow.loadedFiles, []);
});

test('D2: engine-shim dan custom player dengan pemindai bersih tetap meminta persetujuan sebelum berkasnya dimuat; dialog menyebut novel/chapter dan akses Node/berkas/jaringan tanpa pilihan tanpa internet; lanjut memuat berkas itu tepat sekali', async (t) => {
    const env = createTrustEnv();
    t.after(env.cleanup);
    const cases = [
        [NOVEL, 'Bab Shim', 'engine-shim milik chapter', 'engine', playerFileOf(env, NOVEL, 'Bab Shim')],
        [NOVEL, 'Bab Custom', 'custom player milik chapter', 'legacy-custom', playerFileOf(env, NOVEL, 'Bab Custom')],
        ['Novel Lapis', 'Bab Umum', 'custom player milik novel', 'legacy-custom', playerFileOf(env, 'Novel Lapis')],
        ['Novel Lapis', 'Bab Khusus', 'engine-shim milik chapter', 'engine', playerFileOf(env, 'Novel Lapis', 'Bab Khusus')]
    ];
    for (const [novel, chapter, label, mode, file] of cases) {
        const asked = env.trust.calls.length;
        const loaded = env.mainWindow.loadedFiles.length;
        const marker = env.core.sessionMarker();
        const pending = env.playFromHub(chapter, novel);
        await flush();
        assert.equal(env.trust.calls.length, asked + 1, chapter + ': ditanya walau pemindai bersih');
        const { parent, options } = env.trust.calls[asked];
        assert.equal(parent, env.mainWindow);
        assert.equal(options.title, legacyTrust.TRUST_TITLE);
        assert.deepEqual(options.buttons, [legacyTrust.RUN_BUTTON, legacyTrust.CANCEL_BUTTON]);
        assert.deepEqual([options.defaultId, options.cancelId], [1, 1], 'default dan menutup dialog = batal');
        for (const text of ['Novel: ' + novel, 'Chapter: ' + chapter, label, 'Node.js', 'menghapus berkas',
            'koneksi jaringan di luar penyaring', 'Pilihan tanpa internet tidak berlaku', 'Pemindai keamanan tidak menemukan',
            'bukan jaminan aman']) {
            assert.ok(options.detail.includes(text), chapter + ': detail menyebut "' + text + '"');
        }
        assert.deepEqual([env.mainWindow.loadedFiles.length, env.core.sessionMarker()], [loaded, marker],
            chapter + ': selama dialog terbuka belum ada berkas dimuat dan sesi belum berganti');

        env.answer(0);
        await pending;
        assert.deepEqual(env.mainWindow.loadedFiles.slice(loaded), [file], chapter + ': berkas player itu dimuat sekali');
        const state = env.core.getState();
        assert.deepEqual([state.currentStoryTitle, state.currentChapter, state.playerAuthorityMode], [novel, chapter, mode]);
        assert.equal(env.host.status().open, false);
    }
});

test('D2: batal tidak memuat kode novel dan tidak mengganti sesi; izin palsu atau milik chapter lain ditolak di titik muat, izin sah habis sekali pakai; dialog gagal atau tidak tersedia = batal', async (t) => {
    const env = createTrustEnv();
    t.after(env.cleanup);
    play(env, GLOBAL_CLEAN);
    const marker = env.core.sessionMarker();
    let loaded = env.mainWindow.loadedFiles.length;

    const cancel = env.playFromHub('Bab Shim');
    await flush();
    env.answer(1);
    await cancel;
    const afterCancel = env.mainWindow.loadedFiles.slice(loaded);
    assert.equal(afterCancel.length, 1, 'kembali ke hub, seperti batal di dialog pemindai');
    assert.ok(['novel-hub.html', 'vnManager.html'].includes(path.basename(afterCancel[0])), afterCancel[0]);
    assert.equal(env.core.sessionMarker(), marker, 'sesi tidak diganti');
    assert.equal(env.core.getState().currentChapter, GLOBAL_CLEAN);

    // Payload hub yang mengaku tepercaya tidak dibaca siapa pun.
    const forged = env.playFromHub('Bab Shim', NOVEL, { trusted: true, approved: true, legacyTrust: { ok: true } });
    await flush();
    assert.equal(lastTrust(env).title, legacyTrust.TRUST_TITLE, 'tetap ditanya');
    env.answer(1);
    await forged;

    // Titik muat core: objek yang tidak diterbitkan modul persetujuan bukan izin.
    loaded = env.mainWindow.loadedFiles.length;
    assert.equal(env.core.proceedToPlayChapter(NOVEL, 'Bab Shim', true, { legacyTrust: {} }), false);
    assert.equal(env.core.proceedToPlayChapter(NOVEL, 'Bab Custom', true, { legacyTrust: Object.freeze({ approved: true }) }), false);
    assert.equal(env.core.proceedToPlayChapter(NOVEL, 'Bab Custom'), false, 'tanpa izin');
    assert.deepEqual([env.mainWindow.loadedFiles.length, env.core.sessionMarker()], [loaded, marker]);
    // Titik muat save-system sama.
    const resources = env.save.resolveSavedChapterResources({ currentStoryTitle: NOVEL, currentChapter: 'Bab Custom' },
        { visualNovelsRoot: env.root });
    assert.equal(env.save.loadPlayerForChapter(env.mainWindow, { currentStoryTitle: NOVEL, currentChapter: 'Bab Custom' }, {},
        { resources, legacyTrust: {} }), false);
    assert.equal(env.mainWindow.loadedFiles.length, loaded);

    // Izin sah dari modul persetujuan: cuma chapter dan berkas yang ditanyakan, sekali.
    const source = env.core.resolveChapterPlayerSource(NOVEL, 'Bab Shim');
    const answered = await legacyTrust.requestTrust({
        dialog: { showMessageBox: async () => ({ response: 0 }) }, window: null,
        storyTitle: NOVEL, chapter: 'Bab Shim', source,
        resolveSource: () => env.core.resolveChapterPlayerSource(NOVEL, 'Bab Shim')
    });
    assert.equal(answered.outcome, 'proceed');
    assert.equal(env.core.proceedToPlayChapter(NOVEL, 'Bab Custom', true, { legacyTrust: answered.grant }), false, 'chapter lain');
    assert.equal(env.core.proceedToPlayChapter('Novel Lapis', 'Bab Khusus', true, { legacyTrust: answered.grant }), false, 'novel lain');
    assert.equal(env.mainWindow.loadedFiles.length, loaded);
    assert.notEqual(env.core.proceedToPlayChapter(NOVEL, 'Bab Shim', true, { legacyTrust: answered.grant }), false);
    assert.deepEqual(env.mainWindow.loadedFiles.slice(loaded), [source.filePath]);
    assert.equal(env.core.proceedToPlayChapter(NOVEL, 'Bab Shim', true, { legacyTrust: answered.grant }), false, 'sudah terpakai');
    assert.equal(env.mainWindow.loadedFiles.length, loaded + 1);

    const ask = (dialog) => legacyTrust.requestTrust({
        dialog, window: null, storyTitle: NOVEL, chapter: 'Bab Shim', source,
        resolveSource: () => env.core.resolveChapterPlayerSource(NOVEL, 'Bab Shim')
    });
    assert.deepEqual(await ask({ showMessageBox: async () => { throw new Error('dialog rusak'); } }), { outcome: 'cancel' });
    assert.deepEqual(await ask(null), { outcome: 'cancel' });
    assert.deepEqual(await ask({ showMessageBox: async () => ({}) }), { outcome: 'cancel' }, 'jawaban tanpa tombol');
});

test('D2: jawaban basi tertahan dua arah: permintaan hub yang saling mendahului, dokumen pengirim berganti, dan sesi berganti', async (t) => {
    const env = createTrustEnv();
    t.after(env.cleanup);

    // Hub meminta Bab Shim lalu Bab Custom sebelum dialog pertama dijawab.
    let loaded = env.mainWindow.loadedFiles.length;
    const first = env.playFromHub('Bab Shim');
    await flush();
    const second = env.playFromHub('Bab Custom');
    await flush();
    assert.equal(env.waitingTrust(), 2);
    env.answer(0);
    await first;
    assert.equal(env.mainWindow.loadedFiles.length, loaded, 'Lanjut milik permintaan lama tidak memuat apa pun');
    env.answer(0);
    await second;
    assert.deepEqual(env.mainWindow.loadedFiles.slice(loaded), [playerFileOf(env, NOVEL, 'Bab Custom')]);

    // Batal yang basi tidak melempar pemain ke hub: hub meminta Bab Shim, lalu membuka
    // chapter global (tanpa dialog) sebelum jawaban datang.
    const staleCancel = env.playFromHub('Bab Shim');
    await flush();
    await env.playFromHub(GLOBAL_CLEAN);
    let status = env.host.status();
    let marker = env.core.sessionMarker();
    loaded = env.mainWindow.loadedFiles.length;
    assert.deepEqual([status.open, status.chapter], [true, GLOBAL_CLEAN]);
    env.answer(1);
    await staleCancel;
    assert.deepEqual([env.host.status(), env.core.sessionMarker(), env.mainWindow.loadedFiles.length], [status, marker, loaded]);

    // Dokumen pengirim berganti (jendela game pindah halaman), sesi sama: dua arah.
    env.host.close('uji');
    env.mainWindow.loadFile(path.join(os.tmpdir(), 'hub-tiruan.html'));
    for (const response of [0, 1]) {
        const pending = env.playFromHub('Bab Custom');
        await flush();
        env.mainWindow.loadFile(path.join(os.tmpdir(), 'hub-lain-' + response + '.html'));
        marker = env.core.sessionMarker();
        loaded = env.mainWindow.loadedFiles.length;
        env.answer(response);
        await pending;
        assert.deepEqual([env.mainWindow.loadedFiles.length, env.core.sessionMarker()], [loaded, marker], 'jawaban ' + response);
    }

    // Sesi berganti tanpa maksud navigasi baru dan tanpa dokumen pengirim berganti
    // (sesi direset di luar pipeline): tetap basi.
    const before = env.core.getState().currentChapter;
    const pending = env.playFromHub('Bab Custom');
    await flush();
    env.core.resetState();
    marker = env.core.sessionMarker();
    loaded = env.mainWindow.loadedFiles.length;
    env.answer(0);
    await pending;
    assert.deepEqual([env.core.sessionMarker(), env.mainWindow.loadedFiles.length, env.core.getState().currentChapter],
        [marker, loaded, before]);
});

test('D2: sumber player yang berubah selama dialog tidak menerima persetujuan dan ditinjau ulang; chapter global yang menjadi shim selama dialog pemindai tidak dimuat', async (t) => {
    const env = createTrustEnv();
    t.after(env.cleanup);
    const shimFile = playerFileOf(env, NOVEL, 'Bab Shim');

    // Jenis berubah: engine-shim -> custom.
    let loaded = env.mainWindow.loadedFiles.length;
    const changed = env.playFromHub('Bab Shim');
    await flush();
    assert.match(lastTrust(env).detail, /engine-shim milik chapter/);
    fs.writeFileSync(shimFile, CUSTOM_HTML);
    env.answer(0);
    await changed;
    assert.equal(env.mainWindow.loadedFiles.length, loaded);
    assert.equal(env.trust.errors.length, 1);
    assert.match(env.trust.errors[0][1], /berubah selama menunggu persetujuan/);
    const review = env.playFromHub('Bab Shim');
    await flush();
    assert.match(lastTrust(env).detail, /custom player milik chapter/, 'dialog baru untuk sumber yang sekarang');
    env.answer(0);
    await review;
    assert.deepEqual(env.mainWindow.loadedFiles.slice(loaded), [shimFile]);
    assert.equal(env.core.getState().playerAuthorityMode, 'legacy-custom');

    // Precedence berubah: chapter menambah player.html sendiri di atas milik novel.
    loaded = env.mainWindow.loadedFiles.length;
    const precedence = env.playFromHub('Bab Umum', 'Novel Lapis');
    await flush();
    assert.match(lastTrust(env).detail, /custom player milik novel/);
    writeFile(env.root, 'Novel Lapis/Bab Umum/player.html', SHIM_HTML);
    env.answer(0);
    await precedence;
    assert.equal(env.mainWindow.loadedFiles.length, loaded);
    assert.equal(env.trust.errors.length, 2);

    // Global saat pemindai bertanya, engine-shim saat dijawab: ditolak sebelum efek apa pun.
    writeJson(env.root, NOVEL + '/Bab Berubah/script.json', [
        { type: 'dialogue', text: 'Berubah', background: 'http://127.0.0.1:9/latar.png' }
    ]);
    const marker = env.core.sessionMarker();
    const views = env.electron.created.length;
    loaded = env.mainWindow.loadedFiles.length;
    const scanned = env.playFromHub('Bab Berubah');
    await flush();
    assert.deepEqual(lastTrust(env).buttons, ['Izinkan Akses Internet', 'Jalankan Tanpa Internet', 'Batalkan'],
        'dialog pemindai lama untuk chapter global');
    writeFile(env.root, NOVEL + '/Bab Berubah/player.html', SHIM_HTML);
    env.answer(0);
    await scanned;
    assert.deepEqual([env.mainWindow.loadedFiles.length, env.electron.created.length, env.core.sessionMarker()],
        [loaded, views, marker]);
    assert.notEqual(env.core.getState().currentChapter, 'Bab Berubah');
});

test('D2: shim dengan temuan pemindai memakai satu dialog gabungan, temuan pemindai terpisah dari kemampuan runtime, tanpa tombol tanpa internet', async (t) => {
    const env = createTrustEnv();
    t.after(env.cleanup);
    const pending = env.playFromHub(SHIM_URL_CHAPTER);
    await flush();
    assert.equal(env.trust.calls.length, 1, 'satu dialog, bukan pemindai lalu persetujuan');
    const options = lastTrust(env);
    assert.equal(options.title, legacyTrust.TRUST_TITLE);
    assert.deepEqual(options.buttons, [legacyTrust.RUN_BUTTON, legacyTrust.CANCEL_BUTTON]);
    const runtimeAt = options.detail.indexOf('Kemampuan kode ini saat berjalan:');
    const scanAt = options.detail.indexOf('Temuan pemindai keamanan:');
    assert.ok(runtimeAt >= 0 && scanAt > runtimeAt, options.detail);
    assert.match(options.detail.slice(scanAt), /Akses Internet Eksternal/);
    assert.equal(options.detail.includes('Pemindai keamanan tidak menemukan'), false);
    env.answer(0);
    await pending;
    assert.equal(env.mainWindow.loadedFiles.at(-1), playerFileOf(env, NOVEL, SHIM_URL_CHAPTER));
    assert.deepEqual(await env.runtime.handlers['security:get-novel-permission']({}, { storyTitle: NOVEL, chapter: SHIM_URL_CHAPTER }),
        { allowInternet: true }, 'jalur ber-Node tidak mencatat keputusan tanpa internet yang tidak bisa ditegakkan');
});

test('D2: chapter berikutnya ke engine-shim dari player terisolasi dan dari kanal lama dokumen shim meminta persetujuan; jawaban sesudah sesi berganti dibuang', async (t) => {
    const env = createTrustEnv();
    t.after(env.cleanup);
    play(env, 'Bab 1', 'Novel Lanjut');
    const doc = await readyDoc(env);
    const reply = doc.call('playNextChapter');
    await flush();
    assert.equal(lastTrust(env).title, legacyTrust.TRUST_TITLE);
    assert.match(lastTrust(env).detail, /Chapter: Bab 2/);
    assert.deepEqual([env.host.status().open, env.mainWindow.loadedFiles.length], [true, 0]);
    env.answer(0);
    assert.equal((await reply).code, DIAGNOSIS.OWNER_CHANGED);
    assert.deepEqual(env.mainWindow.loadedFiles, [playerFileOf(env, 'Novel Lanjut', 'Bab 2')]);
    assert.deepEqual([env.host.status().open, env.core.getState().currentChapter], [false, 'Bab 2']);

    const legacyNext = env.runtime.handlers['vn-engine:play-next-chapter'];
    const next = legacyNext({ sender: env.mainWindow.webContents });
    await flush();
    assert.match(lastTrust(env).detail, /Chapter: Bab 3/, 'dokumen shim baru ditanya lagi');
    env.answer(0);
    await next;
    assert.equal(env.mainWindow.loadedFiles.at(-1), playerFileOf(env, 'Novel Lanjut', 'Bab 3'));

    play(env, 'Bab 1', 'Novel Lanjut');
    const again = await readyDoc(env);
    const stale = again.call('playNextChapter');
    await flush();
    play(env, GLOBAL_CLEAN);
    const status = env.host.status();
    const loaded = env.mainWindow.loadedFiles.length;
    env.answer(0);
    await stale;
    await flush();
    assert.deepEqual([env.host.status(), env.mainWindow.loadedFiles.length, env.core.getState().currentChapter],
        [status, loaded, GLOBAL_CLEAN]);
});

test('D2: muat save ke chapter shim/custom (operasi load dokumen terisolasi, kanal lama, hub) menunggu persetujuan; batal tidak mengganti sesi atau menulis save; jawaban basi dibuang tanpa efek', async (t) => {
    const env = createTrustEnv();
    t.after(env.cleanup);
    play(env, GLOBAL_CLEAN);
    const d1 = await readyDoc(env);
    assert.equal((await d1.call('save', { slot: 1 })).ok, true);
    assert.equal(await waitForFile(saveFile(env, 1)), true);
    const base = JSON.parse(fs.readFileSync(saveFile(env, 1), 'utf8'));
    writeJson(env.root, NOVEL + '/saves/save_slot_5.json',
        Object.assign({}, base, { chapter: 'Bab Shim', trusted: true, legacyTrust: { approved: true } }));
    writeJson(env.root, NOVEL + '/saves/save_slot_6.json', Object.assign({}, base, { chapter: 'Bab Custom' }));
    const savesDir = path.join(env.root, NOVEL, 'saves');
    const saveBytes = () => fs.readdirSync(savesDir).sort()
        .map((f) => f + ':' + fs.readFileSync(path.join(savesDir, f), 'utf8')).join('\n');
    const bytes = saveBytes();

    // Batal dari dokumen terisolasi.
    const marker = env.core.sessionMarker();
    const status = env.host.status();
    const cancel = d1.call('load', { slot: 5 });
    await flush();
    assert.equal(env.trust.calls.length, 1, 'save yang mengaku tepercaya tetap ditanya');
    assert.match(lastTrust(env).detail, /Chapter: Bab Shim/);
    assert.deepEqual([env.core.sessionMarker(), env.host.status(), env.mainWindow.loadedFiles.length], [marker, status, 0],
        'selama dialog sesi dan player tetap');
    env.answer(1);
    assert.deepEqual((await cancel).data, { loaded: false });
    assert.deepEqual([env.core.sessionMarker(), env.host.status(), env.mainWindow.loadedFiles.length], [marker, status, 0]);
    assert.ok(seen(d1).some((e) => e.event === 'notice' && e.data.kind === 'load-error' && /dibatalkan/.test(e.data.data.error)));
    assert.equal(saveBytes(), bytes, 'tidak ada save yang ditulis atau dihapus');
    assert.equal((await d1.call('next', { seq: 1 })).ok, true, 'dokumen terisolasi tetap menggerakkan sesinya');

    // Dokumen peminta diganti pada sesi yang sama (pintu Coba Lagi) selama dialog: basi.
    const replaced = d1.call('load', { slot: 5 });
    await flush();
    env.host.openChapter({ storyTitle: NOVEL, chapter: GLOBAL_CLEAN, reason: 'retry' });
    const d2 = await readyDoc(env);
    const sameSession = env.core.sessionMarker();
    const replacedStatus = env.host.status();
    env.answer(0);
    assert.equal((await replaced).code, DIAGNOSIS.OWNER_CHANGED);
    assert.deepEqual([env.core.sessionMarker(), env.host.status(), env.mainWindow.loadedFiles.length],
        [sameSession, replacedStatus, 0], 'jawaban untuk dokumen lama tidak memuat shim');
    assert.equal(sameSession, marker, 'sesinya memang sesi yang sama');

    // Lanjut: sesi diganti, host ditutup, berkas shim dimuat.
    const proceed = d2.call('load', { slot: 5 });
    await flush();
    env.answer(0);
    assert.equal((await proceed).code, DIAGNOSIS.OWNER_CHANGED);
    assert.deepEqual(env.mainWindow.loadedFiles, [playerFileOf(env, NOVEL, 'Bab Shim')]);
    assert.deepEqual([env.host.status().open, env.core.getState().currentChapter], [false, 'Bab Shim']);

    // Kanal lama dari dokumen shim; jendela game pindah halaman selama dialog: basi.
    const wc = env.mainWindow.webContents;
    const shimMarker = env.core.sessionMarker();
    env.saveHandlers['vn-engine:load-game']({ sender: wc }, { slotId: 6 });
    await flush();
    env.mainWindow.loadFile(path.join(os.tmpdir(), 'hub-tiruan.html'));
    let loaded = env.mainWindow.loadedFiles.length;
    const sentBefore = wc.sent.length;
    env.answer(0);
    await flush();
    assert.deepEqual([env.mainWindow.loadedFiles.length, env.core.sessionMarker(), env.core.getState().currentChapter],
        [loaded, shimMarker, 'Bab Shim']);
    assert.equal(wc.sent.length, sentBefore, 'tanpa notice ke dokumen yang sudah pergi');

    // Hub: muat menunggu, lalu hub membuka chapter global. Muat lama dibuang.
    env.saveHandlers['vn-engine:load-game-from-hub']({ sender: wc }, { storyTitle: NOVEL, slotId: 6 });
    await flush();
    await env.playFromHub(GLOBAL_CLEAN);
    const hubStatus = env.host.status();
    const hubMarker = env.core.sessionMarker();
    loaded = env.mainWindow.loadedFiles.length;
    env.answer(0);
    await flush();
    assert.deepEqual([env.host.status(), env.core.sessionMarker(), env.mainWindow.loadedFiles.length], [hubStatus, hubMarker, loaded]);

    // Kontrol hub tanpa pesaing: custom dimuat sesudah disetujui.
    env.host.close('uji');
    env.mainWindow.loadFile(path.join(os.tmpdir(), 'hub-tiruan.html'));
    env.saveHandlers['vn-engine:load-game-from-hub']({ sender: wc }, { storyTitle: NOVEL, slotId: 6 });
    await flush();
    assert.match(lastTrust(env).detail, /Chapter: Bab Custom/);
    env.answer(0);
    await flush();
    assert.equal(env.mainWindow.loadedFiles.at(-1), playerFileOf(env, NOVEL, 'Bab Custom'));
    assert.deepEqual([env.core.getState().currentChapter, env.core.getState().playerAuthorityMode], ['Bab Custom', 'legacy-custom']);
    assert.equal(saveBytes(), bytes);
});

test('D2: Coba Lagi dan Ulangi Chapter di dokumen engine-shim memuat ulang dokumen hanya sesudah persetujuan baru; batal tidak mereset sesi; jawaban basi dibuang', async (t) => {
    const env = createTrustEnv();
    t.after(env.cleanup);
    // did-finish-load jendela game dilepas test: saat itulah core mengirim context ke shim.
    const wc = env.mainWindow.webContents;
    const finishing = [];
    wc.reloads = 0;
    wc.reload = () => { wc.reloads += 1; };
    wc.once = (name, fn) => { if (name === 'did-finish-load') finishing.push(fn); };
    const finishLoad = () => finishing.splice(0).forEach((fn) => fn());
    const contextsSent = () => wc.sent.filter((m) => m.channel === 'vn-engine:set-chapter-context').length;

    const opened = env.playFromHub('Bab Shim');
    await flush();
    env.answer(0);
    await opened;
    finishLoad();
    assert.equal(contextsSent(), 1);
    const event = { sender: wc };

    // Coba Lagi: ditanya, batal tidak memuat ulang.
    const retry = (claim) => env.runtime.handlers['vn-engine:retry-boot'](event, { context: claim });
    const claim = { storyTitle: NOVEL, chapter: 'Bab Shim' };
    const r1 = retry(claim);
    await flush();
    assert.equal(lastTrust(env).title, legacyTrust.TRUST_TITLE);
    assert.equal(wc.reloads, 0);
    env.answer(1);
    assert.equal((await r1).ok, false);
    assert.equal(wc.reloads, 0);
    const r2 = retry(claim);
    await flush();
    env.answer(0);
    assert.deepEqual(await r2, { ok: true });
    assert.equal(wc.reloads, 1);
    finishLoad();
    assert.equal(contextsSent(), 2, 'dokumen baru menerima context yang sama');

    // Ulangi Chapter dengan state extension.
    const ready = () => env.runtime.handlers['vn-engine:ready'](event, { extensionState: { namespaces: [NAMESPACE] } });
    ready();
    const marker = env.core.sessionMarker();
    env.runtime.handlers['vn-engine:replay-chapter'](event);
    await flush();
    assert.equal(lastTrust(env).title, legacyTrust.TRUST_TITLE);
    assert.deepEqual([env.core.sessionMarker(), wc.reloads], [marker, 1], 'belum direset dan belum dimuat ulang');
    env.answer(1);
    await flush();
    assert.deepEqual([env.core.sessionMarker(), wc.reloads], [marker, 1], 'batal: sesi dan dokumen tetap');
    env.runtime.handlers['vn-engine:replay-chapter'](event);
    await flush();
    env.answer(0);
    await flush();
    assert.notEqual(env.core.sessionMarker(), marker, 'disetujui: sesi direset');
    assert.equal(wc.reloads, 2);
    finishLoad();
    assert.equal(contextsSent(), 3);

    // Basi: hub membuka chapter global selagi dialog Ulangi Chapter terbuka.
    ready();
    env.runtime.handlers['vn-engine:replay-chapter'](event);
    await flush();
    await env.playFromHub(GLOBAL_CLEAN);
    const globalMarker = env.core.sessionMarker();
    env.answer(0);
    await flush();
    assert.deepEqual([env.core.sessionMarker(), wc.reloads, env.core.getState().currentChapter], [globalMarker, 2, GLOBAL_CLEAN]);
});
