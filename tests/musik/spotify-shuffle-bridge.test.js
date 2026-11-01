'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createSpotifyShuffleBridge } = require('../../renderer/musik/spotify-shuffle-bridge');

const contextUri = 'spotify:playlist:1234567890123456789012';
const tracks = ['AAAAAAAAAAAAAAAAAAAAAA', 'BBBBBBBBBBBBBBBBBBBBBB', 'CCCCCCCCCCCCCCCCCCCCCC'];
const snapshot = { contextUri, observedOnly: true, entries: tracks.map((trackId, index) => ({
    position: index + 2, trackId, title: `Lagu ${index}`, artist: 'Artis'
})) };
const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture(options = {}) {
    let active = true;
    let current = 0;
    const fixtureTracks = options.tracks || tracks;
    const fixtureSnapshot = options.tracks ? {
        contextUri, observedOnly: true, entries: fixtureTracks.map((trackId, index) => ({
            position: index + 2, trackId, title: `Lagu ${index}`, artist: 'Artis'
        }))
    } : snapshot;
    const commands = [];
    const states = [];
    let bridge;
    bridge = createSpotifyShuffleBridge({
        timeoutMs: options.timeoutMs || 100,
        isCurrent: () => active,
        onState: state => states.push({ ...state }),
        send(command, arg) {
            commands.push({ command, arg });
            if (options.hold && options.hold(command, arg)) return;
            queueMicrotask(() => {
                if (command === 'scanRenderedPlaylist') {
                    let result = {
                        requestId: arg.requestId, snapshot: fixtureSnapshot, currentPosition: current + 2,
                        currentTrackId: fixtureTracks[current], observedTrackId: fixtureTracks[current]
                    };
                    if (options.scanOverride) result = options.scanOverride(result);
                    bridge.receive('spotify-rendered-playlist', result);
                } else if (command === 'playRenderedEntry') {
                    current = arg.position - 2;
                    bridge.receive('spotify-play-entry-result', {
                        requestId: arg.requestId, ok: true, code: 'dispatched',
                        contextUri, position: arg.position, trackId: arg.trackId
                    });
                }
            });
        }
    });
    return { bridge, commands, states, setActive: value => { active = value; }, setCurrent: value => { current = value; } };
}

test('scan dan play memakai requestId berbeda dan menunggu konfirmasi lagu', async () => {
    const f = fixture();
    assert.equal((await f.bridge.enable()).ok, true);
    assert.equal((await f.bridge.next()).ok, true);
    const scans = f.commands.filter(item => item.command === 'scanRenderedPlaylist');
    const play = f.commands.filter(item => item.command === 'playRenderedEntry');
    assert.ok(scans.length >= 3);
    assert.equal(play.length, 1);
    assert.equal(new Set(f.commands.map(item => item.arg.requestId)).size, f.commands.length);
    assert.equal(f.bridge.getState().phase, 'ready');
    f.bridge.stop();
});

test('channel dan requestId yang salah tidak menyelesaikan permintaan', async () => {
    const f = fixture({ hold: command => command === 'scanRenderedPlaylist' });
    const enabling = f.bridge.enable();
    const requestId = f.commands[0].arg.requestId;
    assert.equal(f.bridge.receive('spotify-play-entry-result', { requestId, ok: true }), false);
    assert.equal(f.bridge.receive('spotify-rendered-playlist', { requestId: requestId + 1 }), false);
    assert.equal(f.bridge.receive('spotify-rendered-playlist', {
        requestId, snapshot, currentPosition: 2, currentTrackId: tracks[0], observedTrackId: tracks[0]
    }), true);
    assert.equal((await enabling).ok, true);
    f.bridge.stop();
});

test('stop menolak respons lama tanpa mengaktifkan kembali sesi', async () => {
    const f = fixture({ hold: command => command === 'scanRenderedPlaylist' });
    const enabling = f.bridge.enable();
    const requestId = f.commands[0].arg.requestId;
    f.bridge.stop();
    assert.equal((await enabling).code, 'stale');
    assert.equal(f.bridge.receive('spotify-rendered-playlist', {
        requestId, snapshot, currentPosition: 2, observedTrackId: tracks[0]
    }), false);
    assert.equal(f.bridge.getState().phase, 'stopped');
});

test('pindah sumber menolak request baru dan tidak mengirim play', async () => {
    const f = fixture();
    assert.equal((await f.bridge.enable()).ok, true);
    f.setActive(false);
    assert.equal((await f.bridge.next()).ok, false);
    assert.equal(f.commands.filter(item => item.command === 'playRenderedEntry').length, 0);
    assert.equal(f.bridge.getState().phase, 'stopped');
});

test('timeout play menghentikan sesi tanpa retry atau perpindahan native', async () => {
    const f = fixture({ timeoutMs: 30, hold: command => command === 'playRenderedEntry' });
    assert.equal((await f.bridge.enable()).ok, true);
    const result = await f.bridge.next();
    assert.equal(result.code, 'outcome-unknown');
    assert.equal(f.commands.filter(item => item.command === 'playRenderedEntry').length, 1);
    assert.equal(f.bridge.getState().phase, 'stopped');
});

test('perubahan lagu dari luar menghentikan sesi setelah scan ulang', async () => {
    const f = fixture({ timeoutMs: 200 });
    assert.equal((await f.bridge.enable()).ok, true);
    f.setCurrent(1);
    f.bridge.trackChanged();
    await new Promise(resolve => setTimeout(resolve, 450));
    await tick();
    assert.equal(f.bridge.getState().phase, 'stopped');
    assert.equal(f.bridge.getState().code, 'playback-changed');
});

test('event track tertunda setelah perpindahan internal tidak menghentikan sesi', async () => {
    const f = fixture({ timeoutMs: 200 });
    assert.equal((await f.bridge.enable()).ok, true);
    assert.equal((await f.bridge.next()).ok, true);
    f.bridge.trackChanged();
    await new Promise(resolve => setTimeout(resolve, 450));
    await tick();
    assert.equal(f.bridge.getState().phase, 'ready');
    f.bridge.stop();
});

test('scan verifikasi lama tidak membatalkan perpindahan yang sudah dikonfirmasi', async () => {
    let scans = 0;
    let heldRequest = null;
    const f = fixture({ timeoutMs: 1000, hold: (command, arg) => {
        if (command !== 'scanRenderedPlaylist') return false;
        scans++;
        if (scans === 2) { heldRequest = arg.requestId; return true; }
        return false;
    } });
    assert.equal((await f.bridge.enable()).ok, true);
    f.bridge.trackChanged();
    await new Promise(resolve => setTimeout(resolve, 400));
    assert.ok(heldRequest);
    assert.equal((await f.bridge.next()).ok, true);
    f.bridge.receive('spotify-rendered-playlist', {
        requestId: heldRequest, snapshot, currentPosition: 2,
        currentTrackId: tracks[0], observedTrackId: tracks[0]
    });
    await new Promise(resolve => setTimeout(resolve, 450));
    assert.equal(f.bridge.getState().phase, 'ready');
    assert.ok(scans >= 5, 'scan lama harus diganti dengan scan keadaan terbaru');
    f.bridge.stop();
});

test('seek mundur pada lagu yang sama mempertahankan sesi sesudah scan ulang', async () => {
    const f = fixture({ timeoutMs: 200 });
    assert.equal((await f.bridge.enable()).ok, true);
    f.bridge.observeProgress(50);
    f.bridge.observeProgress(49);
    assert.equal(f.bridge.getState().phase, 'ready');
    f.bridge.observeProgress(1);
    await new Promise(resolve => setTimeout(resolve, 450));
    await tick();
    assert.equal(f.bridge.getState().phase, 'ready');
    assert.equal(f.commands.filter(item => item.command === 'scanRenderedPlaylist').length, 2);
    f.bridge.stop();
});

test('progress mundur dengan perpindahan ke entri duplikat menghentikan sesi', async () => {
    const f = fixture({ timeoutMs: 200, tracks: [tracks[0], tracks[0], tracks[2]] });
    assert.equal((await f.bridge.enable()).ok, true);
    f.bridge.observeProgress(50);
    f.setCurrent(1);
    f.bridge.observeProgress(1);
    await new Promise(resolve => setTimeout(resolve, 450));
    await tick();
    assert.equal(f.bridge.getState().phase, 'stopped');
    assert.equal(f.bridge.getState().code, 'playback-changed');
});

test('scan gagal sesudah progress mundur menghentikan sesi dengan aman', async () => {
    let scanned = false;
    const f = fixture({ timeoutMs: 60, hold: command => {
        if (command !== 'scanRenderedPlaylist') return false;
        if (!scanned) { scanned = true; return false; }
        return true;
    } });
    assert.equal((await f.bridge.enable()).ok, true);
    f.bridge.observeProgress(50);
    f.bridge.observeProgress(1);
    await new Promise(resolve => setTimeout(resolve, 500));
    assert.equal(f.bridge.getState().phase, 'stopped');
    assert.equal(f.bridge.getState().code, 'current-unverified');
});

test('marker yang belum sinkron tidak dianggap perubahan lagu yang pasti', async () => {
    let scans = 0;
    const f = fixture({ timeoutMs: 200, scanOverride: result => {
        scans++;
        return scans === 1 ? result : { ...result, currentPosition: null, observedTrackId: null };
    } });
    assert.equal((await f.bridge.enable()).ok, true);
    f.bridge.trackChanged();
    await new Promise(resolve => setTimeout(resolve, 450));
    assert.equal(f.bridge.getState().phase, 'stopped');
    assert.equal(f.bridge.getState().code, 'current-unverified');
});

test('perubahan isi snapshot menutup sesi meski lagu aktif tetap sama', async () => {
    let scans = 0;
    const f = fixture({ timeoutMs: 200, scanOverride: result => {
        scans++;
        return scans === 1 ? result : { ...result, snapshot: { ...snapshot, entries: snapshot.entries.slice(0, 2) } };
    } });
    assert.equal((await f.bridge.enable()).ok, true);
    f.bridge.trackChanged();
    await new Promise(resolve => setTimeout(resolve, 450));
    assert.equal(f.bridge.getState().phase, 'stopped');
    assert.equal(f.bridge.getState().code, 'stale');
});

test('progress lama tidak membatalkan perpindahan internal yang dikonfirmasi', async () => {
    const f = fixture();
    assert.equal((await f.bridge.enable()).ok, true);
    f.bridge.observeProgress(50);
    assert.equal((await f.bridge.next()).ok, true);
    f.bridge.observeProgress(1);
    assert.equal(f.bridge.getState().phase, 'ready');
    f.bridge.stop();
});
