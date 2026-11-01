// ============================================================================
// Perakitan layanan tingkat chapter: satu koordinator, satu executor rename,
// dan sambungan di antara keduanya. Kontraknya di KONTRAK-NAVIGASI-VN.md 7.12.
//
// Berkas ini ada supaya perakitan produk dan perakitan test benar-benar memakai
// jalur yang sama. Kalau test merakit sendiri koordinator dan executor-nya, yang
// dibuktikannya adalah rakitan test, bukan rakitan yang dijalankan pengguna,
// dan sambungan yang salah di index.js akan lolos dengan seluruh suite hijau.
//
// Yang dirakit di sini SENGAJA tidak memasang satu pun handler IPC. Pintu preview
// dipasang perakitan engine (`vn-engine/index.js`), dan layanan operasi rename di
// bawah belum punya pintu sama sekali: putaran ini membangun layanannya, bukan
// pintunya. Yang dibutuhkan writer dokumen dari sini cuma jawaban atas "apakah
// chapter ini sedang menunggu pemulihan".
//
// overlayStore (VN-05 C4) ikut dirakit di sini dengan koordinator yang SAMA, juga
// tanpa IPC. Ia butuh satu koordinator supaya penahan operasinya benar-benar sama
// dengan writer dokumen di novel-crud dan executor rename, bukan Set kedua yang
// tidak pernah menahan siapa pun. Pintu editornya (VN-05 C5) dipasang perakitan
// engine lewat translation-overlay-ipc.js, memakai instance yang dikembalikan di sini.
//
// identityReader (VN-05 C6) juga begitu: pembaca bahan pratinjau penyiapan ID yang
// mengambil lock chapter yang sama, supaya rencananya tidak disusun dari chapter
// yang sedang ditulis peserta lain. Ia tidak menulis apa pun.
//
// identitySetup (VN-05 C7) menyusun transaksi identitas dari pembaca itu dan
// menitipkannya ke executor yang SAMA. Sesinya dipegang renameOperations, jadi
// identitySetup harus dirakit lebih dulu. Pintu editornya (VN-05 C8) menumpang
// adapter rename-editor-ipc.js lewat renameOperations, bukan lewat berkas ini.
// ============================================================================

const { createChapterCoordinator } = require('./chapter-coordinator');
const { createRenameExecutor } = require('./rename-executor');
const { createRenameOperations } = require('./rename-operations');
const { createTranslationOverlayStore } = require('./translation-overlay-store');
const { createIdentitySetupReader } = require('./identity-setup-preview');
const { createIdentitySetupTransactions } = require('./identity-setup-apply');

/**
 * @param {object} options
 * @param {string} options.visualNovelsRoot akar novel, dari perakit yang dipercaya
 * @param {string} options.artifactsRoot akar artefak transaksi, di luar pohon novel
 * @param {object} [options.fsImpl] pengganti fs untuk fault injection
 * @param {function():string} [options.now]
 * @param {function():string} [options.newTransactionId]
 * @param {function():string} [options.newReviewHandle]
 * @param {number} [options.maxReviewSessions]
 * @param {number} [options.maxReviewAgeMs]
 * @param {number} [options.maxHistoryEntries] panjang riwayat pembalikan per chapter
 * @param {function():number} [options.clock] jam milidetik untuk uji retensi
 */
function createChapterServices(options) {
    const opts = options || {};
    const coordinator = createChapterCoordinator({ fsImpl: opts.fsImpl });

    const renameExecutor = createRenameExecutor({
        visualNovelsRoot: opts.visualNovelsRoot,
        artifactsRoot: opts.artifactsRoot,
        fsImpl: opts.fsImpl,
        now: opts.now,
        newTransactionId: opts.newTransactionId,
        coordinator
    });

    // Discovery dipanggil SAAT DITANYA, tidak di-cache dan tidak dijalankan saat
    // boot. Dua alasannya berbeda. Cache membuat writer menulis di atas jawaban
    // lama, dan pemindaian saat boot mengubah "aplikasi dibuka" menjadi aksi yang
    // menyentuh artefak tanpa satu pun keputusan pengguna.
    //
    // Satu sumber untuk rename, pembalikan, DAN identitas: ketiganya tinggal di
    // akar artefak yang sama dan dibaca findPendingTransactions() yang sama.
    // Mendaftarkan sumber kedua untuk identitas akan menghitung transaksi yang
    // sama dua kali.
    coordinator.registerPendingSource('rename', () => renameExecutor.findPendingTransactions());

    const identityReader = createIdentitySetupReader({
        visualNovelsRoot: opts.visualNovelsRoot,
        coordinator
    });

    const identitySetup = createIdentitySetupTransactions({ identityReader, renameExecutor });

    // Sesi peninjauan rename. Ia memakai executor yang SAMA dengan writer dokumen
    // dan discovery, jadi rencana yang ditinjau kreator dan byte yang akhirnya
    // ditulis berjalan lewat satu koordinator, satu resolver, dan satu penulis.
    // Sesi penyiapan identitas menumpang kebijakan yang sama, tanpa riwayatnya.
    const renameOperations = createRenameOperations({
        renameExecutor,
        identitySetup,
        now: opts.now,
        clock: opts.clock,
        newReviewHandle: opts.newReviewHandle,
        maxSessions: opts.maxReviewSessions,
        maxAgeMs: opts.maxReviewAgeMs,
        maxHistoryEntries: opts.maxHistoryEntries
    });

    // Writer overlay terjemahan (VN-05 C4). Resolver chapter dan atomic-writer
    // produknya sendiri; dari perakitan ia cuma butuh akar novel dan koordinator
    // yang sama. Tidak mendaftarkan IPC sendiri, dan tidak membawa writer/jurnal/
    // discovery kedua.
    const overlayStore = createTranslationOverlayStore({
        visualNovelsRoot: opts.visualNovelsRoot,
        coordinator
    });

    return { coordinator, renameExecutor, renameOperations, overlayStore, identityReader, identitySetup };
}

module.exports = { createChapterServices };
