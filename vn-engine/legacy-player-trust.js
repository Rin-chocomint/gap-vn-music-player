// =============================================
// Persetujuan kode proyek untuk player legacy (VN-06 D2)
// =============================================
// engine-shim dan custom player adalah berkas milik novel yang dimuat ke jendela
// game ber-Node. Begitu dimuat, kodenya bebas membaca/menulis berkas, menjalankan
// program, dan membuka socket lewat Node; penyaring jaringan player terisolasi dan
// pemindai keamanan tidak berlaku di sana. Pemindai yang bersih cuma berarti pola
// yang dikenalinya tidak ada, jadi bukan persetujuan.
//
// Modul ini memegang tiga hal yang harus sama di semua pintu (main, bukan renderer):
//
//   1. klasifikasi: sumber player legacy = apa pun yang bukan 'global' dari
//      player-source-resolver produk (resolver tetap satu; modul ini tidak menebak).
//   2. dialog: satu dialog per pemuatan dokumen legacy, berisi novel/chapter,
//      kemampuan runtime, dan temuan pemindai (kalau ada) secara terpisah.
//   3. izin sekali pakai: jawaban "jalankan" menghasilkan objek izin yang cuma bisa
//      diterbitkan modul ini, terikat novel/chapter/sumber, dan habis dipakai satu
//      kali di titik muat (core/save-system/handler ulang). Renderer, save, dan
//      metadata novel tidak punya cara membuatnya: izin bukan data, field payload
//      apa pun yang mengaku tepercaya tidak dibaca siapa pun.
//
// Tidak ada allowlist persisten. Tiap dokumen legacy baru (chapter, muat save,
// Ulangi Chapter yang memuat ulang dokumen, Coba Lagi) bertanya lagi.

const path = require('path');
const { fileURLToPath } = require('url');

const TRUST_TITLE = 'Persetujuan Kode Proyek Novel';
const RUN_BUTTON = 'Jalankan Proyek Tepercaya';
const CANCEL_BUTTON = 'Batalkan';

function isLegacySource(source) {
    return !!source && source.kind !== 'global';
}

function _comparablePath(file) {
    const resolved = path.resolve(String(file));
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function samePath(a, b) {
    if (!a || !b) return false;
    return _comparablePath(a) === _comparablePath(b);
}

/**
 * Identitas sumber yang diliput sebuah persetujuan: jenis, cakupan (chapter/novel),
 * dan berkas player-nya. Isi berkas sengaja tidak di-hash: player legacy memuat
 * script lain sesukanya, jadi hash satu berkas cuma memberi rasa aman palsu.
 * Persetujuannya untuk kode proyek novel ini, bukan untuk byte tertentu.
 */
function sourceKey(source) {
    if (!source) return '';
    return [source.kind, source.scope || '', source.filePath ? _comparablePath(source.filePath) : ''].join('|');
}

// =============================================
// Maksud navigasi
// =============================================
// Hub bisa mengirim permintaan kedua sementara dialog permintaan pertama masih
// terbuka: dialog modal menahan klik, bukan timer atau kode hub yang sudah jalan.
// Penanda sesi saja tidak cukup, karena permintaan kedua yang masih menunggu
// dialognya sendiri belum mengganti sesi apa pun. Jadi tiap pintu yang hendak
// memuat dokumen player mengambil nomor urut saat maksudnya diterima, dan jawaban
// dialog hanya sah bila nomornya masih yang terakhir.
let _navigation = 0;

/** @returns {function(): boolean} benar selama belum ada maksud navigasi yang lebih baru. */
function beginNavigation() {
    const ticket = ++_navigation;
    return () => ticket === _navigation;
}

/**
 * Pemilik dokumen kanal lama: dokumen yang tampil di webContents pengirim saat
 * maksudnya diterima. Hash diabaikan. Reload ke URL yang sama tidak terlihat dari
 * sini; pintu yang memicu reload dokumen ber-Node sudah mengganti penanda sesi dulu.
 * @returns {null|function(): boolean}
 */
function senderDocumentOwner(sender) {
    if (!sender || typeof sender.getURL !== 'function') return null;
    const documentOf = () => String(sender.getURL()).split('#')[0];
    const url = documentOf();
    return () => !(typeof sender.isDestroyed === 'function' && sender.isDestroyed()) && documentOf() === url;
}

/** Path berkas dokumen `file:` yang tampil di webContents, atau null. */
function documentPath(contents) {
    if (!contents || typeof contents.getURL !== 'function') return null;
    try {
        const url = String(contents.getURL()).split('#')[0].split('?')[0];
        return url.startsWith('file:') ? fileURLToPath(url) : null;
    } catch (e) {
        return null;
    }
}

// =============================================
// Izin sekali pakai
// =============================================
const _grants = new WeakMap();   // izin -> { storyTitle, chapter, key, used }

function _issueGrant(storyTitle, chapter, source) {
    const grant = Object.freeze({});
    _grants.set(grant, { storyTitle, chapter, key: sourceKey(source), used: false });
    return grant;
}

/** Izin ini sah dan belum terpakai untuk novel/chapter/sumber tersebut. */
function grantCovers(grant, storyTitle, chapter, source) {
    const record = (grant && typeof grant === 'object') ? _grants.get(grant) : undefined;
    return !!record && !record.used && record.storyTitle === storyTitle && record.chapter === chapter &&
        record.key === sourceKey(source);
}

/** Pakai izin di titik muat. false = jangan muat apa pun. */
function consumeGrant(grant, storyTitle, chapter, source) {
    if (!grantCovers(grant, storyTitle, chapter, source)) return false;
    _grants.get(grant).used = true;
    return true;
}

// =============================================
// Dialog
// =============================================
function _describePlayer(source) {
    const owner = source.scope === 'novel' ? 'novel' : 'chapter';
    const kind = source.kind === 'engine-shim' ? 'engine-shim' : 'custom player';
    return kind + ' milik ' + owner + ' (' + path.basename(String(source.filePath || 'player.html')) + ' di folder ' + owner + ')';
}

/**
 * Opsi dialog persetujuan. Kemampuan runtime dan temuan pemindai sengaja dua bagian
 * terpisah: yang pertama berlaku untuk SEMUA player legacy, yang kedua cuma apa yang
 * kebetulan dikenali pemindai. Tidak ada tombol tanpa internet: jalur ini tidak punya
 * penyaring yang bisa menegakkannya.
 */
function buildTrustDialog({ storyTitle, chapter, source, scanMessage }) {
    const lines = [
        'Novel: ' + storyTitle,
        'Chapter: ' + chapter,
        'Player: ' + _describePlayer(source),
        '',
        'Kemampuan kode ini saat berjalan:',
        '• Berjalan di jendela aplikasi dengan akses Node.js, bukan di player terisolasi.',
        '• Dapat membaca, mengubah, dan menghapus berkas yang bisa diakses akun Windows kamu, serta menjalankan program lain.',
        '• Dapat membuka koneksi jaringan di luar penyaring browser aplikasi. Pilihan tanpa internet tidak berlaku untuk player ini.',
        ''
    ];
    if (scanMessage) {
        lines.push('Temuan pemindai keamanan:', String(scanMessage));
    } else {
        lines.push('Pemindai keamanan tidak menemukan pola yang dikenalinya. Itu bukan jaminan aman: ' +
            'kode dengan akses Node.js tetap dapat melakukan semua hal di atas.');
    }
    lines.push('', 'Jalankan hanya bila kamu mempercayai pembuat novel ini. ' +
        'Batalkan berarti player chapter ini tidak dimuat dan kodenya tidak dijalankan.');
    return {
        type: 'warning',
        title: TRUST_TITLE,
        message: 'Chapter ini dijalankan oleh kode milik proyek novel',
        detail: lines.join('\n'),
        buttons: [RUN_BUTTON, CANCEL_BUTTON],
        defaultId: 1,
        cancelId: 1,
        noLink: true
    };
}

function _stillCurrent(isIntentCurrent) {
    if (typeof isIntentCurrent !== 'function') return true;
    try {
        return isIntentCurrent() === true;
    } catch (e) {
        return false;
    }
}

/**
 * Tanya pemain sebelum dokumen legacy dimuat.
 *
 * Urutan penilaian sesudah dialog kembali tidak boleh ditukar:
 *   1. basi (pemilik/sesi/navigasi berganti): tanpa efek, lanjut maupun batal,
 *   2. batal (termasuk dialog gagal tampil): pintu menjalankan efek batalnya,
 *   3. sumber berubah selama dialog: persetujuan tidak dipindah ke berkas lain,
 *   4. lanjut: izin sekali pakai untuk sumber yang SAMA dengan yang ditanyakan.
 *
 * Pemilik tidak pernah diambil ulang di sini; `isIntentCurrent` diikat pemanggil
 * sebelum await.
 *
 * @param {object} req
 * @param {object} req.dialog dialog Electron (atau tiruan)
 * @param {object} req.window induk dialog
 * @param {string} req.storyTitle
 * @param {string} req.chapter
 * @param {object} req.source hasil player-source-resolver yang akan dimuat
 * @param {string} [req.scanMessage] pesan pemindai bila ada temuan
 * @param {function(): boolean} [req.isIntentCurrent]
 * @param {function(): object} req.resolveSource resolver yang sama dengan titik muat
 * @returns {Promise<{outcome: 'proceed'|'cancel'|'stale'|'source-changed', grant?: object}>}
 */
async function requestTrust(req) {
    const { dialog, window, storyTitle, chapter, source } = req;
    let response = 1;
    if (!dialog || typeof dialog.showMessageBox !== 'function') {
        console.error('[Security] Dialog persetujuan kode proyek tidak tersedia; ' +
            storyTitle + ' / ' + chapter + ' tidak dimuat.');
    } else {
        try {
            const options = buildTrustDialog({ storyTitle, chapter, source, scanMessage: req.scanMessage });
            const result = window ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options);
            response = result ? result.response : 1;
        } catch (e) {
            console.error('[Security] Dialog persetujuan kode proyek gagal:', e && e.message);
            response = 1;
        }
    }

    if (!_stillCurrent(req.isIntentCurrent)) {
        console.warn('[Security] Jawaban persetujuan kode proyek untuk ' + storyTitle + ' / ' + chapter +
            ' dibuang: maksud, sesi, atau dokumen yang meminta sudah berganti.');
        return { outcome: 'stale' };
    }
    if (response !== 0) {
        console.log('[Security] Kode proyek ' + storyTitle + ' / ' + chapter + ' tidak dijalankan (dibatalkan pemain).');
        return { outcome: 'cancel' };
    }
    let now = null;
    try {
        now = req.resolveSource();
    } catch (e) {
        now = null;
    }
    if (!isLegacySource(now) || sourceKey(now) !== sourceKey(source)) {
        console.warn('[Security] Persetujuan kode proyek ' + storyTitle + ' / ' + chapter + ' tidak dipakai: ' +
            'player chapter berubah selama dialog terbuka (' + sourceKey(source) + ' -> ' + sourceKey(now) + ').');
        return { outcome: 'source-changed' };
    }
    console.log('[Security] Kode proyek ' + storyTitle + ' / ' + chapter + ' (' + source.kind + ', ' +
        (source.scope || '-') + ') dijalankan atas persetujuan pemain.');
    return { outcome: 'proceed', grant: _issueGrant(storyTitle, chapter, now) };
}

module.exports = {
    TRUST_TITLE,
    RUN_BUTTON,
    CANCEL_BUTTON,
    isLegacySource,
    samePath,
    sourceKey,
    beginNavigation,
    senderDocumentOwner,
    documentPath,
    grantCovers,
    consumeGrant,
    buildTrustDialog,
    requestTrust
};
