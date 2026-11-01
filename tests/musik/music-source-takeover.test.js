'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM, VirtualConsole } = require('jsdom');

const root = path.join(__dirname, '../..');
const online = fs.readFileSync(path.join(root, 'renderer/musik/online-webview.js'), 'utf8');
const options = fs.readFileSync(path.join(root, 'renderer/settings/options-quit.js'), 'utf8');
const overlay = fs.readFileSync(path.join(root, 'renderer/musik/overlay-player.js'), 'utf8');

function section(source, start, end) {
    const a = source.indexOf(start);
    const b = source.indexOf(end, a);
    assert.ok(a >= 0 && b > a, `bagian ${start} tidak ditemukan`);
    return source.slice(a, b);
}

function fixture(t, initialService = 'ytmusic') {
    const dom = new JSDOM('<button id="play-pause"></button><button id="play-pause-expanded"></button><span id="music-title"></span><span id="now-playing-song"></span><img id="music-disk"><span id="current-time"></span><span id="duration"></span><div id="progress-bar"></div><span id="current-time-expanded"></span><span id="duration-expanded"></span><div id="progress-bar-expanded"></div><ul id="playlist"></ul>', {
        runScripts: 'outside-only', virtualConsole: new VirtualConsole()
    });
    t.after(() => dom.window.close());
    const ctx = dom.getInternalVMContext();
    const calls = [];
    const events = {};
    const ipcEvents = {};
    const timers = new Map();
    let nextTimer = 0;
    const audioElement = {
        paused: false,
        pause() { this.paused = true; calls.push('local:pause'); },
        play() { this.paused = false; calls.push('local:play'); }
    };
    const spotifyWebview = {
        addEventListener(name, callback) { events[name] = callback; },
        send(channel, payload) { calls.push(`spotify:${payload.command}`); },
        focus() {}, getAttribute(name) { return name === 'src' ? 'https://open.spotify.com/' : null; }
    };
    const webview = { executeJavaScript(command) { calls.push(`yt:${command}`); return Promise.resolve(); } };
    const element = id => dom.window.document.getElementById(id);
    Object.assign(ctx, {
        controlledMusicService: initialService, controlMode: 'local', webviewIsPlaying: false,
        webviewActive: false, spotifyWidevineReady: true, activeWebviewService: 'spotify',
        audioElement, spotifyWebview, webview, overlay: { classList: { remove() {} } },
        calls, songs: [{ title: 'Lokal', artist: 'Artis' }], currentSongIndex: 0,
        playPauseBtnCollapsed: element('play-pause'), playPauseBtnExpanded: element('play-pause-expanded'),
        musicDisk: element('music-disk'), progressBarExpanded: element('progress-bar-expanded'),
        currentTimeExpanded: element('current-time-expanded'), durationExpanded: element('duration-expanded'),
        webviewProgressPercent: 0, webviewCurrentTime: 0, webviewDuration: 0,
        webviewArtist: '', latestWebviewTitle: '', lastWebviewState: null, trackDuration: 0,
        spotifyShuffleBridge: { getState: () => ({ phase: 'stopped' }), receive() {}, trackChanged() {}, observeProgress() {} },
        playlistElement: element('playlist'),
        ipcRenderer: { send() {}, on(name, callback) { ipcEvents[name] = callback; }, invoke: async () => ({ ok: true }) },
        stopSpotifyShuffle() {}, updateShuffleIndicator() {}, updatePlaylistHighlight() {},
        broadcastFullPlayerState() {}, broadcastPlayerState() {}, showNotification(message) { calls.push(`notification:${message}`); },
        setTimeout(fn) { const id = ++nextTimer; timers.set(id, fn); return id; },
        clearTimeout(id) { timers.delete(id); }, loadSong() {},
        showWebviewService() {}, showLoader() {}, hideLoader() {}, truncateMusicTitle: value => value
    });
    ctx.window.internetConnectionAllowed = true;
    vm.runInContext(section(online, 'const awaitingLocalPause =', 'const { createSpotifyShuffleBridge }'), ctx);
    vm.runInContext(section(online, "const ONLINE_STATE_CHANNELS =", '// Pengganti syarat lama'), ctx);
    vm.runInContext(section(online, 'function isOnlinePlaybackActive()', 'const WEBVIEW_TITLES'), ctx);
    vm.runInContext(section(online, 'async function handleOnlineWebviewMessage(', "webview.addEventListener('ipc-message'"), ctx);
    vm.runInContext(section(online, 'async function openSpotifyWebview(', '//------------------- ( end Spotify:'), ctx);
    vm.runInContext(section(options, 'function updateMusicUI()', 'function generateShufflePlaylist()'), ctx);
    vm.runInContext(section(options, 'function renderPlaylist()', 'function renderOnlinePlaylist()'), ctx);
    vm.runInContext(section(options, "document.getElementById('play-pause').addEventListener", "document.getElementById('prev-music').addEventListener"), ctx);
    vm.runInContext(section(overlay, "ipcRenderer.on('forwarded-player-control-action'", '// ================================ ( End Overlay Musik Player )'), ctx);
    return { ctx, calls, events, ipcEvents, timers, audioElement, element };
}

function playingUpdate(playing = true) {
    return { channel: 'playback-update', args: [{ isPlaying: playing, currentTime: 14, duration: 120,
        progressPercent: 12, timeText: '0:14 / 2:00', title: 'Spotify', thumbnail: 'cover', artist: 'Artis' }] };
}

test('buka Spotify tidak menjeda lokal sampai media benar-benar mulai, lalu kontrol mengikuti Spotify', async t => {
    const f = fixture(t);
    await f.ctx.openSpotifyWebview('https://open.spotify.com/');
    assert.equal(f.ctx.controlMode, 'local');
    assert.equal(f.audioElement.paused, false);
    f.events['media-started-playing']();
    assert.equal(f.audioElement.paused, true);
    assert.equal(f.ctx.controlMode, 'webview');
    assert.deepEqual(f.calls, ['local:pause', 'spotify:resendState']);
    await f.ctx.handleOnlineWebviewMessage({ channel: 'track-changed', args: [{ title: 'Spotify', artist: 'Artis', thumbnail: 'cover', duration: 120 }] }, 'spotify');
    await f.ctx.handleOnlineWebviewMessage(playingUpdate(), 'spotify');
    assert.equal(f.element('music-title').textContent, 'Now Playing: Spotify');
    assert.equal(f.element('play-pause').textContent, '▐▐');
    f.element('play-pause').click();
    assert.deepEqual(f.calls, ['local:pause', 'spotify:resendState', 'spotify:playPause']);
});

test('IPC Spotify playing mengambil alih bahkan bila event media tidak diterima', async t => {
    const f = fixture(t, 'spotify');
    await f.ctx.handleOnlineWebviewMessage(playingUpdate(), 'spotify');
    assert.equal(f.ctx.controlMode, 'webview');
    assert.equal(f.audioElement.paused, true);
    assert.equal(f.ctx.webviewIsPlaying, true);
    assert.equal(f.element('play-pause').textContent, '▐▐');
    assert.deepEqual(f.calls, ['local:pause', 'spotify:resendState']);
});

test('status Spotify paused dan metadata tidak menimpa musik lokal', async t => {
    const f = fixture(t, 'spotify');
    f.element('music-title').textContent = 'Lokal';
    await f.ctx.handleOnlineWebviewMessage({ channel: 'track-changed', args: [{ title: 'Spotify' }] }, 'spotify');
    await f.ctx.handleOnlineWebviewMessage(playingUpdate(false), 'spotify');
    await f.ctx.handleOnlineWebviewMessage({ channel: 'play-state', args: [{ playing: false }] }, 'spotify');
    assert.equal(f.ctx.controlMode, 'local');
    assert.equal(f.audioElement.paused, false);
    assert.equal(f.element('music-title').textContent, 'Lokal');
    assert.deepEqual(f.calls, []);
});

test('YouTube Music yang mulai dari lokal mengambil alih tanpa toggle layanan lama', async t => {
    const f = fixture(t, 'spotify');
    f.ctx.webviewIsPlaying = true;
    await f.ctx.handleOnlineWebviewMessage(playingUpdate(), 'ytmusic');
    assert.equal(f.ctx.controlMode, 'webview');
    assert.equal(f.ctx.controlledMusicService, 'ytmusic');
    assert.deepEqual(f.calls, ['local:pause', 'yt:window.playerAPI.requestMetadata()']);
});

test('penggantian antar sumber online menjeda sumber lama satu kali', async t => {
    const f = fixture(t, 'ytmusic');
    f.audioElement.paused = true;
    f.ctx.controlMode = 'webview';
    f.ctx.webviewIsPlaying = true;
    await f.ctx.handleOnlineWebviewMessage(playingUpdate(), 'spotify');
    assert.equal(f.ctx.controlledMusicService, 'spotify');
    assert.deepEqual(f.calls, ['yt:window.playerAPI.playPause()', 'spotify:resendState']);
});

test('memilih lokal menahan pesan dan event Spotify lama sampai jeda dikonfirmasi', async t => {
    const f = fixture(t, 'spotify');
    f.ctx.controlMode = 'webview';
    f.ctx.webviewIsPlaying = true;
    f.audioElement.paused = true;
    f.ctx.renderPlaylist();
    f.element('playlist').firstChild.click();
    assert.equal(f.ctx.controlMode, 'local');
    assert.equal(f.audioElement.paused, false);
    assert.deepEqual(f.calls, ['spotify:playPause', 'local:play']);
    await f.ctx.handleOnlineWebviewMessage(playingUpdate(), 'spotify');
    f.events['media-started-playing']();
    assert.equal(f.ctx.controlMode, 'local');
    assert.equal(f.audioElement.paused, false);
    await f.ctx.handleOnlineWebviewMessage(playingUpdate(false), 'spotify');
    f.events['media-started-playing']();
    assert.equal(f.ctx.controlMode, 'webview');
    assert.equal(f.audioElement.paused, true);
    assert.deepEqual(f.calls, ['spotify:playPause', 'local:play', 'local:pause', 'spotify:resendState']);
});

test('overlay memegang guard yang sama saat memilih lagu lokal', async t => {
    const f = fixture(t, 'spotify');
    f.ctx.controlMode = 'webview';
    f.ctx.webviewIsPlaying = true;
    f.audioElement.paused = true;
    f.ipcEvents['forwarded-player-control-action'](null, { type: 'play-from-playlist', index: 0 });
    await f.ctx.handleOnlineWebviewMessage(playingUpdate(), 'spotify');
    assert.equal(f.ctx.controlMode, 'local');
    assert.equal(f.audioElement.paused, false);
    assert.deepEqual(f.calls, ['spotify:playPause', 'local:play']);
});

test('jeda yang terkonfirmasi tidak membuat pilihan lokal berikutnya menyalakan Spotify lagi', async t => {
    const f = fixture(t, 'spotify');
    f.ctx.controlMode = 'webview';
    f.ctx.webviewIsPlaying = true;
    f.audioElement.paused = true;
    f.ctx.renderPlaylist();
    f.element('playlist').firstChild.click();
    await f.ctx.handleOnlineWebviewMessage(playingUpdate(false), 'spotify');
    assert.equal(f.ctx.webviewIsPlaying, false);
    f.element('playlist').firstChild.click();
    assert.deepEqual(f.calls, ['spotify:playPause', 'local:play', 'local:play']);
});

test('sumber berbeda dapat mengambil alih, tapi sumber lama tetap ditahan sampai jeda', async t => {
    const f = fixture(t, 'spotify');
    f.ctx.controlMode = 'webview';
    f.ctx.webviewIsPlaying = true;
    f.audioElement.paused = true;
    f.ctx.renderPlaylist();
    f.element('playlist').firstChild.click();
    await f.ctx.handleOnlineWebviewMessage(playingUpdate(), 'ytmusic');
    assert.equal(f.ctx.controlledMusicService, 'ytmusic');
    await f.ctx.handleOnlineWebviewMessage(playingUpdate(), 'spotify');
    assert.equal(f.ctx.controlledMusicService, 'ytmusic');
    await f.ctx.handleOnlineWebviewMessage(playingUpdate(false), 'spotify');
    await f.ctx.handleOnlineWebviewMessage(playingUpdate(), 'spotify');
    assert.equal(f.ctx.controlledMusicService, 'spotify');
});

test('jeda tak terkonfirmasi menampilkan peringatan dan tetap menahan playing lama', async t => {
    const f = fixture(t, 'spotify');
    f.ctx.controlMode = 'webview';
    f.ctx.webviewIsPlaying = true;
    f.audioElement.paused = true;
    f.ctx.renderPlaylist();
    f.element('playlist').firstChild.click();
    assert.equal(f.timers.size, 1);
    for (const callback of [...f.timers.values()]) callback();
    assert.match(f.calls.at(-1), /Status jeda Spotify belum dapat dipastikan/);
    await f.ctx.handleOnlineWebviewMessage(playingUpdate(), 'spotify');
    assert.equal(f.ctx.controlMode, 'local');
    await f.ctx.handleOnlineWebviewMessage(playingUpdate(false), 'spotify');
    f.events['media-started-playing']();
    assert.equal(f.ctx.controlMode, 'webview');
});

test('reload selesai melepas guard source yang lama', t => {
    const f = fixture(t, 'spotify');
    f.ctx.controlMode = 'webview';
    f.ctx.webviewIsPlaying = true;
    f.audioElement.paused = true;
    f.ctx.renderPlaylist();
    f.element('playlist').firstChild.click();
    f.events['did-finish-load']();
    assert.equal(f.ctx.webviewIsPlaying, false);
    f.element('playlist').firstChild.click();
    assert.deepEqual(f.calls, ['spotify:playPause', 'local:play', 'local:play']);
    f.events['media-started-playing']();
    assert.equal(f.ctx.controlMode, 'webview');
    assert.equal(f.audioElement.paused, true);
});
