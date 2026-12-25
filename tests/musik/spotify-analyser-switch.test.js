'use strict';

// Sakelar sesi analyser Spotify: bawaan mati, tidak menyentuh user-settings.json,
// dikirim ulang tiap halaman Spotify dimuat, dan statusnya jadi notifikasi yang
// tidak berulang.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createSpotifyAnalyserSwitch, describeInfo, STORAGE_KEY } = require('../../renderer/musik/spotify-analyser');

function fixture({ stored, storageThrows = false, sendThrows = false } = {}) {
    const store = new Map(stored === undefined ? [] : [[STORAGE_KEY, stored]]);
    const sent = [];
    const notes = [];
    const logs = [];
    const storage = {
        getItem(key) {
            if (storageThrows) throw new Error('sessionStorage ditolak');
            return store.has(key) ? store.get(key) : null;
        },
        setItem(key, value) {
            if (storageThrows) throw new Error('sessionStorage ditolak');
            store.set(key, value);
        }
    };
    const ad = { playing: false };
    const sw = createSpotifyAnalyserSwitch({
        isAdPlaying: () => ad.playing,
        storage,
        send(command, arg) {
            if (sendThrows) throw new Error('webview belum dimuat');
            sent.push({ command, arg });
        },
        notify: (text, type, details) => notes.push({ text, type, details }),
        log: (...args) => logs.push(args)
    });
    return { sw, store, sent, notes, logs, ad };
}

test('mati secara bawaan, dan memuat halaman tidak mengirim apa pun', () => {
    const f = fixture();
    assert.equal(f.sw.isEnabled(), false);
    f.sw.apply();
    assert.deepEqual(f.sent, []);
});

test('menyalakan menyimpan pilihan untuk sesi dan mengirim perintah ke preload', () => {
    const f = fixture();
    f.sw.setEnabled(true);
    assert.equal(f.sw.isEnabled(), true);
    assert.equal(f.store.get(STORAGE_KEY), 'true');
    assert.deepEqual(f.sent, [{ command: 'setAnalyser', arg: { enabled: true } }]);
    f.sw.setEnabled(false);
    assert.equal(f.store.get(STORAGE_KEY), 'false');
    assert.deepEqual(f.sent.at(-1), { command: 'setAnalyser', arg: { enabled: false } });
});

test('pilihan sesi dipulihkan, dan tiap muatan halaman Spotify mengirim ulang keadaan menyala', () => {
    const f = fixture({ stored: 'true' });
    assert.equal(f.sw.isEnabled(), true);
    f.sw.apply();
    f.sw.apply();
    assert.deepEqual(f.sent, [
        { command: 'setAnalyser', arg: { enabled: true } },
        { command: 'setAnalyser', arg: { enabled: true } }
    ]);
});

test('nilai tersimpan selain "true" dianggap mati', () => {
    assert.equal(fixture({ stored: 'false' }).sw.isEnabled(), false);
    assert.equal(fixture({ stored: 'ya' }).sw.isEnabled(), false);
});

test('sessionStorage yang ditolak tidak mematikan sakelar untuk sesi berjalan', () => {
    const f = fixture({ storageThrows: true });
    assert.equal(f.sw.isEnabled(), false);
    f.sw.setEnabled(true);
    assert.equal(f.sw.isEnabled(), true);
    assert.deepEqual(f.sent, [{ command: 'setAnalyser', arg: { enabled: true } }]);
});

test('webview Spotify yang belum dimuat tidak melempar ke pemanggil', () => {
    const f = fixture({ sendThrows: true });
    assert.doesNotThrow(() => f.sw.setEnabled(true));
    assert.equal(f.sw.isEnabled(), true);
    assert.doesNotThrow(() => f.sw.apply());
});

test('status running mengumumkan sekali; muatan halaman berikutnya boleh mengumumkan lagi', () => {
    const f = fixture({ stored: 'true' });
    f.sw.receiveStatus({ state: 'running', reason: '' });
    f.sw.receiveStatus({ state: 'running', reason: '' });
    assert.equal(f.notes.length, 1);
    assert.equal(f.notes[0].type, 'notification-success');
    f.sw.apply();
    f.sw.receiveStatus({ state: 'running', reason: '' });
    assert.equal(f.notes.length, 2);
});

test('senyap dan gagal bersuara dengan jenis notifikasi yang sesuai, alasan berbeda berbeda pesan', () => {
    const f = fixture({ stored: 'true' });
    f.sw.receiveStatus({ state: 'silent', reason: '' });
    f.sw.receiveStatus({ state: 'failed', reason: 'context-not-running' });
    f.sw.receiveStatus({ state: 'failed', reason: 'tap-failed:InvalidStateError' });
    f.sw.receiveStatus({ state: 'failed', reason: 'tap-failed:TypeError' });
    f.sw.receiveStatus({ state: 'failed', reason: 'alasan-baru' });
    assert.deepEqual(f.notes.map(note => note.type), [
        'notification-warning', 'notification-error', 'notification-error', 'notification-error'
    ]);
    assert.match(f.notes[1].text, /AudioContext tidak aktif/);
    assert.match(f.notes[2].text, /tidak dapat dipasang/);
    assert.match(f.notes[3].text, /gagal dijalankan/);
    // Pesan context yang macet menegaskan bahwa suara Spotify tidak diubah.
    assert.match(f.notes[1].text, /tidak diubah/);
});

test('waiting dan off hanya masuk log', () => {
    const f = fixture({ stored: 'true' });
    f.sw.receiveStatus({ state: 'waiting', reason: '' });
    f.sw.receiveStatus({ state: 'off', reason: '' });
    assert.deepEqual(f.notes, []);
    assert.equal(f.logs.length, 2);
});

test('status yang datang sesudah dimatikan tidak memunculkan notifikasi', () => {
    const f = fixture({ stored: 'true' });
    f.sw.setEnabled(false);
    f.sw.receiveStatus({ state: 'running', reason: '' });
    assert.deepEqual(f.notes, []);
    assert.equal(f.logs.length, 1);
});

test('status yang bentuknya salah diabaikan tanpa melempar', () => {
    const f = fixture({ stored: 'true' });
    for (const bad of [null, undefined, {}, { state: 3 }, 'running']) {
        assert.doesNotThrow(() => f.sw.receiveStatus(bad));
    }
    assert.deepEqual(f.notes, []);
    assert.deepEqual(f.logs, []);
});

const INFO = {
    media: true, paused: false, keys: true, src: 'blob', decoded: 0, tapped: true, ctx: 'running',
    rate: 48000, frames: 188, maxPeak: 0, error: 'InvalidStateError: sudah tersambung'
};

test('toast senyap dan gagal membawa rincian keadaan pemutar, toast running tidak', () => {
    const f = fixture({ stored: 'true' });
    f.sw.receiveStatus({ state: 'running', reason: '' });
    f.sw.receiveStatus({ state: 'silent', reason: '', info: INFO });
    f.sw.receiveStatus({ state: 'failed', reason: 'tap-failed:InvalidStateError', info: INFO });
    assert.equal(f.notes[0].details, undefined);
    for (const note of f.notes.slice(1)) {
        assert.ok(note.details.some(line => /kunci EME ada, sumber blob/.test(line)), note.details.join('\n'));
        assert.ok(note.details.some(line => /terdecode: 0/.test(line)));
        assert.ok(note.details.some(line => /running, 48000 Hz, tersambung: ya/.test(line)));
        assert.ok(note.details.some(line => /puncak tertinggi sejak dinyalakan: 0/.test(line)));
        assert.ok(note.details.some(line => /Galat: InvalidStateError/.test(line)));
    }
});

test('menunggu karena elemen bukan sumber MSE/EME bersuara sekali; alasan menunggu lain hanya masuk log', () => {
    const f = fixture({ stored: 'true' });
    for (const reason of ['no-media', 'paused', 'tapping']) f.sw.receiveStatus({ state: 'waiting', reason });
    assert.deepEqual(f.notes, []);
    f.sw.receiveStatus({ state: 'waiting', reason: 'not-tappable', info: INFO });
    f.sw.receiveStatus({ state: 'waiting', reason: 'not-tappable', info: INFO });
    assert.equal(f.notes.length, 1);
    assert.equal(f.notes[0].type, 'notification-warning');
    assert.match(f.notes[0].text, /bukan sumber MSE\/EME/);
});

test('senyap selama iklan tidak bersuara, senyap sesudah iklan bersuara', () => {
    const f = fixture({ stored: 'true' });
    f.ad.playing = true;
    f.sw.receiveStatus({ state: 'silent', reason: '', info: INFO });
    assert.deepEqual(f.notes, []);
    f.ad.playing = false;
    f.sw.receiveStatus({ state: 'silent', reason: '', info: INFO });
    assert.equal(f.notes.length, 1);
});

test('detak diagnosis hanya masuk log, dan bentuk yang salah diabaikan', () => {
    const f = fixture({ stored: 'true' });
    f.sw.receiveDiag({ info: INFO });
    assert.deepEqual(f.logs, [['diag', INFO]]);
    for (const bad of [null, undefined, {}, { info: null }, { info: 'x' }]) {
        assert.doesNotThrow(() => f.sw.receiveDiag(bad));
    }
    assert.equal(f.logs.length, 1);
    assert.deepEqual(f.notes, []);
});

test('describeInfo tahan terhadap info kosong dan memotong galat yang panjang', () => {
    assert.deepEqual(describeInfo(null), []);
    assert.deepEqual(describeInfo('x'), []);
    const lines = describeInfo({ error: 'x'.repeat(500) });
    assert.ok(lines.at(-1).length <= 'Galat: '.length + 200);
    assert.ok(lines.some(line => /belum tertangkap/.test(line)));
});
