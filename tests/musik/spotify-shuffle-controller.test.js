'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createSpotifyShuffleController } = require('../../renderer/musik/spotify-shuffle-controller');

const trackA = 'AAAAAAAAAAAAAAAAAAAAAA';
const trackB = 'BBBBBBBBBBBBBBBBBBBBBB';
const trackC = 'CCCCCCCCCCCCCCCCCCCCCC';
const contextUri = 'spotify:playlist:1234567890123456789012';
const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture() {
    const snapshot = { contextUri, observedOnly: true, entries: [
        { position: 2, trackId: trackA, title: 'Satu', artist: 'A' },
        { position: 3, trackId: trackB, title: 'Dua', artist: 'B' },
        { position: 4, trackId: trackC, title: 'Tiga', artist: 'C' }
    ] };
    let current = trackA;
    let currentPosition = 2;
    let result = null;
    let calls = 0;
    const states = [];
    const controller = createSpotifyShuffleController({
        scan: () => ({ snapshot, currentPosition, currentTrackId: null, observedTrackId: current }),
        play: arg => { calls++; result = arg; return { ok: true, code: 'dispatched', contextUri, position: arg.position, trackId: arg.trackId }; },
        onState: value => states.push(value),
        timeoutMs: 30,
        random: () => 0
    });
    return { controller, snapshot, states, calls: () => calls, result: () => result, setCurrent: (id, position) => { current = id; currentPosition = position; } };
}

test('perintah dikonfirmasi melalui identitas sesudah klik dan history bisa kembali', async () => {
    const f = fixture();
    assert.equal((await f.controller.enable()).ok, true);
    const moving = f.controller.next();
    await tick();
    assert.equal(f.result().trackId, trackB);
    assert.equal(f.result().expectedPosition, 2);
    assert.equal(f.result().expectedTrackId, trackA);
    f.setCurrent(trackB, 3);
    assert.equal((await moving).ok, true);
    const back = f.controller.previous();
    await tick();
    assert.equal(f.result().expectedPosition, 3);
    assert.equal(f.result().expectedTrackId, trackB);
    f.setCurrent(trackA, 2);
    assert.equal((await back).value.trackId, trackA);
    f.controller.stop();
});

test('marker yang berpindah sebelum balasan dispatch tetap dapat dikonfirmasi', async () => {
    let current = trackA;
    const snapshot = { contextUri, observedOnly: true, entries: [
        { position: 2, trackId: trackA, title: 'A', artist: 'A' },
        { position: 3, trackId: trackB, title: 'B', artist: 'B' }
    ] };
    let controller;
    controller = createSpotifyShuffleController({
        scan: () => ({ snapshot, currentPosition: current === trackA ? 2 : 3, currentTrackId: null, observedTrackId: current }),
        play: ({ position, trackId }) => {
            current = trackId;
            return { ok: true, code: 'dispatched', contextUri, position, trackId };
        }, timeoutMs: 30, random: () => 0
    });
    await controller.enable();
    assert.equal((await controller.next()).ok, true);
    controller.stop();
});

test('tanpa identitas track aktif yang terbukti, shuffle tidak diaktifkan', async () => {
    const f = fixture();
    f.setCurrent(null);
    assert.equal((await f.controller.enable()).code, 'current-unverified');
    assert.equal((await f.controller.next()).code, 'inactive');
    assert.equal(f.calls(), 0);
});

test('lagu duplikat memakai posisi marker, bukan trackId saja', async () => {
    const f = fixture();
    f.snapshot.entries[2].trackId = trackB;
    assert.equal((await f.controller.enable()).ok, true);
    const first = f.controller.next();
    await tick();
    f.setCurrent(trackB, 3);
    assert.equal((await first).ok, true);
    const second = f.controller.next();
    await tick();
    assert.equal(f.result().trackId, trackB);
    f.setCurrent(trackB, 4);
    assert.equal((await second).value.position, 4);
    f.controller.stop();
});

test('scan ulang yang basi menutup sesi sebelum perintah dikirim', async () => {
    const f = fixture();
    await f.controller.enable();
    f.snapshot.entries.pop();
    assert.equal((await f.controller.next()).code, 'stale');
    assert.equal(f.calls(), 0);
});

test('klik tanpa konfirmasi berakhir outcome-unknown dan tidak dapat diulang diam-diam', async () => {
    const f = fixture();
    await f.controller.enable();
    const result = await f.controller.next();
    assert.equal(result.code, 'outcome-unknown');
    assert.equal(f.calls(), 1);
    assert.equal((await f.controller.next()).code, 'inactive');
});

test('stop saat scan lama tertahan tidak menghidupkan sesi dari balasan lama', async () => {
    let resolveScan;
    const f = fixture();
    const controller = createSpotifyShuffleController({
        scan: () => new Promise(resolve => { resolveScan = resolve; }),
        play: () => { throw new Error('tidak boleh'); }, timeoutMs: 100
    });
    const old = controller.enable();
    await tick();
    controller.stop();
    resolveScan({ snapshot: f.snapshot, currentPosition: 2, currentTrackId: trackA, observedTrackId: trackA });
    assert.equal((await old).code, 'stale');
    assert.equal((await controller.next()).code, 'inactive');
});

test('perubahan playback pihak lain membatalkan pending dan menolak commit', async () => {
    const f = fixture();
    await f.controller.enable();
    const moving = f.controller.next();
    await tick();
    f.setCurrent(trackC, 4);
    assert.equal((await moving).code, 'playback-changed');
    assert.equal((await f.controller.next()).code, 'inactive');
});

test('perubahan konteks setelah konfirmasi tidak mencatat history', async () => {
    const f = fixture();
    await f.controller.enable();
    const moving = f.controller.next();
    await tick();
    f.setCurrent(trackB, 3);
    f.snapshot.contextUri = 'spotify:playlist:0000000000000000000000';
    assert.equal((await moving).code, 'stale');
    assert.equal((await f.controller.previous()).code, 'inactive');
});

test('identitas widget dan marker yang bertentangan tidak mengaktifkan shuffle', async () => {
    const f = fixture();
    const controller = createSpotifyShuffleController({
        scan: () => ({ snapshot: f.snapshot, currentPosition: 2, currentTrackId: trackB, observedTrackId: trackA }),
        play: () => { throw new Error('tidak boleh'); }, timeoutMs: 30
    });
    assert.equal((await controller.enable()).code, 'current-unverified');
});

test('timeout dispatch mematikan sesi karena hasil klik tidak diketahui', async () => {
    const f = fixture();
    const controller = createSpotifyShuffleController({
        scan: () => ({ snapshot: f.snapshot, currentPosition: 2, currentTrackId: null, observedTrackId: trackA }),
        play: () => new Promise(() => {}), timeoutMs: 25, random: () => 0
    });
    assert.equal((await controller.enable()).ok, true);
    assert.equal((await controller.next()).code, 'outcome-unknown');
    assert.equal((await controller.next()).code, 'inactive');
});

test('balasan dispatch sesi lama tidak mengubah sesi baru', async () => {
    const f = fixture();
    let resolvePlay;
    let calls = 0;
    const controller = createSpotifyShuffleController({
        scan: () => ({ snapshot: f.snapshot, currentPosition: 2, currentTrackId: null, observedTrackId: trackA }),
        play: () => { calls++; return new Promise(resolve => { resolvePlay = resolve; }); },
        timeoutMs: 100, random: () => 0
    });
    await controller.enable();
    const old = controller.next();
    await tick();
    assert.equal(calls, 1);
    controller.stop();
    assert.equal((await controller.enable()).ok, true);
    resolvePlay({ ok: true, code: 'dispatched', contextUri, position: 3, trackId: trackB });
    assert.equal((await old).code, 'stale');
    assert.equal((await controller.previous()).code, 'no-previous');
    controller.stop();
});
