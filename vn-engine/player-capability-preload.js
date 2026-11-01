'use strict';
// =============================================
// Preload capability player VN (VN-06 C1, diperluas C2)
// =============================================
// Dimuat Electron ke jendela player terisolasi (sandbox:true, contextIsolation:true,
// nodeIntegration:false). Di sandbox, preload cuma boleh me-require `electron` dan
// segelintir modul bawaan; berkas lokal TIDAK bisa di-require. Karena itu konstanta
// di bawah salinan dari player-capability.js, dan test memastikan keduanya sama.
// Jangan "dirapikan" jadi require('./player-capability'): preload gagal dimuat dan
// halaman berjalan tanpa API sama sekali.
//
// Halaman hanya mendapat `window.vnPlayerCapability`: fungsi bernama dengan argumen
// tetap. Tidak ada ipcRenderer, nama kanal, objek event Electron, atau nonce dokumen
// yang menyeberang ke main world. Main tetap memeriksa ulang semua amplop; preload
// bukan penjaga, ia cuma tidak memberi jalan pintas. Args dirakit dari parameter
// bernama satu per satu, jadi field tambahan dari halaman tidak ikut terkirim.

const { contextBridge, ipcRenderer } = require('electron');

const API_VERSION = 1;
const INVOKE_CHANNEL = 'vn-player-capability:invoke';
const EVENT_CHANNEL = 'vn-player-capability:event';
const GLOBAL_NAME = 'vnPlayerCapability';
const EVENT_NAMES = ['display', 'chapter-end', 'transition', 'notice', 'snapshot-request', 'volume'];

// Sapaan bisa tiba di main sebelum main melihat commit dokumen ini. Main menjawab
// document-pending; ulangi sebentar. Batasnya sekitar satu detik, sesudah itu
// dokumen ini dianggap tidak pernah mendapat hak.
const HELLO_ATTEMPTS = 40;
const HELLO_RETRY_MS = 25;

function randomNonce() {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    let hex = '';
    for (let i = 0; i < bytes.length; i++) hex += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
    return hex;
}

// Identitas dokumen ini di mata main. Hidup hanya di isolated world; dokumen
// berikutnya di frame yang sama mendapat preload dan nonce baru.
const documentNonce = randomNonce();

function refusal(code, message) {
    return { ok: false, apiVersion: API_VERSION, code, message };
}

function invoke(op, args) {
    return ipcRenderer.invoke(INVOKE_CHANNEL, { apiVersion: API_VERSION, op, nonce: documentNonce, args })
        .catch(() => refusal('bridge-unavailable', 'Layanan player di main tidak tersedia.'));
}

let helloResult = null;
function hello() {
    if (!helloResult) {
        helloResult = (async () => {
            for (let attempt = 1; ; attempt++) {
                const reply = await invoke('hello', {});
                if (!reply || reply.code !== 'document-pending' || attempt >= HELLO_ATTEMPTS) return reply;
                await new Promise((resolve) => setTimeout(resolve, HELLO_RETRY_MS));
            }
        })();
    }
    return helloResult;
}

// Field undefined tidak dikirim: bagi main itu sama dengan tidak diisi, dan amplop
// yang dicatat tetap persis berisi yang dipanggil halaman.
function args(fields) {
    const out = {};
    for (const key of Object.keys(fields)) if (fields[key] !== undefined) out[key] = fields[key];
    return out;
}

async function call(op, fields) {
    const greeting = await hello();
    if (!greeting || greeting.ok !== true) return greeting || refusal('bridge-unavailable', 'Sapaan dokumen tidak dijawab main.');
    return invoke(op, args(fields || {}));
}

const subscribers = new Map(EVENT_NAMES.map((name) => [name, new Set()]));
let listening = false;

// Satu listener ipcRenderer untuk semua langganan. Objek event Electron (sender,
// ports, senderFrame) berhenti di sini; callback halaman cuma menerima data.
function dispatch(_event, envelope) {
    if (!envelope || typeof envelope !== 'object' || envelope.apiVersion !== API_VERSION) return;
    if (envelope.nonce !== documentNonce) return;
    const set = subscribers.get(envelope.event);
    if (!set) return;
    for (const entry of Array.from(set)) {
        if (!set.has(entry)) continue;
        try {
            entry.callback(envelope.data);
        } catch (error) {
            console.error('[VN Capability] Callback ' + envelope.event + ' melempar:', error);
        }
    }
}

function syncListener() {
    let wanted = false;
    for (const set of subscribers.values()) if (set.size > 0) wanted = true;
    if (wanted && !listening) {
        ipcRenderer.on(EVENT_CHANNEL, dispatch);
        listening = true;
    } else if (!wanted && listening) {
        ipcRenderer.removeListener(EVENT_CHANNEL, dispatch);
        listening = false;
    }
}

function subscribe(name, callback) {
    if (typeof callback !== 'function') throw new TypeError('Callback ' + name + ' harus fungsi.');
    const set = subscribers.get(name);
    const entry = { callback };
    set.add(entry);
    syncListener();
    let active = true;
    return function unsubscribe() {
        if (!active) return false;
        active = false;
        set.delete(entry);
        syncListener();
        return true;
    };
}

function replyFields(reply) {
    const r = reply && typeof reply === 'object' ? reply : {};
    const context = r.context && typeof r.context === 'object'
        ? args({ storyTitle: r.context.storyTitle, chapter: r.context.chapter }) : undefined;
    return { requestId: r.requestId, ok: r.ok, block: r.block, reason: r.reason, context };
}

function saveFields(slot, details) {
    const d = details && typeof details === 'object' ? details : {};
    return { slot, previewType: d.previewType, previewImage: d.previewImage, playerPreferences: d.playerPreferences };
}

contextBridge.exposeInMainWorld(GLOBAL_NAME, Object.freeze({
    apiVersion: API_VERSION,
    getContext: () => call('getContext', {}),
    ready: (namespaces) => call('ready', { namespaces }),
    next: (seq) => call('next', { seq }),
    transitionDone: (seq) => call('transitionDone', { seq }),
    choose: (seq, choiceToken, optionIndex) => call('choose', { seq, choiceToken, optionIndex }),
    submitText: (seq, value) => call('submitText', { seq, value }),
    prev: (seq) => call('prev', { seq }),
    setVariable: (name, op, value) => call('setVariable', { name, op, value }),
    getHistory: () => call('getHistory', {}),
    snapshotReply: (reply) => call('snapshotReply', replyFields(reply)),
    listSaves: () => call('listSaves', {}),
    save: (slot, details) => call('save', saveFields(slot, details)),
    load: (slot) => call('load', { slot }),
    deleteSave: (slot) => call('deleteSave', { slot }),
    setHubFlag: (key, value) => call('setHubFlag', { key, value }),
    unlockAchievement: (id) => call('unlockAchievement', { id }),
    approveExtension: (scope) => call('approveExtension', { scope }),
    retryBoot: () => call('retryBoot', {}),
    replayChapter: () => call('replayChapter', {}),
    playNextChapter: () => call('playNextChapter', {}),
    returnToHub: () => call('returnToHub', {}),
    exitToManager: () => call('exitToManager', {}),
    getFullscreen: () => call('getFullscreen', {}),
    setFullscreen: (on) => call('setFullscreen', { on }),
    onDisplay: (callback) => subscribe('display', callback),
    onChapterEnd: (callback) => subscribe('chapter-end', callback),
    onTransition: (callback) => subscribe('transition', callback),
    onNotice: (callback) => subscribe('notice', callback),
    onSnapshotRequest: (callback) => subscribe('snapshot-request', callback),
    onVolume: (callback) => subscribe('volume', callback)
}));

hello();
