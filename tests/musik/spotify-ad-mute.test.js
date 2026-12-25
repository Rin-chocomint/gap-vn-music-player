'use strict';

// Mute iklan Spotify: hanya membisukan selama iklan dan hanya bila opsinya menyala,
// tidak pernah meninggalkan webview dalam keadaan bisu karena penanda yang salah,
// dan gagal dengan tenang bila webview belum siap.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const { createSpotifyAdMute, adMuteOptionEnabled } = require('../../renderer/musik/spotify-ad-mute');

function fixture({ enabled = true, failing = false } = {}) {
    const state = { enabled, failing };
    const calls = [];
    const toasts = [];
    const logs = [];
    const mute = createSpotifyAdMute({
        setMuted(muted) {
            if (state.failing) throw new Error('webview belum siap');
            calls.push(muted);
        },
        isEnabled: () => state.enabled,
        onMute: (signal) => toasts.push(signal),
        log: (...args) => logs.push(args)
    });
    return { mute, state, calls, toasts, logs };
}

test('iklan membisukan sekali, lagu berikutnya mengembalikan suara sekali', () => {
    const f = fixture();
    f.mute.observe(true, 'explicit');
    f.mute.observe(true, 'explicit');
    assert.deepEqual(f.calls, [true]);
    assert.equal(f.mute.isMuted(), true);
    f.mute.observe(false);
    f.mute.observe(false);
    assert.deepEqual(f.calls, [true, false]);
    assert.equal(f.mute.isMuted(), false);
});

test('opsi mati: tidak membisukan, tapi status iklan tetap tercatat untuk pihak lain', () => {
    const f = fixture({ enabled: false });
    f.mute.observe(true, 'explicit');
    assert.deepEqual(f.calls, []);
    assert.equal(f.mute.isMuted(), false);
    assert.equal(f.mute.isAdPlaying(), true);
    f.mute.observe(false);
    assert.equal(f.mute.isAdPlaying(), false);
});

test('opsi dinyalakan di tengah iklan membisukan di pesan berikutnya, dimatikan mengembalikan suara', () => {
    const f = fixture({ enabled: false });
    f.mute.observe(true, 'heuristic');
    f.state.enabled = true;
    f.mute.observe(true, 'heuristic');
    assert.deepEqual(f.calls, [true]);
    f.state.enabled = false;
    f.mute.observe(true, 'heuristic');
    assert.deepEqual(f.calls, [true, false]);
});

test('release melepas pembisuan dan status iklan; tanpa pembisuan tidak memanggil apa pun', () => {
    const f = fixture();
    f.mute.release();
    assert.deepEqual(f.calls, []);
    f.mute.observe(true, 'explicit');
    f.mute.release();
    assert.deepEqual(f.calls, [true, false]);
    assert.equal(f.mute.isMuted(), false);
    assert.equal(f.mute.isAdPlaying(), false);
});

test('setMuted yang melempar: tidak ditandai bisu, tidak ada toast, dicoba lagi di pesan berikutnya', () => {
    const f = fixture({ failing: true });
    assert.doesNotThrow(() => f.mute.observe(true, 'explicit'));
    assert.equal(f.mute.isMuted(), false);
    assert.deepEqual(f.toasts, []);
    f.state.failing = false;
    f.mute.observe(true, 'explicit');
    assert.equal(f.mute.isMuted(), true);
    assert.deepEqual(f.calls, [true]);
});

test('onMute hanya dipanggil saat membisukan dan membawa jenis sinyal', () => {
    const f = fixture();
    f.mute.observe(true, 'heuristic');
    f.mute.observe(false);
    assert.deepEqual(f.toasts, ['heuristic']);
});

test('isAd selain true persis dianggap bukan iklan', () => {
    const f = fixture();
    for (const value of [undefined, null, 'true', 1, {}]) f.mute.observe(value);
    assert.deepEqual(f.calls, []);
    assert.equal(f.mute.isAdPlaying(), false);
});

test('opsi mute iklan: induk Enable Ad Skipper Helper dan anak Auto Mute Ads harus sama-sama dicentang', () => {
    const page = (master, mute) => new JSDOM(`
        <input type="checkbox" id="enable-ad-skipper-checkbox" ${master ? 'checked' : ''}>
        <input type="checkbox" id="auto-mute-ads-checkbox" ${mute ? 'checked' : ''}>`).window.document;
    assert.equal(adMuteOptionEnabled(page(true, true)), true);
    assert.equal(adMuteOptionEnabled(page(true, false)), false);
    assert.equal(adMuteOptionEnabled(page(false, true)), false);
    assert.equal(adMuteOptionEnabled(page(false, false)), false);
    assert.equal(adMuteOptionEnabled(new JSDOM('<p>tanpa opsi</p>').window.document), false);
});
