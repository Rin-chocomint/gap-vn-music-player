'use strict';

// Perintah dan pembacaan tema GUI v1 harus lewat jalur yang sama dengan
// kontrol Default. Tiap test di sini mereproduksi satu temuan MPE-00 (1.6, 1.9,
// 1.10, ping offline) pada kode produk, bukan salinannya.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM, VirtualConsole } = require('jsdom');

const root = path.join(__dirname, '../..');
const themeState = fs.readFileSync(path.join(root, 'renderer/screens/themes/theme-state.js'), 'utf8');
const settings = fs.readFileSync(path.join(root, 'renderer/settings/settings.js'), 'utf8');

// Objek dari realm VM punya prototipe sendiri, jadi deepStrictEqual menolaknya
// walau isinya sama. Disalin dulu ke realm test.
const plain = value => JSON.parse(JSON.stringify(value));

function section(source, start, end) {
    const a = source.indexOf(start);
    const b = source.indexOf(end, a);
    assert.ok(a >= 0 && b > a, `bagian ${start} tidak ditemukan`);
    return source.slice(a, b);
}

const SHELL_HTML = `
    <audio id="background-audio"></audio>
    <input type="range" id="volume-slider" min="0" max="1" step="0.01" value="0.8">
    <input type="range" id="wallpaper-darkness" min="0" max="100" value="30">
    <input type="range" id="wallpaper-blur" min="0" max="20" value="0">
    <input type="range" id="wallpaper-grayscale" min="0" max="100" value="0">
    <input type="range" id="wallpaper-zoom" min="1" max="2" step="0.1" value="1">
    <div id="wallpaper-options-pane">
        <input type="range" class="wallpaper-darkness" min="0" max="100" value="30">
        <input type="range" class="wallpaper-blur" min="0" max="20" value="0">
        <input type="range" class="wallpaper-grayscale" min="0" max="100" value="0">
        <input type="range" class="wallpaper-zoom" min="1" max="2" step="0.1" value="1">
    </div>
    <div id="connection-status"><div id="ping-indicator"><span class="ping-dot"></span><span class="ping-value"></span></div></div>
    <input type="checkbox" id="idle-return-checkbox">
    <input type="checkbox" id="enable-ad-skipper-checkbox">
    <div id="ad-skipper-sub-options"></div>
    <input type="checkbox" id="auto-mute-ads-checkbox">
    <input type="checkbox" id="auto-skip-ads-checkbox">
    <webview id="external-webview"></webview>
`;

function fixture(t) {
    const dom = new JSDOM(SHELL_HTML, { url: 'http://localhost/', runScripts: 'outside-only', virtualConsole: new VirtualConsole() });
    t.after(() => dom.window.close());
    const ctx = dom.getInternalVMContext();
    const doc = dom.window.document;
    const sent = [];
    const musicCommands = [];
    const warnings = [];
    const audio = doc.getElementById('background-audio');
    Object.defineProperty(audio, 'currentTime', { value: 5, writable: true });
    Object.defineProperty(audio, 'duration', { value: 200, writable: true });
    Object.assign(ctx, {
        ipcRenderer: {
            send(channel, payload) { sent.push(plain([channel, payload])); },
            invoke: async () => ({}),
            on() {}
        },
        sendMusicCommand(command, arg) { musicCommands.push(plain([command, arg])); return Promise.resolve(); },
        controlMode: 'local',
        activePlaylistSource: 'local',
        webviewDuration: 0,
        applyWallpaperStyles() {},
        setTimeout() { return 0; },
        clearTimeout() {}
    });
    ctx.console = { log() {}, warn(...args) { warnings.push(args.join(' ')); }, error() {} };
    vm.runInContext(`${themeState}\nglobalThis.guiThemeState = guiThemeState;`, ctx);
    return { ctx, doc, dom, sent, musicCommands, warnings, audio };
}

// ---- 1.9 seek mengikuti sumber yang berbunyi ----

test('seek tema menggeser lagu lokal yang berbunyi walau tampilan daftar online', t => {
    const f = fixture(t);
    f.ctx.activePlaylistSource = 'online';
    f.ctx.controlMode = 'local';
    f.ctx.guiThemeState.runCommand('musicPlayer', 'seek', [42]);
    assert.equal(f.audio.currentTime, 42);
    assert.deepEqual(f.musicCommands, []);
});

test('seek tema diteruskan ke webview saat musik online berbunyi, elemen audio lokal diam', t => {
    const f = fixture(t);
    f.ctx.activePlaylistSource = 'local';
    f.ctx.controlMode = 'webview';
    f.ctx.webviewDuration = 180;
    f.ctx.guiThemeState.runCommand('musicPlayer', 'seek', [42]);
    assert.deepEqual(f.musicCommands, [['seek', 42]]);
    assert.equal(f.audio.currentTime, 5);
});

test('seek online dijepit ke durasi dan ditolak bila durasi belum diketahui', t => {
    const f = fixture(t);
    f.ctx.controlMode = 'webview';
    f.ctx.webviewDuration = 180;
    f.ctx.guiThemeState.runCommand('musicPlayer', 'seek', [999]);
    f.ctx.guiThemeState.runCommand('musicPlayer', 'seek', [-3]);
    assert.deepEqual(f.musicCommands, [['seek', 180], ['seek', 0]]);

    f.ctx.webviewDuration = 0;
    f.ctx.guiThemeState.runCommand('musicPlayer', 'seek', [10]);
    assert.equal(f.musicCommands.length, 2);
    assert.ok(f.warnings.some(w => w.includes('seek')), 'penolakan harus terlihat di konsol');
});

test('source snapshot mengikuti sumber yang berbunyi, bukan tampilan daftar', t => {
    const f = fixture(t);
    f.ctx.buildPlayerState = () => ({ playlistMode: f.ctx.activePlaylistSource, playlist: [] });
    f.ctx.controlMode = 'webview';
    f.ctx.activePlaylistSource = 'local';
    assert.equal(f.ctx.guiThemeState.snapshot().musicPlayer.source, 'online');
    f.ctx.controlMode = 'local';
    f.ctx.activePlaylistSource = 'online';
    assert.equal(f.ctx.guiThemeState.snapshot().musicPlayer.source, 'local');
});

// ---- 1.6 volume dan filter tersimpan lewat jalur Default ----

test('setVolume tema lewat set-global-volume, sama dengan slider Default', t => {
    const f = fixture(t);
    let directCalls = 0;
    f.ctx.applyGlobalVolume = () => { directCalls++; };
    f.ctx.guiThemeState.runCommand('musicPlayer', 'setVolume', [0.33]);
    f.ctx.guiThemeState.runCommand('musicPlayer', 'setVolume', [7]);
    f.ctx.guiThemeState.runCommand('musicPlayer', 'setVolume', ['bukan angka']);
    assert.deepEqual(f.sent, [['set-global-volume', 0.33], ['set-global-volume', 1]]);
    // Penerapan ke elemen audio datang dari siaran global-volume-changed,
    // jadi tema tidak boleh menerapkannya sendiri lebih dulu.
    assert.equal(directCalls, 0);
});

test('setFilter tema disimpan dengan kunci setelan Default dan menyelaraskan slider', t => {
    const f = fixture(t);
    f.ctx.guiThemeState.runCommand('wallpaper', 'setFilter', [{ blur: 6, darkness: 45, zoom: 'x' }]);
    assert.deepEqual(f.sent, [['save-settings', { darkness: 45, wallpaperBlur: 6 }]]);
    const storage = f.dom.window.sessionStorage;
    assert.equal(storage.getItem('savedDarkness'), '45');
    assert.equal(storage.getItem('savedBlur'), '6');
    assert.equal(storage.getItem('savedZoom'), null);
    assert.equal(f.doc.getElementById('wallpaper-darkness').value, '45');
    assert.equal(f.doc.querySelector('#wallpaper-options-pane .wallpaper-blur').value, '6');
});

test('setFilter dijepit ke rentang yang dinormalisasi main, dan objek kosong tidak menyimpan apa pun', t => {
    const f = fixture(t);
    f.ctx.guiThemeState.runCommand('wallpaper', 'setFilter', [{ darkness: 150, zoom: 9 }]);
    f.ctx.guiThemeState.runCommand('wallpaper', 'setFilter', [{}]);
    f.ctx.guiThemeState.runCommand('wallpaper', 'setFilter', [null]);
    assert.deepEqual(f.sent, [['save-settings', { darkness: 100, wallpaperZoom: 5 }]]);
    assert.equal(f.dom.window.sessionStorage.getItem('savedDarkness'), '100');
});

// ---- ping: offline bukan "terhubung" ----

test('ping offline tidak dilaporkan connected', t => {
    const f = fixture(t);
    const dot = f.doc.querySelector('#ping-indicator .ping-dot');
    const value = f.doc.querySelector('#ping-indicator .ping-value');

    dot.className = 'ping-dot poor';
    value.textContent = 'Offline';
    assert.deepEqual(plain(f.ctx.guiThemeState.snapshot().ping), { connected: false, latencyMs: null, quality: '' });

    dot.className = 'ping-dot';
    value.textContent = '';
    assert.deepEqual(plain(f.ctx.guiThemeState.snapshot().ping), { connected: false, latencyMs: null, quality: '' });

    dot.className = 'ping-dot poor';
    value.textContent = '512ms';
    assert.deepEqual(plain(f.ctx.guiThemeState.snapshot().ping), { connected: true, latencyMs: 512, quality: 'poor' });

    dot.className = 'ping-dot good';
    value.textContent = '42ms';
    assert.deepEqual(plain(f.ctx.guiThemeState.snapshot().ping), { connected: true, latencyMs: 42, quality: 'good' });
});

// ---- 1.10 dan pemulihan filter di boot (settings.js) ----

function bootFixture(t) {
    const dom = new JSDOM(SHELL_HTML, { url: 'http://localhost/', runScripts: 'outside-only', virtualConsole: new VirtualConsole() });
    t.after(() => dom.window.close());
    const ctx = dom.getInternalVMContext();
    const doc = dom.window.document;
    const webviewSends = [];
    let idleResets = 0;
    const webview = doc.getElementById('external-webview');
    // Pesan error ini persis yang tercatat di log boot Electron.
    webview.getWebContentsId = () => {
        throw new Error('The WebView must be attached to the DOM and the dom-ready event emitted before this method can be called.');
    };
    webview.send = (channel, payload) => webviewSends.push(plain([channel, payload]));
    Object.assign(ctx, {
        ipcRenderer: { send() {}, invoke: async () => ({}), on() {} },
        enableAdSkipperCheckbox: doc.getElementById('enable-ad-skipper-checkbox'),
        applyGlobalVolume() {},
        resetIdleTimer() { idleResets++; },
        applyWallpaperStyles() {},
        darknessSliderHidden: doc.getElementById('wallpaper-darkness'),
        optionsPaneDarknessSlider: doc.querySelector('#wallpaper-options-pane .wallpaper-darkness'),
        blurSliderHidden: doc.getElementById('wallpaper-blur'),
        optionsPaneBlurSlider: doc.querySelector('#wallpaper-options-pane .wallpaper-blur'),
        grayscaleSliderHidden: doc.getElementById('wallpaper-grayscale'),
        optionsPaneGrayscaleSlider: doc.querySelector('#wallpaper-options-pane .wallpaper-grayscale'),
        zoomSliderHidden: doc.getElementById('wallpaper-zoom'),
        optionsPaneZoomSlider: doc.querySelector('#wallpaper-options-pane .wallpaper-zoom')
    });
    ctx.console = { log() {}, warn() {}, error() {} };
    const helperStart = settings.indexOf('function isWebviewAttached(');
    if (helperStart >= 0) {
        vm.runInContext(section(settings, 'function isWebviewAttached(', '//------------------- ( inisialisasi & load saat DOM ready )'), ctx);
    }
    return { ctx, doc, dom, webview, webviewSends, idleResets: () => idleResets };
}

test('boot dengan webview YouTube Music yang belum dimuat tidak melempar dan sisa handler tetap jalan', t => {
    const f = bootFixture(t);
    const tail = section(settings,
        '    if (enableAdSkipperCheckbox && settings.adSkipperEnabled !== undefined) {',
        '//------------------- end load settings dari electron main process');
    // Bagian ini ekor callback `.then((settings) => {`, jadi `});` penutupnya dibuang.
    const body = tail.replace(/\}\);\s*$/, '');
    vm.runInContext(`globalThis.bootTail = function (settings) {\n${body}\n};`, f.ctx);
    const saved = { adSkipperEnabled: true, autoMuteAds: true, autoSkipAds: false, idleReturn: true, globalVolume: 0.5 };
    assert.doesNotThrow(() => f.ctx.bootTail(saved));
    assert.equal(f.doc.getElementById('idle-return-checkbox').checked, true);
    assert.equal(f.idleResets(), 1);
    // Paket AdSkipper untuk webview yang belum siap dikirim ulang oleh dom-ready
    // (online-webview.js), jadi di sini memang tidak dikirim.
    assert.deepEqual(f.webviewSends, []);
});

test('boot mengirim paket AdSkipper bila webview sudah terpasang', t => {
    const f = bootFixture(t);
    f.webview.getWebContentsId = () => 7;
    const tail = section(settings,
        '    if (enableAdSkipperCheckbox && settings.adSkipperEnabled !== undefined) {',
        '//------------------- end load settings dari electron main process');
    vm.runInContext(`globalThis.bootTail = function (settings) {\n${tail.replace(/\}\);\s*$/, '')}\n};`, f.ctx);
    f.ctx.bootTail({ adSkipperEnabled: true, autoMuteAds: false, autoSkipAds: true, idleReturn: false });
    assert.deepEqual(f.webviewSends, [['setting-update', { adSkipperEnabled: true, autoMuteAds: false, autoSkipAds: true }]]);
});

test('filter tersimpan diterapkan lagi saat boot, bukan hanya mengisi slider', t => {
    const f = bootFixture(t);
    const block = section(settings, '    if (settings.darkness !== undefined) {', '    if (settings.autoChangeWallpaper !== undefined) {');
    vm.runInContext(`globalThis.restoreFilter = function (settings) {\n${block}\n};`, f.ctx);
    f.ctx.restoreFilter({ darkness: 45, wallpaperBlur: 6, wallpaperGrayscale: 20, wallpaperZoom: 1.3 });
    const storage = f.dom.window.sessionStorage;
    assert.equal(storage.getItem('savedDarkness'), '45');
    assert.equal(storage.getItem('savedBlur'), '6');
    assert.equal(storage.getItem('savedGrayscale'), '20');
    assert.equal(storage.getItem('savedZoom'), '1.3');
    assert.equal(f.doc.getElementById('wallpaper-blur').value, '6');
});
