'use strict';

// Jembatan Spotify untuk mode native: persiapan DRM sebelum halaman dimuat, mute
// iklan, sakelar analyser yang mengikuti kebutuhan fitur, dan laporan status iklan
// ke main. Semua dependensi (webview, IPC, UI halaman) diganti tiruan.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createNativeSpotifyBridge, SPOTIFY_URL } = require('../../renderer/musik/native-spotify-bridge');

function fakeWebview({ src = '' } = {}) {
    const listeners = new Map();
    return {
        attrs: { src },
        reloads: 0,
        muted: [],
        sent: [],
        failSend: false,
        getAttribute(name) { return this.attrs[name] || null; },
        get src() { return this.attrs.src; },
        set src(value) { this.attrs.src = value; },
        reload() { this.reloads++; },
        send(channel, payload) {
            if (this.failSend) throw new Error('webview belum siap');
            this.sent.push({ channel, payload });
        },
        setAudioMuted(muted) { this.muted.push(muted); },
        addEventListener(name, fn) {
            if (!listeners.has(name)) listeners.set(name, []);
            listeners.get(name).push(fn);
        },
        emit(name, event = {}) { (listeners.get(name) || []).forEach((fn) => fn(event)); }
    };
}

function fixture({ prepare = { ok: true }, options = { master: true, mute: true }, src = '' } = {}) {
    const webview = fakeWebview({ src });
    const state = { prepare, options };
    const invoked = [];
    const toMain = [];
    const statuses = [];
    const notices = [];
    const logs = [];
    const bridge = createNativeSpotifyBridge({
        webview,
        invoke: async (channel) => {
            invoked.push(channel);
            if (state.prepare instanceof Error) throw state.prepare;
            return state.prepare;
        },
        send: (channel, payload) => toMain.push([channel, payload]),
        ui: {
            showStatus: (text, actions = {}) => statuses.push({ text, retry: actions.retry, skip: actions.skip }),
            hideStatus: () => statuses.push({ hidden: true })
        },
        notify: (message, type) => notices.push({ message, type }),
        adOptions: () => state.options,
        log: (...args) => logs.push(args)
    });
    return { bridge, webview, state, invoked, toMain, statuses, notices, logs };
}

const sentCommands = (webview) => webview.sent.filter((m) => m.channel === 'spotify-command').map((m) => m.payload);

test('persiapan DRM berhasil: status tampil lalu hilang, dan Spotify dimuat sekali', async () => {
    const f = fixture();
    await f.bridge.start();
    assert.deepEqual(f.invoked, ['spotify:prepare']);
    assert.equal(f.statuses[0].text, 'Menyiapkan modul pemutaran Spotify...');
    assert.deepEqual(f.statuses[1], { hidden: true });
    assert.equal(f.webview.src, SPOTIFY_URL);
    assert.equal(f.webview.reloads, 0);
});

test('persiapan DRM gagal: pesan tampil dengan Coba lagi dan Buka tanpa pemutaran, dan keduanya berfungsi', async () => {
    const f = fixture({ prepare: { ok: false, message: 'Modul Widevine belum terunduh.' } });
    await f.bridge.start();
    const failed = f.statuses.at(-1);
    assert.equal(failed.text, 'Modul Widevine belum terunduh.');
    assert.equal(typeof failed.retry, 'function');
    assert.equal(typeof failed.skip, 'function');
    assert.equal(f.webview.src, '', 'tidak ada halaman yang dimuat sebelum pengguna memilih');

    f.state.prepare = { ok: true };
    await failed.retry();
    assert.equal(f.invoked.length, 2);
    assert.equal(f.webview.src, SPOTIFY_URL);

    const g = fixture({ prepare: { ok: false, message: 'gagal' } });
    await g.bridge.start();
    g.statuses.at(-1).skip();
    assert.equal(g.webview.src, SPOTIFY_URL);
});

test('persiapan DRM yang melempar tidak menjatuhkan halaman: pesan galat tampil dengan jalan keluar', async () => {
    const f = fixture({ prepare: new Error('ipc terputus') });
    await f.bridge.start();
    const failed = f.statuses.at(-1);
    assert.match(failed.text, /gagal disiapkan: ipc terputus/);
    assert.equal(typeof failed.retry, 'function');
    assert.equal(typeof failed.skip, 'function');
});

test('halaman yang sudah punya src dimuat ulang, bukan diganti', () => {
    const f = fixture({ src: SPOTIFY_URL });
    f.bridge.load();
    assert.equal(f.webview.reloads, 1);
    assert.equal(f.webview.src, SPOTIFY_URL);
});

test('did-fail-load: hanya kegagalan frame utama yang bukan pembatalan yang menampilkan status', () => {
    const f = fixture({ src: SPOTIFY_URL });
    f.webview.emit('did-fail-load', { isMainFrame: true, errorCode: -3, errorDescription: 'ERR_ABORTED' });
    f.webview.emit('did-fail-load', { isMainFrame: false, errorCode: -105, errorDescription: 'ERR_NAME_NOT_RESOLVED' });
    assert.equal(f.statuses.length, 0);

    f.webview.emit('did-fail-load', { isMainFrame: true, errorCode: -105, errorDescription: 'ERR_NAME_NOT_RESOLVED' });
    assert.match(f.statuses[0].text, /Spotify gagal dimuat \(ERR_NAME_NOT_RESOLVED\)/);
    f.statuses[0].retry();
    assert.equal(f.webview.reloads, 1);
});

test('iklan membisukan webview, dan toast hanya sekali per sesi', () => {
    const f = fixture();
    f.bridge.onPlaybackUpdate({ isAd: true, adSignal: 'explicit' });
    f.bridge.onPlaybackUpdate({ isAd: true, adSignal: 'explicit' });
    assert.deepEqual(f.webview.muted, [true]);
    assert.equal(f.bridge.isAdMuted(), true);
    assert.equal(f.notices.length, 1);
    assert.equal(f.notices[0].type, 'default');
    assert.match(f.notices[0].message, /Iklan Spotify terdeteksi/);

    f.bridge.onPlaybackUpdate({ isAd: false });
    assert.deepEqual(f.webview.muted, [true, false]);
    f.bridge.onPlaybackUpdate({ isAd: true, adSignal: 'explicit' });
    assert.deepEqual(f.webview.muted, [true, false, true]);
    assert.equal(f.notices.length, 1, 'iklan berikutnya cukup masuk log');
});

test('opsi iklan mati: tidak dibisukan; diubah di tengah iklan berlaku seketika lewat reevaluateAdMute', () => {
    const f = fixture({ options: { master: true, mute: false } });
    f.bridge.onPlaybackUpdate({ isAd: true, adSignal: 'explicit' });
    assert.deepEqual(f.webview.muted, []);

    f.state.options = { master: true, mute: true };
    f.bridge.reevaluateAdMute();
    assert.deepEqual(f.webview.muted, [true]);

    f.state.options = { master: false, mute: true };
    f.bridge.reevaluateAdMute();
    assert.deepEqual(f.webview.muted, [true, false], 'induk mati menahan anak walau anak tercentang');
});

test('status iklan dilaporkan ke main hanya saat berubah, apa pun pilihan mute-nya', () => {
    const f = fixture({ options: { master: false, mute: false } });
    f.bridge.onPlaybackUpdate({ isAd: true });
    f.bridge.onPlaybackUpdate({ isAd: true });
    f.bridge.onPlaybackUpdate({ isAd: false });
    f.bridge.onPlaybackUpdate({ isAd: false });
    f.bridge.onPlaybackUpdate({ isAd: true });
    assert.deepEqual(f.toMain, [
        ['native-ad-state', true],
        ['native-ad-state', false],
        ['native-ad-state', true]
    ]);
    assert.deepEqual(f.webview.muted, []);
});

test('isAd selain true persis dianggap bukan iklan, dan pesan kosong tidak melempar', () => {
    const f = fixture();
    f.bridge.onPlaybackUpdate({ isAd: 'true' });
    f.bridge.onPlaybackUpdate({ isAd: 1 });
    f.bridge.onPlaybackUpdate(null);
    f.bridge.onPlaybackUpdate(undefined);
    assert.deepEqual(f.webview.muted, []);
});

test('pembisuan dilepas saat halaman utama berganti, webview hancur, atau prosesnya mati; navigasi di tempat tidak', () => {
    const f = fixture();
    f.bridge.onPlaybackUpdate({ isAd: true });
    f.webview.emit('did-start-navigation', { isMainFrame: true, isInPlace: true });
    f.webview.emit('did-start-navigation', { isMainFrame: false, isInPlace: false });
    assert.equal(f.bridge.isAdMuted(), true);

    f.webview.emit('did-start-navigation', { isMainFrame: true, isInPlace: false });
    assert.equal(f.bridge.isAdMuted(), false);
    assert.deepEqual(f.toMain.at(-1), ['native-ad-state', false]);

    f.bridge.onPlaybackUpdate({ isAd: true });
    f.webview.emit('destroyed');
    assert.equal(f.bridge.isAdMuted(), false);

    f.bridge.onPlaybackUpdate({ isAd: true });
    f.webview.emit('render-process-gone');
    assert.equal(f.bridge.isAdMuted(), false);
});

test('analyser: dikirim sebagai perintah setAnalyser, tidak diulang bila tak berubah, dan dikirim ulang saat dom-ready', () => {
    const f = fixture();
    f.bridge.setAnalyserWanted(false);
    assert.deepEqual(sentCommands(f.webview), [], 'mati bawaan: tidak ada yang perlu dikirim');

    f.bridge.setAnalyserWanted(true);
    f.bridge.setAnalyserWanted(true);
    assert.deepEqual(sentCommands(f.webview), [{ command: 'setAnalyser', arg: { enabled: true } }]);

    f.webview.emit('dom-ready');
    assert.equal(sentCommands(f.webview).length, 2, 'halaman yang baru dimuat memulai dengan analyser mati');

    f.bridge.setAnalyserWanted(false);
    assert.deepEqual(sentCommands(f.webview).at(-1), { command: 'setAnalyser', arg: { enabled: false } });
    f.webview.emit('dom-ready');
    assert.equal(sentCommands(f.webview).length, 3, 'mati tidak dikirim ulang');
});

test('analyser dinyalakan sebelum webview siap: tidak melempar, lalu terkirim saat dom-ready', () => {
    const f = fixture();
    f.webview.failSend = true;
    assert.doesNotThrow(() => f.bridge.setAnalyserWanted(true));
    assert.deepEqual(sentCommands(f.webview), []);

    f.webview.failSend = false;
    f.webview.emit('dom-ready');
    assert.deepEqual(sentCommands(f.webview), [{ command: 'setAnalyser', arg: { enabled: true } }]);
});

test('analyser: hanya masalah yang bersuara, satu kali per keadaan; running tidak', () => {
    const f = fixture();
    f.bridge.setAnalyserWanted(true);

    f.bridge.onAnalyserMessage('analyser-status', { state: 'running', reason: '', info: {} });
    assert.equal(f.notices.length, 0);

    f.bridge.onAnalyserMessage('analyser-status', { state: 'silent', reason: '', info: {} });
    f.bridge.onAnalyserMessage('analyser-status', { state: 'silent', reason: '', info: {} });
    assert.equal(f.notices.length, 1);
    assert.equal(f.notices[0].type, 'warning');

    f.bridge.onAnalyserMessage('analyser-status', { state: 'failed', reason: 'tap-failed:InvalidStateError', info: {} });
    assert.equal(f.notices.length, 2);
    assert.equal(f.notices[1].type, 'error');
});

test('analyser senyap selama iklan bukan kabar buruk, dan status saat sakelar mati tidak bersuara', () => {
    const f = fixture();
    f.bridge.onAnalyserMessage('analyser-status', { state: 'silent', reason: '', info: {} });
    assert.equal(f.notices.length, 0, 'sakelar masih mati');

    f.bridge.setAnalyserWanted(true);
    f.bridge.onPlaybackUpdate({ isAd: true });
    const noticesDuringAd = f.notices.length;
    f.bridge.onAnalyserMessage('analyser-status', { state: 'silent', reason: '', info: {} });
    assert.equal(f.notices.length, noticesDuringAd);
});

test('detak diagnosis analyser hanya masuk log', () => {
    const f = fixture();
    f.bridge.setAnalyserWanted(true);
    f.bridge.onAnalyserMessage('analyser-diag', { info: { media: true, frames: 10 } });
    assert.equal(f.notices.length, 0);
    assert.ok(f.logs.some((entry) => entry[0] === '[Spotify Analyser]' && entry[1] === 'diag'));
});

test('visualizer: frame nol selama iklan dibisukan, frame asli selain itu', () => {
    const f = fixture();
    const bins = [10, 200, 30];
    assert.equal(f.bridge.frameForVisualizer(bins), bins);

    f.bridge.onPlaybackUpdate({ isAd: true });
    assert.deepEqual(f.bridge.frameForVisualizer(bins), [0, 0, 0]);

    f.bridge.onPlaybackUpdate({ isAd: false });
    assert.equal(f.bridge.frameForVisualizer(bins), bins);
});

test('iklan yang opsinya mati tidak dibisukan, jadi visualizer tetap mengikuti suaranya', () => {
    const f = fixture({ options: { master: false, mute: false } });
    f.bridge.onPlaybackUpdate({ isAd: true });
    const bins = [10, 200, 30];
    assert.equal(f.bridge.frameForVisualizer(bins), bins);
});
