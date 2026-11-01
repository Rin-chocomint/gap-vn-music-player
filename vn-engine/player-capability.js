'use strict';
// =============================================
// Pintu capability player VN (VN-06 C1, diperluas C2)
// =============================================
// Sisi main untuk renderer player yang terisolasi (nodeIntegration:false,
// contextIsolation:true, sandbox:true). Renderer cuma punya API bernama dari
// `player-capability-preload.js`; semua kirimannya lewat SATU kanal invoke dengan
// amplop `{ apiVersion, op, nonce, args }` yang diperiksa di sini sebelum adapter
// mana pun dipanggil. Arah sebaliknya cuma event dari allowlist `EVENT_NAMES`.
//
// Hak dipegang DOKUMEN, bukan webContents dan bukan URL. Main mendaftarkan
// webContents, URL dokumen yang akan ia muat, novel/chapter, dan sesi engine
// SEBELUM dokumen itu dimuat. Dokumen baru terikat sesudah commit navigasinya
// terlihat di sini dan preload-nya menyapa (`hello`) dengan nonce acak buatannya
// sendiri. Nonce itu lahir di isolated world dan tidak pernah terlihat halaman.
//
// Kenapa nonce perlu padahal frame sudah diperiksa: reload ke URL yang sama memakai
// frame host yang sama, processId/routingId tidak berubah. Dari pengirimnya saja
// dua dokumen berurutan tidak bisa dibedakan. Event keluar ikut membawa nonce, dan
// preload dokumen pengganti membuang event yang bukan miliknya; itu menutup kiriman
// yang berangkat sebelum main sempat melihat commit dokumen baru.
//
// Nonce SENDIRIAN tidak memberi akses apa pun: kiriman tetap harus datang dari
// webContents dan frame utama yang terdaftar, untuk pendaftaran yang masih hidup.
//
// Hak yang sudah dicabut tidak pernah hidup lagi. Dokumen pengganti (reload, URL
// lain, Coba Lagi, dsb.) butuh pendaftaran baru dari main dan tidak mewarisi apa pun
// dari dokumen sebelumnya, termasuk status ready dan nomor payload.
//
// C2 menambah operasi player global (pilihan, input teks, transisi, rollback,
// save/muat, navigasi, persetujuan extension, fullscreen) secara aditif: amplop,
// jawaban, dan arti operasi C1 tidak berubah, jadi apiVersion tetap 1. Tiap operasi
// punya skema args sendiri di OPERATIONS; field lain ditolak. Operasi yang
// memajukan cerita memakai aturan seq yang sama dengan `next` (payload terakhir,
// sekali), jadi klik ganda, kelanjutan basi, atau pilihan untuk baris yang sudah
// lewat tidak menggerakkan core. Owner (novel, chapter, sesi) tidak pernah diambil
// dari args: semuanya dari pendaftaran.

const CAPABILITY_API_VERSION = 1;
const INVOKE_CHANNEL = 'vn-player-capability:invoke';
const EVENT_CHANNEL = 'vn-player-capability:event';

const ENVELOPE_KEYS = Object.freeze(['apiVersion', 'op', 'nonce', 'args']);
const NONCE_PATTERN = /^[0-9a-f]{32}$/;

// Arah main -> renderer. Renderer tidak bisa mengirim event, hanya memanggil op.
// `display` dan `transition` sama-sama payload yang bisa dimajukan, jadi keduanya
// mendapat nomor seq dari penghitung yang sama. `volume` = volume global aplikasi
// yang dulu disiarkan ke semua BrowserWindow; view terisolasi bukan BrowserWindow.
const EVENT_NAMES = Object.freeze(['display', 'chapter-end', 'transition', 'notice', 'snapshot-request', 'volume']);
const SEQUENCED_EVENTS = Object.freeze(['display', 'transition']);
const NOTICE_KINDS = Object.freeze(['save-success', 'save-error', 'load-error']);

const DIAGNOSIS = Object.freeze({
    INVALID_PAYLOAD: 'invalid-payload',
    UNSUPPORTED_API_VERSION: 'unsupported-api-version',
    UNKNOWN_OPERATION: 'unknown-operation',
    OPERATION_UNAVAILABLE: 'operation-unavailable',
    UNREGISTERED_SENDER: 'unregistered-sender',
    SUBFRAME: 'subframe',
    FRAME_GONE: 'frame-gone',
    REVOKED: 'revoked',
    DOCUMENT_PENDING: 'document-pending',
    NOT_BOUND: 'not-bound',
    DOCUMENT_MISMATCH: 'document-mismatch',
    SESSION_REPLACED: 'session-replaced',
    OWNER_CHANGED: 'owner-changed',
    NOT_READY: 'not-ready',
    ALREADY_READY: 'already-ready',
    STALE_DISPLAY: 'stale-display',
    UNSUPPORTED_ENGINE_OUTPUT: 'unsupported-engine-output',
    REFUSED: 'refused',
    OPERATION_FAILED: 'operation-failed'
});

// Kode yang boleh diteruskan apa adanya dari error adapter. Error lain jadi
// operation-failed, supaya pesan internal tidak menentukan bentuk diagnosis.
// `refused` dipakai adapter untuk penolakan yang pesannya memang ditulis untuk
// pemain/kreator (mis. Coba Lagi sesudah cerita jalan).
const ADAPTER_CODES = new Set([DIAGNOSIS.UNSUPPORTED_ENGINE_OUTPUT, DIAGNOSIS.SESSION_REPLACED, DIAGNOSIS.REFUSED]);

function capabilityError(code, message) {
    const error = new Error(message);
    error.capabilityCode = code;
    return error;
}

function isPlainObject(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

// =============================================
// SKEMA ARGS
// =============================================
// Validator mengembalikan '' bila sah, selain itu alasan singkat. Batas ukuran di
// sini batas transport; aturan isi tetap milik pemilik datanya di main (save-system,
// format state extension, core).

function seqValue(value) {
    return Number.isSafeInteger(value) && value >= 1 ? '' : 'harus bilangan bulat positif';
}

function indexValue(value) {
    return Number.isSafeInteger(value) && value >= 0 && value < 1000 ? '' : 'harus bilangan bulat 0-999';
}

function boolValue(value) {
    return typeof value === 'boolean' ? '' : 'harus boolean';
}

function textOf(max, allowEmpty) {
    return (value) => {
        if (typeof value !== 'string') return 'harus teks';
        if (!allowEmpty && !value) return 'tidak boleh kosong';
        if (value.length > max) return 'paling panjang ' + max + ' karakter';
        if (/\u0000/.test(value)) return 'memuat NUL';
        return '';
    };
}

function oneOf(...allowed) {
    return (value) => (allowed.includes(value) ? '' : 'harus salah satu dari ' + allowed.join(', '));
}

function slotValue(value) {
    if (value === 'auto' || value === 'quick') return '';
    return Number.isSafeInteger(value) && value >= 0 && value <= 99 ? '' : "harus 'auto', 'quick', atau 0-99";
}

function fileNameValue(value) {
    const base = textOf(260, true)(value);
    if (base) return base;
    return /[\\/\u0000-\u001f]/.test(value) ? 'harus nama berkas tanpa folder' : '';
}

// Data JSON biasa: tidak ada fungsi, kelas, Map, NaN/Infinity, atau graf melingkar.
function jsonData(limitBytes) {
    return (value) => {
        const seen = new Set();
        function walk(node, depth) {
            if (depth > 32) return 'terlalu dalam';
            if (node === null || typeof node === 'boolean' || typeof node === 'string') return '';
            if (typeof node === 'number') return Number.isFinite(node) ? '' : 'angka tidak berhingga';
            if (typeof node !== 'object') return 'bukan data JSON';
            if (seen.has(node)) return 'melingkar';
            seen.add(node);
            if (Array.isArray(node)) {
                for (const item of node) { const why = walk(item, depth + 1); if (why) return why; }
            } else if (isPlainObject(node)) {
                for (const key of Object.keys(node)) { const why = walk(node[key], depth + 1); if (why) return why; }
            } else {
                return 'bukan objek biasa';
            }
            seen.delete(node);
            return '';
        }
        const why = walk(value, 0);
        if (why) return why;
        let size = 0;
        try { size = JSON.stringify(value === undefined ? null : value).length; } catch (e) { return 'tidak bisa diserialkan'; }
        return size > limitBytes ? 'lebih dari ' + limitBytes + ' byte' : '';
    };
}

function namespaceList(value) {
    if (!Array.isArray(value) || value.length > 64) return 'harus daftar paling banyak 64 namespace';
    return value.every((item) => typeof item === 'string' && item.length > 0 && item.length <= 200) ? '' : 'namespace harus teks';
}

const PREFERENCE_RANGES = Object.freeze({
    bgm: [0, 1], voice: [0, 1], sfx: [0, 1], textSpeed: [0, 10000], autoDelay: [0, 600000]
});

function preferencesValue(value) {
    if (!isPlainObject(value)) return 'harus objek';
    for (const key of Object.keys(value)) {
        const range = Object.prototype.hasOwnProperty.call(PREFERENCE_RANGES, key) ? PREFERENCE_RANGES[key] : null;
        if (!range) return 'field preferensi tidak dikenal';
        const v = value[key];
        if (v === null || v === undefined) continue;
        if (typeof v !== 'number' || !Number.isFinite(v) || v < range[0] || v > range[1]) return 'nilai ' + key + ' di luar batas';
    }
    return '';
}

function replyContextValue(value) {
    if (!isPlainObject(value)) return 'harus objek';
    for (const key of Object.keys(value)) {
        if (key !== 'storyTitle' && key !== 'chapter') return 'field context tidak dikenal';
        if (value[key] !== undefined && textOf(512, true)(value[key])) return 'context harus teks';
    }
    return '';
}

function required(check) { return { check, optional: false }; }
function optional(check) { return { check, optional: true }; }

// advance: memajukan cerita dari satu payload; seq wajib payload terakhir yang
//   belum dimajukan, lalu payload itu dianggap sudah dimajukan.
// display: dinilai terhadap payload terakhir yang belum dimajukan, tanpa
//   menandainya (rollback; kalau tidak ada riwayat, cerita tetap bisa maju).
// story: butuh cerita sudah mulai (ready selesai atau payload pertama ada).
const OPERATIONS = Object.freeze({
    hello: { args: {} },
    getContext: { args: {} },
    ready: { args: { namespaces: optional(namespaceList) } },
    next: { args: { seq: required(seqValue) }, advance: true },
    transitionDone: { args: { seq: required(seqValue) }, advance: true },
    choose: { args: { seq: required(seqValue), choiceToken: required(textOf(128)), optionIndex: required(indexValue) }, advance: true },
    submitText: { args: { seq: required(seqValue), value: required(textOf(2000, true)) }, advance: true },
    prev: { args: { seq: required(seqValue) }, display: true },
    setVariable: { args: { name: required(textOf(128)), op: optional(textOf(16)), value: optional(jsonData(16 * 1024)) }, story: true },
    getHistory: { args: {} },
    snapshotReply: {
        args: {
            requestId: required(textOf(64)), ok: required(boolValue), block: optional(jsonData(2 * 1024 * 1024)),
            reason: optional(textOf(400, true)), context: required(replyContextValue)
        }
    },
    listSaves: { args: {} },
    save: {
        args: {
            slot: required(slotValue), previewType: optional(oneOf('image', 'video')),
            previewImage: optional(fileNameValue), playerPreferences: optional(preferencesValue)
        },
        story: true
    },
    load: { args: { slot: required(slotValue) }, story: true },
    deleteSave: { args: { slot: required(slotValue) }, story: true },
    setHubFlag: { args: { key: required(textOf(128)), value: optional(jsonData(4096)) }, story: true },
    unlockAchievement: { args: { id: required(textOf(128)) }, story: true },
    approveExtension: { args: { scope: required(oneOf('novel', 'chapter')) } },
    retryBoot: { args: {} },
    replayChapter: { args: {}, story: true },
    playNextChapter: { args: {}, story: true },
    returnToHub: { args: {} },
    exitToManager: { args: {} },
    getFullscreen: { args: {} },
    setFullscreen: { args: { on: required(boolValue) } }
});

// Hash diabaikan: perubahan hash tidak membuat dokumen baru, dan getURL() ikut
// membawanya. Query tetap bagian identitas dokumen yang diharapkan.
function documentUrl(value) {
    try {
        const url = new URL(String(value));
        url.hash = '';
        return url.href;
    } catch (e) {
        return null;
    }
}

function sameDocumentUrl(a, b) {
    const left = documentUrl(a);
    return left !== null && left === documentUrl(b);
}

function sameFrame(a, b) {
    if (!a || !b) return false;
    return a === b || (a.processId === b.processId && a.routingId === b.routingId);
}

function frameAlive(frame) {
    if (!frame || frame.detached === true) return false;
    try {
        return !(typeof frame.isDestroyed === 'function' && frame.isDestroyed());
    } catch (e) {
        return false;
    }
}

function shortKeys(keys) {
    return keys.slice(0, 5).map((key) => String(key).slice(0, 40)).join(', ');
}

/**
 * @param {object} options
 * @param {{handle: Function, removeHandler: Function}} options.ipcMain
 * @param {object} options.adapter layanan sempit milik produk, lihat
 *   player-capability-core.js dan player-isolated-host.js. Wajib:
 *   isCurrentSession(session), getContext(view), ready(view, emit), next(view, emit).
 *   Operasi C2 opsional; tanpa metodenya operasi itu dijawab operation-unavailable.
 *   Semua metode dipanggil `(view, emit, args, doc)`; `doc` = { contents, frame,
 *   generation, isCurrent() } dokumen terikat, hanya untuk main. isCurrent() menilai
 *   pemilik operasi itu dengan penilai yang sama dengan jawaban dan event.
 * @param {object} [options.logger]
 * @param {function(object): void} [options.onRefusal] dipanggil dengan salinan tiap
 *   penolakan; dipakai harness untuk melihat penolakan yang jawabannya tidak pernah
 *   sampai ke siapa pun (dokumen pemiliknya sudah hilang).
 */
function createPlayerCapabilityService(options) {
    const opts = options || {};
    const { ipcMain, adapter } = opts;
    const logger = opts.logger || console;
    const onRefusal = typeof opts.onRefusal === 'function' ? opts.onRefusal : null;
    if (!ipcMain || typeof ipcMain.handle !== 'function' || typeof ipcMain.removeHandler !== 'function') {
        throw new TypeError('ipcMain dengan handle/removeHandler wajib diisi.');
    }
    for (const name of ['isCurrentSession', 'getContext', 'ready', 'next']) {
        if (!adapter || typeof adapter[name] !== 'function') throw new TypeError('Adapter capability tanpa ' + name + '().');
    }

    // webContents -> pendaftaran terakhirnya, termasuk yang sudah dicabut, supaya
    // dokumen yang haknya dicabut mendapat diagnosis "revoked" beserta sebabnya.
    const registrations = new Map();
    const watchers = new Map();
    let generationCounter = 0;
    let disposed = false;

    function refuse(code, message) {
        const reply = { ok: false, apiVersion: CAPABILITY_API_VERSION, code, message };
        if (code !== DIAGNOSIS.DOCUMENT_PENDING) logger.warn('[VN Capability] Ditolak (' + code + '): ' + message);
        if (onRefusal) {
            try { onRefusal(Object.assign({}, reply)); } catch (e) { /* pengamat tidak boleh mengubah jawaban */ }
        }
        return reply;
    }

    function accept(data) {
        return { ok: true, apiVersion: CAPABILITY_API_VERSION, data };
    }

    function revoke(reg, reason) {
        if (!reg || reg.state === 'revoked') return false;
        reg.state = 'revoked';
        reg.reason = String(reason || 'revoked-by-main');
        logger.log('[VN Capability] Hak dokumen generasi ' + reg.generation + ' dicabut: ' + reg.reason + '.');
        if (typeof reg.onRevoked === 'function') {
            try { reg.onRevoked(reg.reason); } catch (e) { logger.error('[VN Capability] Pengamat pencabutan melempar:', e && e.message); }
        }
        return true;
    }

    function revokeContents(contents, reason) {
        return revoke(registrations.get(contents), reason);
    }

    function onMainFrameCommit(contents, url) {
        const reg = registrations.get(contents);
        if (!reg || reg.state === 'revoked') return;
        if (reg.state === 'awaiting') {
            if (sameDocumentUrl(url, reg.expectedUrl)) reg.state = 'committed';
            else revoke(reg, 'unexpected-document');
            return;
        }
        // Commit kedua sesudah dokumen yang diharapkan: reload, URL sama, atau URL
        // lain. Dokumen yang memegang hak sudah tidak ada.
        revoke(reg, 'navigated');
    }

    function onMainFrameLoadFailed(contents) {
        const reg = registrations.get(contents);
        // Sesudah terikat, navigasi yang gagal (termasuk yang dibatalkan factory
        // jendela) tidak mengganti dokumen; dokumen error yang sempat commit
        // tertangkap pemeriksaan URL dan nonce. Sebelum terikat, gagal muat berarti
        // dokumen yang diharapkan tidak pernah utuh.
        if (reg && (reg.state === 'awaiting' || reg.state === 'committed')) revoke(reg, 'load-failed');
    }

    function watch(contents) {
        if (watchers.has(contents)) return;
        const onNavigate = (_event, url) => onMainFrameCommit(contents, url);
        const onFailLoad = (_event, _code, _description, _url, isMainFrame) => {
            if (isMainFrame !== false) onMainFrameLoadFailed(contents);
        };
        const onGone = () => revokeContents(contents, 'render-process-gone');
        const onDestroyed = () => {
            revokeContents(contents, 'destroyed');
            unwatch(contents);
            registrations.delete(contents);
        };
        contents.on('did-navigate', onNavigate);
        contents.on('did-fail-load', onFailLoad);
        contents.on('render-process-gone', onGone);
        contents.on('destroyed', onDestroyed);
        watchers.set(contents, () => {
            contents.removeListener('did-navigate', onNavigate);
            contents.removeListener('did-fail-load', onFailLoad);
            contents.removeListener('render-process-gone', onGone);
            contents.removeListener('destroyed', onDestroyed);
        });
    }

    function unwatch(contents) {
        const detach = watchers.get(contents);
        if (!detach) return;
        watchers.delete(contents);
        detach();
    }

    function sessionStillCurrent(reg) {
        let current = false;
        try { current = adapter.isCurrentSession(reg.session) === true; } catch (e) { current = false; }
        if (!current) revoke(reg, 'session-replaced');
        return current;
    }

    function documentStillCurrent(reg) {
        let ok = false;
        try {
            ok = !reg.contents.isDestroyed() && frameAlive(reg.frame) &&
                sameFrame(reg.frame, reg.contents.mainFrame) &&
                sameDocumentUrl(reg.contents.getURL(), reg.expectedUrl);
        } catch (e) {
            ok = false;
        }
        if (!ok) revoke(reg, 'frame-gone');
        return ok;
    }

    // Satu-satunya penilai "hasil ini masih boleh diserahkan": dipakai sebelum
    // jawaban operasi dan sebelum tiap event keluar, termasuk yang lahir sesudah await.
    function ownerCurrent(reg, ticket) {
        return registrations.get(reg.contents) === reg && reg.state === 'bound' &&
            reg.nonce === ticket.nonce && documentStillCurrent(reg) && sessionStillCurrent(reg);
    }

    function locate(event) {
        const contents = event && event.sender;
        const reg = contents ? registrations.get(contents) : undefined;
        if (!reg) return { refusal: refuse(DIAGNOSIS.UNREGISTERED_SENDER, 'Pengirim bukan jendela player yang didaftarkan main.') };
        const frame = event.senderFrame;
        if (!frameAlive(frame)) return { refusal: refuse(DIAGNOSIS.FRAME_GONE, 'Frame pengirim sudah tidak ada.') };
        if (frame.parent) return { refusal: refuse(DIAGNOSIS.SUBFRAME, 'Hanya frame utama dokumen player yang boleh memakai API ini.') };
        if (!sameFrame(frame, contents.mainFrame)) {
            return { refusal: refuse(DIAGNOSIS.FRAME_GONE, 'Frame pengirim bukan lagi frame utama jendela ini.') };
        }
        if (reg.state === 'revoked') return { refusal: refuse(DIAGNOSIS.REVOKED, 'Hak dokumen ini sudah dicabut (' + reg.reason + ').') };
        return { reg, frame };
    }

    function parseEnvelope(envelope, extra) {
        if (extra.length > 0) return { refusal: refuse(DIAGNOSIS.INVALID_PAYLOAD, 'Argumen di luar amplop tidak diterima.') };
        if (!isPlainObject(envelope)) return { refusal: refuse(DIAGNOSIS.INVALID_PAYLOAD, 'Amplop harus objek biasa.') };
        const foreign = Object.keys(envelope).filter((key) => !ENVELOPE_KEYS.includes(key));
        if (foreign.length) return { refusal: refuse(DIAGNOSIS.INVALID_PAYLOAD, 'Field amplop tidak dikenal: ' + shortKeys(foreign) + '.') };
        if (envelope.apiVersion !== CAPABILITY_API_VERSION) {
            return { refusal: refuse(DIAGNOSIS.UNSUPPORTED_API_VERSION, 'Versi API ' + CAPABILITY_API_VERSION + ' yang didukung.') };
        }
        const op = envelope.op;
        if (typeof op !== 'string' || !Object.prototype.hasOwnProperty.call(OPERATIONS, op)) {
            return { refusal: refuse(DIAGNOSIS.UNKNOWN_OPERATION, 'Operasi tidak dikenal.') };
        }
        if (typeof envelope.nonce !== 'string' || !NONCE_PATTERN.test(envelope.nonce)) {
            return { refusal: refuse(DIAGNOSIS.INVALID_PAYLOAD, 'Nonce dokumen tidak sah.') };
        }
        const args = envelope.args;
        if (!isPlainObject(args)) return { refusal: refuse(DIAGNOSIS.INVALID_PAYLOAD, 'args harus objek biasa.') };
        const schema = OPERATIONS[op].args;
        const foreignArgs = Object.keys(args).filter((key) => !Object.prototype.hasOwnProperty.call(schema, key));
        if (foreignArgs.length) {
            return { refusal: refuse(DIAGNOSIS.INVALID_PAYLOAD, 'Field args tidak dikenal untuk ' + op + ': ' + shortKeys(foreignArgs) + '.') };
        }
        for (const key of Object.keys(schema)) {
            const field = schema[key];
            const present = Object.prototype.hasOwnProperty.call(args, key) && args[key] !== undefined;
            if (!present) {
                if (field.optional) continue;
                return { refusal: refuse(DIAGNOSIS.INVALID_PAYLOAD, key + ' wajib diisi untuk ' + op + '.') };
            }
            const why = field.check(args[key]);
            if (why) return { refusal: refuse(DIAGNOSIS.INVALID_PAYLOAD, key + ' ' + why + '.') };
        }
        return { op, nonce: envelope.nonce, args };
    }

    function hello(reg, frame, nonce) {
        if (reg.state === 'awaiting') {
            return refuse(DIAGNOSIS.DOCUMENT_PENDING, 'Commit dokumen yang diharapkan belum terlihat di main.');
        }
        if (reg.state === 'bound') {
            // Preload baru sudah berjalan di frame utama tanpa commit yang terlihat.
            // Mengikat ulang berarti menyerahkan hak dokumen lama ke dokumen yang
            // tidak pernah didaftarkan; yang aman cuma mencabut.
            revoke(reg, 'document-replaced');
            return refuse(DIAGNOSIS.REVOKED, 'Dokumen lain menyapa untuk pendaftaran yang sudah terikat; hak dicabut.');
        }
        if (!sameDocumentUrl(frame.url, reg.expectedUrl)) {
            revoke(reg, 'unexpected-document');
            return refuse(DIAGNOSIS.REVOKED, 'Dokumen yang menyapa bukan dokumen yang didaftarkan main.');
        }
        if (!sessionStillCurrent(reg)) return refuse(DIAGNOSIS.SESSION_REPLACED, 'Sesi engine pendaftaran ini sudah diganti.');
        reg.state = 'bound';
        reg.nonce = nonce;
        reg.frame = frame;
        return accept(null);
    }

    function createEmitter(reg, ticket) {
        return function emit(eventName, data) {
            if (!EVENT_NAMES.includes(eventName)) {
                throw new TypeError('Event "' + String(eventName).slice(0, 40) + '" tidak ada di allowlist arah main ke renderer.');
            }
            if (eventName === 'notice' && !(data && NOTICE_KINDS.includes(data.kind))) {
                throw new TypeError('Jenis notice tidak dikenal.');
            }
            if (!ownerCurrent(reg, ticket)) {
                refuse(DIAGNOSIS.OWNER_CHANGED, 'Event ' + eventName + ' milik dokumen/sesi yang sudah berganti; tidak dikirim.');
                return false;
            }
            let copy;
            try {
                copy = structuredClone(data === undefined ? null : data);
            } catch (e) {
                throw capabilityError(DIAGNOSIS.OPERATION_FAILED, 'Data event ' + eventName + ' tidak bisa disalin.');
            }
            let eventData = copy;
            if (SEQUENCED_EVENTS.includes(eventName)) {
                reg.displaySeq += 1;
                eventData = { seq: reg.displaySeq, payload: copy };
            }
            try {
                reg.frame.send(EVENT_CHANNEL, { apiVersion: CAPABILITY_API_VERSION, event: eventName, nonce: reg.nonce, data: eventData });
            } catch (e) {
                revoke(reg, 'frame-gone');
                return false;
            }
            return true;
        };
    }

    // Satu baris per operasi, ditulis eksplisit: nama op tidak pernah dipakai sebagai
    // kunci ke objek adapter, jadi field adapter lain tidak bisa ikut terpanggil.
    function callAdapter(op, view, emit, args, doc) {
        const call = (fn) => {
            if (typeof fn !== 'function') throw capabilityError(DIAGNOSIS.OPERATION_UNAVAILABLE, 'Operasi ' + op + ' tidak tersedia di perakitan ini.');
            return fn.call(adapter, view, emit, args, doc);
        };
        switch (op) {
            case 'getContext': return call(adapter.getContext);
            case 'ready': return call(adapter.ready);
            case 'next': return call(adapter.next);
            case 'transitionDone': return call(adapter.transitionDone);
            case 'choose': return call(adapter.choose);
            case 'submitText': return call(adapter.submitText);
            case 'prev': return call(adapter.prev);
            case 'setVariable': return call(adapter.setVariable);
            case 'getHistory': return call(adapter.getHistory);
            case 'snapshotReply': return call(adapter.snapshotReply);
            case 'listSaves': return call(adapter.listSaves);
            case 'save': return call(adapter.save);
            case 'load': return call(adapter.load);
            case 'deleteSave': return call(adapter.deleteSave);
            case 'setHubFlag': return call(adapter.setHubFlag);
            case 'unlockAchievement': return call(adapter.unlockAchievement);
            case 'approveExtension': return call(adapter.approveExtension);
            case 'retryBoot': return call(adapter.retryBoot);
            case 'replayChapter': return call(adapter.replayChapter);
            case 'playNextChapter': return call(adapter.playNextChapter);
            case 'returnToHub': return call(adapter.returnToHub);
            case 'exitToManager': return call(adapter.exitToManager);
            case 'getFullscreen': return call(adapter.getFullscreen);
            case 'setFullscreen': return call(adapter.setFullscreen);
            default: throw capabilityError(DIAGNOSIS.UNKNOWN_OPERATION, 'Operasi tidak dikenal.');
        }
    }

    async function runOperation(reg, op, args) {
        const spec = OPERATIONS[op];
        if (op === 'ready') {
            if (reg.readyState !== 'none') return refuse(DIAGNOSIS.ALREADY_READY, 'Dokumen ini sudah mengirim ready.');
            reg.readyState = 'pending';
        }
        let advancedBefore = null;
        if (spec.advance || spec.display) {
            if (reg.displaySeq === 0) return refuse(DIAGNOSIS.NOT_READY, 'Belum ada payload tampilan untuk dilanjutkan.');
            // Hanya payload terakhir yang boleh dimajukan, dan cuma sekali. Klik ganda
            // atau kelanjutan dari payload lama tidak memajukan cerita lagi.
            if (args.seq !== reg.displaySeq || args.seq <= reg.advancedSeq) {
                return refuse(DIAGNOSIS.STALE_DISPLAY, 'seq bukan payload tampilan terakhir atau sudah dilanjutkan.');
            }
            if (spec.advance) {
                advancedBefore = reg.advancedSeq;
                reg.advancedSeq = args.seq;
            }
        }
        if (spec.story && reg.readyState !== 'done' && reg.displaySeq === 0) {
            return refuse(DIAGNOSIS.NOT_READY, 'Cerita dokumen ini belum dimulai.');
        }
        const ticket = { nonce: reg.nonce };
        // `isCurrent` = penilai hasil di bawah, untuk adapter yang menunggu sesuatu
        // (dialog keamanan) sebelum efeknya sendiri. Hasil yang dibuang sesudah await
        // tidak menarik kembali chapter yang sudah dibuka di antaranya.
        const doc = Object.freeze({
            contents: reg.contents,
            frame: reg.frame,
            generation: reg.generation,
            isCurrent: () => ownerCurrent(reg, ticket)
        });
        let result;
        try {
            result = await callAdapter(op, reg.view, createEmitter(reg, ticket), args, doc);
        } catch (error) {
            if (op === 'ready' && reg.readyState === 'pending') reg.readyState = 'none';
            // `refused` dari adapter berarti permintaannya ditolak SEBELUM core
            // disentuh (mis. pilihan di luar daftar). Payload itu belum dimajukan, jadi
            // haknya dikembalikan; tanpa ini satu intent salah mengunci baris itu.
            if (advancedBefore !== null && error && error.capabilityCode === DIAGNOSIS.REFUSED &&
                reg.advancedSeq === args.seq && reg.displaySeq === args.seq) {
                reg.advancedSeq = advancedBefore;
            }
            if (!ownerCurrent(reg, ticket)) return refuse(DIAGNOSIS.OWNER_CHANGED, 'Operasi ' + op + ' selesai sesudah pemiliknya berganti.');
            if (error && error.capabilityCode === DIAGNOSIS.OPERATION_UNAVAILABLE) {
                return refuse(DIAGNOSIS.OPERATION_UNAVAILABLE, 'Operasi ' + op + ' tidak tersedia di perakitan ini.');
            }
            logger.error('[VN Capability] Operasi ' + op + ' gagal:', error && error.message);
            // Pesan error lain bisa memuat path absolut atau isi internal main; yang
            // sampai ke renderer cuma pesan yang memang ditulis untuk pintu ini.
            if (error && ADAPTER_CODES.has(error.capabilityCode)) {
                return refuse(error.capabilityCode, String(error.message).slice(0, 200));
            }
            return refuse(DIAGNOSIS.OPERATION_FAILED, 'Operasi ' + op + ' gagal di main.');
        }
        if (!ownerCurrent(reg, ticket)) {
            return refuse(DIAGNOSIS.OWNER_CHANGED, 'Hasil ' + op + ' tiba sesudah dokumen atau sesi pemiliknya berganti; dibuang.');
        }
        if (op === 'ready') reg.readyState = 'done';
        let copy;
        try {
            copy = structuredClone(result === undefined ? null : result);
        } catch (e) {
            return refuse(DIAGNOSIS.OPERATION_FAILED, 'Hasil ' + op + ' tidak bisa disalin.');
        }
        return accept(copy);
    }

    async function handleInvoke(event, envelope, ...extra) {
        const located = locate(event);
        if (located.refusal) return located.refusal;
        const { reg, frame } = located;
        const parsed = parseEnvelope(envelope, extra);
        if (parsed.refusal) return parsed.refusal;
        const { op, nonce, args } = parsed;

        if (op === 'hello') return hello(reg, frame, nonce);
        if (reg.state !== 'bound') return refuse(DIAGNOSIS.NOT_BOUND, 'Dokumen untuk pendaftaran ini belum terikat.');
        if (nonce !== reg.nonce || !sameFrame(frame, reg.frame)) {
            // Sengaja tidak mencabut: kiriman basi tidak boleh bisa menjatuhkan hak
            // dokumen sah yang sudah terikat. Dokumen baru tanpa commit yang terlihat
            // tertangkap di hello().
            return refuse(DIAGNOSIS.DOCUMENT_MISMATCH, 'Pemanggil bukan dokumen yang terikat pada pendaftaran ini.');
        }
        if (!documentStillCurrent(reg)) return refuse(DIAGNOSIS.REVOKED, 'Dokumen terikat sudah tidak tampil.');
        if (!sessionStillCurrent(reg)) return refuse(DIAGNOSIS.SESSION_REPLACED, 'Sesi engine pendaftaran ini sudah diganti.');
        return runOperation(reg, op, args);
    }

    ipcMain.handle(INVOKE_CHANNEL, handleInvoke);

    /**
     * Daftarkan dokumen yang SEBENTAR LAGI dimuat main ke webContents ini.
     * Panggil sebelum loadFile/loadURL/reload; dokumen yang sudah tampil saat
     * pendaftaran dibuat tidak akan pernah terikat (commit-nya sudah lewat).
     * Pendaftaran sebelumnya untuk webContents yang sama langsung dicabut.
     * `onRevoked(reason)` opsional, dipanggil sekali saat hak dokumen ini dicabut.
     */
    function register(spec) {
        if (disposed) throw new Error('Layanan capability sudah dibongkar.');
        const s = spec || {};
        const contents = s.webContents;
        if (!contents || typeof contents.on !== 'function' || typeof contents.isDestroyed !== 'function' || contents.isDestroyed()) {
            throw new TypeError('webContents tidak sah atau sudah hancur.');
        }
        const expectedUrl = documentUrl(s.expectedUrl);
        if (!expectedUrl) throw new TypeError('URL dokumen yang diharapkan tidak sah.');
        if (typeof s.storyTitle !== 'string' || !s.storyTitle || typeof s.chapter !== 'string' || !s.chapter) {
            throw new TypeError('Novel dan chapter wajib diisi main.');
        }
        if (s.session === undefined || s.session === null) throw new TypeError('Sesi engine wajib diisi main.');

        revokeContents(contents, 'replaced-registration');
        const reg = {
            generation: ++generationCounter,
            contents,
            expectedUrl,
            storyTitle: s.storyTitle,
            chapter: s.chapter,
            session: s.session,
            state: 'awaiting',
            reason: null,
            nonce: null,
            frame: null,
            readyState: 'none',
            displaySeq: 0,
            advancedSeq: 0,
            onRevoked: typeof s.onRevoked === 'function' ? s.onRevoked : null
        };
        reg.view = Object.freeze({ generation: reg.generation, storyTitle: reg.storyTitle, chapter: reg.chapter, session: reg.session });
        registrations.set(contents, reg);
        watch(contents);
        return Object.freeze({
            generation: reg.generation,
            status: () => ({ state: reg.state, reason: reg.reason, readyState: reg.readyState, displaySeq: reg.displaySeq }),
            revoke: (reason) => revoke(reg, reason || 'revoked-by-main')
        });
    }

    function statusOf(contents) {
        const reg = registrations.get(contents);
        if (!reg) return null;
        return { generation: reg.generation, state: reg.state, reason: reg.reason, readyState: reg.readyState, displaySeq: reg.displaySeq };
    }

    /**
     * Kirim event ke dokumen yang SEKARANG terikat di webContents ini, di luar
     * operasi yang dimintanya (mis. permintaan potret state extension untuk
     * autosave). Pemeriksaan pemilik sama dengan event dari operasi.
     * @returns {boolean} false bila tidak ada dokumen terikat yang sah
     */
    function emitToCurrent(contents, eventName, data) {
        const reg = registrations.get(contents);
        if (!reg || reg.state !== 'bound') return false;
        return createEmitter(reg, { nonce: reg.nonce })(eventName, data);
    }

    function dispose() {
        if (disposed) return;
        disposed = true;
        ipcMain.removeHandler(INVOKE_CHANNEL);
        for (const reg of registrations.values()) revoke(reg, 'service-disposed');
        for (const contents of Array.from(watchers.keys())) unwatch(contents);
        registrations.clear();
    }

    return Object.freeze({
        register,
        revoke: (contents, reason) => revokeContents(contents, reason || 'revoked-by-main'),
        statusOf,
        emitToCurrent,
        dispose
    });
}

module.exports = {
    CAPABILITY_API_VERSION,
    INVOKE_CHANNEL,
    EVENT_CHANNEL,
    OPERATION_NAMES: Object.freeze(Object.keys(OPERATIONS)),
    EVENT_NAMES,
    NOTICE_KINDS,
    DIAGNOSIS,
    capabilityError,
    createPlayerCapabilityService
};
