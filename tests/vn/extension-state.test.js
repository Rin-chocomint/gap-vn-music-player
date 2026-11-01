// VN-06 B: state extension dalam save dan restore.
//
// Format dan potret lintas proses diuji langsung pada modul produk
// (vn-player/js/extension-state.js, vn-engine/extension-state-snapshot.js). Alur
// save/load lewat kabel produk: rakitan extension-boot (init.js, loader, registry,
// display-controller, handler IPC runtime, core) ditambah handler save-system
// produk yang menulis berkas sungguhan ke direktori temp milik test, dan jendela
// yang loadFile-nya memuat dokumen player baru seperti Electron. Oracle-nya urutan
// kejadian, isi berkas save, dan hasil command produk sesudah dimuat, bukan klik
// maju sampai sesuatu muncul.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createExtensionBoot, CHAPTER, PLAYER_URL } = require('./helpers/extension-boot');
const { muatSaveSystem, muatProgressGate } = require('./helpers/engine-sandbox');
const { engineDir, playerJsDir } = require('./helpers/paths');

const format = require(path.join(playerJsDir, 'extension-state.js'));
const snapshotModule = require(path.join(engineDir, 'extension-state-snapshot.js'));

const CH = CHAPTER + '/extensions/';

// Nilai dari realm sandbox player dibandingkan sebagai data, bukan lewat prototype.
function plain(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function storyEvents(boot) {
    return boot.timeline.filter((x) => !x.startsWith('persetujuan-diminta'));
}

function messages(boot, channel) {
    return boot.mainSends.filter((m) => m.channel === channel).map((m) => m.data);
}

function requests(boot) {
    return messages(boot, 'vn-engine:extension-state-request');
}

function readyEnvelopes(boot) {
    return boot.sentToMain.filter((x) => x[0] === 'vn-engine:ready').map((x) => plain(x[1]));
}

// Extension `uji.skor`: command `tambah_skor` dan hook dialog mengubah state-nya,
// restore mencatat apa yang ia terima. `window.__serializeMode` dipakai test
// kegagalan serialize tanpa mengganti berkas di tengah sesi.
function skorJs(o = {}) {
    const ns = o.namespace || 'uji.skor';
    return `(function () {
    var skor = null;
    VNExtension.define({
        state: {
            namespace: ${JSON.stringify(ns)},
            version: ${o.version || 1},
            initial: { skor: 0, terakhir: '' },
            serialize: function () {
                var mode = window.__serializeMode || '';
                if (mode === 'throw') throw new Error('serialize rusak');
                if (mode === 'promise') return Promise.resolve(skor);
                if (mode === 'fungsi') return { skor: skor.skor, hitung: function () { return 1; } };
                if (mode === 'siklus') { var a = { skor: skor.skor }; a.diri = a; return a; }
                return skor;
            },
            restore: function (data, info) {
                ${o.restore || ''}
                skor = data;
                __trace('restore:${ns}:' + JSON.stringify(data) + ':' + info.source +
                    (info.migrated ? ':migrasi-dari-' + info.savedVersion : ''));
                ${o.restoreReturn || ''}
            }${o.migrate ? ',\n            migrate: ' + o.migrate : ''}
        },
        init: function (ext) {
            __trace('init:${ns}');
            ext.registry.register('command', 'tambah_skor', function (data, api) {
                skor.skor += Number(data.params);
                __trace('command:tambah_skor:' + skor.skor);
                api.ipc.send('vn-engine:request-next-line');
            });
            ext.registry.registerHook('player:before-dialogue', function (ctx) {
                skor.terakhir = ctx.text;
                return ctx;
            });
        }
    });
})();
`;
}

// Namespace kedua dengan versi lain dan initial berupa fungsi.
const JEJAK_JS = `(function () {
    var jejak = null;
    VNExtension.define({
        state: {
            namespace: 'uji.jejak',
            version: 3,
            initial: function () { return { dilihat: 0 }; },
            serialize: function () { return { dilihat: jejak.dilihat }; },
            restore: function (data, info) {
                jejak = data;
                __trace('restore:uji.jejak:' + JSON.stringify(data) + ':' + info.source);
            }
        },
        init: function (ext) {
            ext.registry.registerHook('player:before-dialogue', function (ctx) { jejak.dilihat += 1; return ctx; });
        }
    });
})();
`;

// Extension lama tanpa deklarasi state.
const SEHAT_TANPA_STATE = `VNRegistry.register('command', 'sehat', function (data, api) {
    __trace('command:sehat');
    api.ipc.send('vn-engine:request-next-line');
});
`;

const SCRIPT = [
    { type: 'dialogue', text: 'Satu' },
    { type: 'custom', command: 'tambah_skor', params: '5' },
    { type: 'dialogue', text: 'Dua' },
    { type: 'custom', command: 'tambah_skor', params: '7' },
    { type: 'dialogue', text: 'Tiga' },
    { type: 'dialogue', text: 'Empat' }
];

const SCRIPT_POLOS = [
    { type: 'dialogue', text: 'Satu' },
    { type: 'dialogue', text: 'Dua' },
    { type: 'dialogue', text: 'Tiga' },
    { type: 'dialogue', text: 'Empat' }
];

/**
 * Pasang handler save-system produk ke rakitan. Save ditulis sungguhan ke folder
 * novel di akar temp milik test; jendela yang dipakai pemuat save memuat dokumen
 * player baru lewat `reload()` rakitan, lalu `did-finish-load` membawa context.
 */
function attachSaves(boot, opsi = {}) {
    const loaded = [];
    const win = {
        isDestroyed: () => false,
        loadFile(file) { loaded.push(String(file)); boot.sender.reload(); },
        webContents: boot.sender
    };
    const { save, handlers } = muatSaveSystem({
        core: boot.core, rootData: boot.paths.root, naskahJson: null, getMainWindow: () => win, gate: opsi.gate
    });
    boot.addMainHandlers(handlers);
    // Sama dengan perakitan index.js.
    boot.core.setAutoSaver((alasan) => save.autoSave(alasan));
    const dir = path.join(boot.paths.novelDir, 'saves');
    const file = (slot) => path.join(dir, 'save_slot_' + slot + '.json');
    return {
        save, handlers, loaded, file,
        exists: (slot) => fs.existsSync(file(slot)),
        read: (slot) => JSON.parse(fs.readFileSync(file(slot), 'utf8')),
        bytes: (slot) => fs.readFileSync(file(slot), 'utf8'),
        write(slot, data) {
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(file(slot), typeof data === 'string' ? data : JSON.stringify(data, null, 2));
        }
    };
}

async function bootStory(t, options = {}) {
    const boot = createExtensionBoot(Object.assign({
        script: SCRIPT,
        files: { [CH + 'a-skor.js']: skorJs(), [CH + 'b-jejak.js']: JEJAK_JS }
    }, options));
    t.after(() => boot.cleanup());
    const saves = attachSaves(boot, options.saves);
    boot.sendChapterContext();
    await boot.settle();
    return { boot, saves };
}

/** Klik maju pemain: renderer mengirim request-next-line. */
async function click(boot) {
    boot.sendFromRenderer('vn-engine:request-next-line');
    await boot.settle();
}

async function saveSlot(boot, slotId) {
    boot.sendFromRenderer('vn-engine:save-game', { slotId });
    await boot.settle();
}

async function loadSlot(boot, slotId) {
    boot.sendFromRenderer('vn-engine:load-game', { slotId });
    await boot.settle();
}

// ============================================================================
// Format blok state (vn-player/js/extension-state.js)
// ============================================================================

test('format: copyJson menolak nilai yang hilang atau berubah bentuk saat stringify, dengan lokasi nilainya', () => {
    class Skor { constructor() { this.n = 1; } }
    const cycle = { a: 1 };
    cycle.self = cycle;
    // eslint-disable-next-line no-sparse-arrays
    const sparse = [1, , 3];
    const withExtra = [1, 2];
    withExtra.extra = true;
    const getter = Object.defineProperty({}, 'nilai', { get() { return 1; }, enumerable: true });
    const hidden = Object.defineProperty({}, 'nilai', { value: 1, enumerable: false });
    const deep = {};
    let cursor = deep;
    for (let i = 0; i < 40; i++) { cursor.d = {}; cursor = cursor.d; }
    const throwing = new Proxy({}, { ownKeys() { throw new Error('proxy rusak'); } });
    const cases = [
        [undefined, /^data: undefined hilang/],
        [{ a: undefined }, /^data\.a: undefined hilang/],
        [{ f() {} }, /^data\.f: fungsi bukan data/],
        [{ n: NaN }, /^data\.n: angka NaN tidak dapat ditulis/],
        [{ n: Infinity }, /^data\.n: angka Infinity/],
        [{ b: 1n }, /^data\.b: bigint tidak dapat ditulis/],
        [{ s: Symbol('x') }, /^data\.s: symbol tidak dapat ditulis/],
        [{ [Symbol('k')]: 1 }, /kunci symbol hilang/],
        [{ d: new Date(0) }, /^data\.d: Date bukan objek data biasa/],
        [{ m: new Map() }, /^data\.m: Map bukan objek data biasa/],
        [{ k: new Skor() }, /^data\.k: Skor \(Object\) bukan objek data biasa/],
        [cycle, /^data\.self: referensi melingkar/],
        [{ a: sparse }, /^data\.a: array berlubang/],
        [{ a: withExtra }, /^data\.a: array berlubang atau membawa properti tambahan/],
        [getter, /^data\.nilai: getter\/setter bukan data/],
        [hidden, /^data\.nilai: properti non-enumerable/],
        [deep, /lebih dalam dari 32 tingkat/],
        [{ teks: 'x'.repeat(70 * 1024) }, /melebihi batas 65536 byte/],
        [throwing, /^data: tidak dapat dibaca \(proxy rusak\)/]
    ];
    for (const [value, pattern] of cases) {
        const result = format.copyJson(value);
        assert.equal(result.ok, false, 'harus ditolak: ' + pattern);
        assert.match(result.reason, pattern);
    }
});

test('format: copyJson menghasilkan salinan lepas, dan __proto__ dari data menjadi properti biasa', () => {
    const original = { skor: 5, nama: 'Ayu', daftar: [1, 'dua', null, true, { dalam: [] }], nol: -0, emoji: '🌸' };
    const result = format.copyJson(original);
    assert.equal(result.ok, true);
    assert.deepEqual(result.value, { skor: 5, nama: 'Ayu', daftar: [1, 'dua', null, true, { dalam: [] }], nol: 0, emoji: '🌸' });
    assert.equal(result.bytes, Buffer.byteLength(JSON.stringify(result.value), 'utf8'));
    original.daftar[4].dalam.push('baru');
    original.skor = 99;
    assert.deepEqual(result.value.daftar[4].dalam, [], 'mutasi objek asal tidak ikut ke salinan');
    assert.equal(result.value.skor, 5);

    const parsed = JSON.parse('{"__proto__": {"tercemar": "ya"}, "biasa": 1}');
    const copy = format.copyJson(parsed);
    assert.equal(copy.ok, true);
    assert.equal(Object.getPrototypeOf(copy.value), Object.prototype, 'prototype salinan tidak diganti');
    assert.equal(copy.value.tercemar, undefined);
    assert.equal(({}).tercemar, undefined, 'Object.prototype tidak tercemar');
    assert.ok(Object.prototype.hasOwnProperty.call(copy.value, '__proto__'));
    assert.equal(JSON.stringify(copy.value), '{"__proto__":{"tercemar":"ya"},"biasa":1}');
});

test('format: namespace dan versi yang sah', () => {
    for (const name of ['uji', 'uji.skor', 'novel-ku.skor_2', 'a1.b2']) assert.equal(format.isNamespace(name), true, name);
    for (const name of ['', 'Uji', '1uji', 'uji.', '.uji', 'uji-', 'uji..a', '__proto__', 'a'.repeat(65), 7, null]) {
        assert.equal(format.isNamespace(name), false, String(name));
    }
    for (const v of [1, 2, Number.MAX_SAFE_INTEGER]) assert.equal(format.isStateVersion(v), true, String(v));
    for (const v of [0, -1, 1.5, '1', NaN, Infinity, 2 ** 53, null]) assert.equal(format.isStateVersion(v), false, String(v));
});

test('format: checkBlock memeriksa bentuk blok, namespace, versi, batas, dan menandai format masa depan', () => {
    const entry = (data) => ({ version: 1, data });
    const many = {};
    for (let i = 0; i < 33; i++) many['uji.n' + i] = entry({});
    const big = {};
    for (let i = 0; i < 5; i++) big['uji.besar' + i] = entry({ teks: 'x'.repeat(60 * 1024) });
    const cases = [
        [null, /blok state extension bukan objek/],
        [[], /blok state extension bukan objek/],
        [{ format: 1, namespaces: {}, lain: 1 }, /kunci tak dikenal "lain"/],
        [{ format: 0, namespaces: {} }, /penanda format blok state extension tidak sah \(0\)/],
        [{ format: 1.5, namespaces: {} }, /tidak sah \(1\.5\)/],
        [{ format: '1', namespaces: {} }, /tidak sah \("1"\)/],
        [{ format: 1, namespaces: [] }, /daftar namespace state extension bukan objek/],
        [{ format: 1, namespaces: { Uji: entry({}) } }, /nama namespace "Uji" tidak sah/],
        [{ format: 1, namespaces: { 'uji..a': entry({}) } }, /nama namespace "uji\.\.a" tidak sah/],
        [JSON.parse('{"format":1,"namespaces":{"__proto__":{"version":1,"data":{}}}}'), /nama namespace "__proto__" tidak sah/],
        [{ format: 1, namespaces: { 'uji.a': [] } }, /isi namespace uji\.a bukan objek/],
        [{ format: 1, namespaces: { 'uji.a': { version: 1, data: {}, lain: 1 } } }, /namespace uji\.a membawa kunci tak dikenal "lain"/],
        [{ format: 1, namespaces: { 'uji.a': { version: 0, data: {} } } }, /versi namespace uji\.a harus bilangan bulat >= 1, bukan 0/],
        [{ format: 1, namespaces: { 'uji.a': { version: 1.5, data: {} } } }, /bukan 1\.5/],
        [{ format: 1, namespaces: { 'uji.a': { version: '2', data: {} } } }, /bukan "2"/],
        [{ format: 1, namespaces: { 'uji.a': { version: 1 } } }, /namespace uji\.a tidak membawa data/],
        [{ format: 1, namespaces: { 'uji.a': entry({ n: NaN }) } }, /^uji\.a\.n: angka NaN/],
        [{ format: 1, namespaces: many }, /33 namespace state extension, melebihi batas 32/],
        [{ format: 1, namespaces: big }, /total state extension melebihi batas 262144 byte/]
    ];
    for (const [block, pattern] of cases) {
        const result = format.checkBlock(block);
        assert.equal(result.ok, false, 'harus ditolak: ' + pattern);
        assert.match(result.reason, pattern);
        assert.equal(result.future, undefined);
    }

    const future = format.checkBlock({ format: 2, namespaces: {} });
    assert.equal(future.ok, false);
    assert.equal(future.future, true, 'format lebih baru dibedakan dari blok rusak');
    assert.match(future.reason, /format 2 yang lebih baru dari aplikasi ini \(format 1\)/);

    const block = { format: 1, namespaces: { 'uji.b': { version: 2, data: { n: [1] } }, 'uji.a': { version: 1, data: null } } };
    const checked = format.checkBlock(block);
    assert.equal(checked.ok, true);
    assert.deepEqual(checked.namespaces, ['uji.a', 'uji.b']);
    assert.deepEqual(checked.block, block);
    block.namespaces['uji.b'].data.n.push(2);
    assert.deepEqual(checked.block.namespaces['uji.b'].data, { n: [1] }, 'blok hasil pemeriksaan lepas dari masukannya');
});

// ============================================================================
// Modul potret lintas proses (vn-engine/extension-state-snapshot.js)
// ============================================================================

const SNAP_BLOCK = () => ({ format: 1, namespaces: { 'uji.a': { version: 1, data: { n: 1 } } } });
const SNAP_CONTEXT = { storyTitle: 'Novel', chapter: 'Bab' };

function snapshotEnv(options = {}) {
    const sent = [];
    const listeners = new Map();
    const wc = {
        id: 3,
        mainFrame: { processId: 4, routingId: 5 },
        destroyed: false,
        isDestroyed() { return this.destroyed; },
        send(channel, data) {
            if (options.sendThrows) throw new Error('pipa putus');
            sent.push({ channel, data });
        },
        on(event, fn) {
            if (!listeners.has(event)) listeners.set(event, new Set());
            listeners.get(event).add(fn);
        },
        removeListener(event, fn) {
            const set = listeners.get(event);
            if (set) set.delete(fn);
        },
        emit(event, ...args) { [...(listeners.get(event) || [])].forEach((fn) => fn(...args)); },
        listenerCount(event) { return listeners.has(event) ? listeners.get(event).size : 0; }
    };
    const env = {
        wc,
        sent,
        marker: { vnState: {}, storyTitle: 'Novel', chapter: 'Bab' },
        record: { context: {} },
        session: 1
    };
    env.snapshot = snapshotModule.createExtensionStateSnapshot({
        engineMarker: () => env.marker,
        contextRecordFor: (target) => (target === wc ? env.record : null),
        sessionId: () => env.session,
        replyTimeoutMs: 40
    });
    env.event = { sender: wc, senderFrame: wc.mainFrame };
    env.ready = (namespaces = ['uji.a']) => env.snapshot.noteReady(wc, { extensionState: { namespaces } });
    env.lastId = () => sent[sent.length - 1].data.requestId;
    env.reply = (requestId, extra) => env.snapshot.handleReply(env.event, Object.assign({
        requestId, ok: true, block: SNAP_BLOCK(), context: SNAP_CONTEXT
    }, extra));
    env.hold = (channel, fn) => env.snapshot.holdContinuation({ sender: wc }, channel, fn);
    return env;
}

test('modul potret: batas bawaan produk lima detik, tiga percobaan', () => {
    assert.equal(snapshotModule.REPLY_TIMEOUT_MS, 5000);
    assert.equal(snapshotModule.MAX_ATTEMPTS, 3);
    assert.equal(snapshotModule.REQUEST_CHANNEL, 'vn-engine:extension-state-request');
    assert.equal(snapshotModule.REPLY_CHANNEL, 'vn-engine:extension-state-reply');
});

test('modul potret: batas waktu menggagalkan potret, melepas kelanjutan berurutan, dan jawaban terlambat tidak menyelesaikan permintaan berikutnya', async () => {
    const env = snapshotEnv();
    env.ready();
    const ran = [];
    const first = env.snapshot.request(env.wc, () => ({ titik: 1 }));
    assert.deepEqual(env.sent.map((s) => s.channel), ['vn-engine:extension-state-request']);
    assert.deepEqual(Object.keys(env.sent[0].data).sort(), ['chapter', 'requestId', 'storyTitle']);
    const h1 = env.hold('request-next-line', () => { ran.push('next'); return 'hasil-next'; });
    const h2 = env.hold('choice-made', () => { ran.push('choice'); });
    assert.equal(env.snapshot.holdContinuation({ sender: { id: 9 } }, 'request-next-line', () => {}), null,
        'kelanjutan dari jendela lain tidak ditahan');
    assert.deepEqual(ran, []);
    assert.equal(env.wc.listenerCount('destroyed'), 1);
    assert.equal(env.wc.listenerCount('did-start-navigation'), 1);

    const result = await first;
    assert.equal(result.ok, false);
    assert.match(result.reason, /player tidak menjawab dalam 0\.04 detik/);
    assert.deepEqual(ran, ['next', 'choice'], 'yang ditahan dijalankan sekali, berurutan');
    assert.equal(await h1, 'hasil-next');
    await h2;
    assert.equal(env.wc.listenerCount('destroyed'), 0, 'listener webContents dilepas');
    assert.equal(env.wc.listenerCount('did-start-navigation'), 0);
    assert.equal(env.hold('request-next-line', () => {}), null, 'tidak ada lagi yang ditahan');

    const lateId = env.sent[0].data.requestId;
    const second = env.snapshot.request(env.wc, () => ({ titik: 2 }));
    env.reply(lateId);
    assert.equal(env.snapshot.pendingCount(), 1, 'jawaban terlambat tidak menyelesaikan permintaan lain');
    env.reply(env.lastId());
    const ok = await second;
    assert.equal(ok.ok, true);
    assert.deepEqual(ok.value, { titik: 2 });
});

test('modul potret: kelanjutan yang tiba sebelum jawaban membuat potret diulang di titik baru, paling banyak tiga kali', async () => {
    const env = snapshotEnv();
    env.ready();
    let titik = 0;
    const ran = [];
    const once = env.snapshot.request(env.wc, () => ({ titik: ++titik }));
    env.hold('request-next-line', () => ran.push('a'));
    env.reply(env.lastId());
    assert.deepEqual(ran, ['a'], 'kelanjutan dilepas sebelum potret diulang');
    assert.equal(env.sent.length, 2, 'permintaan kedua dikirim sesudah kelanjutan dijalankan');
    env.reply(env.lastId());
    const result = await once;
    assert.equal(result.ok, true);
    assert.deepEqual(result.value, { titik: 2 }, 'potret engine diambil ulang, bukan potret titik pertama');

    const always = env.snapshot.request(env.wc, () => ({ titik: ++titik }));
    for (let i = 0; i < snapshotModule.MAX_ATTEMPTS; i++) {
        env.hold('request-next-line', () => ran.push('b' + i));
        env.reply(env.lastId());
    }
    const failed = await always;
    assert.equal(failed.ok, false);
    assert.match(failed.reason, /cerita terus bergerak selama state extension dipotret \(3 percobaan\)/);
    assert.equal(titik, 2 + snapshotModule.MAX_ATTEMPTS);
    assert.deepEqual(ran, ['a', 'b0', 'b1', 'b2']);
    assert.equal(env.snapshot.pendingCount(), 0);
});

test('modul potret: permintaan kedua untuk jendela yang sama menunggu giliran dan baru memotret saat gilirannya', async () => {
    const env = snapshotEnv();
    env.ready();
    const calls = [];
    const first = env.snapshot.request(env.wc, () => { calls.push('pertama'); return { n: 1 }; });
    const second = env.snapshot.request(env.wc, () => { calls.push('kedua'); return { n: 2 }; });
    assert.deepEqual(calls, ['pertama']);
    assert.equal(env.sent.length, 1);
    env.reply(env.lastId());
    assert.deepEqual(calls, ['pertama', 'kedua'], 'potret kedua diambil sesudah yang pertama selesai');
    env.reply(env.lastId());
    assert.deepEqual((await first).value, { n: 1 });
    assert.deepEqual((await second).value, { n: 2 });
});

test('modul potret: jawaban dari permintaan, pengirim, atau frame lain diabaikan tanpa menggagalkan yang sah', async () => {
    const env = snapshotEnv();
    env.ready();
    const pending = env.snapshot.request(env.wc, () => ({ n: 1 }));
    const id = env.lastId();
    const forged = { format: 1, namespaces: { 'uji.a': { version: 1, data: { n: 999 } } } };
    const reply = { requestId: id, ok: true, block: forged, context: SNAP_CONTEXT };
    env.snapshot.handleReply(env.event, Object.assign({}, reply, { requestId: 'lain' }));
    env.snapshot.handleReply({ sender: { id: 8 }, senderFrame: env.wc.mainFrame }, reply);
    env.snapshot.handleReply({ sender: env.wc, senderFrame: { processId: 4, routingId: 6 } }, reply);
    env.snapshot.handleReply({ sender: env.wc }, reply);
    env.snapshot.handleReply(null, reply);
    env.snapshot.handleReply(env.event, null);
    assert.equal(env.snapshot.pendingCount(), 1, 'tidak satu pun menyelesaikan atau menggagalkan permintaan');
    env.reply(id);
    const result = await pending;
    assert.equal(result.ok, true);
    assert.deepEqual(result.block.namespaces['uji.a'].data, { n: 1 });
});

for (const [label, change, pattern] of [
    ['objek sesi engine diganti', (env) => { env.marker = Object.assign({}, env.marker, { vnState: {} }); }, /sesi cerita berganti/],
    ['nomor sesi preview/gameplay berganti', (env) => { env.session = 2; }, /sesi cerita berganti/],
    ['chapter engine berganti', (env) => { env.marker = Object.assign({}, env.marker, { chapter: 'Bab Lain' }); }, /sesi cerita berganti/],
    ['catatan context diganti', (env) => { env.record = { context: {} }; }, /chapter atau dokumen player berganti/],
    ['generasi player melapor ulang', (env) => env.ready(['uji.a']), /chapter atau dokumen player berganti/]
]) {
    test(`modul potret: ${label} di antara permintaan dan jawaban menggagalkan potret`, async () => {
        const env = snapshotEnv();
        env.ready();
        const pending = env.snapshot.request(env.wc, () => ({ n: 1 }));
        change(env);
        env.reply(env.lastId());
        const result = await pending;
        assert.equal(result.ok, false);
        assert.match(result.reason, pattern);
    });
}

test('modul potret: context baru, navigasi dokumen, jendela hancur, dan kiriman gagal mengakhiri potret seketika', async () => {
    let env = snapshotEnv();
    env.ready();
    let pending = env.snapshot.request(env.wc, () => ({ n: 1 }));
    env.snapshot.contextReplaced(env.wc);
    assert.match((await pending).reason, /context chapter baru dikirim ke player/);

    env = snapshotEnv();
    env.ready();
    pending = env.snapshot.request(env.wc, () => ({ n: 1 }));
    // Bentuk detail Electron 33 dan bentuk posisi lama; navigasi hash dan subframe bukan pergantian dokumen.
    env.wc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
    env.wc.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false });
    env.wc.emit('did-start-navigation', {}, 'file:///x', true, true);
    assert.equal(env.snapshot.pendingCount(), 1);
    env.wc.emit('did-start-navigation', {}, 'file:///x', false, true);
    assert.match((await pending).reason, /player berpindah halaman/);

    env = snapshotEnv();
    env.ready();
    pending = env.snapshot.request(env.wc, () => ({ n: 1 }));
    env.wc.destroyed = true;
    env.wc.emit('destroyed');
    assert.match((await pending).reason, /jendela player ditutup selagi/);

    env = snapshotEnv();
    env.ready();
    pending = env.snapshot.request(env.wc, () => ({ n: 1 }));
    env.wc.emit('render-process-gone');
    assert.match((await pending).reason, /jendela player ditutup selagi/);

    env = snapshotEnv();
    env.ready();
    env.wc.destroyed = true;
    assert.match((await env.snapshot.request(env.wc, () => ({ n: 1 }))).reason, /jendela player sudah ditutup/);

    env = snapshotEnv({ sendThrows: true });
    env.ready();
    assert.match((await env.snapshot.request(env.wc, () => ({ n: 1 }))).reason, /gagal dikirim \(pipa putus\)/);
    assert.equal(env.snapshot.pendingCount(), 0);
    assert.equal(env.wc.listenerCount('destroyed'), 0);
});

// Pemilik potret berganti selama menunggu (review VN-06 B R2/R3), diuji pada koordinator
// sendiri, terpisah dari Ulangi Chapter: koreksi replay saja tidak boleh menutupi
// koordinator yang menjalankan kelanjutan lama atau memotret save antre untuk pemilik baru.
const OWNER_CHANGES = [
    ['objek sesi engine diganti', (env) => { env.marker = Object.assign({}, env.marker, { vnState: {} }); }],
    ['nomor sesi preview/gameplay berganti', (env) => { env.session = 2; }],
    ['chapter engine berganti', (env) => { env.marker = Object.assign({}, env.marker, { chapter: 'Bab Lain' }); }],
    ['catatan context diganti', (env) => { env.record = { context: {} }; }],
    ['generasi player melapor ulang', (env) => env.ready(['uji.a'])],
    ['context chapter baru dikirim', (env) => env.snapshot.contextReplaced(env.wc)],
    ['dokumen berpindah halaman', (env) => env.wc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })],
    ['jendela ditutup', (env) => { env.wc.destroyed = true; env.wc.emit('destroyed'); }]
];

for (const [label, change] of OWNER_CHANGES) {
    test(`modul potret: ${label} selagi menunggu menggugurkan kelanjutan yang ditahan; Promise-nya selesai dengan nilai gugur tanpa menjalankan handler`, async () => {
        const env = snapshotEnv();
        env.ready();
        const ran = [];
        const pending = env.snapshot.request(env.wc, () => ({ n: 1 }));
        const id = env.lastId();
        const gugur = { ok: false, reason: 'sesi kedaluwarsa' };
        const invoke = env.snapshot.holdContinuation({ sender: env.wc }, 'set-variable',
            () => { ran.push('set-variable'); return { ok: true }; }, gugur);
        const send = env.hold('request-next-line', () => { ran.push('request-next-line'); });
        assert.ok(invoke && send, 'keduanya ditahan');

        change(env);
        env.reply(id);   // jawaban dokumen lama, bila potretnya belum berakhir

        assert.equal((await pending).ok, false);
        assert.equal(await invoke, gugur, 'kanal invoke menerima jawaban gugur, bukan ditolak atau menggantung');
        assert.equal(await send, undefined);
        assert.deepEqual(ran, [], 'tidak satu pun dijalankan untuk pemilik yang sudah gugur');
        assert.equal(env.snapshot.pendingCount(), 0);
        assert.equal(env.wc.listenerCount('destroyed'), 0, 'listener webContents dilepas');
        assert.equal(env.hold('request-next-line', () => {}), null, 'tidak ada penahan yang tertinggal');
    });

    test(`modul potret: permintaan antre terikat pemiliknya saat diterima; ${label} sebelum gilirannya = gagal tanpa capture dan tanpa permintaan ke player`, async () => {
        const env = snapshotEnv();
        env.ready();
        const first = env.snapshot.request(env.wc, () => ({ n: 1 }));
        let captures = 0;
        const second = env.snapshot.request(env.wc, () => { captures++; return { n: 2 }; });

        change(env);
        if (env.snapshot.pendingCount()) env.reply(env.lastId());

        assert.equal((await first).ok, false);
        const queued = await second;
        assert.equal(queued.ok, false);
        assert.match(queued.reason, /sebelum state extension sempat dipotret/);
        assert.equal(captures, 0, 'capture tidak dipanggil sesudah pemiliknya gugur');
        assert.equal(env.sent.length, 1, 'tidak ada permintaan potret kedua ke player');
        assert.equal(env.snapshot.pendingCount(), 0);
    });
}

test('modul potret: batas waktu di sesi yang sama melepas kelanjutan; batas waktu sesudah sesi berganti menggugurkannya', async () => {
    const env = snapshotEnv();
    env.ready();
    const ran = [];
    const same = env.snapshot.request(env.wc, () => ({ n: 1 }));
    const kept = env.hold('request-next-line', () => { ran.push('sesi sama'); return 'jalan'; });
    assert.match((await same).reason, /player tidak menjawab dalam 0\.04 detik/);
    assert.equal(await kept, 'jalan');
    assert.deepEqual(ran, ['sesi sama']);

    const changed = env.snapshot.request(env.wc, () => ({ n: 2 }));
    const dropped = env.snapshot.holdContinuation({ sender: env.wc }, 'request-next-line', () => { ran.push('sesi lama'); }, 'gugur');
    env.marker = Object.assign({}, env.marker, { vnState: {} });
    assert.equal((await changed).ok, false);
    assert.equal(await dropped, 'gugur');
    assert.deepEqual(ran, ['sesi sama'], 'kelanjutan sesi lama tidak dijalankan pada sesi baru');
    assert.equal(env.snapshot.pendingCount(), 0);
});

test('modul potret: permintaan yang diterima sesudah sesi berganti milik sesi baru dan tetap dipotret; yang lama tidak dipindahkan kepadanya', async () => {
    const env = snapshotEnv();
    env.ready();
    const calls = [];
    const old = env.snapshot.request(env.wc, () => { calls.push('lama'); return { sesi: 'lama' }; });
    const oldQueued = env.snapshot.request(env.wc, () => { calls.push('lama antre'); return { sesi: 'lama antre' }; });
    env.marker = Object.assign({}, env.marker, { vnState: {} });
    const fresh = env.snapshot.request(env.wc, () => { calls.push('baru'); return { sesi: 'baru' }; });

    env.reply(env.sent[0].data.requestId);
    assert.match((await old).reason, /sesi cerita berganti selagi/);
    assert.match((await oldQueued).reason, /sesi cerita berganti sebelum/);
    assert.equal(env.sent.length, 2, 'permintaan sesi baru dikirim sesudah yang lama gugur');
    env.reply(env.lastId());
    const result = await fresh;
    assert.equal(result.ok, true);
    assert.deepEqual(result.value, { sesi: 'baru' });
    assert.deepEqual(calls, ['lama', 'baru']);
});

for (const [label, extra, pattern] of [
    ['player menolak dengan alasan', { ok: false, reason: 'serialize() melempar' }, /^serialize\(\) melempar$/],
    ['player menolak tanpa alasan', { ok: false, reason: '' }, /player tidak menyebut alasannya/],
    ['alasan sangat panjang dipotong', { ok: false, reason: 'x'.repeat(1000) }, /^x{397}\.\.\.$/],
    ['jawaban menyebut chapter lain', { context: { storyTitle: 'Novel', chapter: 'Bab Lain' } }, /menyebut chapter lain/],
    ['blok tidak sah', { block: { format: 1, namespaces: { 'uji.a': { version: 0, data: {} } } } },
        /potret dari player tidak sah: versi namespace uji\.a/],
    ['namespace yang dinyatakan siap hilang', { block: { format: 1, namespaces: {} } }, /namespace uji\.a tidak ada di potret/],
    ['namespace yang tidak pernah dinyatakan', {
        block: { format: 1, namespaces: { 'uji.a': { version: 1, data: {} }, 'uji.b': { version: 1, data: {} } } }
    }, /namespace uji\.b tidak pernah dinyatakan siap/]
]) {
    test(`modul potret: ${label} tidak dianggap potret sah`, async () => {
        const env = snapshotEnv();
        env.ready();
        const pending = env.snapshot.request(env.wc, () => ({ n: 1 }));
        env.reply(env.lastId(), extra);
        const result = await pending;
        assert.equal(result.ok, false);
        assert.match(result.reason, pattern);
    });
}

test('modul potret: klaim namespace dari ready menentukan perlu-tidaknya potret; klaim tak terbaca bukan "tanpa state"', async () => {
    const env = snapshotEnv();
    assert.equal(env.snapshot.needsSnapshot(env.wc), false, 'belum ada ready');
    assert.match((await env.snapshot.request(env.wc, () => ({}))).reason, /player belum melaporkan state extension/);
    env.snapshot.noteReady(env.wc, undefined);
    assert.equal(env.snapshot.needsSnapshot(env.wc), false, 'player lama tanpa laporan');
    env.ready([]);
    assert.equal(env.snapshot.needsSnapshot(env.wc), false, 'tanpa namespace');

    for (const bad of [['Uji A'], ['uji.a', 'uji.a'], 'uji.a']) {
        env.snapshot.noteReady(env.wc, { extensionState: { namespaces: bad } });
        assert.equal(env.snapshot.needsSnapshot(env.wc), true, 'laporan tak terbaca tetap butuh potret: ' + JSON.stringify(bad));
        const result = await env.snapshot.request(env.wc, () => ({}));
        assert.match(result.reason, /daftar state extension yang tidak dapat dibaca/);
    }

    env.ready(['uji.a']);
    assert.equal(env.snapshot.needsSnapshot(env.wc), true);
    env.record = { context: {} };
    assert.equal(env.snapshot.needsSnapshot(env.wc), false, 'klaim milik catatan context lama gugur');
    env.ready(['uji.a']);
    const thrown = await env.snapshot.request(env.wc, () => { throw new Error('potret engine rusak'); });
    assert.equal(thrown.ok, false);
    assert.equal(thrown.captureError.message, 'potret engine rusak');
    const empty = await env.snapshot.request(env.wc, () => null);
    assert.equal(empty.empty, true);
    assert.equal(env.sent.length, 0, 'tidak ada permintaan ke player bila potret engine tidak ada');
});

// ============================================================================
// Save dan restore lewat jalur produk
// ============================================================================

test('dua namespace dan versinya ikut save manual; muat dari dalam game memulihkan sebelum ready dan command produk memakai state itu', async (t) => {
    const { boot, saves } = await bootStory(t);
    assert.deepEqual(storyEvents(boot), [
        'init:uji.skor',
        'restore:uji.skor:{"skor":0,"terakhir":""}:initial',
        'restore:uji.jejak:{"dilihat":0}:initial',
        'ready',
        'payload:dialogue:Satu',
        'dialog:Satu'
    ], 'state awal dipulihkan sesudah init, sebelum ready dan payload pertama');
    assert.deepEqual(readyEnvelopes(boot), [{ extensionState: { namespaces: ['uji.skor', 'uji.jejak'] } }]);

    await click(boot);   // Satu -> tambah 5 -> Dua
    assert.equal(boot.core.getState().currentVNIndex, 2);
    await saveSlot(boot, 1);
    assert.deepEqual(messages(boot, 'vn-engine:save-success'), [1]);
    assert.deepEqual(requests(boot).map((r) => [r.storyTitle, r.chapter]), [[boot.paths.novelTitle, CHAPTER]]);
    const saved = saves.read(1);
    assert.equal(saved.index, 2);
    assert.equal(saved.savedBy, 'manual');
    assert.deepEqual(saved.extensionState, {
        format: 1,
        namespaces: {
            'uji.skor': { version: 1, data: { skor: 5, terakhir: 'Dua' } },
            'uji.jejak': { version: 3, data: { dilihat: 2 } }
        }
    });
    const bytes = saves.bytes(1);

    await click(boot);   // Dua -> tambah 7 -> Tiga: state berubah sesudah save
    assert.ok(boot.timeline.includes('command:tambah_skor:12'));
    const docs = boot.documentCount();
    const mark = boot.timeline.length;
    await loadSlot(boot, 1);
    assert.equal(boot.documentCount(), docs + 1, 'muat save memuat dokumen player baru');
    assert.equal(boot.contextSends.length, 2);
    assert.deepEqual(boot.timeline.slice(mark), [
        'init:uji.skor',
        'restore:uji.skor:{"skor":5,"terakhir":"Dua"}:save',
        'restore:uji.jejak:{"dilihat":2}:save',
        'ready',
        'payload:dialogue:Dua',
        'dialog:Dua'
    ], 'state dari save dipulihkan sebelum ready dan sebelum payload pertama sesudah muat');

    await click(boot);   // Dua -> tambah 7 -> Tiga, dari state yang dipulihkan
    assert.deepEqual(boot.timeline.slice(mark + 6), [
        'payload:custom:tambah_skor', 'command:tambah_skor:12', 'payload:dialogue:Tiga', 'dialog:Tiga'
    ], 'command produk memakai skor yang dipulihkan (5 + 7), bukan state awal (7) atau state sebelum muat (19)');
    assert.equal(saves.bytes(1), bytes, 'memuat tidak menulis ulang berkas save');
    assert.deepEqual(plain(boot.contextSends.at(-1).extensionState), saved.extensionState,
        'restore menerima salinan: perubahan state sesudahnya tidak ikut ke blok yang dipegang main untuk Coba Lagi');
});

test('quick save dan muat dari hub memakai jalur potret yang sama', async (t) => {
    const { boot, saves } = await bootStory(t);
    await click(boot);
    await saveSlot(boot, 'quick');
    assert.deepEqual(messages(boot, 'vn-engine:save-success'), ['quick']);
    const quick = saves.read('quick');
    assert.equal(quick.savedBy, 'quick');
    assert.deepEqual(quick.extensionState.namespaces['uji.skor'], { version: 1, data: { skor: 5, terakhir: 'Dua' } });

    await click(boot);
    const mark = boot.timeline.length;
    boot.sendFromRenderer('vn-engine:load-game-from-hub', { storyTitle: boot.paths.novelTitle, slotId: 'quick' });
    await boot.settle();
    await click(boot);
    assert.deepEqual(boot.timeline.slice(mark).filter((x) => x.startsWith('restore:uji.skor') || x.startsWith('command:')), [
        'restore:uji.skor:{"skor":5,"terakhir":"Dua"}:save',
        'command:tambah_skor:12'
    ]);
});

test('autosave di batas fase memotret engine dan extension di titik yang sama, lalu dapat dimuat tanpa command berulang', async (t) => {
    const script = [
        { type: 'dialogue', text: 'Satu' },
        { type: 'custom', command: 'tambah_skor', params: '5' },
        { type: 'phase', name: 'Fase B' },
        { type: 'dialogue', text: 'Dua' },
        { type: 'custom', command: 'tambah_skor', params: '7' },
        { type: 'dialogue', text: 'Tiga' }
    ];
    const { boot, saves } = await bootStory(t, { script });
    assert.equal(saves.exists('auto'), false);
    await click(boot);   // Satu -> tambah 5 -> Fase B (autosave) -> Dua
    const auto = saves.read('auto');
    assert.equal(auto.savedBy, 'auto');
    assert.equal(auto.index, 3, 'titik engine: sesudah fase diserap, sebelum "Dua" dikirim');
    assert.deepEqual(auto.extensionState.namespaces['uji.skor'].data, { skor: 5, terakhir: 'Satu' },
        'titik extension yang sama: command +5 sudah jalan, "Dua" belum tampil');
    assert.deepEqual(auto.extensionState.namespaces['uji.jejak'].data, { dilihat: 1 });
    assert.deepEqual(messages(boot, 'vn-engine:save-success'), [], 'autosave tidak berbunyi ke pemain');

    await click(boot);   // Dua -> tambah 7 -> Tiga
    const mark = boot.timeline.length;
    await loadSlot(boot, 'auto');
    await click(boot);
    assert.deepEqual(boot.timeline.slice(mark).filter((x) => x.startsWith('restore:') || x.startsWith('payload:') ||
        x.startsWith('command:')), [
        'restore:uji.skor:{"skor":5,"terakhir":"Satu"}:save',
        'restore:uji.jejak:{"dilihat":1}:save',
        'payload:dialogue:Dua',
        'payload:custom:tambah_skor',
        'command:tambah_skor:12',
        'payload:dialogue:Tiga'
    ]);
});

test('save lama tanpa blok extensionState dimuat dengan state awal yang dinyatakan extension', async (t) => {
    const { boot, saves } = await bootStory(t);
    await click(boot);
    await saveSlot(boot, 1);
    const lama = saves.read(1);
    delete lama.extensionState;
    saves.write(2, lama);
    const bytes = saves.bytes(2);

    await click(boot);
    const mark = boot.timeline.length;
    await loadSlot(boot, 2);
    assert.deepEqual(boot.timeline.slice(mark), [
        'init:uji.skor',
        'restore:uji.skor:{"skor":0,"terakhir":""}:initial',
        'restore:uji.jejak:{"dilihat":0}:initial',
        'ready',
        'payload:dialogue:Dua',
        'dialog:Dua'
    ]);
    assert.equal(Object.prototype.hasOwnProperty.call(boot.contextSends.at(-1), 'extensionState'), false,
        'tidak ada blok, bukan blok kosong');
    await click(boot);
    assert.ok(boot.timeline.slice(mark).includes('command:tambah_skor:7'), 'mulai dari state awal: 0 + 7');
    assert.equal(saves.bytes(2), bytes);
});

for (const [label, mutate, pattern] of [
    ['null', (s) => { s.extensionState = null; }, /State extension di dalam berkas save rusak \(blok state extension bukan objek\)/],
    ['namespaces berupa array', (s) => { s.extensionState = { format: 1, namespaces: [] }; }, /daftar namespace state extension bukan objek/],
    ['versi bukan bilangan bulat', (s) => { s.extensionState.namespaces['uji.skor'].version = 1.5; },
        /versi namespace uji\.skor harus bilangan bulat/],
    ['kunci tak dikenal', (s) => { s.extensionState.namespaces['uji.skor'].lain = 1; }, /membawa kunci tak dikenal "lain"/],
    ['format lebih baru', (s) => { s.extensionState.format = 2; }, /dibuat aplikasi versi lebih baru .*Perbarui aplikasinya dulu/],
    ['namespace __proto__', (s) => JSON.stringify(s).replace('"namespaces":{', '"namespaces":{"__proto__":{"version":1,"data":{"tercemar":1}},'),
        /nama namespace "__proto__" tidak sah/]
]) {
    test(`blok state extension di save yang rusak (${label}) ditolak main sebelum sesi diganti; berkas dan posisi tidak berubah`, async (t) => {
        const { boot, saves } = await bootStory(t);
        await click(boot);
        await saveSlot(boot, 1);
        const broken = saves.read(1);
        const raw = mutate(broken);
        saves.write(2, typeof raw === 'string' ? raw : broken);
        const bytes = saves.bytes(2);
        await click(boot);
        assert.equal(boot.core.getState().currentVNIndex, 4);
        const reloads = boot.reloads.length;

        await loadSlot(boot, 2);
        const errors = messages(boot, 'vn-engine:load-error');
        assert.equal(errors.length, 1);
        assert.match(errors[0].error, pattern);
        assert.equal(boot.reloads.length, reloads, 'player tidak dimuat ulang');
        assert.equal(boot.core.getState().currentVNIndex, 4, 'posisi pemain tetap');
        assert.equal(saves.bytes(2), bytes);
        assert.equal(({}).tercemar, undefined);
    });
}

test('migrasi eksplisit: data versi lama dimigrasikan, divalidasi, dipulihkan, dan berkas save asal tidak ditulis ulang', async (t) => {
    const { boot, saves } = await bootStory(t);
    await click(boot);
    await saveSlot(boot, 1);
    const original = saves.bytes(1);
    boot.writeNovelFile(CH + 'a-skor.js', skorJs({
        version: 2,
        migrate: "function (data, from) { __trace('migrate:dari-' + from); return { skor: data.skor * 10, terakhir: data.terakhir }; }"
    }));
    const mark = boot.timeline.length;
    await loadSlot(boot, 1);
    assert.deepEqual(boot.timeline.slice(mark), [
        'init:uji.skor',
        'migrate:dari-1',
        'restore:uji.skor:{"skor":50,"terakhir":"Dua"}:save:migrasi-dari-1',
        'restore:uji.jejak:{"dilihat":2}:save',
        'ready',
        'payload:dialogue:Dua',
        'dialog:Dua'
    ]);
    assert.equal(saves.bytes(1), original, 'berkas save asal tidak ditulis ulang saat dimuat');

    await click(boot);
    assert.ok(boot.timeline.slice(mark).includes('command:tambah_skor:57'));
    await saveSlot(boot, 2);
    assert.deepEqual(saves.read(2).extensionState.namespaces['uji.skor'], { version: 2, data: { skor: 57, terakhir: 'Tiga' } });
    assert.equal(saves.bytes(1), original);
});

const RESTORE_FAILURES = [
    {
        label: 'versi state di save lebih baru dari extension',
        save: (s) => { s.extensionState.namespaces['uji.skor'].version = 9; },
        pattern: /State "uji\.skor" di save versi 9, extension ini baru mengenal versi 1\. Perbarui extension-nya/,
        beforeCode: true
    },
    {
        label: 'namespace di save tanpa extension pemilik',
        save: (s) => { s.extensionState.namespaces['uji.hilang'] = { version: 1, data: { n: 1 } }; },
        pattern: /Save membawa state "uji\.hilang", tetapi tidak ada extension aktif yang memilikinya/,
        beforeCode: true
    },
    {
        label: 'versi lama tanpa migrate',
        file: skorJs({ version: 2 }),
        pattern: /State "uji\.skor" di save versi 1, extension ini versi 2 tanpa migrate\(\)/,
        beforeCode: true
    },
    {
        label: 'migrate melempar',
        file: skorJs({ version: 2, migrate: "function () { throw new Error('migrasi rusak'); }" }),
        pattern: /Migrasi state "uji\.skor" dari versi 1 gagal: migrasi rusak/
    },
    {
        label: 'hasil migrate bukan data',
        file: skorJs({ version: 2, migrate: 'function (data) { return { skor: data.skor, hitung: function () {} }; }' }),
        pattern: /Hasil migrasi tidak sah: uji\.skor \(hasil migrasi\)\.hitung: fungsi bukan data/
    },
    {
        label: 'restore melempar',
        file: skorJs({ restore: "throw new Error('restore rusak');" }),
        pattern: /Pemulihan state "uji\.skor" gagal: restore rusak/
    },
    {
        label: 'restore menolak',
        file: skorJs({ restoreReturn: "return Promise.reject(new Error('restore menolak'));" }),
        pattern: /Pemulihan state "uji\.skor" gagal: restore menolak/
    },
    {
        label: 'restore tidak pernah selesai',
        file: skorJs({ restoreReturn: 'return new Promise(function () {});' }),
        pattern: /Pemulihan state "uji\.skor" tidak selesai dalam 15 detik/,
        wait: 15000
    }
];

for (const variant of RESTORE_FAILURES) {
    test(`pemulihan gagal (${variant.label}): cerita tertahan tanpa Lanjutkan, save sehat utuh, Coba Lagi memakai instance bersih`, async (t) => {
        const { boot, saves } = await bootStory(t);
        await click(boot);
        await saveSlot(boot, 1);
        let slot = 1;
        if (variant.save) {
            const s = saves.read(1);
            variant.save(s);
            saves.write(2, s);
            slot = 2;
        }
        if (variant.file) boot.writeNovelFile(CH + 'a-skor.js', variant.file);
        const bytes = saves.bytes(slot);
        const healthy = saves.bytes(1);
        await click(boot);   // state berubah sesudah save
        const readyBefore = boot.readySent();
        const mark = boot.timeline.length;
        await loadSlot(boot, slot);
        if (variant.wait) {
            await boot.advance(2000);
            const waiting = boot.bootOverlay();
            assert.equal(waiting.dataset.bootState, 'loading');
            assert.match(boot.overlayText(waiting), /Memulihkan state extension "a-skor\.js"/);
            await boot.advance(variant.wait - 2000);
        }

        const after = boot.timeline.slice(mark);
        assert.equal(boot.readySent(), readyBefore, 'tidak ada ready: ' + JSON.stringify(after));
        assert.ok(!after.some((x) => x.startsWith('payload:')), 'tidak ada payload cerita: ' + JSON.stringify(after));
        if (variant.beforeCode) {
            assert.ok(!after.some((x) => x.startsWith('restore:') || x.startsWith('migrate')),
                'ditolak sebelum kode extension memulihkan apa pun: ' + JSON.stringify(after));
        }
        const overlay = boot.bootOverlay();
        assert.equal(overlay.dataset.bootState, 'failed');
        const text = boot.overlayText(overlay);
        assert.match(text, variant.pattern);
        assert.match(text, /State extension tidak dapat dipulihkan/);
        assert.equal(boot.bootButton('continue'), null, 'tidak ada jalan lanjut dengan state awal');
        assert.throws(() => boot.clickBootAction('continue'), /Tombol boot tidak ada/);
        assert.ok(boot.bootButton('retry'));
        assert.ok(boot.bootButton('leave'));
        assert.equal(boot.registry.has('command', 'tambah_skor'), false, 'generasi yang gagal dibongkar utuh');
        assert.equal(boot.core.extensionStateSnapshot.needsSnapshot(boot.sender), false, 'boot yang gagal tidak mengklaim state');
        assert.equal(saves.bytes(slot), bytes);
        assert.equal(saves.bytes(1), healthy);

        // Isi save-nya sendiri yang tidak cocok; Coba Lagi memberi hasil yang sama.
        if (variant.save) return;
        boot.writeNovelFile(CH + 'a-skor.js', skorJs());
        const docs = boot.documentCount();
        const retryMark = boot.timeline.length;
        boot.clickBootAction('retry');
        await boot.settle();
        assert.equal(boot.documentCount(), docs + 1, 'dokumen baru, instance bersih');
        assert.deepEqual(boot.timeline.slice(retryMark), [
            'init:uji.skor',
            'restore:uji.skor:{"skor":5,"terakhir":"Dua"}:save',
            'restore:uji.jejak:{"dilihat":2}:save',
            'ready',
            'payload:dialogue:Dua',
            'dialog:Dua'
        ]);
        await click(boot);
        assert.ok(boot.timeline.slice(retryMark).includes('command:tambah_skor:12'));
        assert.equal(saves.bytes(1), healthy);
    });
}

const TANPA_INITIAL = `VNExtension.define({ state: { namespace: 'uji.x', version: 1,
    serialize: function () { return {}; }, restore: function () {} } });
`;
const INITIAL_FUNGSI = `VNExtension.define({ state: { namespace: 'uji.x', version: 1, initial: { f: function () {} },
    serialize: function () { return {}; }, restore: function () {} } });
`;
const TANPA_RESTORE = `VNExtension.define({ state: { namespace: 'uji.x', version: 1, initial: {},
    serialize: function () { return {}; } } });
`;

for (const [label, file, pattern] of [
    ['namespace kembar', skorJs(), /Namespace state "uji\.skor" sudah dipakai extension "a-skor\.js"/],
    ['versi pecahan', skorJs({ namespace: 'uji.lain', version: 1.5 }), /Versi state "uji\.lain" harus bilangan bulat 1 atau lebih, bukan 1\.5/],
    ['namespace tidak sah', skorJs({ namespace: 'Uji Lain' }), /Namespace state "Uji Lain" tidak sah/],
    ['namespace __proto__', skorJs({ namespace: '__proto__' }), /Namespace state "__proto__" tidak sah/],
    ['tanpa initial', TANPA_INITIAL, /wajib menyatakan initial/],
    ['initial bukan data', INITIAL_FUNGSI, /initial tidak sah: uji\.x \(initial\)\.f: fungsi bukan data/],
    ['tanpa restore', TANPA_RESTORE, /wajib punya fungsi serialize\(\) dan restore\(\)/]
]) {
    test(`deklarasi state ditolak sebagai kegagalan berkasnya (${label}); pemilik namespace yang sah tetap aktif`, async (t) => {
        const boot = createExtensionBoot({ script: SCRIPT, files: { [CH + 'a-skor.js']: skorJs(), [CH + 'b-salah.js']: file } });
        t.after(() => boot.cleanup());
        const saves = attachSaves(boot);
        boot.sendChapterContext();
        await boot.settle();

        const overlay = boot.bootOverlay();
        assert.equal(overlay.dataset.bootState, 'failed');
        const text = boot.overlayText(overlay);
        assert.match(text, /b-salah\.js melempar error saat dimuat/);
        assert.match(text, pattern);
        assert.equal(boot.readySent(), 0);
        // Bukan kegagalan state: pemain tetap boleh memilih lanjut tanpa berkas itu.
        boot.clickBootAction('continue');
        await boot.settle();
        assert.deepEqual(readyEnvelopes(boot), [{ extensionState: { namespaces: ['uji.skor'] } }]);
        await saveSlot(boot, 1);
        assert.deepEqual(Object.keys(saves.read(1).extensionState.namespaces), ['uji.skor']);
    });
}

for (const [mode, pattern] of [
    ['throw', /serialize\(\) melempar error: serialize rusak/],
    ['promise', /serialize\(\) harus mengembalikan data langsung, bukan Promise/],
    ['fungsi', /uji\.skor\.hitung: fungsi bukan data/],
    ['siklus', /uji\.skor\.diri: referensi melingkar/]
]) {
    test(`serialize gagal (${mode}): manual dan quick gagal terbaca tanpa menimpa slot; autosave gagal terdiagnosis tanpa menghentikan cerita`, async (t) => {
        const script = [
            { type: 'phase', name: 'Fase A' },
            { type: 'dialogue', text: 'Satu' },
            { type: 'custom', command: 'tambah_skor', params: '5' },
            { type: 'dialogue', text: 'Dua' },
            { type: 'phase', name: 'Fase B' },
            { type: 'dialogue', text: 'Tiga' }
        ];
        const { boot, saves } = await bootStory(t, { script });
        assert.equal(saves.read('auto').index, 1, 'prasyarat: autosave sehat di batas Fase A');
        await click(boot);   // Satu -> tambah 5 -> Dua
        await saveSlot(boot, 1);
        await saveSlot(boot, 'quick');
        const before = { manual: saves.bytes(1), quick: saves.bytes('quick'), auto: saves.bytes('auto') };

        boot.sandbox.window.__serializeMode = mode;
        await saveSlot(boot, 1);
        await saveSlot(boot, 'quick');
        const errors = messages(boot, 'vn-engine:save-error');
        assert.deepEqual(errors.map((e) => e.slotId), [1, 'quick']);
        for (const e of errors) {
            assert.match(e.error, /^State extension tidak dapat disimpan: /);
            assert.match(e.error, pattern);
            assert.match(e.error, /Slot ini tidak diubah\.$/);
        }
        assert.deepEqual(messages(boot, 'vn-engine:save-success'), [1, 'quick'], 'cuma dua save sehat sebelumnya');

        await click(boot);   // Dua -> Fase B (autosave gagal) -> Tiga
        assert.equal(boot.shownDialogue.filter((x) => x === 'Tiga').length, 1, 'cerita jalan terus tepat sekali');
        assert.equal(boot.core.getState().currentVNIndex, 5);
        assert.equal(boot.core.extensionStateSnapshot.pendingCount(), 0);
        assert.deepEqual({ manual: saves.bytes(1), quick: saves.bytes('quick'), auto: saves.bytes('auto') }, before);
    });
}

test('potret di player adalah salinan lepas dari state hidup extension', async (t) => {
    const { boot } = await bootStory(t);
    await click(boot);
    const captured = boot.loader.captureState();
    assert.equal(captured.ok, true);
    const before = JSON.stringify(captured.block);
    await click(boot);   // command mengubah objek state yang dikembalikan serialize()
    assert.ok(boot.timeline.includes('command:tambah_skor:12'));
    assert.equal(JSON.stringify(captured.block), before);
    assert.equal(plain(captured.block).namespaces['uji.skor'].data.skor, 5);
});

// ============================================================================
// Batas potret lintas proses dan antrean
// ============================================================================

test('kelanjutan yang dikirim renderer sebelum menjawab membuat potret diulang; save tidak mencampur dua titik permainan', async (t) => {
    const { boot, saves } = await bootStory(t);
    // Klik dari "Satu" sudah tiba di main: baris custom terkirim tapi belum dijalankan renderer.
    boot.deliverToMainNow('vn-engine:request-next-line');
    assert.equal(boot.core.getState().currentVNIndex, 1);
    // Permintaan simpan tiba di main pada titik itu, sebelum renderer menjalankan +5.
    boot.deliverToMainNow('vn-engine:save-game', { slotId: 1 });
    assert.equal(requests(boot).length, 1);
    await boot.settle();

    assert.equal(requests(boot).length, 2, 'potret pertama dibuang dan diulang sekali');
    assert.deepEqual(messages(boot, 'vn-engine:save-success'), [1]);
    const saved = saves.read(1);
    assert.equal(saved.index, 2, 'titik engine diambil ulang sesudah kelanjutan yang ditahan dijalankan');
    assert.deepEqual(saved.extensionState.namespaces['uji.skor'].data, { skor: 5, terakhir: 'Dua' });
    assert.deepEqual(boot.timeline.filter((x) => x.startsWith('command:')), ['command:tambah_skor:5'], 'command berjalan sekali');
    assert.deepEqual(boot.shownDialogue, ['Satu', 'Dua'], 'tidak ada baris yang terlewat atau berulang');

    // Dari sisi pemain: memuatnya tidak menjalankan +5 untuk kedua kalinya.
    const mark = boot.timeline.length;
    await loadSlot(boot, 1);
    await click(boot);
    assert.deepEqual(boot.timeline.slice(mark).filter((x) => x.startsWith('command:')), ['command:tambah_skor:12']);
});

test('save manual dan quick yang tiba bersamaan mengantre: potret kedua diambil sesudah yang pertama selesai', async (t) => {
    const { boot, saves } = await bootStory(t);
    await click(boot);
    boot.deliverToMainNow('vn-engine:save-game', { slotId: 1 });
    boot.deliverToMainNow('vn-engine:save-game', { slotId: 'quick' });
    assert.equal(requests(boot).length, 1, 'permintaan kedua belum memotret apa pun');
    await boot.settle();
    assert.equal(requests(boot).length, 2);
    assert.deepEqual(messages(boot, 'vn-engine:save-success'), [1, 'quick']);
    assert.deepEqual(saves.read(1).extensionState, saves.read('quick').extensionState);
    assert.equal(saves.read('quick').index, 2);
});

// Pasangan test di atas (sesi sama, dua save sama-sama berhasil). Pemilik save diikat saat
// permintaan DITERIMA, juga yang masih antre (review VN-06 B R3): save yang diminta sebelum
// Ulangi Chapter tidak boleh dipotret dari sesi sesudahnya lalu ditulis sebagai sukses.
test('save yang mengantre sebelum Ulangi Chapter terikat sesi asalnya: gagal tanpa dipotret, slot sehat utuh; save sesi baru berhasil', async (t) => {
    const { boot, saves } = await bootStory(t, { script: SCRIPT_POLOS });
    await saveSlot(boot, 1);
    const healthy = saves.bytes(1);
    const sent = requests(boot).length;

    boot.deliverToMainNow('vn-engine:save-game', { slotId: 1 });
    boot.deliverToMainNow('vn-engine:save-game', { slotId: 2 });
    assert.equal(requests(boot).length, sent + 1, 'save kedua antre, belum dipotret');
    boot.deliverToMainNow('vn-engine:replay-chapter');
    await boot.settle();

    assert.equal(boot.core.extensionStateSnapshot.pendingCount(), 0);
    assert.equal(requests(boot).length, sent + 1, 'save antre tidak pernah dipotret dari sesi replay');
    assert.equal(saves.bytes(1), healthy, 'slot sehat tidak ditimpa');
    assert.equal(saves.exists(2), false, 'slot kosong tetap kosong');
    assert.deepEqual(messages(boot, 'vn-engine:save-success'), [1], 'cuma save sehat sebelum replay');
    const errors = messages(boot, 'vn-engine:save-error');
    assert.deepEqual(errors.map((e) => e.slotId), [1, 2]);
    errors.forEach((e) => assert.match(e.error, /State extension tidak dapat disimpan: .*\. Slot ini tidak diubah\./));
    assert.match(errors[1].error, /sebelum state extension sempat dipotret/);

    await saveSlot(boot, 2);
    assert.deepEqual(messages(boot, 'vn-engine:save-success'), [1, 2], 'permintaan sesi baru dilayani sesi baru');
    assert.equal(saves.read(2).index, 0);
    assert.deepEqual(saves.read(2).extensionState.namespaces['uji.skor'].data, { skor: 0, terakhir: 'Satu' });
});

test('jawaban basi, asing, atau dari frame lain tidak menyelesaikan potret lewat handler IPC produk', async (t) => {
    const { boot, saves } = await bootStory(t);
    boot.sender.mainFrame = { processId: 7, routingId: 1 };
    const reply = boot.mainHandlers['vn-engine:extension-state-reply'];
    const snapshot = boot.core.extensionStateSnapshot;
    const forged = {
        format: 1,
        namespaces: {
            'uji.skor': { version: 1, data: { skor: 999, terakhir: 'PALSU' } },
            'uji.jejak': { version: 3, data: { dilihat: 999 } }
        }
    };
    const context = { storyTitle: boot.paths.novelTitle, chapter: CHAPTER };

    boot.deliverToMainNow('vn-engine:save-game', { slotId: 1 });
    const [request] = requests(boot);
    const answer = { requestId: request.requestId, ok: true, block: forged, context };
    reply({ sender: boot.sender, senderFrame: boot.sender.mainFrame }, Object.assign({}, answer, { requestId: 'bukan-permintaan' }));
    reply({ sender: { id: 99 }, senderFrame: boot.sender.mainFrame }, answer);
    reply({ sender: boot.sender, senderFrame: { processId: 7, routingId: 2 } }, answer);
    reply({ sender: boot.sender }, answer);
    assert.equal(snapshot.pendingCount(), 1, 'tidak satu pun menyelesaikan atau menggagalkan permintaan');
    assert.equal(saves.exists(1), false);
    await boot.settle();
    assert.deepEqual(messages(boot, 'vn-engine:save-success'), [1]);
    assert.deepEqual(saves.read(1).extensionState.namespaces['uji.skor'].data, { skor: 0, terakhir: 'Satu' });

    // Jawaban permintaan yang sudah selesai diulang selagi permintaan kedua menunggu.
    boot.deliverToMainNow('vn-engine:save-game', { slotId: 2 });
    reply({ sender: boot.sender, senderFrame: boot.sender.mainFrame }, answer);
    assert.equal(snapshot.pendingCount(), 1, 'jawaban basi tidak menyelesaikan permintaan kedua');
    await boot.settle();
    assert.deepEqual(messages(boot, 'vn-engine:save-success'), [1, 2]);
    assert.equal(saves.read(2).extensionState.namespaces['uji.skor'].data.skor, 0);
});

// Kelanjutan yang ditahan milik pemilik potret: dokumen dan sesi tempat ia dikirim. Bila
// pemilik itu gugur selama menunggu, kelanjutannya GUGUR, tidak dijalankan di dokumen atau
// sesi penggantinya (review VN-06 B R2). Oracle lama di sini menuntut kebalikannya
// ("dijalankan tepat sekali sesudah dilepas"), dan itulah yang membuat satu klik sebelum
// Ulangi Chapter memajukan sesi baru. Kontrol sesi yang sama ada di test sesudah ini.
for (const [label, change, reasonPattern, live] of [
    ['context chapter baru dikirim ke dokumen itu', (boot) => boot.sendChapterContext(), /context chapter baru dikirim ke player/, true],
    ['dokumen player berpindah halaman', (boot) => {
        boot.emitSender('did-start-navigation', { url: PLAYER_URL + '#x', isMainFrame: true, isSameDocument: true });
        assert.equal(boot.core.extensionStateSnapshot.pendingCount(), 1, 'navigasi di dokumen yang sama bukan pergantian');
        boot.emitSender('did-start-navigation', { url: PLAYER_URL, isMainFrame: true, isSameDocument: false });
    }, /player berpindah halaman/, true],
    // Ulangi Chapter kini memuat ulang dokumennya (R1). Di harness navigasinya tiba lebih
    // dulu; di Electron jawaban dokumen lama bisa mendahuluinya. Keduanya sebab yang sah.
    ['sesi cerita berganti (ulang chapter)', (boot) => boot.deliverToMainNow('vn-engine:replay-chapter'),
        /player berpindah halaman|sesi cerita berganti/, true],
    ['jendela ditutup', (boot) => boot.destroySender(), null, false]
]) {
    test(`potret yang menunggu gagal bila ${label}; kelanjutan yang ditahan gugur, tidak dijalankan; slot sehat utuh`, async (t) => {
        const { boot, saves } = await bootStory(t, { script: SCRIPT_POLOS });
        await saveSlot(boot, 1);
        const healthy = saves.bytes(1);
        assert.equal(boot.core.getState().currentVNIndex, 0);

        boot.deliverToMainNow('vn-engine:save-game', { slotId: 1 });
        boot.deliverToMainNow('vn-engine:request-next-line');
        assert.equal(boot.core.getState().currentVNIndex, 0, 'kelanjutan ditahan selama potret menunggu');
        assert.equal(boot.core.extensionStateSnapshot.pendingCount(), 1);

        change(boot);
        await boot.settle();

        assert.equal(boot.core.extensionStateSnapshot.pendingCount(), 0, 'penahan berakhir');
        assert.equal(boot.core.getState().currentVNIndex, 0,
            'kelanjutan milik dokumen atau sesi yang sudah gugur tidak dijalankan di penggantinya');
        assert.ok(!boot.shownDialogue.includes('Dua'), 'baris berikutnya tidak pernah dikirim untuk klik itu');
        assert.equal(saves.bytes(1), healthy, 'slot sehat tidak ditimpa');
        const errors = messages(boot, 'vn-engine:save-error');
        if (reasonPattern) {
            assert.equal(errors.length, 1);
            assert.match(errors[0].error, reasonPattern);
        } else {
            assert.equal(errors.length, 0, 'jendela yang sudah ditutup tidak dikirimi apa pun');
        }
        assert.deepEqual(messages(boot, 'vn-engine:save-success'), [1], 'cuma save sehat yang pertama');

        if (live) {
            // Penahan tidak tertinggal: input baru dari dokumen yang tampil berjalan biasa.
            await click(boot);
            assert.equal(boot.core.getState().currentVNIndex, 1);
            assert.equal(boot.shownDialogue.at(-1), 'Dua');
        }
    });
}

test('kontrol sesi sama: kelanjutan yang ditahan dijalankan tepat sekali sesudah jawaban, lalu potret diulang di titik baru', async (t) => {
    const { boot, saves } = await bootStory(t, { script: SCRIPT_POLOS });
    boot.deliverToMainNow('vn-engine:save-game', { slotId: 1 });
    boot.deliverToMainNow('vn-engine:request-next-line');
    assert.equal(boot.core.getState().currentVNIndex, 0, 'ditahan selama potret menunggu');
    await boot.settle();

    assert.equal(boot.core.extensionStateSnapshot.pendingCount(), 0);
    assert.equal(boot.core.getState().currentVNIndex, 1, 'kelanjutan sesi yang sama dijalankan tepat sekali');
    assert.deepEqual(boot.shownDialogue, ['Satu', 'Dua']);
    assert.equal(requests(boot).length, 2, 'potret pertama dibuang dan diulang di titik baru');
    assert.deepEqual(messages(boot, 'vn-engine:save-success'), [1]);
    assert.deepEqual(messages(boot, 'vn-engine:save-error'), []);
    const saved = saves.read(1);
    assert.equal(saved.index, 1);
    assert.deepEqual(saved.extensionState.namespaces['uji.skor'].data, { skor: 0, terakhir: 'Dua' },
        'engine dan extension dipotret di titik yang sama sesudah kelanjutan berjalan');
});

test('set-variable yang ditahan: sesi sama menjawab ok, sesudah Ulangi Chapter menjawab "sesi kedaluwarsa" tanpa menulis sesi baru', async (t) => {
    const { boot, saves } = await bootStory(t, { script: SCRIPT_POLOS });
    const setVariable = boot.mainHandlers['vn-engine:set-variable'];

    boot.deliverToMainNow('vn-engine:save-game', { slotId: 1 });
    const kept = setVariable({ sender: boot.sender }, { name: 'sama', op: '=', value: 1 });
    assert.equal(typeof (kept && kept.then), 'function', 'ditahan selama potret menunggu');
    assert.deepEqual(boot.core.getState().currentVNState.variables, {});
    await boot.settle();
    assert.deepEqual(await kept, { ok: true });
    assert.deepEqual(boot.core.getState().currentVNState.variables, { sama: 1 });
    assert.deepEqual(messages(boot, 'vn-engine:save-success'), [1]);
    assert.deepEqual(saves.read(1).state.variables, { sama: 1 }, 'potret diulang sesudah kelanjutan berjalan');

    boot.deliverToMainNow('vn-engine:save-game', { slotId: 2 });
    const dropped = setVariable({ sender: boot.sender }, { name: 'lama', op: '=', value: 9 });
    boot.deliverToMainNow('vn-engine:replay-chapter');
    await boot.settle();
    assert.deepEqual(await dropped, { ok: false, reason: 'sesi kedaluwarsa' },
        'Promise kanal invoke selesai dengan jawaban gugur, bukan ditolak atau menggantung');
    assert.deepEqual(boot.core.getState().currentVNState.variables, {}, 'variabel sesi lama tidak masuk sesi replay');
    assert.equal(saves.exists(2), false);
});

// ============================================================================
// Generasi, pergantian sesi, kontrol, capability
// ============================================================================

test('pemulihan generasi lama yang selesai belakangan tidak melepas boot context baru', async (t) => {
    const slow = skorJs({ restoreReturn: 'return new Promise(function (r) { setTimeout(r, 3000); });' });
    const boot = createExtensionBoot({ script: SCRIPT, files: { [CH + 'a-skor.js']: slow } });
    t.after(() => boot.cleanup());
    boot.sendChapterContext();
    await boot.settle();
    await boot.advance(1000);
    assert.equal(boot.readySent(), 0, 'pemulihan yang lambat menahan ready');
    assert.ok(!boot.timeline.some((x) => x.startsWith('payload:')));

    boot.sendChapterContext();   // chapter dimuat ulang di dokumen yang sama (pola preview Live)
    await boot.settle();
    await boot.advance(2500);    // pemulihan generasi lama selesai di sini
    assert.equal(boot.readySent(), 0, 'penyelesaian generasi lama tidak melepas boot baru');
    const status = boot.bootOverlay();
    assert.equal(status.dataset.bootState, 'loading');
    assert.match(boot.overlayText(status), /Memulihkan state extension "a-skor\.js"/);
    await boot.advance(1000);
    assert.equal(boot.readySent(), 1);
    assert.deepEqual(storyEvents(boot), [
        'init:uji.skor', 'restore:uji.skor:{"skor":0,"terakhir":""}:initial',
        'init:uji.skor', 'restore:uji.skor:{"skor":0,"terakhir":""}:initial',
        'ready', 'payload:dialogue:Satu', 'dialog:Satu'
    ]);
    assert.equal(boot.loader.captureState().ok, true);
});

test('context chapter baru di dokumen yang sama tidak mewarisi state namespace sesi sebelumnya', async (t) => {
    const { boot } = await bootStory(t);
    await click(boot);   // skor 5
    const mark = boot.timeline.length;
    boot.sendChapterContext();
    await boot.settle();
    await click(boot);   // Dua -> tambah 7
    assert.deepEqual(boot.timeline.slice(mark).filter((x) => x.startsWith('restore:uji.skor') || x.startsWith('command:')), [
        'restore:uji.skor:{"skor":0,"terakhir":""}:initial', 'command:tambah_skor:7'
    ]);
});

// Ulangi Chapter (review VN-06 B R1). Dulu engine direset tetapi instance extension di
// dokumen yang sama berlanjut, jadi save sesudah replay menulis indeks 0 dengan skor 5.
test('Ulangi Chapter dengan state extension: dokumen baru, state awal dipulihkan sebelum ready dan baris pertama; save sesudahnya indeks 0 dengan state awal', async (t) => {
    const { boot, saves } = await bootStory(t);
    await click(boot);   // Satu -> tambah 5 -> Dua
    assert.ok(boot.timeline.includes('command:tambah_skor:5'), 'prasyarat: state extension putaran pertama sudah berubah');
    assert.deepEqual(await boot.mainHandlers['vn-engine:set-variable']({ sender: boot.sender }, { name: 'lama', value: 1 }),
        { ok: true });
    const docs = boot.documentCount();
    const reloads = boot.reloads.length;
    const contexts = boot.contextSends.length;
    const mark = boot.timeline.length;

    boot.sendFromRenderer('vn-engine:replay-chapter');
    boot.sendFromRenderer('vn-engine:replay-chapter');   // tombol tertekan dua kali
    boot.sendFromRenderer('vn-engine:request-next-line');   // klik dokumen lama selagi diganti
    await boot.settle();

    assert.equal(boot.reloads.length, reloads + 1, 'satu muat ulang; permintaan kedua diabaikan');
    assert.equal(boot.documentCount(), docs + 1, 'dokumen player baru, bukan instance lama');
    assert.equal(boot.contextSends.length, contexts + 1);
    assert.equal(Object.prototype.hasOwnProperty.call(boot.contextSends.at(-1), 'extensionState'), false,
        'context replay tanpa blok: tiap namespace mulai dari initial');
    assert.deepEqual(boot.timeline.slice(mark), [
        'init:uji.skor',
        'restore:uji.skor:{"skor":0,"terakhir":""}:initial',
        'restore:uji.jejak:{"dilihat":0}:initial',
        'ready',
        'payload:dialogue:Satu',
        'dialog:Satu'
    ], 'init dan pemulihan initial selesai sebelum ready dan payload pertama; klik dokumen lama tidak memajukan sesi baru');
    assert.equal(boot.core.getState().currentVNIndex, 0);
    assert.deepEqual(boot.core.getState().currentVNState.variables, {}, 'semantik replay engine tetap: variabel direset');
    assert.deepEqual(readyEnvelopes(boot).at(-1), { extensionState: { namespaces: ['uji.skor', 'uji.jejak'] } });

    await saveSlot(boot, 1);
    const saved = saves.read(1);
    assert.equal(saved.index, 0);
    assert.deepEqual(saved.extensionState.namespaces, {
        'uji.skor': { version: 1, data: { skor: 0, terakhir: 'Satu' } },
        'uji.jejak': { version: 3, data: { dilihat: 1 } }
    }, 'state awal putaran baru, bukan skor 5 putaran sebelumnya');

    const after = boot.timeline.length;
    await click(boot);
    assert.deepEqual(boot.timeline.slice(after).filter((x) => x.startsWith('command:')), ['command:tambah_skor:5'],
        'command produk berjalan sekali dari state awal: bukan 10 (skor lama) dan bukan dua kali (registry ganda)');
});

test('Ulangi Chapter sesudah muat save mulai dari state awal, bukan dari blok save yang tercatat pada context dokumen itu', async (t) => {
    const { boot, saves } = await bootStory(t);
    await click(boot);
    await saveSlot(boot, 1);
    await loadSlot(boot, 1);
    assert.ok(boot.contextSends.at(-1).extensionState, 'prasyarat: context dokumen ini membawa blok dari save');
    const bytes = saves.bytes(1);
    const mark = boot.timeline.length;

    boot.sendFromRenderer('vn-engine:replay-chapter');
    await boot.settle();
    assert.deepEqual(boot.timeline.slice(mark).filter((x) => x.startsWith('restore:') || x === 'ready' || x.startsWith('payload:')), [
        'restore:uji.skor:{"skor":0,"terakhir":""}:initial',
        'restore:uji.jejak:{"dilihat":0}:initial',
        'ready',
        'payload:dialogue:Satu'
    ]);
    assert.equal(Object.prototype.hasOwnProperty.call(boot.contextSends.at(-1), 'extensionState'), false);
    assert.equal(saves.bytes(1), bytes, 'berkas save tidak disentuh');
});

test('kontrol Ulangi Chapter tanpa state extension: dokumen yang sama, engine direset, baris pertama dikirim langsung', async (t) => {
    for (const files of [{}, { [CH + 'sehat.js']: SEHAT_TANPA_STATE }]) {
        const boot = createExtensionBoot({ script: SCRIPT_POLOS, files });
        t.after(() => boot.cleanup());
        boot.sendChapterContext();
        await boot.settle();
        await click(boot);
        await boot.mainHandlers['vn-engine:set-variable']({ sender: boot.sender }, { name: 'lama', value: 1 });

        boot.sendFromRenderer('vn-engine:replay-chapter');
        await boot.settle();
        assert.equal(boot.reloads.length, 0, 'tidak dimuat ulang');
        assert.equal(boot.documentCount(), 1);
        assert.equal(boot.contextSends.length, 1);
        assert.equal(boot.readySent(), 1, 'tanpa boot ulang');
        assert.equal(boot.core.getState().currentVNIndex, 0);
        assert.deepEqual(boot.core.getState().currentVNState.variables, {});
        assert.deepEqual(boot.shownDialogue, ['Satu', 'Dua', 'Satu']);
        await click(boot);
        assert.deepEqual(boot.shownDialogue, ['Satu', 'Dua', 'Satu', 'Dua']);
    }
});

test('Ulangi Chapter dengan state extension di preview Live memuat ulang permukaannya tanpa mengirim context sendiri', async (t) => {
    const { boot } = await bootStory(t, { previewManager: { isEmbeddedPlaythroughSender: () => true } });
    await click(boot);
    const contexts = boot.contextSends.length;
    const reloads = boot.reloads.length;
    boot.sendFromRenderer('vn-engine:replay-chapter');
    boot.sendFromRenderer('vn-engine:replay-chapter');
    await boot.settle();
    assert.equal(boot.reloads.length, reloads + 1);
    assert.equal(boot.contextSends.length, contexts, 'editor yang memulai playthrough baru, bukan main');
    assert.equal(boot.core.getState().currentVNIndex, 0);
});

test('kontrol: chapter tanpa extension dan extension tanpa state tidak memotret apa pun; save dan muatnya seperti sebelum B', async (t) => {
    for (const files of [{}, { [CH + 'sehat.js']: SEHAT_TANPA_STATE }]) {
        const boot = createExtensionBoot({ script: SCRIPT_POLOS, files });
        t.after(() => boot.cleanup());
        const saves = attachSaves(boot);
        boot.sendChapterContext();
        await boot.settle();
        assert.deepEqual(readyEnvelopes(boot), [{ extensionState: { namespaces: [] } }]);
        await saveSlot(boot, 1);
        assert.deepEqual(messages(boot, 'vn-engine:save-success'), [1]);
        assert.equal(requests(boot).length, 0, 'tidak ada permintaan potret ke player');
        assert.equal(Object.prototype.hasOwnProperty.call(saves.read(1), 'extensionState'), false);
        await click(boot);
        await loadSlot(boot, 1);
        assert.equal(boot.readySent(), 2);
        assert.equal(boot.bootOverlay(), null);
        assert.deepEqual(boot.shownDialogue, ['Satu', 'Dua', 'Satu']);
    }
});

test('player tanpa js/extension-state.js menolak deklarasi state dengan pesan; extension tanpa state tetap jalan', async (t) => {
    const boot = createExtensionBoot({
        withoutStateFormat: true,
        script: [{ type: 'custom', command: 'sehat' }, { type: 'dialogue', text: 'Sesudah sehat' }],
        files: { [CH + 'a-skor.js']: skorJs(), [CH + 'b-sehat.js']: SEHAT_TANPA_STATE }
    });
    t.after(() => boot.cleanup());
    boot.sendChapterContext();
    await boot.settle();
    const overlay = boot.bootOverlay();
    assert.equal(overlay.dataset.bootState, 'failed');
    assert.match(boot.overlayText(overlay), /Deklarasi state butuh js\/extension-state\.js/);
    boot.clickBootAction('continue');
    await boot.settle();
    assert.deepEqual(readyEnvelopes(boot), [{ extensionState: { namespaces: [] } }]);
    assert.ok(boot.timeline.includes('command:sehat'));
    assert.ok(boot.timeline.includes('dialog:Sesudah sehat'));
});

test('custom player penuh tidak mengklaim state SDK: save dari dokumennya tanpa potret, save berblok tidak dimuat ke chapter custom', async (t) => {
    const { boot, saves } = await bootStory(t);
    await click(boot);
    await saveSlot(boot, 1);
    const withState = saves.bytes(1);

    // Jendela yang sama kini menampilkan custom player (core memuatnya tanpa context engine).
    boot.setSenderUrl('file:///' + path.join(boot.paths.chapterDir, 'player.html').replace(/\\/g, '/'));
    boot.deliverToMainNow('vn-engine:save-game', { slotId: 2 });
    assert.equal(requests(boot).length, 1, 'tidak ada permintaan potret ke dokumen yang bukan player engine');
    await boot.settle();
    assert.deepEqual(messages(boot, 'vn-engine:save-success'), [1, 2]);
    assert.equal(Object.prototype.hasOwnProperty.call(saves.read(2), 'extensionState'), false);

    // Chapter itu kini memakai custom player: blok state di save tidak bisa dipulihkan di sana.
    boot.setSenderUrl(PLAYER_URL);
    boot.writeNovelFile(CHAPTER + '/player.html', '<!DOCTYPE html><html><body>custom</body></html>\n');
    const index = boot.core.getState().currentVNIndex;
    const reloads = boot.reloads.length;
    await loadSlot(boot, 1);
    const errors = messages(boot, 'vn-engine:load-error');
    assert.equal(errors.length, 1);
    assert.match(errors[0].error, /custom player yang tidak dapat memulihkannya/);
    assert.equal(boot.reloads.length, reloads, 'player tidak dimuat ulang');
    assert.equal(boot.core.getState().currentVNIndex, index, 'sesi pemain tidak diganti');
    assert.equal(saves.bytes(1), withState);
});

test('preview tidak menulis progres: save dan autosave dari sesi preview tidak meminta potret state', async (t) => {
    const gate = muatProgressGate();
    gate.setPreviewContext({ isPreviewSender: () => true, isPreviewSession: () => true, hasActivePreview: () => true });
    const script = [{ type: 'phase', name: 'Fase A' }].concat(SCRIPT_POLOS);
    const { boot } = await bootStory(t, { script, saves: { gate } });
    assert.ok(boot.shownDialogue.includes('Satu'), 'prasyarat: cerita preview berjalan melewati batas fase');
    await saveSlot(boot, 1);
    assert.deepEqual(messages(boot, 'vn-engine:save-error').map((e) => e.error), ['Tidak bisa menyimpan saat preview.']);
    assert.equal(requests(boot).length, 0, 'autosave dan save preview tidak memotret state extension');
    assert.equal(fs.existsSync(path.join(boot.paths.novelDir, 'saves')), false);
});
