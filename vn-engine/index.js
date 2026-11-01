// =============================================
// Rin.js — VN Engine Entry Point
// Inisialisasi dan registrasi semua modul engine
// =============================================

const engineCore = require('./core');
const ipcHandlers = require('./ipc-handlers');
const saveSystem = require('./save-system');
const previewManager = require('./preview-manager');
const novelCrud = require('./novel-crud');
const hubConfigManager = require('./hub-config-manager');
const assetManager = require('./asset-manager');
const assetUsage = require('./asset-usage');
const achievementManager = require('./achievement-manager');
const novelFont = require('./novel-font');
const diagnostics = require('./diagnostics');
const seenTracker = require('./seen-tracker');
const { createIdentitySeenTracker } = require('./seen-identity');
const progressGate = require('./progress-gate');
const { createChapterCoordinator } = require('./chapter-coordinator');
const { createChapterServices } = require('./chapter-services');
const renamePreview = require('./rename-preview');
const renameEditorIpc = require('./rename-editor-ipc');
const translationOverlayIpc = require('./translation-overlay-ipc');
const identitySetupPreview = require('./identity-setup-preview');
const { createScriptDraftStore } = require('./script-draft-store');
const scriptDraftIpc = require('./script-draft-ipc');
const { composeAssetReferenceTransactions, TRANSACTION_KIND: ASSET_REFERENCE_KIND } =
    require('./asset-reference-transaction');
const { createAssetReferenceUndoStore } = require('./asset-reference-undo-store');
const assetReferenceEditorIpc = require('./asset-reference-editor-ipc');
const editorDocumentSession = require('./editor-document-session');

// Nama folder artefak transaksi chapter di userData. Ia menyimpan backup dan
// jurnal rename lintas dokumen, jadi ia harus bertahan lintas sesi DAN berada di
// luar pohon novel sekaligus di luar folder aplikasi. Di dalam pohon novel, ia
// akan ikut ter-hash ke manifest updater lalu ikut dirilis; di dalam folder
// aplikasi, ia hilang begitu pengguna memasang versi baru, dan hilangnya backup
// justru pada saat pemulihan dibutuhkan.
const CHAPTER_TRANSACTIONS_DIRECTORY_NAME = 'vn-rename-transactions';

// Journal draft naskah editor (VN-07 A), di userData dengan alasan yang sama:
// bertahan lintas sesi dan pembaruan aplikasi, tidak ikut manifest, tidak pernah
// berada di pohon novel atau di folder save pemain.
const SCRIPT_DRAFTS_DIRECTORY_NAME = 'vn-script-drafts';

// Artefak transaksi referensi aset (VN-07 C3E) dan catatan token Undo-nya (C3F).
// Dua folder sendiri, bukan subfolder akar rename: discovery rename membaca setiap
// entri asing di akarnya sebagai transaksi tanpa pemilik, dan itu menahan semua novel.
const ASSET_REFERENCE_TRANSACTIONS_DIRECTORY_NAME = 'vn-asset-reference-transactions';
const ASSET_REFERENCE_UNDO_DIRECTORY_NAME = 'vn-asset-reference-undo';

// Adapter draft milik perakitan terakhir; dibaca dialog tutup jendela di main.js.
let _scriptDraftService = null;

// Perakitan yang dipanggil ulang dengan app yang sama tidak boleh menambah
// listener keluar kedua.
const _appsWithSeenFlush = new WeakSet();

// Host player global terisolasi milik perakitan terakhir (VN-06 C2), atau null.
let _isolatedPlayerHost = null;

/**
 * Tanda sudah-dibaca ditulis dengan debounce 1,5 detik, jadi baris yang dibaca
 * tepat sebelum aplikasi ditutup belum ada di disk. Di sini dikeluarkan lewat
 * pelacak runtime yang sama.
 *
 * `will-quit`, bukan `before-quit`: yang pertama baru menyala sesudah semua jendela
 * benar-benar tertutup. Penutupan yang dibatalkan dialog draft editor tidak pernah
 * sampai ke sini, dan renderer player sudah tidak bisa mengirim baris baru lagi.
 * Penulisannya sinkron di dalam handler, tanpa preventDefault dan tanpa menunda
 * keluar.
 *
 * Bukan perlindungan untuk proses yang dibunuh, mati listrik, logoff Windows, atau
 * app.exit() (dipakai updater): di jalur itu event ini tidak menyala sama sekali.
 */
function registerSeenFlushOnQuit(app) {
    if (!app || typeof app.on !== 'function' || _appsWithSeenFlush.has(app)) return;
    _appsWithSeenFlush.add(app);
    app.on('will-quit', () => {
        const results = engineCore.flushSeenTrackers();
        const failed = results.filter(r => !r.ok);
        if (failed.length) {
            const message = 'Catatan sudah-dibaca tidak tersimpan saat keluar: ' +
                failed.map(r => r.file + ' (' + r.error + ')').join('; ');
            console.error('[VN Engine] ' + message);
            // Jendela sudah tertutup semua. Yang masih bisa dibaca sesudahnya cuma
            // laporan sesi sebelumnya di panel diagnostik editor.
            diagnostics.catat('seen-flush-gagal', message);
        }
        const written = results.filter(r => r.ok && r.written).map(r => r.file);
        if (written.length) {
            console.log('[VN Engine] Catatan sudah-dibaca tertunda disimpan saat keluar: ' + written.join(', ') + '.');
        }
    });
}

/**
 * Akar artefak transaksi, dari perakit. Test menyuntiknya lewat
 * `deps.chapterTransactionsRoot`; produk mengambilnya dari userData.
 */
function resolveChapterTransactionsRoot(deps) {
    if (typeof deps.chapterTransactionsRoot === 'string' && deps.chapterTransactionsRoot) {
        return deps.chapterTransactionsRoot;
    }
    const app = deps.app;
    if (!app || typeof app.getPath !== 'function') return null;
    try {
        return require('path').join(app.getPath('userData'), CHAPTER_TRANSACTIONS_DIRECTORY_NAME);
    } catch (e) {
        console.error('[VN Engine] Akar artefak transaksi chapter tidak dapat ditentukan:', e.message);
        return null;
    }
}

/**
 * Akar milik aplikasi untuk transaksi referensi aset. Urutannya: suntikan eksplisit,
 * userData, lalu saudara akar transaksi chapter yang disuntik (perakitan test yang
 * tidak membawa `app`). Yang terakhir itu tetap di luar pohon novel karena akar
 * transaksi chapter sendiri wajib di luar sana.
 */
function resolveAssetReferenceRoot(deps, injected, directoryName, chapterTransactionsRoot) {
    if (typeof injected === 'string' && injected) return injected;
    const app = deps.app;
    if (app && typeof app.getPath === 'function') {
        try {
            return require('path').join(app.getPath('userData'), directoryName);
        } catch (e) {
            console.error('[VN Engine] Akar ' + directoryName + ' tidak dapat ditentukan dari userData:', e.message);
            return null;
        }
    }
    if (typeof deps.chapterTransactionsRoot === 'string' && deps.chapterTransactionsRoot && chapterTransactionsRoot) {
        return require('path').join(require('path').dirname(chapterTransactionsRoot), directoryName);
    }
    return null;
}

/** Akar journal draft naskah. Test menyuntik `deps.scriptDraftsRoot`. */
function resolveScriptDraftsRoot(deps) {
    if (typeof deps.scriptDraftsRoot === 'string' && deps.scriptDraftsRoot) return deps.scriptDraftsRoot;
    const app = deps.app;
    if (!app || typeof app.getPath !== 'function') return null;
    try {
        return require('path').join(app.getPath('userData'), SCRIPT_DRAFTS_DIRECTORY_NAME);
    } catch (e) {
        console.error('[VN Engine] Akar draft naskah tidak dapat ditentukan:', e.message);
        return null;
    }
}

/**
 * Inisialisasi VN engine
 * @param {object} deps - Dependencies dari main.js
 * @param {function} deps.getMainWindow - Fungsi getter mainWindow
 * @param {object} deps.ipcMain - Modul ipcMain electron  
 * @param {string} deps.visualNovelsDirectory - Path ke folder visual_novels
 * @param {string} deps.appDir - __dirname dari main.js (root app)
 * @param {string} [deps.chapterTransactionsRoot] - Akar artefak transaksi chapter
 *   (suntikan test; produk memakai userData)
 * @param {string} [deps.assetReferenceTransactionsRoot] - Akar artefak transaksi
 *   referensi aset (suntikan test; produk memakai userData)
 * @param {string} [deps.assetReferenceUndoRoot] - Akar catatan token Undo referensi aset
 * @param {function} deps.updateRpcActivity - Update Discord RPC (opsional)
 * @param {object} deps.presence - Pemilik judul jendela & status Discord (opsional)
 * @param {object} deps.versionsManifest - Manifest versi (opsional)
 * @param {object} [deps.isolatedPlayer] - `{ WebContentsView, session, protocol, net }`
 *   dari electron. Diisi = player global tampil terisolasi (VN-06 C2). Wajib dipanggil
 *   sebelum app ready karena skema `vn-player:` didaftarkan di sini. Tanpa ini player
 *   global tetap dimuat ke jendela utama (perakitan lama dan harness).
 */
function initVNEngine(deps) {
    const { getMainWindow, ipcMain, visualNovelsDirectory, appDir, updateRpcActivity, presence, versionsManifest } = deps;

    // Init engine core dengan getter mainWindow dan directory
    engineCore.init(getMainWindow, visualNovelsDirectory);

    // Gerbang tulisan progres pemain. Dipasang PALING AWAL, sebelum handler mana
    // pun terdaftar: modul yang menulis progres menanyakan gerbang ini tiap kali,
    // dan selama konteksnya belum terpasang jawabannya selalu "bukan preview".
    // Jawabannya tetap milik preview-manager; yang dipasang di sini cuma cara
    // bertanya, supaya core dan save-system tidak perlu me-require preview-manager.
    //
    // Dua pertanyaan, bukan satu: IPC dinilai dari identitas pengirimnya, penulis
    // internal engine dinilai dari sesi yang sedang dieksekusi. Menyatukannya jadi
    // satu boolean global dulu membuat hub preview yang terbuka ikut menolak flag
    // dan save gameplay yang masih sah.
    progressGate.setPreviewContext({
        isPreviewSender: (senderId) => previewManager.isPreviewSender(senderId),
        isPreviewSession: () => previewManager.isPreviewSession(),
        hasActivePreview: () => previewManager.isAnyPreviewActive(),
        // Menahan tulisan saja belum cukup: naskah yang men-set flag lalu membaca
        // flag itu lagi harus melihat nilai yang baru ditulisnya, kalau tidak ia
        // bercabang salah di preview dan benar di gameplay.
        overlayForSender: (senderId) => previewManager.overlayForSender(senderId),
        overlayForSession: () => previewManager.overlayForSession(),
        // Identitas sesi yang dititipkan ke payload keluar, lalu diperiksa lagi
        // saat kelanjutannya kembali lewat IPC. Lewat gerbang, dengan alasan yang
        // sama: core tidak boleh me-require preview-manager (yang me-require
        // electron) cuma untuk bertanya sesi siapa yang sedang berjalan.
        captureSessionToken: () => previewManager.captureSessionToken()
    });

    // Pendaftaran permukaan preview yang sebenarnya, dipasang dari lifecycle main.
    //
    // Editor juga memanggil `preview:register-surface` saat webview-nya dom-ready,
    // tapi itu konfirmasi, bukan gerbang: antara webview menempel dan dom-ready,
    // guest-nya sudah boleh memuat preload dan mengirim IPC. Listener di sini
    // menyala sebelum guest berjalan sama sekali, jadi tidak ada celah boot.
    // Disambungkan lewat `app`, bukan lewat getMainWindow(): initVNEngine berjalan
    // saat main.js dimuat, jauh sebelum jendela mana pun dibuat, jadi getter-nya
    // masih null di sini. `web-contents-created` menangkap setiap renderer yang
    // lahir sesudahnya, termasuk jendela yang dibuat ulang.
    if (deps.app && typeof deps.app.on === 'function') {
        deps.app.on('web-contents-created', (_event, contents) => {
            try { previewManager.watchPreviewHost(contents); } catch (e) {
                console.error('[VN Engine] Gagal memasang pengawas permukaan preview:', e.message);
            }
        });
    }

    // Progres dalam chapter → status Discord. Disambungkan di sini, bukan di
    // dalam core, supaya core tetap tidak tahu apa-apa soal Discord dan tetap
    // bisa dimuat unit test tanpa rantai kehadiran.
    if (presence) {
        engineCore.setProgressReporter(({ index, total }) => {
            if (!Number.isFinite(total) || total <= 0) return;
            presence.set({ persen: Math.round((index / total) * 100) });
        });
    }

    // Catatan baris terbaca (mode skip "hanya teks terbaca"). Disambungkan di
    // sini, bukan di-require core, dengan alasan yang sama seperti pelapor
    // progres di atas.
    engineCore.setSeenTracker(seenTracker.buatPelacak(visualNovelsDirectory));
    // Pasangannya untuk chapter beridentitas (VN-05 D2): berkas terpisah di folder
    // `saves/` yang sama, akar data yang sama.
    engineCore.setIdentitySeenTracker(createIdentitySeenTracker(visualNovelsDirectory));
    registerSeenFlushOnQuit(deps.app);

    // Autosave di batas fase dan sesudah pilihan. Disambungkan di sini supaya core
    // tidak perlu me-require save-system (yang me-require preview-manager, yang
    // me-require electron).
    engineCore.setAutoSaver((alasan) => saveSystem.autoSave(alasan));

    // Layanan tingkat chapter: SATU koordinator untuk seluruh peserta perakitan
    // ini. Writer dokumen di novel-crud dan executor rename harus memakai
    // instance yang sama, kalau tidak keduanya akan sama-sama merasa memegang
    // chapter yang sama dan tidak satu pun menahan yang lain.
    //
    // Dirakit SEBELUM handler runtime: materialisasi hub novel lama di ipc-handlers
    // (hub dibuka dan preview hub) ikut koordinator ini (VN-07 C3D), dan
    // registerHandlers-nya melempar tanpa koordinator. Jangan dipindah ke bawah lagi.
    //
    // Preview tetap baca-saja. Pintu editor untuk review, penerapan, Undo/Redo,
    // dan pemulihan dipasang sebagai adapter tipis di bawah: ia menerbitkan
    // konteks pemilik dari main, lalu menyerahkan transaksi kepada layanan ini.
    //
    // Tidak ada pemindaian saat boot: discovery cuma dipanggil ketika sebuah
    // writer bertanya "apakah chapter ini menunggu pemulihan", atau ketika
    // preview menyusun diagnosisnya.
    const chapterTransactionsRoot = resolveChapterTransactionsRoot(deps);
    let chapterCoordinator;
    let renameExecutor = null;
    let renameOperations = null;
    let overlayStore = null;
    let identityReader = null;
    let chapterServices = null;
    if (chapterTransactionsRoot) {
        try {
            const layanan = createChapterServices({
                visualNovelsRoot: visualNovelsDirectory,
                artifactsRoot: chapterTransactionsRoot
            });
            chapterServices = layanan;
            chapterCoordinator = layanan.coordinator;
            renameExecutor = layanan.renameExecutor;
            renameOperations = layanan.renameOperations;
            overlayStore = layanan.overlayStore;
            identityReader = layanan.identityReader;
        } catch (e) {
            console.error('[VN Engine] Layanan transaksi chapter gagal dirakit:', e.message);
        }
    }

    // Transaksi referensi aset (VN-07 C3E/C3F) di atas chapter-services yang SAMA,
    // sekali, SEBELUM handler writer mana pun terpasang: sejak di sini discovery-nya
    // ikut menjawab pendingFor/pendingForNovel untuk semua writer. Perakitan yang
    // gagal tidak boleh berubah jadi "berarti tidak ada transaksi aset": artefak sesi
    // lalu tetap ada di disk, dan writer yang tidak melihatnya akan menulis di atas
    // dokumen yang menunggu pemulihan. Sumber penggantinya menjawab "tidak dapat
    // dipastikan", yang menahan semua penulisan dengan alasan yang terbaca.
    const assetReferenceIds = assetReferenceEditorIpc.createTransactionIdSlot();
    const assetReferenceRoot = chapterServices ? resolveAssetReferenceRoot(deps, deps.assetReferenceTransactionsRoot,
        ASSET_REFERENCE_TRANSACTIONS_DIRECTORY_NAME, chapterTransactionsRoot) : null;
    let assetReferences = null;
    let assetReferenceFailure = chapterServices ? null : 'layanan transaksi chapter tidak terpasang';
    if (chapterServices) {
        try {
            if (!assetReferenceRoot) throw new Error('akar artefak transaksi aset tidak dapat ditentukan');
            assetReferences = composeAssetReferenceTransactions({
                chapterServices,
                artifactsRoot: assetReferenceRoot,
                newTransactionId: () => assetReferenceIds.take()
            });
        } catch (e) {
            assetReferenceFailure = e.message;
            console.error('[VN Engine] Layanan transaksi rujukan aset gagal dirakit; semua penulisan novel ditahan:', e.message);
            chapterCoordinator.registerPendingSource(ASSET_REFERENCE_KIND, () => ({
                ok: false,
                failuresScoped: false,
                transactions: [],
                issues: [{ severity: 'error', code: 'LAYANAN_TRANSAKSI_ASET_TIDAK_TERPASANG',
                    message: 'Layanan transaksi rujukan aset gagal dirakit (' + e.message + '), jadi transaksi aset ' +
                        'tertunda dari sesi sebelumnya tidak dapat diperiksa.' }]
            }));
        }
    }
    if (!chapterCoordinator) {
        // Perakitan yang gagal TIDAK boleh berubah menjadi "berarti tidak ada
        // transaksi". Koordinator tanpa sumber transaksi tetap menyatukan
        // kepemilikan operasi antar-writer, dan menahan penulisan dengan alasan
        // yang bisa dibaca, alih-alih meloloskannya diam-diam.
        console.error('[VN Engine] Koordinator chapter berjalan tanpa layanan transaksi: ' +
            'penulisan naskah dan terjemahan akan ditahan sampai perakitannya diperbaiki.');
        chapterCoordinator = createChapterCoordinator({});
    }

    // Registrasi IPC handlers (engine runtime: play, choice, jump, dll)
    const runtimeServices = ipcHandlers.registerHandlers({
        getMainWindow,
        visualNovelsDirectory,
        chapterCoordinator,
        updateRpcActivity: updateRpcActivity || (() => {}),
        presence: presence || null,
        versionsManifest: versionsManifest || {}
    });

    // Registrasi save system handlers (getMainWindow untuk load game).
    // Akar data novel dioper, bukan ditebak ulang di dalam modulnya: satu sumber
    // kebenaran yang sama dengan handler lain di perakitan ini. Dialog dipakai muat
    // save ke chapter engine-shim/custom yang menunggu persetujuan kode proyek (VN-06 D2).
    saveSystem.registerHandlers(ipcMain, getMainWindow, {
        visualNovelsDirectory,
        dialog: deps.dialog || require('electron').dialog
    });

    // Pembaca identitas sesi untuk save dan seen (VN-05 D2): pembaca C6 yang sama,
    // dengan koordinator yang sama dengan para penulis chapter. Tanpa layanan ini
    // sesi berjalan tanpa identitas (save ditulis tanpa blok, seen lewat tracker
    // lama), dan save yang membawa blok ditolak alih-alih dimuat per indeks.
    engineCore.setIdentityReader(identityReader);

    const isEditorSender = renamePreview.createEditorSenderGuard({ getMainWindow });

    // Registrasi preview manager handlers.
    // `identitas` disuntik supaya jendela pratinjau memakai perakit judul yang
    // sama dengan jendela utama, bukan `document.title` milik player. Pembacaan
    // chapter juga memakai koordinator yang sama agar preview baru tidak membaca
    // isi yang sedang menunggu recovery.
    previewManager.registerHandlers({
        identitas: deps.identitas || (() => ({})),
        canReadChapter: (storyTitle, chapterName) => {
            try {
                if (!renameExecutor || typeof renameExecutor.chapterIdentity !== 'function') {
                    return { ok: false, message: 'Layanan transaksi chapter belum siap.' };
                }
                const identity = renameExecutor.chapterIdentity({ storyTitle, chapter: chapterName });
                if (!identity.ok) {
                    return { ok: false, message: 'Chapter preview tidak dapat diidentifikasi.',
                        issues: identity.issues || [] };
                }
                const pending = chapterCoordinator.pendingFor(identity.canonicalKey);
                if (pending.ok && pending.blocking.length === 0) return { ok: true };
                return {
                    ok: false,
                    message: pending.ok
                        ? 'Chapter ini masih menunggu pemulihan transaksi rename.'
                        : 'Keadaan transaksi chapter ini belum dapat dipastikan.',
                    issues: pending.issues || []
                };
            } catch (error) {
                return { ok: false, message: error.message, issues: [] };
            }
        }
    });

    // Preview rename simbol. Handler-nya tetap dipasang walau executornya tidak
    // ada, dan menjawab dengan sebabnya: channel yang tidak terdaftar sama sekali
    // membuat renderer menerima exception tanpa satu kalimat pun yang bisa dibaca
    // kreator, dan panelnya akan tampak rusak alih-alih menjelaskan keadaannya.
    renamePreview.registerHandlers({
        ipcMain,
        renameExecutor,
        // Identitas pemanggil ditentukan DI SINI, dari jendela utama yang dipegang
        // perakitan ini. Renderer tidak punya cara mengangkat dirinya sendiri.
        isEditorSender
    });

    // Pintu tulis 3D adalah adapter ke layanan, bukan executor kedua. Ia membuat
    // konteks dokumen dari lifecycle frame editor lalu meneruskan handle opaque.
    // Penerapan identitas chapter (VN-05 C8) lewat adapter dan konteks yang sama.
    renameEditorIpc.registerHandlers({
        ipcMain,
        renameOperations,
        renameExecutor,
        isEditorSender,
        getMainWindow,
        stopPreview: previewManager.stopEmbeddedPlaythrough
    });

    // Pertukaran overlay terjemahan (VN-05 C5). Adapter ke overlayStore dari
    // perakitan yang SAMA, jadi koordinator chapternya juga sama dengan writer
    // dokumen dan executor rename. Dialog disuntik seperti novelFont: test dan smoke
    // cuma mengganti pemilihan path, penulisan tetap milik handler-nya.
    translationOverlayIpc.registerHandlers({
        ipcMain,
        overlayStore,
        isEditorSender,
        getMainWindow,
        dialog: deps.dialog || require('electron').dialog,
        visualNovelsRoot: visualNovelsDirectory
    });

    // Pratinjau penyiapan ID chapter lama (VN-05 C6). Baca-saja: pembacanya dari
    // perakitan yang sama dengan overlayStore, penjaganya penjaga editor yang sama.
    identitySetupPreview.registerHandlers({
        ipcMain,
        identityReader,
        isEditorSender,
        getMainWindow
    });

    // Journal draft naskah (VN-07 A). Identitas chapternya kunci fisik dari
    // koordinator yang sama dengan para penulis chapter, jadi chapter legacy tanpa
    // ID tetap punya draft sendiri dan dua ejaan path ke folder yang sama berbagi
    // satu draft. Handler tetap dipasang walau store gagal dirakit, supaya editor
    // menerima alasannya alih-alih exception tanpa keterangan.
    let scriptDraftStore = null;
    const scriptDraftsRoot = resolveScriptDraftsRoot(deps);
    if (scriptDraftsRoot) {
        try {
            scriptDraftStore = createScriptDraftStore({
                root: scriptDraftsRoot,
                forbiddenRoots: [visualNovelsDirectory]
            });
        } catch (e) {
            console.error('[VN Engine] Journal draft naskah gagal dirakit:', e.message);
        }
    }
    _scriptDraftService = scriptDraftIpc.registerHandlers({
        ipcMain,
        store: scriptDraftStore,
        isEditorSender,
        getMainWindow,
        resolveChapter: scriptDraftIpc.createChapterIdentityResolver({
            visualNovelsRoot: visualNovelsDirectory,
            chapterKey: (dir) => chapterCoordinator.chapterKey(dir)
        })
    });

    // Sesi dokumen editor Profil/Struktur Chapter (VN-07 C3G): baseline yang wajib
    // disebut simpan novel-crud, dan keadaan domain yang diperiksa pintu rujukan aset
    // di bawah. Dirakit sebelum keduanya karena keduanya melempar tanpa sesi ini.
    const editorSessions = editorDocumentSession.registerHandlers({
        ipcMain,
        coordinator: chapterCoordinator,
        visualNovelsRoot: visualNovelsDirectory,
        isEditorSender,
        getMainWindow,
        // Cuma perakitan test yang mengisinya; produk memakai batas bawaan modul.
        flushTimeoutMs: deps.editorSessionFlushTimeoutMs
    });

    // Pintu editor replace-reference (VN-07 C3F). Dipasang sesudah draft karena
    // penahannya membaca journal draft dari adapter di atas. Catatan token Undo di
    // userData, terpisah dari pohon novel dan kedua akar artefak; tanpa store itu
    // pintunya tetap dipasang tetapi menolak menulis dengan sebabnya.
    let assetReferenceUndo = null;
    let assetReferenceUndoFailure = null;
    const assetReferenceUndoRoot = resolveAssetReferenceRoot(deps, deps.assetReferenceUndoRoot,
        ASSET_REFERENCE_UNDO_DIRECTORY_NAME, chapterTransactionsRoot);
    try {
        if (!assetReferenceUndoRoot) throw new Error('akar catatan Undo tidak dapat ditentukan');
        assetReferenceUndo = createAssetReferenceUndoStore({
            root: assetReferenceUndoRoot,
            forbiddenRoots: [visualNovelsDirectory, chapterTransactionsRoot, assetReferenceRoot]
        });
    } catch (e) {
        assetReferenceUndoFailure = e.message;
        console.error('[VN Engine] Catatan Undo rujukan aset gagal dirakit:', e.message);
    }
    assetReferenceEditorIpc.registerHandlers({
        ipcMain,
        service: assetReferences,
        serviceFailure: assetReferenceFailure,
        undoStore: assetReferenceUndo,
        undoStoreFailure: assetReferenceUndoFailure,
        ids: assetReferenceIds,
        coordinator: chapterCoordinator,
        visualNovelsRoot: visualNovelsDirectory,
        draftService: _scriptDraftService,
        editorSessions,
        isEditorSender,
        getMainWindow,
        dialog: deps.dialog || require('electron').dialog,
        stopPreview: previewManager.stopEmbeddedPlaythrough
    });

    // Registrasi novel CRUD handlers (create, read, update, delete novel/chapter/script)
    novelCrud.registerHandlers({
        ipcMain,
        visualNovelsDirectory,
        appDir: appDir || require('path').dirname(__dirname),
        getMainWindow,
        chapterCoordinator,
        editorSessions
    });

    // Registrasi hub config manager handlers (hub config read/write, custom files, gallery).
    // Writer authoring Hub ikut koordinator yang SAMA (VN-07 C3C); `dialog` disuntik
    // untuk pemilih aset hub, sama seperti asset-manager.
    const hubServices = hubConfigManager.registerHandlers({
        ipcMain,
        visualNovelsDirectory,
        getMainWindow,
        chapterCoordinator,
        dialog: deps.dialog || require('electron').dialog
    }) || {};

    // Registrasi asset manager handlers (file dialog, asset CRUD). Tambah/ganti/hapus
    // aset ikut koordinator yang SAMA dengan novel-crud dan executor (VN-07 C3B);
    // tanpa itu lock novel tidak menahan writer media sama sekali.
    assetManager.registerHandlers({
        ipcMain,
        visualNovelsDirectory,
        getMainWindow,
        chapterCoordinator,
        dialog: deps.dialog || require('electron').dialog
    });

    // Pemakaian aset (VN-07 C1), baca-saja. Penjaganya penjaga editor yang sama
    // dengan rename/draft: hanya frame utama editor yang boleh meminta.
    assetUsage.registerHandlers({
        ipcMain,
        isEditorSender,
        scanner: assetUsage.createAssetUsageScanner({ visualNovelsRoot: visualNovelsDirectory })
    });

    // Registrasi achievement manager (achievements.json + state, unlock/list/sweep).
    // Definisi achievement milik kreator ikut koordinator yang SAMA (VN-07 C3D); state
    // pemain tidak.
    const achievementServices = achievementManager.registerHandlers({
        ipcMain,
        visualNovelsDirectory,
        chapterCoordinator
    }) || {};

    // Registrasi font global novel (novel-font.css: dipakai Hub DAN Player).
    // `dialog` disuntik, bukan di-require modulnya sendiri, supaya modul ini
    // tetap bisa dimuat unit test tanpa Electron. Koordinatornya yang sama (C3C).
    novelFont.registerHandlers({
        ipcMain,
        visualNovelsDirectory,
        getMainWindow,
        chapterCoordinator,
        dialog: deps.dialog || require('electron').dialog
    });

    // UX-B07 — kejadian tingkat-proses (crash/unresponsive/preload). Hidup di MAIN
    // karena renderer yang mati tak bisa melaporkan kematiannya sendiri.
    // `app` opsional supaya pemanggil lama (test) tetap bisa init tanpanya.
    if (deps.app) diagnostics.registerHandlers({ ipcMain, app: deps.app });

    // Player global terisolasi (VN-06 C2). Dirakit terakhir karena operasinya
    // memanggil layanan milik handler di atas langsung, bukan lewat kanal lama.
    // Pilihan jalurnya milik main: perakit yang menyuntikkan `isolatedPlayer`
    // memasang host ke core dan save-system, dan sejak itu player global tidak
    // pernah dimuat ke jendela ber-Node lagi. Kegagalan merakit dibiarkan melempar:
    // aplikasi yang diam-diam jalan tanpa isolasi lebih buruk daripada yang gagal.
    // Host perakitan sebelumnya dibongkar dulu: handler invoke capability cuma boleh
    // satu, dan pendaftaran dokumennya tidak boleh hidup di samping host baru.
    if (_isolatedPlayerHost) _isolatedPlayerHost.dispose();
    _isolatedPlayerHost = null;
    engineCore.setGlobalPlayerHost(null);
    saveSystem.setGlobalPlayerHost(null);
    if (deps.isolatedPlayer) {
        const { createIsolatedPlayerHost } = require('./player-isolated-host');
        const host = createIsolatedPlayerHost({
            electron: deps.isolatedPlayer,
            ipcMain,
            engineCore,
            saveSystem,
            getMainWindow,
            visualNovelsDirectory,
            appRoot: appDir || require('path').dirname(__dirname),
            services: Object.assign({}, runtimeServices, {
                setStoryFlag: hubServices.setStoryFlag,
                getHubConfig: hubServices.getHubConfig,
                unlockAchievement: achievementServices.unlockAchievement,
                updateRpcActivity: updateRpcActivity || null
            }),
            dialog: deps.dialog || require('electron').dialog,
            extensionValidator: require('./extension-validator'),
            onResourceRequest: deps.isolatedPlayer.onResourceRequest,
            onNetworkRequest: deps.isolatedPlayer.onNetworkRequest,
            onRefusal: deps.isolatedPlayer.onRefusal
        });
        host.registerScheme();
        engineCore.setGlobalPlayerHost(host);
        saveSystem.setGlobalPlayerHost(host);
        _isolatedPlayerHost = host;
    }

    console.log('[VN Engine] Rin.js engine berhasil diinisialisasi.');
}

/**
 * Volume global aplikasi berubah. Jendela biasa menerimanya lewat siaran
 * `global-volume-changed` ke semua BrowserWindow; player terisolasi bukan
 * BrowserWindow, jadi main.js meneruskannya lewat sini.
 */
function notifyGlobalVolume(volume) {
    return _isolatedPlayerHost ? _isolatedPlayerHost.notifyGlobalVolume(volume) : false;
}

/**
 * Kreator memilih keluar tanpa menyimpan di dialog tutup jendela: draft naskah
 * dokumen yang terbuka di jendela itu ikut dibuang. Dipanggil dari main.js di
 * dalam `will-prevent-unload`, sebelum navigasi melepas konteks dokumennya.
 */
function discardScriptDraftsFor(webContents) {
    if (!_scriptDraftService || !webContents || !Number.isInteger(webContents.id)) return null;
    return _scriptDraftService.discardForContents(webContents.id);
}

module.exports = {
    initVNEngine,
    notifyGlobalVolume,
    discardScriptDraftsFor,
    isolatedPlayerHost: () => _isolatedPlayerHost,
    // Re-export sub-modul untuk akses langsung jika dibutuhkan
    core: engineCore,
    preview: previewManager,
    novelFont,
    diagnostics,
    security: require('./security-scanner'),
    extensionValidator: require('./extension-validator')
};
