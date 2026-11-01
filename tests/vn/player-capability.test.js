// VN-06 C1: preload dan pintu capability player VN.
//
// Pintu main (vn-engine/player-capability.js) diuji lewat handler invoke yang
// benar-benar dipasangnya ke ipcMain tiruan, dengan webContents/frame tiruan
// berbentuk Electron 33 (senderFrame, mainFrame, did-navigate, destroyed). Frame
// tiruan menyimpan amplop event apa adanya (tanpa salinan) supaya salinan yang
// dibuat pintu itu sendiri yang teruji.
//
// Preload (vn-engine/player-capability-preload.js) dijalankan apa adanya di vm
// dengan `electron` tiruan. Yang dibuktikan di sini bentuk API dan lifecycle
// langganan, BUKAN contextBridge/sandbox: bukti itu cuma dari smoke Electron.
//
// Adapter core memakai core.js produk terisolasi (engine-sandbox) dengan naskah
// fixture, jadi payload yang keluar lahir dari interpreter produk.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { engineDir } = require('./helpers/paths');
const { muatCoreTerisolasi } = require('./helpers/engine-sandbox');

const capability = require(path.join(engineDir, 'player-capability.js'));
const { createCoreCapabilityAdapter } = require(path.join(engineDir, 'player-capability-core.js'));
const windowModule = require(path.join(engineDir, 'player-capability-window.js'));
const PRELOAD_FILE = path.join(engineDir, 'player-capability-preload.js');

const { DIAGNOSIS, INVOKE_CHANNEL, EVENT_CHANNEL, CAPABILITY_API_VERSION } = capability;
const DOC_URL = 'file:///C:/vn/player-capability.html';
const OTHER_URL = 'file:///C:/vn/lain.html';
const silentLogger = { log() {}, warn() {}, error() {} };

// =============================================
// Tiruan Electron dan dokumen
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
        processId: 7,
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

function fakeContents() {
    const contents = new EventEmitter();
    contents.mainFrame = fakeFrame('about:blank');
    contents.destroyed = false;
    contents.isDestroyed = () => contents.destroyed;
    contents.getURL = () => contents.mainFrame.url;
    // Commit dokumen baru di frame utama. Bawaannya frame host dipakai ulang, seperti
    // reload situs yang sama di Electron; `swap` meniru frame host baru.
    contents.commit = (url, { swap = false } = {}) => {
        if (swap) {
            contents.mainFrame.detached = true;
            contents.mainFrame = fakeFrame(url);
        } else {
            contents.mainFrame.url = url;
        }
        contents.emit('did-navigate', {}, url, 200, 'OK');
    };
    contents.destroy = () => {
        contents.destroyed = true;
        contents.emit('destroyed');
    };
    return contents;
}

function randomNonce() {
    return crypto.randomBytes(16).toString('hex');
}

// Satu dokumen: nonce sendiri dan frame yang tampil saat dokumen itu lahir.
// Memanggil handler invoke produk persis seperti preload memanggilnya.
function fakeDocument(ipc, contents, opts = {}) {
    const frame = opts.frame !== undefined ? opts.frame : contents.mainFrame;
    const doc = { nonce: opts.nonce || randomNonce(), frame };
    doc.raw = (envelope, ...extra) => ipc.handlers.get(INVOKE_CHANNEL)({ sender: contents, senderFrame: frame }, envelope, ...extra);
    doc.call = (op, args = {}) => doc.raw({ apiVersion: CAPABILITY_API_VERSION, op, nonce: doc.nonce, args });
    return doc;
}

function events(frame) {
    return frame.sent.filter((m) => m.channel === EVENT_CHANNEL).map((m) => m.message);
}

function fakeAdapter() {
    const adapter = {
        calls: [],
        views: [],
        current: { sesi: 'satu' },
        lines: ['Satu', 'Dua'],
        index: 0,
        lastEmit: null,
        isCurrentSession: (session) => session === adapter.current,
        getContext(view) {
            adapter.calls.push('getContext');
            adapter.views.push(view);
            return { storyTitle: view.storyTitle, chapter: view.chapter };
        },
        ready(view, emit) {
            adapter.calls.push('ready');
            adapter.lastEmit = emit;
            adapter.index = 0;
            emit('display', { text: adapter.lines[0] });
            return { delivered: 1 };
        },
        next(view, emit) {
            adapter.calls.push('next');
            adapter.lastEmit = emit;
            adapter.index += 1;
            if (adapter.index < adapter.lines.length) emit('display', { text: adapter.lines[adapter.index] });
            else emit('chapter-end', { hasNextChapter: false });
            return { delivered: 1 };
        }
    };
    return adapter;
}

function setup(opts = {}) {
    const ipc = fakeIpcMain();
    const adapter = opts.adapter || fakeAdapter();
    const refusals = [];
    const service = capability.createPlayerCapabilityService({
        ipcMain: ipc, adapter, logger: silentLogger, onRefusal: (r) => refusals.push(r)
    });
    return { ipc, adapter, service, refusals, contents: fakeContents() };
}

function register(env, overrides = {}) {
    return env.service.register(Object.assign({
        webContents: env.contents,
        expectedUrl: DOC_URL,
        storyTitle: 'Novel Uji',
        chapter: 'Bab C1',
        session: env.adapter.current
    }, overrides));
}

// Jalur sah: main mendaftarkan, memuat, lalu preload dokumen itu menyapa.
async function boundDocument(env, overrides = {}) {
    const registration = register(env, overrides);
    env.contents.commit(overrides.expectedUrl || DOC_URL);
    const doc = fakeDocument(env.ipc, env.contents);
    const reply = await doc.call('hello');
    assert.equal(reply.ok, true, JSON.stringify(reply));
    env.registration = registration;
    env.doc = doc;
    return env;
}

function deferred() {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
}

// =============================================
// Pintu main
// =============================================

test('kontrol: dokumen yang didaftarkan main mendapat context, ready, payload, dan next berurutan', async () => {
    const env = await boundDocument(setup());
    const ctx = await env.doc.call('getContext');
    assert.deepEqual(ctx, { ok: true, apiVersion: 1, data: { storyTitle: 'Novel Uji', chapter: 'Bab C1' } });

    assert.equal((await env.doc.call('ready')).ok, true);
    assert.deepEqual(events(env.doc.frame).map((e) => [e.event, e.data.seq, e.data.payload.text, e.nonce]),
        [['display', 1, 'Satu', env.doc.nonce]]);
    assert.equal((await env.doc.call('next', { seq: 1 })).ok, true);
    assert.equal((await env.doc.call('next', { seq: 2 })).ok, true);
    assert.deepEqual(events(env.doc.frame).map((e) => [e.event, JSON.stringify(e.data)]), [
        ['display', JSON.stringify({ seq: 1, payload: { text: 'Satu' } })],
        ['display', JSON.stringify({ seq: 2, payload: { text: 'Dua' } })],
        ['chapter-end', JSON.stringify({ hasNextChapter: false })]
    ]);
    assert.deepEqual(env.adapter.calls, ['getContext', 'ready', 'next', 'next']);
    assert.deepEqual(env.refusals, []);
    assert.deepEqual(env.service.statusOf(env.contents), { generation: env.registration.generation, state: 'bound', reason: null, readyState: 'done', displaySeq: 2 });
});

test('amplop dan operasi di luar allowlist ditolak dengan diagnosis stabil tanpa memanggil layanan', async () => {
    const env = await boundDocument(setup());
    const base = () => ({ apiVersion: 1, op: 'getContext', nonce: env.doc.nonce, args: {} });
    const proto = JSON.parse('{"apiVersion":1,"op":"getContext","nonce":"' + env.doc.nonce + '","args":{},"__proto__":{"op":"next"}}');
    const inherited = Object.assign(Object.create({ op: 'ready' }), base());
    const cases = [
        ['op send', Object.assign(base(), { op: 'send' }), DIAGNOSIS.UNKNOWN_OPERATION],
        ['op invoke', Object.assign(base(), { op: 'invoke' }), DIAGNOSIS.UNKNOWN_OPERATION],
        ['op constructor', Object.assign(base(), { op: 'constructor' }), DIAGNOSIS.UNKNOWN_OPERATION],
        ['op __proto__', Object.assign(base(), { op: '__proto__' }), DIAGNOSIS.UNKNOWN_OPERATION],
        ['op toString', Object.assign(base(), { op: 'toString' }), DIAGNOSIS.UNKNOWN_OPERATION],
        ['op nama method adapter', Object.assign(base(), { op: 'isCurrentSession' }), DIAGNOSIS.UNKNOWN_OPERATION],
        ['op kanal lama', Object.assign(base(), { op: 'vn-engine:request-next-line' }), DIAGNOSIS.UNKNOWN_OPERATION],
        ['op angka', Object.assign(base(), { op: 42 }), DIAGNOSIS.UNKNOWN_OPERATION],
        ['versi 2', Object.assign(base(), { apiVersion: 2 }), DIAGNOSIS.UNSUPPORTED_API_VERSION],
        ['versi string', Object.assign(base(), { apiVersion: '1' }), DIAGNOSIS.UNSUPPORTED_API_VERSION],
        ['field amplop asing', Object.assign(base(), { channel: 'vn-engine:request-next-line' }), DIAGNOSIS.INVALID_PAYLOAD],
        ['__proto__ sebagai field', proto, DIAGNOSIS.INVALID_PAYLOAD],
        ['amplop berprototype', inherited, DIAGNOSIS.INVALID_PAYLOAD],
        ['args asing', Object.assign(base(), { args: { channel: 'x' } }), DIAGNOSIS.INVALID_PAYLOAD],
        ['args null', Object.assign(base(), { args: null }), DIAGNOSIS.INVALID_PAYLOAD],
        ['args array', Object.assign(base(), { args: [] }), DIAGNOSIS.INVALID_PAYLOAD],
        ['nonce huruf besar', Object.assign(base(), { nonce: env.doc.nonce.toUpperCase() }), DIAGNOSIS.INVALID_PAYLOAD],
        ['nonce raksasa', Object.assign(base(), { nonce: 'a'.repeat(100000) }), DIAGNOSIS.INVALID_PAYLOAD],
        ['tanpa nonce', { apiVersion: 1, op: 'getContext', args: {} }, DIAGNOSIS.INVALID_PAYLOAD],
        ['null', null, DIAGNOSIS.INVALID_PAYLOAD],
        ['string', 'getContext', DIAGNOSIS.INVALID_PAYLOAD],
        ['array', [1, 2], DIAGNOSIS.INVALID_PAYLOAD],
        ['next membawa op lain', Object.assign(base(), { op: 'next', args: { seq: 1, op: 'getContext' } }), DIAGNOSIS.INVALID_PAYLOAD],
        ['next seq string', Object.assign(base(), { op: 'next', args: { seq: '1' } }), DIAGNOSIS.INVALID_PAYLOAD],
        ['next seq 0', Object.assign(base(), { op: 'next', args: { seq: 0 } }), DIAGNOSIS.INVALID_PAYLOAD],
        ['next seq pecahan', Object.assign(base(), { op: 'next', args: { seq: 1.5 } }), DIAGNOSIS.INVALID_PAYLOAD],
        ['ready dengan opsi', Object.assign(base(), { op: 'ready', args: { force: true } }), DIAGNOSIS.INVALID_PAYLOAD]
    ];
    for (const [label, envelope, code] of cases) {
        const reply = await env.doc.raw(envelope);
        assert.equal(reply.ok, false, label);
        assert.equal(reply.code, code, label + ': ' + JSON.stringify(reply));
        assert.equal(typeof reply.message, 'string', label);
        assert.ok(reply.message.length < 300, label + ': pesan tidak memantulkan isi raksasa');
    }
    const extra = await env.doc.raw(base(), { op: 'ready' });
    assert.equal(extra.code, DIAGNOSIS.INVALID_PAYLOAD, 'argumen posisi tambahan');
    assert.deepEqual(env.adapter.calls, [], 'adapter tidak pernah dipanggil');
    assert.deepEqual(events(env.doc.frame), []);
    assert.equal(env.service.statusOf(env.contents).state, 'bound', 'amplop salah tidak mencabut hak');

    assert.equal((await env.doc.raw(base())).ok, true, 'kontrol amplop sah');
});

test('informasi owner dari renderer bukan otoritas: context berasal dari pendaftaran main', async () => {
    const env = await boundDocument(setup());
    for (const args of [{ storyTitle: 'Novel Lain' }, { chapter: '../Bab Lain' }, { generation: 99 }, { session: 'lain' }]) {
        const reply = await env.doc.call('getContext', args);
        assert.equal(reply.code, DIAGNOSIS.INVALID_PAYLOAD, JSON.stringify(args));
    }
    const owner = await env.doc.raw({ apiVersion: 1, op: 'getContext', nonce: env.doc.nonce, args: {}, owner: { storyTitle: 'Novel Lain' } });
    assert.equal(owner.code, DIAGNOSIS.INVALID_PAYLOAD);
    const ctx = await env.doc.call('getContext');
    assert.deepEqual(ctx.data, { storyTitle: 'Novel Uji', chapter: 'Bab C1' });
    assert.equal(env.adapter.views.length, 1);
    assert.equal(env.adapter.views[0].session, env.adapter.current, 'adapter menerima sesi dari pendaftaran');
    assert.ok(Object.isFrozen(env.adapter.views[0]));
});

test('frame anak, frame yang sudah lepas, dan jendela asing ditolak sebelum layanan', async () => {
    const env = await boundDocument(setup());
    const subframe = fakeDocument(env.ipc, env.contents, { frame: fakeFrame(DOC_URL, env.contents.mainFrame), nonce: env.doc.nonce });
    assert.equal((await subframe.call('hello')).code, DIAGNOSIS.SUBFRAME);
    assert.equal((await subframe.call('getContext')).code, DIAGNOSIS.SUBFRAME, 'nonce frame utama tidak menolong subframe');

    assert.equal((await fakeDocument(env.ipc, env.contents, { frame: null, nonce: env.doc.nonce }).call('getContext')).code, DIAGNOSIS.FRAME_GONE);
    const detached = fakeFrame(DOC_URL);
    detached.detached = true;
    assert.equal((await fakeDocument(env.ipc, env.contents, { frame: detached, nonce: env.doc.nonce }).call('getContext')).code, DIAGNOSIS.FRAME_GONE);
    const stray = fakeFrame(DOC_URL);
    assert.equal((await fakeDocument(env.ipc, env.contents, { frame: stray, nonce: env.doc.nonce }).call('getContext')).code, DIAGNOSIS.FRAME_GONE,
        'frame tanpa induk yang bukan frame utama jendela ini');

    const foreign = fakeContents();
    foreign.commit(DOC_URL);
    const foreignDoc = fakeDocument(env.ipc, foreign, { nonce: env.doc.nonce });
    assert.equal((await foreignDoc.call('hello')).code, DIAGNOSIS.UNREGISTERED_SENDER);
    assert.equal((await foreignDoc.call('getContext')).code, DIAGNOSIS.UNREGISTERED_SENDER, 'nonce jendela lain tidak memberi akses');
    assert.equal((await env.ipc.handlers.get(INVOKE_CHANNEL)({}, { apiVersion: 1, op: 'hello', nonce: env.doc.nonce, args: {} })).code,
        DIAGNOSIS.UNREGISTERED_SENDER, 'event tanpa sender');

    // Dua jendela yang sama-sama terdaftar: nonce yang satu tidak berlaku di yang lain.
    const second = Object.assign(setup(), { ipc: env.ipc, service: env.service, adapter: env.adapter });
    second.contents = fakeContents();
    await boundDocument(second);
    const crossA = fakeDocument(env.ipc, second.contents, { nonce: env.doc.nonce });
    const crossB = fakeDocument(env.ipc, env.contents, { nonce: second.doc.nonce });
    assert.equal((await crossA.call('getContext')).code, DIAGNOSIS.DOCUMENT_MISMATCH);
    assert.equal((await crossB.call('getContext')).code, DIAGNOSIS.DOCUMENT_MISMATCH);
    assert.deepEqual(env.adapter.calls, [], 'layanan tidak dipanggil untuk satu pun penolakan');

    assert.equal((await env.doc.call('getContext')).ok, true, 'kontrol jendela pertama');
    assert.equal((await second.doc.call('getContext')).ok, true, 'kontrol jendela kedua');
});

test('sapaan sebelum commit dokumen yang diharapkan menunggu; dokumen lain atau muat gagal mencabut', async () => {
    const env = setup();
    register(env);
    const early = fakeDocument(env.ipc, env.contents);
    assert.equal((await early.call('hello')).code, DIAGNOSIS.DOCUMENT_PENDING);
    assert.equal((await early.call('getContext')).code, DIAGNOSIS.NOT_BOUND);
    env.contents.commit(DOC_URL + '#bab');
    const doc = fakeDocument(env.ipc, env.contents);
    assert.equal((await doc.call('hello')).ok, true, 'hash tidak membuat dokumen berbeda');

    const other = setup();
    const r1 = register(other);
    other.contents.commit(OTHER_URL);
    assert.deepEqual([r1.status().state, r1.status().reason], ['revoked', 'unexpected-document']);
    assert.equal((await fakeDocument(other.ipc, other.contents).call('hello')).code, DIAGNOSIS.REVOKED);

    const wrongFrame = setup();
    const r2 = register(wrongFrame);
    wrongFrame.contents.emit('did-navigate', {}, DOC_URL, 200, 'OK');   // commit terlihat, frame menampilkan URL lain
    wrongFrame.contents.mainFrame.url = OTHER_URL;
    assert.equal((await fakeDocument(wrongFrame.ipc, wrongFrame.contents).call('hello')).code, DIAGNOSIS.REVOKED);
    assert.equal(r2.status().reason, 'unexpected-document');

    const failed = setup();
    const r3 = register(failed);
    failed.contents.emit('did-fail-load', {}, -6, 'ERR_FILE_NOT_FOUND', DOC_URL, true);
    assert.deepEqual([r3.status().state, r3.status().reason], ['revoked', 'load-failed']);
});

for (const swap of [false, true]) {
    test('dokumen baru di URL yang sama mencabut hak dokumen lama (frame host ' + (swap ? 'diganti' : 'dipakai ulang') + ')', async () => {
        const env = await boundDocument(setup());
        const oldDoc = env.doc;
        assert.equal((await oldDoc.call('ready')).ok, true);
        const oldEmit = env.adapter.lastEmit;

        env.contents.commit(DOC_URL, { swap });
        assert.deepEqual([env.registration.status().state, env.registration.status().reason], ['revoked', 'navigated']);
        assert.equal((await oldDoc.call('next', { seq: 1 })).code, swap ? DIAGNOSIS.FRAME_GONE : DIAGNOSIS.REVOKED);
        const unregisteredNew = fakeDocument(env.ipc, env.contents);
        assert.equal((await unregisteredNew.call('hello')).code, DIAGNOSIS.REVOKED, 'dokumen baru tidak mewarisi hak');
        assert.equal(oldEmit('display', { text: 'basi' }), false);
        assert.deepEqual(events(env.contents.mainFrame).filter((e) => e.data.payload && e.data.payload.text === 'basi'), []);

        // Main mendaftarkan dokumen pengganti lalu memuatnya; hanya dokumen itu yang terikat.
        const r2 = register(env);
        env.contents.commit(DOC_URL);
        const fresh = fakeDocument(env.ipc, env.contents);
        assert.equal((await fresh.call('hello')).ok, true);
        if (!swap) {
            assert.equal((await oldDoc.call('getContext')).code, DIAGNOSIS.DOCUMENT_MISMATCH, 'nonce dokumen lama di frame yang sama');
            assert.equal(r2.status().state, 'bound', 'kiriman basi tidak menjatuhkan hak dokumen sah');
        }
        assert.equal((await fresh.call('ready')).ok, true);
        const freshEvents = events(env.contents.mainFrame).filter((e) => e.nonce === fresh.nonce);
        assert.deepEqual(freshEvents.map((e) => e.data.seq), [1], 'nomor payload mulai lagi untuk dokumen baru');
        assert.deepEqual(env.adapter.calls, ['ready', 'ready']);
    });
}

test('pendaftaran baru untuk webContents yang sama mencabut generasi lama', async () => {
    const env = await boundDocument(setup());
    assert.equal((await env.doc.call('ready')).ok, true);
    const oldEmit = env.adapter.lastEmit;
    const r2 = register(env);
    assert.ok(r2.generation > env.registration.generation);
    assert.deepEqual([env.registration.status().state, env.registration.status().reason], ['revoked', 'replaced-registration']);
    assert.equal((await env.doc.call('next', { seq: 1 })).code, DIAGNOSIS.NOT_BOUND);
    assert.equal(oldEmit('display', { text: 'generasi lama' }), false);
    assert.equal(events(env.doc.frame).length, 1);
    assert.equal(env.registration.revoke('lagi'), false, 'pencabutan idempoten');
    assert.equal(env.contents.listenerCount('did-navigate'), 1, 'pengawas webContents tidak bertambah');
});

for (const cause of ['revoke', 'render-process-gone', 'destroyed']) {
    test('pencabutan (' + cause + ') menghentikan operasi dan event milik dokumen lama', async () => {
        const env = await boundDocument(setup());
        assert.equal((await env.doc.call('ready')).ok, true);
        const oldEmit = env.adapter.lastEmit;
        if (cause === 'revoke') env.registration.revoke();
        if (cause === 'render-process-gone') env.contents.emit('render-process-gone', {}, { reason: 'crashed' });
        if (cause === 'destroyed') env.contents.destroy();

        const reply = await env.doc.call('next', { seq: 1 });
        assert.equal(reply.code, cause === 'destroyed' ? DIAGNOSIS.UNREGISTERED_SENDER : DIAGNOSIS.REVOKED);
        assert.equal(oldEmit('display', { text: 'sesudah dicabut' }), false);
        assert.equal(events(env.doc.frame).length, 1);
        assert.deepEqual(env.adapter.calls, ['ready']);
        if (cause === 'destroyed') {
            assert.equal(env.contents.listenerCount('did-navigate'), 0, 'listener dilepas saat webContents hancur');
            assert.equal(env.service.statusOf(env.contents), null);
        } else {
            assert.equal(env.service.statusOf(env.contents).reason, cause === 'revoke' ? 'revoked-by-main' : 'render-process-gone');
        }
    });
}

test('sesi engine diganti: operasi, sapaan, dan event milik sesi lama ditolak', async () => {
    const env = await boundDocument(setup());
    assert.equal((await env.doc.call('ready')).ok, true);
    const oldEmit = env.adapter.lastEmit;
    env.adapter.current = { sesi: 'dua' };
    assert.equal((await env.doc.call('next', { seq: 1 })).code, DIAGNOSIS.SESSION_REPLACED);
    assert.equal(env.service.statusOf(env.contents).reason, 'session-replaced');
    assert.equal((await env.doc.call('getContext')).code, DIAGNOSIS.REVOKED, 'pencabutan permanen');
    assert.equal(oldEmit('display', { text: 'sesi baru' }), false, 'data sesi baru tidak ke dokumen sesi lama');
    assert.equal(events(env.doc.frame).length, 1);
    assert.deepEqual(env.adapter.calls, ['ready']);

    const early = setup();
    register(early);
    early.contents.commit(DOC_URL);
    early.adapter.current = { sesi: 'lain' };
    assert.equal((await fakeDocument(early.ipc, early.contents).call('hello')).code, DIAGNOSIS.SESSION_REPLACED);
});

test('hasil async yang selesai sesudah pemilik berganti tidak diserahkan', async () => {
    for (const change of ['reload', 'session', 'revoke', 'none']) {
        const env = setup();
        const gate = deferred();
        env.adapter.getContext = async (view) => {
            await gate.promise;
            return { storyTitle: view.storyTitle, rahasia: 'milik dokumen lama' };
        };
        env.adapter.ready = async (_view, emit) => {
            await gate.promise;
            return { delivered: emit('display', { text: 'payload terlambat' }) };
        };
        await boundDocument(env);
        const pendingContext = env.doc.call('getContext');
        const pendingReady = env.doc.call('ready');

        let fresh = null;
        if (change === 'reload') {
            env.contents.commit(DOC_URL);
            register(env);
            env.contents.commit(DOC_URL);
            fresh = fakeDocument(env.ipc, env.contents);
            assert.equal((await fresh.call('hello')).ok, true);
        }
        if (change === 'session') env.adapter.current = { sesi: 'baru' };
        if (change === 'revoke') env.registration.revoke();
        gate.resolve();

        const ctx = await pendingContext;
        const ready = await pendingReady;
        if (change === 'none') {
            assert.deepEqual(ctx.data, { storyTitle: 'Novel Uji', rahasia: 'milik dokumen lama' }, 'kontrol pemilik tetap');
            assert.deepEqual(ready.data, { delivered: true });
            assert.deepEqual(events(env.contents.mainFrame).map((e) => e.data.payload.text), ['payload terlambat']);
            continue;
        }
        assert.equal(ctx.code, DIAGNOSIS.OWNER_CHANGED, change);
        assert.equal(JSON.stringify(ctx).includes('rahasia'), false, change);
        assert.equal(ready.code, DIAGNOSIS.OWNER_CHANGED, change);
        assert.deepEqual(events(env.contents.mainFrame), [], change + ': payload terlambat tidak terkirim ke frame (termasuk dokumen pengganti)');
        if (fresh) assert.equal(env.service.statusOf(env.contents).state, 'bound', 'dokumen pengganti tetap sah');
        assert.ok(env.refusals.some((r) => r.code === DIAGNOSIS.OWNER_CHANGED && /display/.test(r.message)), change);
    }
});

test('event keluar: allowlist arah, salinan data, dan nonce dokumen pemilik', async () => {
    const env = setup();
    const shared = { text: 'Asli', nested: { n: 1 } };
    env.adapter.ready = (_view, emit) => {
        assert.throws(() => emit('vn-engine:update-display', {}), /allowlist/);
        assert.throws(() => emit('set-chapter-context', {}), /allowlist/);
        assert.throws(() => emit('__proto__', {}), /allowlist/);
        emit('display', shared);
        shared.text = 'Diubah sesudah dikirim';
        shared.nested.n = 2;
        return shared;
    };
    await boundDocument(env);
    const reply = await env.doc.call('ready');
    shared.text = 'Diubah sesudah dijawab';
    assert.deepEqual(reply.data, { text: 'Diubah sesudah dikirim', nested: { n: 2 } });
    const [event] = events(env.doc.frame);
    assert.deepEqual(event, { apiVersion: 1, event: 'display', nonce: env.doc.nonce, data: { seq: 1, payload: { text: 'Asli', nested: { n: 1 } } } });

    const bad = setup();
    bad.adapter.ready = (_view, emit) => emit('display', { fungsi() {} });
    await boundDocument(bad);
    assert.equal((await bad.doc.call('ready')).code, DIAGNOSIS.OPERATION_FAILED);
    const badResult = setup();
    badResult.adapter.getContext = () => ({ fungsi() {} });
    await boundDocument(badResult);
    assert.equal((await badResult.doc.call('getContext')).code, DIAGNOSIS.OPERATION_FAILED);
});

test('next hanya untuk payload tampilan terakhir dan sekali; ready sekali per dokumen', async () => {
    const env = await boundDocument(setup());
    env.adapter.lines = ['Satu', 'Dua', 'Tiga'];
    assert.equal((await env.doc.call('next', { seq: 1 })).code, DIAGNOSIS.NOT_READY);
    assert.equal((await env.doc.call('ready')).ok, true);
    assert.equal((await env.doc.call('ready')).code, DIAGNOSIS.ALREADY_READY);
    assert.equal((await env.doc.call('next', { seq: 2 })).code, DIAGNOSIS.STALE_DISPLAY, 'payload yang belum ada');
    const [a, b] = await Promise.all([env.doc.call('next', { seq: 1 }), env.doc.call('next', { seq: 1 })]);
    assert.deepEqual([a.ok, b.code], [true, DIAGNOSIS.STALE_DISPLAY], 'klik ganda memajukan sekali');
    assert.equal((await env.doc.call('next', { seq: 1 })).code, DIAGNOSIS.STALE_DISPLAY, 'payload lama');
    assert.equal((await env.doc.call('next', { seq: 2 })).ok, true);
    assert.deepEqual(events(env.doc.frame).map((e) => e.data.payload.text), ['Satu', 'Dua', 'Tiga']);
    assert.deepEqual(env.adapter.calls, ['ready', 'next', 'next']);
});

test('sapaan kedua di frame utama yang sama mencabut hak, bukan mengikat ulang', async () => {
    const env = await boundDocument(setup());
    const intruder = fakeDocument(env.ipc, env.contents);
    assert.equal((await intruder.call('hello')).code, DIAGNOSIS.REVOKED);
    assert.equal(env.service.statusOf(env.contents).reason, 'document-replaced');
    assert.equal((await env.doc.call('getContext')).code, DIAGNOSIS.REVOKED);
    assert.equal((await intruder.call('getContext')).code, DIAGNOSIS.REVOKED);
    assert.deepEqual(env.adapter.calls, []);
});

test('kegagalan adapter jadi diagnosis stabil tanpa membocorkan pesan internal', async () => {
    const env = setup();
    let mode = 'internal';
    env.adapter.getContext = () => {
        if (mode === 'internal') throw new Error('ENOENT C:\\Users\\rahasia\\script.json');
        if (mode === 'unsupported') throw capability.capabilityError(DIAGNOSIS.UNSUPPORTED_ENGINE_OUTPUT, 'Keluaran engine belum didukung pintu C1: x');
        throw capability.capabilityError(DIAGNOSIS.REVOKED, 'kode yang tidak boleh diteruskan');
    };
    await boundDocument(env);
    const internal = await env.doc.call('getContext');
    assert.equal(internal.code, DIAGNOSIS.OPERATION_FAILED);
    assert.equal(internal.message.includes('rahasia'), false);
    mode = 'unsupported';
    assert.equal((await env.doc.call('getContext')).code, DIAGNOSIS.UNSUPPORTED_ENGINE_OUTPUT);
    mode = 'forged';
    assert.equal((await env.doc.call('getContext')).code, DIAGNOSIS.OPERATION_FAILED);
    assert.equal(env.service.statusOf(env.contents).state, 'bound');
});

test('dispose melepas handler, pengawas webContents, dan semua hak', async () => {
    const env = await boundDocument(setup());
    assert.equal((await env.doc.call('ready')).ok, true);
    const oldEmit = env.adapter.lastEmit;
    for (const channel of ['did-navigate', 'did-fail-load', 'render-process-gone', 'destroyed']) {
        assert.equal(env.contents.listenerCount(channel), 1, channel);
    }
    env.service.dispose();
    assert.equal(env.ipc.handlers.has(INVOKE_CHANNEL), false);
    for (const channel of ['did-navigate', 'did-fail-load', 'render-process-gone', 'destroyed']) {
        assert.equal(env.contents.listenerCount(channel), 0, channel);
    }
    assert.equal(oldEmit('display', { text: 'sesudah dispose' }), false);
    assert.throws(() => register(env), /dibongkar/);
});

test('register menolak pendaftaran yang tidak lengkap dari main', () => {
    const env = setup();
    assert.throws(() => register(env, { expectedUrl: 'bukan url' }), /URL/);
    assert.throws(() => register(env, { storyTitle: '' }), /Novel/);
    assert.throws(() => register(env, { session: null }), /Sesi/);
    assert.throws(() => register(env, { webContents: {} }), /webContents/);
    env.contents.destroyed = true;
    assert.throws(() => register(env), /webContents/);
});

// =============================================
// Preload (vm, electron tiruan)
// =============================================

function loadPreload(opts = {}) {
    const invokes = [];
    const listeners = [];
    const exposed = [];
    const required = [];
    const errors = [];
    const reply = opts.reply || ((envelope) => ({ ok: true, apiVersion: 1, data: { op: envelope.op } }));
    const ipcRenderer = {
        invoke(channel, envelope, ...extra) {
            invokes.push({ channel, envelope: JSON.parse(JSON.stringify(envelope)), extra: extra.length });
            if (opts.reject) return Promise.reject(new Error("Error invoking remote method: No handler registered"));
            return Promise.resolve(reply(envelope, invokes));
        },
        on(channel, fn) { listeners.push({ channel, fn }); },
        removeListener(channel, fn) {
            const i = listeners.findIndex((l) => l.channel === channel && l.fn === fn);
            if (i >= 0) listeners.splice(i, 1);
        }
    };
    const context = vm.createContext({
        require(id) {
            required.push(id);
            if (id === 'electron') return { contextBridge: { exposeInMainWorld: (name, api) => exposed.push({ name, api }) }, ipcRenderer };
            throw new Error('modul tidak tersedia di preload sandbox: ' + id);
        },
        crypto: { getRandomValues: (arr) => crypto.randomFillSync(arr) },
        setTimeout,
        console: { error: (...a) => errors.push(a.map(String).join(' ')), log() {}, warn() {} }
    });
    vm.runInContext(fs.readFileSync(PRELOAD_FILE, 'utf8'), context, { filename: PRELOAD_FILE });
    const listenerCount = () => listeners.filter((l) => l.channel === EVENT_CHANNEL).length;
    const deliver = (envelope) => {
        const fakeEvent = { sender: { id: 1 }, senderFrame: { url: DOC_URL }, ports: [] };
        for (const l of listeners.filter((x) => x.channel === EVENT_CHANNEL)) l.fn(fakeEvent, envelope);
    };
    return { invokes, exposed, required, errors, listenerCount, deliver, api: exposed[0] && exposed[0].api };
}

function flush() {
    return new Promise((r) => setImmediate(r));
}

test('preload hanya me-require electron dan mengekspos satu API bernama berversi tanpa jalan pintas IPC', async () => {
    const p = loadPreload();
    await flush();
    assert.deepEqual(p.required, ['electron']);
    assert.equal(p.exposed.length, 1);
    assert.equal(p.exposed[0].name, 'vnPlayerCapability');
    // Perubahan kontrak C2 (kontrak bagian 11.11): operasi player bernama dan
    // langganan event baru ditambahkan secara aditif. Daftarnya tetap tertutup dan
    // ditulis lengkap di sini, jadi anggota yang tidak disengaja tetap ketahuan.
    assert.deepEqual(Object.keys(p.api).sort(), [
        'apiVersion', 'approveExtension', 'choose', 'deleteSave', 'exitToManager', 'getContext',
        'getFullscreen', 'getHistory', 'listSaves', 'load', 'next', 'onChapterEnd', 'onDisplay',
        'onNotice', 'onSnapshotRequest', 'onTransition', 'onVolume', 'playNextChapter', 'prev', 'ready',
        'replayChapter', 'retryBoot', 'returnToHub', 'save', 'setFullscreen', 'setHubFlag', 'setVariable',
        'snapshotReply', 'submitText', 'transitionDone', 'unlockAchievement'
    ]);
    assert.equal(p.api.apiVersion, 1);
    assert.ok(Object.isFrozen(p.api));
    assert.deepEqual(Object.keys(p.api).filter((k) => /ipc|send|invoke|require|channel|nonce|event$/i.test(k)), []);
    assert.equal(p.invokes.length, 1, 'sapaan dikirim sekali saat preload dimuat');
    assert.equal(p.invokes[0].channel, INVOKE_CHANNEL);
    assert.equal(p.invokes[0].envelope.op, 'hello');
    assert.match(p.invokes[0].envelope.nonce, /^[0-9a-f]{32}$/);
    assert.notEqual(loadPreload().invokes[0].envelope.nonce, p.invokes[0].envelope.nonce, 'tiap dokumen nonce sendiri');
});

test('konstanta preload sama dengan konstanta pintu main', () => {
    const source = fs.readFileSync(PRELOAD_FILE, 'utf8');
    const constant = (name) => {
        const m = source.match(new RegExp('const ' + name + ' = ([^;]+);'));
        assert.ok(m, name);
        return vm.runInNewContext('(' + m[1] + ')');
    };
    assert.equal(constant('API_VERSION'), CAPABILITY_API_VERSION);
    assert.equal(constant('INVOKE_CHANNEL'), INVOKE_CHANNEL);
    assert.equal(constant('EVENT_CHANNEL'), EVENT_CHANNEL);
    assert.deepEqual(Array.from(constant('EVENT_NAMES')), Array.from(capability.EVENT_NAMES));
    const ops = [...source.matchAll(/(?:call|invoke)\('([a-zA-Z]+)'/g)].map((m) => m[1]);
    assert.deepEqual([...new Set(ops)].sort(), [...capability.OPERATION_NAMES].sort());
    const code = source.replace(/^\s*\/\/.*$/gm, '');
    assert.equal(/require\((?!'electron'\))/.test(code), false, 'preload sandbox tidak me-require modul lain');
});

test('preload: sapaan diulang hanya untuk document-pending lalu dipakai bersama semua operasi', async () => {
    let pending = 2;
    const p = loadPreload({
        reply: (envelope) => {
            if (envelope.op === 'hello' && pending > 0) {
                pending -= 1;
                return { ok: false, apiVersion: 1, code: 'document-pending', message: 'tunggu' };
            }
            return { ok: true, apiVersion: 1, data: { op: envelope.op } };
        }
    });
    const ctx = await p.api.getContext();
    assert.deepEqual(JSON.parse(JSON.stringify(ctx)), { ok: true, apiVersion: 1, data: { op: 'getContext' } });
    await p.api.ready();
    const ops = p.invokes.map((i) => i.envelope.op);
    assert.deepEqual(ops, ['hello', 'hello', 'hello', 'getContext', 'ready']);
    assert.equal(new Set(p.invokes.map((i) => i.envelope.nonce)).size, 1, 'semua kiriman dokumen ini satu nonce');

    const refused = loadPreload({ reply: (envelope) => envelope.op === 'hello'
        ? { ok: false, apiVersion: 1, code: 'unregistered-sender', message: 'asing' }
        : { ok: true, apiVersion: 1, data: 'tidak boleh terjadi' } });
    const r = await refused.api.getContext();
    assert.equal(r.code, 'unregistered-sender');
    assert.deepEqual(refused.invokes.map((i) => i.envelope.op), ['hello'], 'operasi tidak dikirim tanpa sapaan yang diterima');
});

test('preload: argumen tambahan halaman tidak membelokkan operasi', async () => {
    const p = loadPreload();
    await p.api.getContext({ op: 'next' }, 'ekstra');
    await p.api.ready({ force: true });
    await p.api.next(3, { op: 'ready' });
    await p.api.next({ seq: 1, op: 'getContext' });
    const sent = p.invokes.slice(1).map((i) => [i.envelope.op, JSON.stringify(i.envelope.args), i.extra, Object.keys(i.envelope).sort().join(',')]);
    // Perubahan kontrak C2: ready punya satu parameter bernama (daftar namespace state
    // extension). Argumen pertama diteruskan apa adanya sebagai `namespaces` dan
    // bentuk yang salah ditolak main (player-isolated.test.js); yang tetap dijaga di
    // sini: argumen di luar parameter bernama tidak pernah ikut terkirim.
    assert.deepEqual(sent, [
        ['getContext', '{}', 0, 'apiVersion,args,nonce,op'],
        ['ready', '{"namespaces":{"force":true}}', 0, 'apiVersion,args,nonce,op'],
        ['next', '{"seq":3}', 0, 'apiVersion,args,nonce,op'],
        ['next', '{"seq":{"seq":1,"op":"getContext"}}', 0, 'apiVersion,args,nonce,op']
    ]);
});

test('preload: satu listener ipcRenderer, unsubscribe idempoten, lifecycle bersih', () => {
    const p = loadPreload();
    assert.equal(p.listenerCount(), 0, 'tanpa langganan tidak ada listener');
    const offA = p.api.onDisplay(() => {});
    const offB = p.api.onDisplay(() => {});
    const offC = p.api.onChapterEnd(() => {});
    assert.equal(p.listenerCount(), 1);
    assert.equal(offA(), true);
    assert.equal(offA(), false, 'unsubscribe kedua tidak berefek');
    assert.equal(p.listenerCount(), 1);
    offB();
    offC();
    assert.equal(p.listenerCount(), 0);
    for (let i = 0; i < 5; i++) {
        const off = p.api.onDisplay(() => {});
        const off2 = p.api.onChapterEnd(() => {});
        assert.equal(p.listenerCount(), 1, 'pasang ulang tidak menambah listener');
        off();
        off2();
        assert.equal(p.listenerCount(), 0);
    }
    assert.throws(() => p.api.onDisplay('bukan fungsi'), /harus fungsi/);
    assert.equal(p.listenerCount(), 0);
});

test('preload: callback yang melempar tidak memutus subscriber lain; objek event Electron tidak sampai ke halaman', async () => {
    const p = loadPreload();
    await flush();
    const nonce = p.invokes[0].envelope.nonce;
    const seen = [];
    p.api.onDisplay(() => { throw new Error('callback halaman rusak'); });
    p.api.onDisplay(function () { seen.push(Array.from(arguments)); });
    let offLate = null;
    p.api.onDisplay(() => { if (offLate) offLate(); });
    offLate = p.api.onDisplay(() => seen.push('tidak boleh dipanggil'));
    p.deliver({ apiVersion: 1, event: 'display', nonce, data: { seq: 1, payload: { text: 'Satu' } } });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].length, 1, 'callback menerima satu argumen data saja');
    assert.deepEqual(JSON.parse(JSON.stringify(seen[0][0])), { seq: 1, payload: { text: 'Satu' } });
    assert.equal(p.errors.length, 1);
    assert.match(p.errors[0], /callback halaman rusak/);
    p.deliver({ apiVersion: 1, event: 'display', nonce, data: { seq: 2, payload: { text: 'Dua' } } });
    assert.equal(seen.length, 2, 'subscriber sehat tetap menerima sesudah ada yang melempar');
});

test('preload: event bernonce dokumen lain, versi lain, atau nama tak dikenal dibuang', async () => {
    const p = loadPreload();
    await flush();
    const nonce = p.invokes[0].envelope.nonce;
    const seen = [];
    p.api.onDisplay((d) => seen.push(d));
    p.api.onChapterEnd((d) => seen.push(d));
    p.deliver({ apiVersion: 1, event: 'display', nonce: randomNonce(), data: { seq: 1 } });
    p.deliver({ apiVersion: 2, event: 'display', nonce, data: { seq: 1 } });
    p.deliver({ apiVersion: 1, event: 'vn-engine:update-display', nonce, data: { seq: 1 } });
    p.deliver({ apiVersion: 1, event: 'constructor', nonce, data: {} });
    p.deliver(null);
    p.deliver('display');
    assert.deepEqual(seen, []);
    p.deliver({ apiVersion: 1, event: 'chapter-end', nonce, data: { hasNextChapter: false } });
    assert.equal(seen.length, 1, 'kontrol event milik dokumen ini');
});

test('preload: invoke yang ditolak Electron menjadi diagnosis bridge-unavailable', async () => {
    const p = loadPreload({ reject: true });
    const r = await p.api.getContext();
    assert.equal(r.ok, false);
    assert.equal(r.code, 'bridge-unavailable');
    assert.equal(JSON.stringify(r).includes('No handler'), false);
});

// =============================================
// Adapter core produk
// =============================================

const CORE_ROOT = path.join(engineDir, '__capability-c1-tidak-pernah-ada__');

function coreSetup(naskah) {
    const { core } = muatCoreTerisolasi({ naskah });
    const adapter = createCoreCapabilityAdapter({ engineCore: core, visualNovelsDirectory: CORE_ROOT, logger: silentLogger });
    core.init(() => adapter.sinkWindow, CORE_ROOT);
    const env = setup({ adapter });
    return Object.assign(env, { core });
}

test('adapter core produk: context -> ready -> payload -> next lewat interpreter produk', async () => {
    const env = coreSetup([
        { type: 'dialogue', text: 'Baris satu C1' },
        { type: 'set_var', name: 'skor', op: '=', value: 5 },
        { type: 'dialogue', speaker: 'Rin', text: 'Skor {skor}' },
        { type: 'dialogue', text: 'Baris tiga C1' }
    ]);
    const started = env.adapter.startSession({ storyTitle: 'Novel C1', chapter: 'Bab C1' });
    assert.equal(started.session, env.core.sessionMarker());
    await boundDocument(env, { storyTitle: 'Novel C1', chapter: 'Bab C1', session: started.session });

    assert.deepEqual((await env.doc.call('getContext')).data, { storyTitle: 'Novel C1', chapter: 'Bab C1', language: 'default' });
    assert.deepEqual((await env.doc.call('ready')).data, { delivered: 1, dropped: 0 });
    for (const seq of [1, 2, 3]) assert.equal((await env.doc.call('next', { seq })).ok, true, 'next ' + seq);
    const sent = events(env.doc.frame);
    assert.deepEqual(sent.map((e) => e.event), ['display', 'display', 'display', 'chapter-end']);
    assert.deepEqual(sent.slice(0, 3).map((e) => [e.data.seq, e.data.payload.text]), [[1, 'Baris satu C1'], [2, 'Skor 5'], [3, 'Baris tiga C1']]);
    assert.equal(sent[1].data.payload.speaker, 'Rin');
    assert.equal(sent.some((e) => e.data.payload && 'sessionToken' in e.data.payload), false);
    assert.deepEqual(sent[3].data, { hasNextChapter: false });
    assert.equal(env.core.getState().currentVNIndex, 4);
    assert.deepEqual(env.refusals, []);
});

test('adapter core: sesi core yang diganti menolak pendaftaran lama; sesi baru butuh pendaftaran baru', async () => {
    const env = coreSetup([{ type: 'dialogue', text: 'A' }, { type: 'dialogue', text: 'B' }]);
    const s1 = env.adapter.startSession({ storyTitle: 'Novel C1', chapter: 'Bab C1' });
    await boundDocument(env, { storyTitle: 'Novel C1', chapter: 'Bab C1', session: s1.session });
    assert.equal((await env.doc.call('ready')).ok, true);
    env.core.resetState();
    assert.equal((await env.doc.call('next', { seq: 1 })).code, DIAGNOSIS.SESSION_REPLACED);
    assert.equal(env.adapter.isCurrentSession(s1.session), false);

    const s2 = env.adapter.startSession({ storyTitle: 'Novel C1', chapter: 'Bab C1' });
    assert.notEqual(s2.session, s1.session);
    register(env, { storyTitle: 'Novel C1', chapter: 'Bab C1', session: s2.session });
    env.contents.commit(DOC_URL);
    const fresh = fakeDocument(env.ipc, env.contents);
    assert.equal((await fresh.call('hello')).ok, true);
    assert.equal((await fresh.call('ready')).ok, true);
    assert.deepEqual(events(env.contents.mainFrame).filter((e) => e.nonce === fresh.nonce).map((e) => e.data.payload.text), ['A']);

    // Pendaftaran yang judul/chapter-nya tidak cocok dengan sesi adapter ditolak adapter.
    const s3 = env.adapter.startSession({ storyTitle: 'Novel C1', chapter: 'Bab C1' });
    register(env, { storyTitle: 'Novel C1', chapter: 'Bab Lain', session: s3.session });
    env.contents.commit(DOC_URL);
    const mismatch = fakeDocument(env.ipc, env.contents);
    assert.equal((await mismatch.call('hello')).ok, true);
    assert.equal((await mismatch.call('getContext')).code, DIAGNOSIS.SESSION_REPLACED);
});

// Perubahan kontrak C2: di C1 transisi label berlatar dijawab
// unsupported-engine-output. Sekarang ia event `transition` bernomor seq dari
// penghitung yang sama dengan display, dan dimajukan dengan next seperti player lama
// (request-next-line sesudah titik tengah).
test('adapter core: keluaran engine di luar operasi capability dibuang; transisi label jadi event transition bernomor', async () => {
    const env = coreSetup([
        { type: 'label', name: 'awal', background: 'bg.png' },
        { type: 'dialogue', text: 'Sesudah transisi' }
    ]);
    const s = env.adapter.startSession({ storyTitle: 'Novel C1', chapter: 'Bab C1' });
    await boundDocument(env, { storyTitle: 'Novel C1', chapter: 'Bab C1', session: s.session });
    env.core.processAndSendVNUpdate();
    assert.deepEqual(events(env.doc.frame), [], 'tick di luar operasi tidak punya pemilik');
    const reply = await env.doc.call('ready');
    assert.equal(reply.ok, true, JSON.stringify(reply));
    const [transition] = events(env.doc.frame);
    assert.equal(transition.event, 'transition');
    assert.equal(transition.data.seq, 1);
    assert.equal(transition.data.payload.effect, 'cut');
    assert.equal(transition.data.payload.payload.background, 'bg.png');
    assert.equal('sessionToken' in transition.data.payload, false);
    assert.equal((await env.doc.call('next', { seq: 1 })).ok, true);
    const after = events(env.doc.frame);
    assert.deepEqual(after.map((e) => [e.event, e.data.seq, e.data.payload && e.data.payload.text]),
        [['transition', 1, undefined], ['display', 2, 'Sesudah transisi']]);
});

test('adapter core: startSession menolak nama yang bukan satu komponen path tanpa menyentuh sesi berjalan', () => {
    const env = coreSetup([{ type: 'dialogue', text: 'A' }]);
    const s1 = env.adapter.startSession({ storyTitle: 'Novel C1', chapter: 'Bab C1' });
    for (const spec of [
        { storyTitle: '../luar', chapter: 'Bab C1' },
        { storyTitle: 'Novel C1', chapter: '..\\..\\luar' },
        { storyTitle: 'C:\\absolut', chapter: 'Bab C1' },
        { storyTitle: 'Novel C1', chapter: '' }
    ]) {
        assert.throws(() => env.adapter.startSession(spec), (e) => e.code === 'INVALID_PATH_COMPONENT', JSON.stringify(spec));
    }
    assert.equal(env.adapter.isCurrentSession(s1.session), true);
    assert.equal(env.core.getState().currentStoryTitle, 'Novel C1');
});

// =============================================
// Factory jendela
// =============================================

test('factory jendela: webPreferences terisolasi tidak bisa ditimpa; popup, webview, dan navigasi halaman ditolak', () => {
    class FakeWindow {
        constructor(options) {
            this.options = options;
            this.webContents = new EventEmitter();
            this.webContents.setWindowOpenHandler = (fn) => { this.openHandler = fn; };
        }
    }
    const win = windowModule.createIsolatedPlayerWindow({ BrowserWindow: FakeWindow, windowOptions: { show: false, width: 800 } });
    const prefs = win.options.webPreferences;
    assert.deepEqual([prefs.nodeIntegration, prefs.contextIsolation, prefs.sandbox, prefs.nodeIntegrationInSubFrames, prefs.webviewTag, prefs.nodeIntegrationInWorker],
        [false, true, true, false, false, false]);
    assert.equal(prefs.preload, PRELOAD_FILE);
    assert.equal(win.options.show, false);
    assert.ok(Object.isFrozen(windowModule.ISOLATED_PLAYER_WEB_PREFERENCES));
    assert.throws(() => windowModule.createIsolatedPlayerWindow({ BrowserWindow: FakeWindow, windowOptions: { webPreferences: { nodeIntegration: true } } }), /webPreferences/);
    assert.deepEqual(win.openHandler({ url: 'https://contoh.invalid/' }), { action: 'deny' });
    for (const name of ['will-navigate', 'will-attach-webview']) {
        const event = { prevented: false, preventDefault() { this.prevented = true; } };
        win.webContents.emit(name, event, 'file:///C:/lain.html');
        assert.equal(event.prevented, true, name);
    }
});
