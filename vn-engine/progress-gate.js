// =============================================
// Rin.js: GERBANG TULISAN PROGRES PEMAIN
// =============================================
// Satu pertanyaan, tapi bukan pertanyaan yang dulu dikira: **siapa yang menulis
// ini, dan apakah DIA berhak menyentuh progres pemain?**
//
// KENAPA FILE INI ADA. Preview editor bukan simulasi. Preview Live menjalankan
// engine loop yang sama persis dengan gameplay (lihat startEmbeddedPlaythrough di
// preview-manager.js), jadi setiap efek samping milik gameplay dipunyai preview
// juga. Yang kelihatan cuma gambarnya; yang tidak kelihatan, kreator yang membuka
// preview lima kali ikut menulis lima kali ke berkas kemajuan pemain.
//
// VERSI PERTAMA MODUL INI SALAH, dan salahnya penting untuk dicatat karena
// perbaikannya kelihatan seperti kemunduran. Dulu gerbangnya satu boolean global:
// "ada preview aktif atau tidak". Itu menutup kebocorannya, tapi sekalian menutup
// gameplay yang sah. Jendela hub preview berdiri sendiri dan TIDAK mengambil alih
// currentVNState, jadi pemain yang masih bermain di window utama tetap berhak
// menyimpan dan menulis flag. Dengan predikat global, flag pemain ditelan tanpa
// pesan dan tombol simpannya menolak dengan alasan yang tidak benar. Menukar
// kebocoran dengan kehilangan progres bukan perbaikan.
//
// DUA PERTANYAAN, BUKAN SATU. Yang menentukan bukan keberadaan preview, melainkan
// asal tulisannya, dan asal itu ada dua macam:
//
//   1. Tulisan yang datang lewat IPC membawa identitas pengirimnya. Yang dipakai
//      `event.sender.id`, nomor webContents yang diberikan main process sendiri.
//      Bukan label `isPreview` di dalam payload: itu diisi renderer, dan renderer
//      preview justru yang paling berkepentingan mengaku bukan preview.
//   2. Tulisan yang lahir di dalam engine (baris terbaca, autosave, snapshot
//      story-vars) tidak punya pengirim. Yang menentukan di situ sesi yang sedang
//      dieksekusi: preview label dan preview chapter MENGAMBIL ALIH currentVNState
//      dan mengembalikannya nanti, jadi selama keduanya hidup, apa pun yang
//      dipotret dari state itu adalah isi preview, bukan progres siapa pun.
//
// DAFTARNYA DENY-LIST, DAN ITU DISENGAJA. Yang didaftarkan preview-manager adalah
// permukaan preview; apa pun yang tidak terdaftar dianggap gameplay dan boleh
// menulis. Arah sebaliknya (hanya yang terdaftar sebagai gameplay yang boleh)
// terdengar lebih aman, tapi gagalnya diam: satu jalur yang lupa mendaftar
// membuat progres pemain berhenti tercatat tanpa satu pun error, dan itu jenis
// kerusakan yang baru ketahuan berminggu-minggu kemudian. Konsekuensinya, sifat
// yang menjaga modul ini adalah KELENGKAPAN pendaftaran, bukan logika di sini.
// Tiap permukaan preview punya testnya sendiri di preview-isolation.test.js;
// permukaan baru wajib menambah satu.
//
// YANG BUKAN URUSAN MODUL INI. Data kreator (achievements.json, hub config,
// naskah, tema) bukan progres pemain, dan preview memang harus boleh menulisnya.

'use strict';

// Cara bertanya, diisi index.js saat engine dirakit. Isinya milik preview-manager;
// yang disimpan di sini cuma rujukannya, supaya tidak ada sumber kebenaran kedua
// soal "sedang preview atau tidak" dan supaya core serta save-system tidak perlu
// me-require preview-manager (yang me-require electron).
let _context = null;

// Sudah pernah dilaporkan atau belum, per sasaran. Tanpa ini satu preview yang
// melewati dua ratus baris menuliskan dua ratus baris log yang sama: penjaga yang
// bekerja jadi terbaca seperti kerusakan.
let _reported = new Set();

/**
 * Pasang konteks preview. Dipanggil sekali dari index.js.
 *
 * @param {null|{
 *   isPreviewSender: function(number): boolean,
 *   isPreviewSession: function(): boolean,
 *   hasActivePreview: function(): boolean
 * }} context
 */
function setPreviewContext(context) {
    _context = (context && typeof context.isPreviewSender === 'function') ? context : null;
    _reported = new Set();
}

/** Sudah dirakit belum. Dipakai test perakitan, bukan untuk logika runtime. */
function hasPreviewContext() {
    return _context !== null;
}

/**
 * Jalankan satu pertanyaan ke konteks.
 *
 * Probe yang melempar dijawab `true` (anggap preview, tahan tulisannya). Arah itu
 * dipilih dengan sadar: menahan paling jauh kehilangan sedikit pembukuan yang
 * akan ditulis ulang beberapa detik lagi, sedangkan menebak ke arah sebaliknya
 * menimpa progres pemain dengan isi preview, dan itu tidak ada jalan pulangnya.
 */
function _ask(question, argument) {
    if (!_context || typeof _context[question] !== 'function') return false;
    try {
        return _context[question](argument) === true;
    } catch (e) {
        console.error('[Progress Gate] Konteks preview melempar pada ' + question +
            '; tulisan progres ditahan:', e.message);
        return true;
    }
}

// Daftar laporan dikosongkan begitu tidak ada satu pun preview yang hidup, supaya
// preview berikutnya tetap memberi tahu apa yang ditahannya.
function _forgetReportsWhenIdle() {
    if (!_context || typeof _context.hasActivePreview !== 'function') return;
    try {
        if (_context.hasActivePreview() !== true && _reported.size) _reported = new Set();
    } catch (e) { /* konteks rusak sudah dilaporkan _ask */ }
}

/**
 * Nomor webContents pengirim sebuah IPC, atau null bila tidak dapat dikenali.
 *
 * Yang tidak dikenali TIDAK dianggap preview, sesuai sifat deny-list di atas.
 * Di Electron sungguhan `event` selalu ada; yang memanggil handler tanpa event
 * cuma kode uji.
 */
function _senderIdOf(event) {
    const sender = event && event.sender;
    if (!sender) return null;
    return (typeof sender.id === 'number') ? sender.id : null;
}

/** Boleh tidak sebuah IPC dari webContents ini menulis progres pemain. */
function canWriteFromSender(senderId) {
    _forgetReportsWhenIdle();
    if (senderId === null || senderId === undefined) return true;
    return !_ask('isPreviewSender', senderId);
}

/** Boleh tidak sesi engine yang sedang dieksekusi menulis progres pemain. */
function canWriteFromSession() {
    _forgetReportsWhenIdle();
    return !_ask('isPreviewSession');
}

/**
 * Tolak satu tulisan, catat sekali per sasaran.
 *
 * Selalu mengembalikan false supaya pemanggil bisa menulis
 * `if (!gate.allowWriteFrom(event, x)) return;` tanpa cabang tambahan.
 *
 * @returns {false}
 */
function refuseWrite(target) {
    const key = String(target || 'tidak disebut');
    if (!_reported.has(key)) {
        _reported.add(key);
        console.log('[Progress Gate] Permukaan preview: tulisan ke ' + key +
            ' ditahan supaya progres pemain tidak berubah.');
    }
    return false;
}

/**
 * Gerbang untuk penulis yang dipanggil lewat IPC. `event` adalah event Electron
 * apa adanya; identitasnya diambil dari situ, bukan dari isi payload.
 */
function allowWriteFrom(event, target) {
    if (canWriteFromSender(_senderIdOf(event))) return true;
    return refuseWrite(target);
}

/**
 * Gerbang untuk penulis yang lahir di dalam engine dan tidak punya pengirim:
 * baris terbaca, autosave, snapshot story-vars.
 */
function allowSessionWrite(target) {
    if (canWriteFromSession()) return true;
    return refuseWrite(target);
}

function _askOverlay(question, argument) {
    if (!_context || typeof _context[question] !== 'function') return null;
    try {
        return _context[question](argument) || null;
    } catch (e) {
        console.error('[Progress Gate] Konteks preview melempar pada ' + question + ':', e.message);
        return null;
    }
}

/**
 * Overlay milik permukaan pengirim sebuah IPC, atau null bila itu gameplay.
 *
 * Pasangan dari canWriteFromSender(): yang satu bilang "jangan tulis ke disk",
 * yang ini bilang "tulis ke sini saja". Pemanggil yang cuma memakai yang pertama
 * menghasilkan preview yang menolak tulisan lalu membaca nilai lama, dan naskah
 * yang bercabang pada nilai itu mengambil cabang yang salah di preview tapi benar
 * di gameplay. Itu bug yang paling melelahkan untuk dikejar kreator.
 */
function overlayFromSender(event) {
    const senderId = _senderIdOf(event);
    if (senderId === null || senderId === undefined) return null;
    return _askOverlay('overlayForSender', senderId);
}

/** Overlay milik sesi engine yang sedang dieksekusi, atau null bila gameplay. */
function overlayFromSession() {
    return _askOverlay('overlayForSession');
}

/**
 * Token pemilik sesi yang sedang berjalan, untuk dititipkan ke pekerjaan yang
 * baru dijadwalkan. Null berarti tidak ada yang bisa ditanya (engine dimuat unit
 * test, jalur non-Electron): pemanggil menghilangkan field-nya, dan penerima
 * jatuh ke penilaian berdasarkan identitas pengirim.
 *
 * Ada di sini, bukan di-require langsung dari preview-manager, dengan alasan yang
 * sama seperti dua pertanyaan di atas: core tidak boleh menarik electron ikut
 * masuk cuma untuk bertanya siapa pemilik sesi.
 */
function captureSessionToken() {
    if (!_context || typeof _context.captureSessionToken !== 'function') return null;
    try {
        return _context.captureSessionToken() || null;
    } catch (e) {
        console.error('[Progress Gate] Konteks preview melempar saat mengambil token sesi:', e.message);
        return null;
    }
}

module.exports = {
    setPreviewContext,
    hasPreviewContext,
    canWriteFromSender,
    canWriteFromSession,
    allowWriteFrom,
    allowSessionWrite,
    overlayFromSender,
    overlayFromSession,
    captureSessionToken,
    refuseWrite
};
