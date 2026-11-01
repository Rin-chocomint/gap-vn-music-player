// ============================================================================
// 3. PRELOAD PERMUKAAN TEMA
// Satu-satunya jembatan antara halaman tema dan aplikasi. Halaman tema berjalan
// tanpa Node (nodeIntegration mati, contextIsolation hidup), jadi apa pun yang
// tidak ada di objek `GapShell` memang tidak tersedia untuknya.
//
// Semua percakapan lewat host renderer (sendToHost), bukan langsung ke main
// process. Sengaja: host yang memegang DOM aplikasi dan handler menu, jadi
// perintah navigasi cukup jadi klik pada elemen yang sudah ada. Satu jalur,
// satu tempat memeriksa.
// ============================================================================

const { contextBridge, ipcRenderer } = require('electron');

const NAV_ACTIONS = ['startGame', 'openOptions', 'openEditor', 'openCharacter', 'goTitle', 'quit'];

// Kapabilitas yang membawa data. Tiap satunya punya bentuk yang sama: state()
// yang sinkron, on('change') untuk perubahan, dan sejumlah perintah. Dibuat
// seragam supaya pembuat tema cukup belajar satu pola.
const DATA_DOMAINS = {
    profile: [],
    // Tidak ada `prev`: aplikasi memang cuma punya jalur maju. Menambahkan
    // perintah yang diam-diam tidak bekerja lebih buruk daripada tidak punya.
    wallpaper: ['next', 'pause', 'setFilter'],
    musicPlayer: ['toggle', 'next', 'prev', 'shuffle', 'seek', 'setVolume', 'playIndex', 'playOnlineIndex', 'openOnline', 'openPlayer', 'closePlayer'],
    ping: ['connect', 'disconnect'],
    system: ['notify', 'checkUpdate'],
    // Katalognya tidak dikirim berkala; refresh() memintanya dan sekaligus
    // menyelaraskan dengan setelan tersimpan. Panggil sebelum menampilkan
    // halaman pengaturan tema.
    options: ['refresh', 'set', 'apply', 'run']
};

const state = {
    context: null,
    readyCallbacks: [],
    storageCache: {},
    dataCache: {},
    dataListeners: {},
    pending: new Map(),
    requestCounter: 0,
    aliveSent: false
};

function emitChange(domain) {
    const daftar = state.dataListeners[domain];
    if (!daftar || !daftar.length) return;
    const isi = state.dataCache[domain];
    for (const cb of daftar.slice()) {
        try {
            cb(isi);
        } catch (e) {
            reportFatal(`Tema melempar error saat menangani perubahan ${domain}.`, e && e.stack);
        }
    }
}

function buildDomain(domain, actions) {
    const api = {
        state() {
            const isi = state.dataCache[domain];
            // Salinan, bukan acuan. Tema yang mengubah hasilnya tidak boleh ikut
            // mengubah apa yang dibaca tema lain di frame berikutnya.
            return isi ? JSON.parse(JSON.stringify(isi)) : null;
        },
        on(peristiwa, callback) {
            if (peristiwa !== 'change' || typeof callback !== 'function') return;
            (state.dataListeners[domain] = state.dataListeners[domain] || []).push(callback);
        },
        off(peristiwa, callback) {
            const daftar = state.dataListeners[domain];
            if (!daftar) return;
            const i = daftar.indexOf(callback);
            if (i >= 0) daftar.splice(i, 1);
        }
    };

    for (const aksi of actions) {
        api[aksi] = function (...argumen) {
            ipcRenderer.sendToHost('gui-theme:command', { domain, aksi, argumen });
        };
    }
    return api;
}

function reportAlive() {
    if (state.aliveSent) return;
    state.aliveSent = true;
    ipcRenderer.sendToHost('gui-theme:alive');
}

function reportFatal(pesan, detail) {
    ipcRenderer.sendToHost('gui-theme:fatal', { pesan: String(pesan || 'Tema gagal dijalankan.'), detail: String(detail || '') });
}

function nextRequestId() {
    state.requestCounter += 1;
    return state.requestCounter;
}

function askHost(channel, payload) {
    const requestId = nextRequestId();
    return new Promise((resolve) => {
        state.pending.set(requestId, resolve);
        ipcRenderer.sendToHost(channel, Object.assign({ requestId }, payload));
    });
}

ipcRenderer.on('gui-theme:state', (_event, muatan) => {
    if (!muatan || !muatan.domain) return;
    state.dataCache[muatan.domain] = muatan.data;
    emitChange(muatan.domain);
});

ipcRenderer.on('gui-theme:context', (_event, context) => {
    state.context = context || null;
    state.storageCache = (context && context.storage) || {};
    state.dataCache = (context && context.state) || {};

    const daftar = state.readyCallbacks.splice(0, state.readyCallbacks.length);
    for (const cb of daftar) {
        try {
            cb(api);
        } catch (e) {
            // Error di callback tema bukan alasan engine ikut mati, tapi harus
            // terlihat: tanpa ini tema gagal boot dengan layar diam tanpa jejak.
            reportFatal('Tema melempar error saat onReady.', e && e.stack);
        }
    }
});

ipcRenderer.on('gui-theme:reply', (_event, balasan) => {
    const resolve = state.pending.get(balasan && balasan.requestId);
    if (!resolve) return;
    state.pending.delete(balasan.requestId);
    resolve(balasan.hasil);
});

// Halaman tema yang script-nya mati di tengah jalan tidak boleh kelihatan
// seperti tema yang sekadar lambat. Yang pertama harus jatuh ke safe mode,
// yang kedua tidak.
window.addEventListener('error', (e) => {
    reportFatal('Tema melempar error yang tidak tertangkap.', e && e.message);
});
window.addEventListener('unhandledrejection', (e) => {
    reportFatal('Tema meninggalkan promise yang gagal tanpa penanganan.', e && e.reason && e.reason.message);
});
window.addEventListener('load', reportAlive);

function resolveAsset(relatif) {
    const konteks = state.context;
    if (!konteks) return '';
    const bersih = String(relatif || '').replace(/^[\\/]+/, '');
    if (!bersih || bersih.split(/[\\/]/).includes('..')) return '';
    return `${konteks.baseUrl}/${bersih.split(/[\\/]/).map(encodeURIComponent).join('/')}`;
}

const api = {
    engineApi: 1,

    onReady(callback) {
        if (typeof callback !== 'function') return;
        if (state.context) {
            callback(api);
            return;
        }
        state.readyCallbacks.push(callback);
    },

    theme: {
        get id() { return state.context ? state.context.id : ''; },
        get name() { return state.context ? state.context.name : ''; },
        get version() { return state.context ? state.context.version : ''; },
        get capabilities() { return state.context ? Object.assign({}, state.context.capabilities) : {}; },

        resolveAsset,

        // Cara tema memeriksa kapabilitas tanpa menebak versi engine. Jawaban
        // `false` berarti "belum ada di engine ini", bukan "salah nama".
        has(nama) {
            const konteks = state.context;
            if (!konteks || !Array.isArray(konteks.implemented)) return false;
            return konteks.implemented.includes(String(nama));
        },

        log(...pesan) {
            ipcRenderer.sendToHost('gui-theme:log', { pesan: pesan.map((p) => String(p)) });
        },

        storage: {
            get(kunci) {
                const nilai = state.storageCache[String(kunci)];
                return nilai === undefined ? null : nilai;
            },
            set(kunci, nilai) {
                state.storageCache[String(kunci)] = nilai;
                return askHost('gui-theme:storage-write', { isi: state.storageCache });
            },
            remove(kunci) {
                delete state.storageCache[String(kunci)];
                return askHost('gui-theme:storage-write', { isi: state.storageCache });
            },
            all() {
                return Object.assign({}, state.storageCache);
            }
        }
    },

    nav: NAV_ACTIONS.reduce((kumpulan, aksi) => {
        kumpulan[aksi] = function () {
            ipcRenderer.sendToHost('gui-theme:nav', { aksi });
        };
        return kumpulan;
    }, {})
};

for (const [domain, actions] of Object.entries(DATA_DOMAINS)) {
    api[domain] = buildDomain(domain, actions);
}

contextBridge.exposeInMainWorld('GapShell', api);
