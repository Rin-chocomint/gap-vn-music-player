'use strict';
// =============================================
// Jendela player terisolasi (VN-06 C1)
// =============================================
// Factory untuk jendela yang memakai player-capability-preload.js. Pengaturan
// keamanannya tetap dan tidak bisa ditimpa pemanggil: webPreferences dari luar
// ditolak, bukan digabung, supaya tidak ada jalur "sekadar menambah satu opsi" yang
// diam-diam menyalakan nodeIntegration atau mematikan sandbox.
//
// Yang dibatasi di sini cuma popup, webview, dan navigasi frame utama yang
// dimulai halaman. Ini BUKAN kebijakan offline: request jaringan dinilai penyaring
// session player di player-isolated-host.js (VN-06 D1). Batas berkas/resource
// dokumen player global ada di protokol `vn-player://` (player-resource-protocol.js)
// pada session yang dioper host.
//
// Dipakai player global produk lewat player-isolated-host.js (C2), dalam bentuk
// view yang ditempel di jendela game. Preferensi mainWindow bersama tidak diubah.

const path = require('path');

const PLAYER_CAPABILITY_PRELOAD = path.join(__dirname, 'player-capability-preload.js');

const ISOLATED_PLAYER_WEB_PREFERENCES = Object.freeze({
    preload: PLAYER_CAPABILITY_PRELOAD,
    nodeIntegration: false,
    nodeIntegrationInWorker: false,
    // Preload tidak dijalankan di subframe, jadi iframe di dokumen player tidak
    // mendapat API sama sekali. Main tetap menolak subframe kalau opsi ini suatu
    // hari dinyalakan.
    nodeIntegrationInSubFrames: false,
    contextIsolation: true,
    sandbox: true,
    webSecurity: true,
    allowRunningInsecureContent: false,
    webviewTag: false,
    navigateOnDragDrop: false,
    spellcheck: false
});

/**
 * Pasang pembatas popup/navigasi pada webContents jendela player terisolasi.
 * Dokumen hanya berganti lewat main (loadFile/loadURL/reload); navigasi yang
 * dimulai halaman, termasuk ke URL yang sama, dibatalkan.
 */
function guardIsolatedContents(contents) {
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', (event) => event.preventDefault());
    contents.on('will-attach-webview', (event) => event.preventDefault());
    return contents;
}

/**
 * @param {object} options
 * @param {Function} options.BrowserWindow kelas dari electron
 * @param {object} [options.windowOptions] opsi BrowserWindow tanpa webPreferences
 * @param {object} [options.session] session Electron tempat protokol resource
 *   player dipasang. Satu-satunya pengaturan webContents yang boleh dioper, dan ia
 *   tidak melonggarkan apa pun: preferensi keamanan di atas tetap.
 */
function createIsolatedPlayerWindow(options) {
    const opts = options || {};
    const BrowserWindowClass = opts.BrowserWindow;
    if (typeof BrowserWindowClass !== 'function') throw new TypeError('BrowserWindow wajib diisi.');
    const windowOptions = Object.assign({}, opts.windowOptions);
    if (Object.prototype.hasOwnProperty.call(windowOptions, 'webPreferences')) {
        throw new TypeError('webPreferences jendela player terisolasi tidak boleh diatur pemanggil.');
    }
    windowOptions.webPreferences = Object.assign({}, ISOLATED_PLAYER_WEB_PREFERENCES);
    if (opts.session) windowOptions.webPreferences.session = opts.session;
    const win = new BrowserWindowClass(windowOptions);
    guardIsolatedContents(win.webContents);
    return win;
}

/**
 * Varian view untuk ditempel di jendela yang sudah ada (VN-06 C2): player global
 * tampil di dalam jendela game yang sama, tetapi webContents-nya sendiri dengan
 * preferensi di atas. Preferensi jendela induk tidak ikut berubah.
 * @param {object} options
 * @param {Function} options.WebContentsView kelas dari electron
 * @param {object} [options.session] lihat createIsolatedPlayerWindow
 */
function createIsolatedPlayerView(options) {
    const opts = options || {};
    const ViewClass = opts.WebContentsView;
    if (typeof ViewClass !== 'function') throw new TypeError('WebContentsView wajib diisi.');
    const webPreferences = Object.assign({}, ISOLATED_PLAYER_WEB_PREFERENCES);
    if (opts.session) webPreferences.session = opts.session;
    const view = new ViewClass({ webPreferences });
    guardIsolatedContents(view.webContents);
    return view;
}

module.exports = {
    PLAYER_CAPABILITY_PRELOAD,
    ISOLATED_PLAYER_WEB_PREFERENCES,
    guardIsolatedContents,
    createIsolatedPlayerWindow,
    createIsolatedPlayerView
};
