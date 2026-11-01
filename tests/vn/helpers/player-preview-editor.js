// Panel VN Player editor di atas DOM sungguhan (jsdom), dengan webview tiruan.
//
// Yang diuji lewat helper ini keputusan `onWebviewReady`: boleh tidak sebuah
// preview dijalankan sesudah konfirmasi permukaannya dijawab main. Karena itu
// callback-nya TIDAK ditulis ulang di sini. Yang dipakai callback yang benar-benar
// dipasang produk: `VN.PreviewFrame` diganti pencatat, lalu opsi `onWebviewReady`
// yang diserahkan `initPlayerPreview()` dipanggil apa adanya.
//
// Kerangka halamannya dari `vnManager.html` ASLI supaya id yang dicari modul memang
// ada, dan `path`/`ipcRenderer` disediakan seperti inline script halaman itu.
const fs = require('node:fs');
const path = require('node:path');
const { productRoot } = require('./paths');

const { JSDOM, VirtualConsole } = require(path.join(productRoot, 'node_modules', 'jsdom'));

const MODUL = [
    'shared/utils.js',
    'shared/node-registry.js',
    'editor/playerProfileEditor.js'
];

/**
 * webview Electron tiruan yang mencatat apa yang dikirim kepadanya.
 *
 * Yang dicatat dua hal berbeda, dan bedanya yang menentukan di test: skrip yang
 * disuntik (`js`) dan payload IPC ke guest (`terkirim`). Pelapor scene juga
 * menyuntik skrip, jadi "ada executeJavaScript" saja bukan bukti interpreter
 * dijalankan; yang membuktikan itu penanda `__vnSuppressPreviewFallback`.
 */
function buatWebviewTiruan(id) {
    const js = [];
    const terkirim = [];
    let dimuatUlang = 0;
    return {
        js,
        terkirim,
        get dimuatUlang() { return dimuatUlang; },
        isConnected: true,
        getWebContentsId() { return id; },
        executeJavaScript(kode) {
            js.push(String(kode));
            // Penanda kesiapan engine preview: `_tungguEnginePreviewSiap` menunggu
            // ini true, dan tanpa jawabannya cabang Live/Per-scene berhenti di
            // tempat yang bukan sedang diuji.
            if (String(kode).indexOf('resolveAssetPath') >= 0) return Promise.resolve(true);
            return Promise.resolve(undefined);
        },
        send(channel, payload) { terkirim.push({ channel, payload }); },
        reload() { dimuatUlang++; },
        addEventListener() {},
        removeEventListener() {},
        setAttribute() {},
        removeAttribute() {},
        /** Skrip yang menyalakan interpreter, bukan pelapor scene yang pasif. */
        mulaiInterpreter() { return js.some((k) => k.indexOf('__vnSuppressPreviewFallback') >= 0); }
    };
}

/**
 * @param {function(object): Promise} [opsi.jawabanRegister] jawaban main untuk
 *   `preview:register-surface`. Default: pendaftaran yang sepenuhnya berhasil.
 * @param {string} [opsi.mode] mode frame: 'live' (default) atau 'per-scene'.
 */
function buatPanelPreviewPlayer(opsi = {}) {
    const html = fs.readFileSync(path.join(productRoot, 'aset', 'game', 'vnManager.html'), 'utf8')
        .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
    const dom = new JSDOM(html, {
        url: 'file:///novel/aset/game/vnManager.html',
        runScripts: 'outside-only',
        pretendToBeVisual: true,
        virtualConsole: new VirtualConsole()
    });
    const win = dom.window;

    const invoke = [];
    const toast = [];
    const frame = { opsi: null, mode: opsi.mode || 'live', webview: null, dibongkar: 0 };
    let jawabanRegister = opsi.jawabanRegister ||
        (() => Promise.resolve({ success: true, protected: true, tracked: true, webContentsId: 7001 }));

    win.ipcRenderer = {
        invoke(channel, payload) {
            invoke.push({ channel, payload });
            if (channel === 'preview:register-surface') return jawabanRegister(payload);
            // Jenis player ditentukan main lewat resolver, dan panel memakai
            // jawabannya untuk memilih cabang custom vs engine bersama. Dijawab dari
            // opsi supaya cabang custom bisa diuji lewat jalur yang sama.
            if (channel === 'player:view-model' && opsi.viewModel) return Promise.resolve(opsi.viewModel);
            return Promise.resolve({ success: true });
        },
        send() {},
        on() {},
        removeListener() {}
    };
    win.require = (nama) => {
        if (nama === 'electron') return { ipcRenderer: win.ipcRenderer };
        if (nama === 'fs') return fs;
        if (nama === 'path') return path;
        if (String(nama).indexOf('stall-detector') >= 0) return { buatDetektor: () => ({ mulai() {} }) };
        throw new Error('Modul tak tersedia di panel preview uji: ' + nama);
    };
    // Sama seperti inline script vnManager.html.
    win.path = path;
    win.__dirname = path.join(productRoot, 'aset', 'game');
    win.currentlyEditingNovel = 'Novel Uji';
    win.availableChapters = ['Chapter 1'];
    win.hubConfig = { playerProfile: {}, chapterConfig: {} };
    win.switchWorkspaceView = () => {};

    for (const berkas of MODUL.slice(0, 2)) {
        win.eval(fs.readFileSync(path.join(productRoot, 'aset', 'game', 'vnModules', berkas), 'utf8'));
    }
    // VN.Toast aslinya milik shared/state.js, yang menarik separuh workspace editor
    // ikut serta. Yang dibutuhkan di sini cuma pesannya beserta aksinya.
    win.VN.Toast = {
        show(ringkasan, o) { toast.push({ ringkasan, opsi: o || {} }); },
        success(pesan) { toast.push({ ringkasan: pesan, opsi: { type: 'success' } }); },
        error(pesan) { toast.push({ ringkasan: pesan, opsi: { type: 'error' } }); },
        warning(pesan) { toast.push({ ringkasan: pesan, opsi: { type: 'warning' } }); }
    };
    win.VN.Workspace = { register() {}, registerView() {} };
    win.VN.Config = Object.assign({ PREVIEW_DEBOUNCE_MS: 5 }, win.VN.Config);
    // Frame tiruan yang MENYIMPAN opsi produk, termasuk callback dom-ready-nya.
    win.VN.PreviewFrame = function (containerId, o) {
        frame.opsi = o;
        this.mount = function () {};
        this.destroy = function () { frame.dibongkar++; };
        this.getWebview = function () { return frame.webview; };
        this.getMode = function () { return frame.mode; };
        this.setMode = function (m) { frame.mode = m; };
        this.sendConfig = function () {};
    };

    win.eval(fs.readFileSync(path.join(productRoot, 'aset', 'game', 'vnModules', MODUL[2]), 'utf8'));
    win.renderPlayerProfilePanel();

    return {
        win, invoke, toast, frame,

        /** Ganti jawaban main untuk pendaftaran berikutnya. */
        aturJawabanRegister(fn) { jawabanRegister = fn; },

        /** Pasang webview sebagai milik frame, seperti PreviewFrame aslinya. */
        pasangWebview(webview) { frame.webview = webview; return webview; },

        /** Panggil callback dom-ready PRODUK, bukan salinannya. */
        domReady(webview) {
            if (!frame.opsi || typeof frame.opsi.onWebviewReady !== 'function') {
                throw new Error('onWebviewReady tidak terpasang; panel preview tidak jadi dibangun.');
            }
            return frame.opsi.onWebviewReady(webview);
        },

        /** Channel invoke yang tercatat, untuk asersi yang tidak peduli urutan. */
        channel() { return invoke.map((x) => x.channel); },

        /** Tekan satu aksi pada toast terakhir, mis. "Coba Lagi". */
        tekanAksiToast(label) {
            const terakhir = toast[toast.length - 1];
            const aksi = terakhir && (terakhir.opsi.actions || []).find((a) => a.label === label);
            if (!aksi) throw new Error('Aksi toast tidak ada: ' + label);
            return aksi.onClick();
        },

        tutup() { try { win.close(); } catch (e) { /* biarkan */ } }
    };
}

module.exports = { buatPanelPreviewPlayer, buatWebviewTiruan };
