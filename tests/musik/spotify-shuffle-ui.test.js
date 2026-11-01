'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM, VirtualConsole } = require('jsdom');

const appRoot = path.join(__dirname, '../..');
const options = fs.readFileSync(path.join(appRoot, 'renderer/settings/options-quit.js'), 'utf8');
const online = fs.readFileSync(path.join(appRoot, 'renderer/musik/online-webview.js'), 'utf8');

function section(source, start, end) {
    const a = source.indexOf(start);
    const b = source.indexOf(end, a);
    assert.ok(a >= 0 && b > a, `bagian ${start} tidak ditemukan`);
    return source.slice(a, b);
}

function fixture(t) {
    const dom = new JSDOM('<button id="shuffle-music">Acak</button><button id="shuffle-music-expanded">Acak</button>', {
        runScripts: 'outside-only', virtualConsole: new VirtualConsole()
    });
    t.after(() => dom.window.close());
    const ctx = dom.getInternalVMContext();
    const calls = [];
    let bridgeState = { enabled: true, phase: 'ready' };
    Object.assign(ctx, {
        controlMode: 'local', controlledMusicService: 'ytmusic', isShuffleOn: false,
        onlineShuffleEnabled: null, shuffleIndicatorKey: null, shuffleIndicatorTimer: null,
        playedHistory: [], spotifyWebview: {},
        spotifyShuffleBridge: {
            getState: () => bridgeState,
            next: () => { calls.push('spotify-next'); return Promise.resolve({ ok: true }); },
            previous: () => { calls.push('spotify-previous'); return Promise.resolve({ ok: false, code: 'no-previous' }); }
        },
        toggleSpotifyShuffle: () => calls.push('spotify-toggle'),
        sendSpotifyCommand: command => calls.push(`native:${command}`),
        showNotification: message => calls.push(`notification:${message}`),
        webview: { executeJavaScript: command => { calls.push(`yt:${command}`); return Promise.resolve(); } }
    });
    vm.runInContext(section(options, 'function updateShuffleIndicator(', "document.getElementById('shuffle-music').addEventListener"), ctx);
    vm.runInContext(section(online, 'function sendMusicCommand(', '// Pengganti syarat lama'), ctx);
    return { ctx, calls, setState: value => { bridgeState = value; } };
}

test('shuffle lokal tidak mengirim perintah online', t => {
    const f = fixture(t);
    f.ctx.toggleShuffle();
    assert.equal(f.ctx.isShuffleOn, true);
    assert.deepEqual(f.calls, []);
});

test('shuffle YouTube Music tetap mengirim perintah provider', t => {
    const f = fixture(t);
    f.ctx.controlMode = 'webview';
    f.ctx.controlledMusicService = 'ytmusic';
    f.ctx.toggleShuffle();
    assert.deepEqual(f.calls, ['yt:window.playerAPI.shuffle()']);
});

test('shuffle Spotify mengaktifkan mode aplikasi, bukan native', t => {
    const f = fixture(t);
    f.ctx.controlMode = 'webview';
    f.ctx.controlledMusicService = 'spotify';
    f.ctx.toggleShuffle();
    assert.deepEqual(f.calls, ['spotify-toggle']);
    f.ctx.updateShuffleIndicator();
    assert.equal(f.ctx.document.getElementById('shuffle-music').getAttribute('aria-label'), 'Acak Spotify di aplikasi: ON');
});

test('next dan prev Spotify aktif memakai controller tanpa fallback native', async t => {
    const f = fixture(t);
    f.ctx.controlMode = 'webview';
    f.ctx.controlledMusicService = 'spotify';
    await f.ctx.sendMusicCommand('next');
    await f.ctx.sendMusicCommand('prev');
    assert.deepEqual(f.calls, ['spotify-next', 'spotify-previous']);
});

test('perintah ketika Spotify sibuk memberikan pesan tanpa mengirim ke native', async t => {
    const f = fixture(t);
    f.ctx.controlMode = 'webview';
    f.ctx.controlledMusicService = 'spotify';
    f.setState({ enabled: true, phase: 'confirming' });
    const result = await f.ctx.sendMusicCommand('next');
    assert.equal(result.code, 'busy');
    assert.equal(f.calls.length, 1);
    assert.match(f.calls[0], /Tunggu perintah Spotify/);
});

test('kontrol Spotify lain dan next saat mode aplikasi mati tetap memakai provider', async t => {
    const f = fixture(t);
    f.ctx.controlMode = 'webview';
    f.ctx.controlledMusicService = 'spotify';
    f.setState({ enabled: false, phase: 'stopped' });
    await f.ctx.sendMusicCommand('next');
    await f.ctx.sendMusicCommand('playPause');
    assert.deepEqual(f.calls, ['native:next', 'native:playPause']);
});
