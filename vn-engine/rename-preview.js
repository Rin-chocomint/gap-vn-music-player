// ============================================================================
// Pintu IPC untuk PREVIEW rename simbol. Kontraknya di KONTRAK-NAVIGASI-VN.md 9.
//
// Dua channel, keduanya baca-saja:
//
//   rename:list-symbols    deklarasi label/phase pada versi TERSIMPAN
//   rename:preview-symbol  rencana perubahan untuk satu deklarasi dan nama baru
//
// Yang TIDAK ada di sini, dan sengaja disebut supaya tidak ada yang menambahkannya
// "sekalian": penerapan rename dan pemulihan transaksi. Keduanya menulis berkas
// kreator, dan jalur menuju sana butuh keputusan risiko, sinkronisasi draft, serta
// Undo lintas dokumen yang belum dibangun. Channel yang terlanjur terbuka sangat
// sulit ditutup lagi.
//
// Batas kepercayaan renderer sama dengan writer dokumen di novel-crud: yang boleh
// disebut renderer cuma NAMA (novel, chapter), pilihan deklarasi, dan nama usulan.
// Akar novel, lokasi berkas, isi dokumen, kandidat, dan revisi semuanya diturunkan
// di main dari akar tepercaya. Tidak ada flag "sudah boleh" dari payload: satu-
// satunya yang menentukan izin adalah perakitan ini sendiri.
// ============================================================================

const path = require('path');
const { fileURLToPath } = require('url');
const { isSamePath } = require('./path-utils');

// Halaman yang BOLEH bertanya, sebagai LOKASI, bukan sebagai nama berkas.
//
// Nama berkas bukan identitas. Sebuah halaman yang kebetulan juga bernama
// vnManager.html, entah dari folder lain di disk atau dari sebuah server, tetap
// bukan editor produk ini walaupun ia berjalan di jendela utama. Mencocokkan
// basename berarti siapa pun yang bisa memilih nama berkasnya sendiri dapat
// mengaku editor.
//
// Lokasinya diturunkan dari letak modul ini sendiri, bukan diterima dari
// pemanggil. Perakitan yang boleh menyebutkan "halaman editor yang tepercaya"
// lewat argumen sama saja dengan mengembalikan keputusannya ke pihak yang
// sedang diperiksa.
const EDITOR_PAGE_PATH = path.join(__dirname, '..', 'aset', 'game', 'vnManager.html');

/**
 * Apakah URL ini benar-benar halaman editor produk di disk.
 *
 * Kebijakannya eksplisit, karena tiap bagian URL punya jebakannya sendiri:
 *
 * - Protokol wajib `file:`. Halaman yang dimuat lewat jaringan tidak pernah
 *   menjadi editor produk, betapapun mirip path-nya.
 * - Path dibandingkan sesudah di-decode, bukan sebagai teks mentah. Akar
 *   aplikasi ini memuat spasi, jadi URL-nya ber-escape (`%20`), dan pencocokan
 *   string mentah akan menolak editor yang sah.
 * - Query dan hash DIABAIKAN. Keduanya tidak mengubah berkas mana yang dimuat,
 *   dan menolak karenanya berarti menolak editor sah yang membawa parameter.
 * - Perbandingan akhirnya memakai `isSamePath()` produk, yang sama dengan yang
 *   dipakai resolver dan executor, termasuk ketidakpekaan huruf di Windows.
 */
function isEditorPage(url) {
    if (typeof url !== 'string' || url === '') return false;
    let parsed;
    try {
        parsed = new URL(url);
    } catch (_) {
        // URL yang tidak dapat diurai bukan alasan meloloskan. Yang tidak dapat
        // dibuktikan sebagai editor bukan editor.
        return false;
    }
    if (parsed.protocol !== 'file:') return false;
    let target;
    try {
        parsed.search = '';
        parsed.hash = '';
        target = fileURLToPath(parsed);
    } catch (_) {
        // Bentuk yang tidak dapat diubah menjadi path lokal, misalnya UNC pada
        // platform yang tidak mendukungnya, ikut ditolak.
        return false;
    }
    return isSamePath(target, EDITOR_PAGE_PATH);
}

/**
 * Penjaga pemanggil, dirakit dari sumber yang dipercaya main.
 *
 * Dua pertanyaan yang berbeda, dan menutup salah satunya saja tidak cukup.
 * "Permintaannya menyebut chapter yang sah" sudah dijawab resolver path. Yang
 * dijawab di sini "SIAPA yang bertanya", dan jawabannya tidak boleh datang dari
 * payload: apa pun yang dikirim renderer dapat ditulis renderer mana pun.
 *
 * Yang dipercaya cuma dua hal yang dipegang main: jendela utama milik perakitan
 * ini, dan halaman apa yang sedang dimuatnya. Sender yang bukan webContents
 * jendela itu ditolak, dan begitu pula jendela yang sedang memuat halaman lain.
 *
 * Sumber otorisasi yang TIDAK ADA juga bukan izin. Perakitan tanpa
 * `getMainWindow` menghasilkan penjaga yang menolak semuanya, bukan penjaga yang
 * meloloskan semuanya, dengan alasan yang sama seperti koordinator tanpa layanan
 * transaksi pada 8.4.
 *
 * @param {object} deps
 * @param {function():object} deps.getMainWindow
 */
function createEditorSenderGuard(deps) {
    const getMainWindow = deps && deps.getMainWindow;
    if (typeof getMainWindow !== 'function') return () => false;
    return function isEditorSender(event) {
        const sender = event && event.sender;
        const frame = event && event.senderFrame;
        if (!sender || typeof sender.getURL !== 'function') return false;
        // `event.sender` adalah webContents induk yang sama untuk iframe dan
        // guest. Tanpa pemeriksaan frame ini, halaman di dalamnya dapat memakai
        // identitas parent untuk membaca atau membuka izin rename. Hanya frame
        // utama editor yang boleh melewati gerbang.
        if (!frame || frame.parent) return false;
        if (typeof sender.isDestroyed === 'function' && sender.isDestroyed()) return false;
        let win;
        try {
            win = getMainWindow();
        } catch (_) {
            return false;
        }
        if (!win || (typeof win.isDestroyed === 'function' && win.isDestroyed())) return false;
        const contents = win.webContents;
        if (!contents || contents.id === undefined || contents.id !== sender.id) return false;
        return isEditorPage(sender.getURL());
    };
}

/**
 * @param {object} deps
 * @param {object} deps.ipcMain
 * @param {object|null} deps.renameExecutor executor dari `createChapterServices()`,
 *   atau `null` kalau perakitannya gagal. Yang kedua tetap memasang handler, dan
 *   handler itu menjawab dengan sebabnya. Channel yang tidak terdaftar sama sekali
 *   membuat renderer menerima exception tanpa keterangan apa pun.
 * @param {function(object):boolean} [deps.isEditorSender] penjaga pemanggil dari
 *   perakitan main. Perakitan yang tidak memasangnya menolak semua permintaan.
 */
function registerHandlers(deps) {
    const { ipcMain, renameExecutor, isEditorSender } = deps || {};
    if (!ipcMain || typeof ipcMain.handle !== 'function') {
        throw new Error('rename-preview.registerHandlers: ipcMain wajib dioper perakitan engine.');
    }

    const SERVICE_NOT_INSTALLED = {
        success: false,
        message: 'Layanan rename belum terpasang pada perakitan aplikasi ini, jadi rencana ' +
            'perubahan tidak dapat dibaca. Periksa log peluncuran aplikasi.',
        issues: [{ severity: 'error', code: 'LAYANAN_RENAME_TIDAK_TERPASANG',
            message: 'createChapterServices() tidak menghasilkan executor rename.' }]
    };

    const SENDER_REJECTED = {
        success: false,
        message: 'Permintaan ini tidak datang dari editor naskah aplikasi ini, jadi ' +
            'rencana rename tidak dibaca.',
        issues: [{ severity: 'error', code: 'PEMANGGIL_BUKAN_EDITOR',
            message: 'Pengirim permintaan bukan halaman editor pada jendela utama ' +
                'perakitan ini.' }]
    };

    // Penjaga yang belum terpasang menolak semuanya. Perakitan yang lupa
    // memasangnya harus berbunyi di sini, bukan berubah menjadi channel terbuka
    // yang lolos begitu saja.
    const senderGuard = typeof isEditorSender === 'function'
        ? isEditorSender : () => false;

    function isServiceReady() {
        return !!renameExecutor
            && typeof renameExecutor.listChapterSymbols === 'function'
            && typeof renameExecutor.previewSymbolRename === 'function';
    }

    // Bentuk pilihan diperiksa di sini supaya renderer yang salah kirim menerima
    // kalimat yang menyebut apa yang kurang, bukan diagnosis planner yang menyebut
    // istilah internal. Isinya tetap tidak dipercaya: planner mencocokkannya lagi
    // dengan entri yang benar-benar ada pada snapshot.
    function readSelection(value) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
        if (value.kind !== 'label' && value.kind !== 'phase') return null;
        if (!Number.isInteger(value.index) || value.index < 0) return null;
        if (typeof value.name !== 'string') return null;
        return {
            kind: value.kind,
            index: value.index,
            name: value.name,
            entryId: typeof value.entryId === 'string' ? value.entryId : null
        };
    }

    function firstErrorMessage(issues, fallback) {
        const first = (issues || []).find(issue => issue && issue.severity === 'error');
        return first && first.message ? first.message : fallback;
    }

    ipcMain.handle('rename:list-symbols', async (event, payload = {}) => {
        // Sebelum satu berkas pun dibaca: yang tidak terbukti editor tidak
        // mendapat daftar deklarasi chapter mana pun.
        if (!senderGuard(event)) return SENDER_REJECTED;
        if (!isServiceReady()) return SERVICE_NOT_INSTALLED;
        const { storyTitle, chapterName } = payload || {};
        const result = renameExecutor.listChapterSymbols({
            storyTitle, chapter: chapterName
        });
        if (!result.ok) {
            return {
                success: false, issues: result.issues,
                message: firstErrorMessage(result.issues, 'Daftar simbol chapter ini tidak dapat dibaca.')
            };
        }
        return {
            success: true,
            issues: result.issues,
            chapter: {
                storyTitle: result.chapter.storyTitle,
                chapterName: result.chapter.chapter,
                languages: result.chapter.languages,
                sourceRevision: result.chapter.sourceByteRevision,
                blocked: result.chapter.blocked,
                symbols: result.chapter.symbols
            }
        };
    });

    ipcMain.handle('rename:preview-symbol', async (event, payload = {}) => {
        if (!senderGuard(event)) return SENDER_REJECTED;
        if (!isServiceReady()) return SERVICE_NOT_INSTALLED;
        const { storyTitle, chapterName, newName } = payload || {};
        const selection = readSelection((payload || {}).selection);
        if (!selection) {
            return {
                success: false,
                message: 'Pilih dulu deklarasi label atau phase yang mau diganti namanya.',
                issues: [{ severity: 'error', code: 'PILIHAN_TIDAK_LENGKAP',
                    message: 'Permintaan preview harus menyebut jenis, posisi, dan nama deklarasi.' }]
            };
        }
        if (typeof newName !== 'string' || newName.trim() === '') {
            return {
                success: false,
                message: 'Isi dulu nama penggantinya.',
                issues: [{ severity: 'error', code: 'NAMA_BARU_KOSONG',
                    message: 'Nama pengganti harus berupa teks yang tidak kosong.' }]
            };
        }

        const result = renameExecutor.previewSymbolRename({
            storyTitle, chapter: chapterName, selection, newName
        });
        if (!result.ok) {
            return {
                success: false, issues: result.issues,
                message: firstErrorMessage(result.issues, 'Rencana perubahan tidak dapat disusun.')
            };
        }
        // `success: true` berarti "berhasil MELIHAT", bukan "rencananya baik".
        // Rencana yang ditolak tetap pulang lengkap dengan diagnosisnya: peninjau
        // butuh tahu kenapa, dan menguburnya di balik kegagalan IPC membuat panel
        // cuma bisa bilang "gagal".
        return {
            success: true,
            issues: result.issues,
            preview: Object.assign({}, result.preview, { chapterName: result.preview.chapter })
        };
    });
}

module.exports = { registerHandlers, createEditorSenderGuard, isEditorPage, EDITOR_PAGE_PATH };
