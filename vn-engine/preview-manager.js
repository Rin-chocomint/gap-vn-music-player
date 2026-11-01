// =============================================
// Rin.js — Preview Manager
// Mengelola preview special event dan label preview
// =============================================

const path = require('path');
const fs = require('fs');
const { BrowserWindow, ipcMain } = require('electron');
const engineCore = require('./core');
const { normalizeScript } = require('./schema-validator');
const { resolveHubSource } = require('./hub-source-resolver');
const { resolvePlayerSource } = require('./player-source-resolver');
const { resolveEffectiveThemeFiles, toVersionedFileUrl } = require('./player-theme-resolver');
const { buildPreviewPayload, kumpulkanLangkah } = require('./preview-payload');
const previewOverlay = require('./preview-overlay');
// Pembaca naskah bersama (VN-05 C2): preview yang memuat chapter dari DISK memakai
// kontrak yang sama dengan gameplay. Preview draft/Per-scene yang menerima payload
// editor TIDAK lewat sini dan tidak ditimpa pembacaan disk.
const { readChapterScript, summarizeReaderDiagnostics } = require('./chapter-script-reader');

let previewWindow = null;
let currentPreviewBasePath = null;

// --- Single-Entry Custom Player Preview State ---
// Kalau chapter yang sedang diedit punya player.html sendiri (Custom Player),
// tombol "Preview" per-entri mesti dirender lewat engine ASLI milik chapter itu,
// bukan lewat vn-player/player.html generik — supaya hasil preview benar-benar
// merepresentasikan apa yang akan dilihat pemain.
let customEntryPreviewWindow = null;
let customEntryPreviewSourcePath = null;

// =============================================
// PEMILIK PREVIEW: siapa yang tulisannya tidak boleh mendarat di progres pemain
// =============================================
// Isinya nomor webContents, bukan objek window: nomor itu yang dibawa tiap IPC
// sebagai `event.sender.id`, dan itu satu-satunya identitas yang tidak bisa
// dikarang renderer. Menyimpan objeknya akan memaksa pembanding melintasi window
// yang sudah hancur.
//
// Yang mendaftar SEMUA permukaan preview, bukan yang kebetulan teringat. Daftar
// ini deny-list: apa pun yang tidak ada di sini dianggap gameplay dan boleh
// menulis, jadi permukaan yang lupa didaftarkan bocor diam-diam. Itu persis cara
// preview custom per-entri lolos dulu. Kalau menambah jenis preview baru,
// tambahkan _claimPreviewOwner() di jalur bukanya dan satu test di
// preview-isolation.test.js.
const _previewOwnerIds = new Set();

// Id yang pelepasannya sudah disambungkan ke lifecycle. Dipisah dari daftar
// pemilik karena satu permukaan bisa didaftarkan berkali-kali (webview yang sama
// dipakai ulang saat mode berganti), dan memasang listener tiap kali berarti satu
// webview mengumpulkan selusin listener yang semuanya menghapus id yang sama.
const _ownerCleanupAttached = new Set();

// Host renderer yang listener did-attach-webview-nya sudah dipasang.
const _watchedHosts = new WeakSet();

// Overlay progres sementara milik sebuah PERMUKAAN. Dipetakan dengan nomor
// webContents yang sama dengan _previewOwnerIds supaya tidak ada dua cara
// mengenali permukaan yang sama.
//
// Dua preview yang berdiri sendiri TIDAK berbagi overlay: kreator yang membuka
// dua jendela preview sedang membandingkan dua keadaan, dan overlay bersama akan
// membuat perubahan di satu jendela muncul di jendela lain tanpa ia minta.
//
// Umurnya umur permukaannya: jendela hub preview, preview custom per-entri, dan
// webview editor yang sedang di mode Per-scene tidak menjalankan sesi apa pun,
// jadi tidak ada peristiwa lain yang bisa jadi batasnya.
const _previewOverlays = new Map();

function _surfaceOverlay(id) {
    if (id === null || id === undefined) return null;
    if (!_previewOwnerIds.has(id)) return null;
    if (!_previewOverlays.has(id)) {
        _previewOverlays.set(id, previewOverlay.createPreviewOverlay('wc-' + id));
    }
    return _previewOverlays.get(id);
}

function _disposeOverlay(id) {
    const overlay = _previewOverlays.get(id);
    if (overlay) overlay.dispose();
    _previewOverlays.delete(id);
}

// =============================================
// KONTEKS SESI: tiga umur yang berbeda, dan menyamakannya adalah bug
// =============================================
// Yang dulu tercampur jadi satu: identitas permukaan (nomor webContents), sesi
// yang sedang memegang currentVNState, dan overlay tempat progres sementaranya
// disimpan. Ketiganya hidup dan mati pada waktu yang berbeda:
//
//   - PERMUKAAN hidup selama webview/window-nya ada. Stop Live tidak mengubah
//     webview editor menjadi permukaan gameplay: ia langsung dipakai Per-scene.
//   - SESI hidup dari pengambilalihan currentVNState sampai pemulihannya. Satu
//     webview bisa menjalankan lima sesi berturut-turut.
//   - OVERLAY milik salah satu dari keduanya, tergantung siapa yang menciptakannya.
//
// Menempelkan overlay sesi ke permukaan (versi sebelumnya) membuat flag yang
// ditulis sesi Live pertama masih terbaca sesi Live kedua di webview yang sama,
// padahal kreator sudah menekan stop. Yang dilihatnya bukan progres pemain dan
// bukan pula sesinya sendiri: sisa sesi yang sudah dia tutup.
//
// Sesi preview tidak pernah bersarang. Pengambilalihan yang tumpang tindih
// ditolak di _claimSession(), jadi satu variabel sudah cukup; tumpukan cuma akan
// menyembunyikan overlap yang justru harus kelihatan.
const GAMEPLAY_SESSION_ID = 0;

// Sesi punya DUA identitas pemilik, dan menyatukannya bikin salah satu dari dua
// hal ini rusak:
//
//   - `ownerId` nomor webContents yang IPC-nya dianggap milik sesi ini. Dipakai
//     mencocokkan pengirim, jadi ia harus nomor sungguhan, dan sebagian pintu
//     masuk baru tahu nomornya sesudah jendelanya dibuat.
//   - `surfaceKey` pintu masuk mana yang memegang sesi ini. Dipakai memutuskan
//     pengambilalihan, jadi ia harus tetap sama walau jendelanya berganti:
//     popup preview label satu-satunya untuk semua label, dan label kedua memang
//     pengambilalihan oleh pemilik yang sama walau nomor webContents-nya baru.
const LABEL_SURFACE = 'popup-label';
const PLAYER_PREVIEW_SURFACE = 'jendela-player-preview';

let _previewSession = null;
let _nextSessionId = 1;

function _beginSession(kind, surfaceKey, ownerId) {
    _previewSession = {
        id: _nextSessionId++,
        kind,
        surfaceKey,
        ownerId: (typeof ownerId === 'number') ? ownerId : null,
        overlay: previewOverlay.createPreviewOverlay(kind + '-sesi-' + _nextSessionId)
    };
    return _previewSession;
}

/**
 * Akhiri sesi preview yang sedang berjalan dan buang overlay-nya.
 *
 * Yang dibuang cuma overlay MILIK SESI. Overlay permukaan tidak ikut: webview
 * yang sama masih preview sesudah stop, dan membuang overlay-nya di sini berarti
 * Per-scene sesudah Live kehilangan perlindungan bacaannya sendiri.
 */
function _endSession() {
    if (!_previewSession) return null;
    const finished = _previewSession;
    _previewSession = null;
    if (finished.overlay) finished.overlay.dispose();
    return finished;
}

/**
 * Sambungkan sesi yang sedang berjalan ke permukaan pemiliknya.
 *
 * Dipanggil terpisah karena sebagian pintu masuk baru punya window-nya SESUDAH
 * state diambil alih (preview label dan player preview membuat jendelanya
 * belakangan). Selama ownerId masih null, sesi itu tidak bisa membedakan
 * pengirim, dan pembedanya jatuh ke token.
 */
function _bindSessionOwner(ownerId) {
    if (_previewSession && ownerId !== null && ownerId !== undefined) {
        _previewSession.ownerId = ownerId;
    }
}

/**
 * Satu aturan pengambilalihan untuk SEMUA pintu masuk yang menyentuh state engine.
 *
 * Slot backup di modul ini cuma satu per jenis. Preview kedua yang memotret state
 * yang sudah milik preview pertama menyimpan isi preview sebagai "sesi gameplay",
 * dan sesi pemain yang asli tidak bisa dipulihkan oleh siapa pun lagi. Kerusakannya
 * permanen dan sunyi: tidak ada error, cerita pemain cuma pindah ke tempat lain.
 *
 * Dulu penjaganya cuma dipasang di openPlayerPreview, jadi preview label kedua
 * tetap lewat dan menimpa backup milik label pertama. Aturannya sekarang di sini,
 * satu tempat, dan tiap pintu masuk memanggilnya SEBELUM menyentuh apa pun:
 *
 *   - pintu masuk yang sama mengambil alih dirinya sendiri (label ke label,
 *     Live ganti chapter di webview yang sama): sesi lama DIPULIHKAN lebih dulu
 *     secara eksplisit, jadi yang di-backup sesi berikutnya tetap state gameplay
 *     yang asli, bukan isi preview sebelumnya;
 *   - pintu masuk yang berbeda ditolak dengan diagnosis, tanpa menyentuh state
 *     dan tanpa menutup preview orang lain diam-diam. Menutup preview yang sedang
 *     dipakai juga kehilangan pekerjaan, cuma pekerjaan yang berbeda.
 *
 * @returns {{ok: true}|{ok: false, code: string, message: string}}
 */
function _claimSession(kind, surfaceKey, label) {
    if (_previewSession) {
        if (_previewSession.surfaceKey !== surfaceKey) {
            const message = 'Preview lain sedang memegang state engine (' + _previewSession.kind +
                '). Tutup preview itu lebih dulu; menimpanya membuat sesi aslinya tidak dapat dipulihkan.';
            console.warn('[Preview] ' + (label || kind) + ' ditolak: ' + message);
            return { ok: false, code: 'PREVIEW_SESI_BENTROK', message: message };
        }
        // Pemilik yang sama: pulihkan dulu, baru ambil lagi.
        if (_previewSession.kind === 'label') restoreLabelPreviewState();
        else restoreChapterPreviewState();
    }
    return { ok: true };
}

/**
 * Sampaikan penolakan ke pemintanya.
 *
 * Pintu masuk yang berbentuk `ipcMain.on` tidak punya nilai balik, jadi tanpa ini
 * penolakannya cuma ada di log main yang tidak dilihat kreator: dari kursinya,
 * tombol Preview sekadar tidak melakukan apa-apa. Yang ada di sisi editor cuma
 * satu listener tipis; kalau versi editornya belum punya, kirimannya tidak
 * merusak apa pun.
 */
function _reportPreviewRefusal(event, refusal, detail) {
    const sender = event && event.sender;
    if (!sender || typeof sender.send !== 'function') return;
    try {
        sender.send('vn-engine:preview-refused', Object.assign({
            code: refusal.code, message: refusal.message
        }, detail || {}));
    } catch (e) { /* pengirimnya sudah hilang; log di _claimSession sudah cukup */ }
}

/** Overlay milik permukaan pengirim IPC, atau null bila itu gameplay. */
function overlayForSender(senderId) {
    if (senderId === null || senderId === undefined) return null;
    // Permukaan yang sedang MENJALANKAN sesi memakai overlay sesi itu, bukan
    // overlay permukaannya. Keduanya satu playthrough: flag yang ditulis lewat IPC
    // harus terbaca oleh kondisi cerita yang dijalankan engine loop, dan sebaliknya.
    if (_previewSession && _previewSession.ownerId === senderId) return _previewSession.overlay;
    return _surfaceOverlay(senderId);
}

/** Overlay milik sesi engine yang sedang dieksekusi, atau null bila gameplay. */
function overlayForSession() {
    return _previewSession ? _previewSession.overlay : null;
}

// =============================================
// UMUR PEKERJAAN ASYNC: token pemilik sesi
// =============================================
// Pekerjaan yang dijadwalkan sebuah sesi preview (QTE, jeda media, command async,
// kelanjutan yang menyeberangi IPC) selesai BELAKANGAN, dan saat itu dunia sudah
// berubah. Menentukan pemiliknya waktu ia selesai selalu salah:
//
//   - flag "sedang preview" sudah kembali menjadi gameplay, jadi callback milik
//     preview akan mengaku milik gameplay dan menyentuh sesi yang sudah dipulihkan;
//   - nomor webContents juga tidak cukup, karena dua sesi berurutan bisa memakai
//     webview yang sama persis dan nomornya tidak berubah sedikit pun.
//
// Karena itu pemiliknya ditentukan saat pekerjaan DIBUAT: ambil token, lalu
// periksa token itu sebelum hasilnya dipakai.
//
// Yang dibawa token nomor SESI, bukan nomor urut yang naik tiap perpindahan.
// Bedanya menentukan, dan salah pilih di sini merusak gameplay alih-alih
// menjaganya: sesi gameplay dipulihkan utuh sesudah preview ditutup, jadi klik
// pemain yang payload-nya lahir SEBELUM kreator membuka preview harus tetap sah
// sesudahnya. Nomor urut global menolaknya; nomor sesi mengenalinya sebagai sesi
// yang sama, dan cuma pekerjaan milik sesi preview yang sudah bubar yang gugur.
function _currentSessionId() {
    return _previewSession ? _previewSession.id : GAMEPLAY_SESSION_ID;
}

/** Token pemilik untuk pekerjaan yang dijadwalkan sekarang. */
function captureSessionToken() {
    return { sessionId: _currentSessionId(), preview: isPreviewSession() };
}

/**
 * Apakah hasil sebuah pekerjaan masih boleh dipakai.
 *
 * Token tanpa nomor sesi (bentuk lama atau hasil rakitan yang salah) dianggap
 * kedaluwarsa: menerima yang tidak dikenali sama saja tidak punya penjaga.
 */
function isSessionTokenCurrent(token) {
    if (!token || typeof token.sessionId !== 'number') return false;
    return token.sessionId === _currentSessionId();
}

/** Nomor sesi yang sedang berjalan. Dipakai diagnosis dan test. */
function currentSessionId() {
    return _currentSessionId();
}

/**
 * Boleh tidak sebuah kelanjutan yang datang lewat IPC menggerakkan sesi sekarang.
 *
 * DUA lapis, dan keduanya perlu. Token menjawab pertanyaan yang identitas
 * pengirim tidak bisa jawab: dua sesi berurutan di webview yang sama punya nomor
 * pengirim yang identik. Identitas pengirim menjawab yang token tidak bisa:
 * custom player milik kreator dan novel lama mengirim kelanjutan tanpa membawa
 * token sama sekali, dan menolak semuanya berarti novel-novel itu berhenti bisa
 * dimainkan. Yang tanpa token dinilai dari kepemilikan permukaan; batas itu
 * disebut apa adanya, bukan disembunyikan.
 *
 * @param {object|null} sender event.sender milik IPC-nya
 * @param {object|null} token token sesi yang dibawa pekerjaan, bila ada
 */
function acceptsContinuation(sender, token) {
    if (token !== undefined && token !== null) return isSessionTokenCurrent(token);

    const senderId = _webContentsIdOf(sender);
    // Pemanggil tanpa identitas (jalur internal main, test) tidak bisa dinilai;
    // sifat deny-list yang sama dengan progress-gate berlaku di sini.
    if (senderId === null) return true;
    if (_previewSession) {
        if (_previewSession.ownerId === null) return true;
        return _previewSession.ownerId === senderId;
    }
    return !_previewOwnerIds.has(senderId);
}

function _isWindowAlive(win) {
    if (!win) return false;
    try { return !win.isDestroyed(); } catch (e) { return false; }
}

function _webContentsIdOf(target) {
    if (!target) return null;
    const wc = target.webContents || target;
    return (wc && typeof wc.id === 'number') ? wc.id : null;
}

/**
 * Daftarkan sebuah window (atau webContents) sebagai permukaan preview.
 *
 * Pelepasannya disambungkan ke event `closed` window-nya sendiri, bukan
 * diserahkan ke pemanggil. Pemanggil yang harus ingat melepas adalah pemanggil
 * yang suatu hari lupa, dan identitas basi di daftar ini jauh lebih buruk
 * daripada tidak terdaftar: window gameplay berikutnya bisa mewarisi nomor
 * webContents yang sama lalu ikut ditolak menulis progresnya sendiri.
 */
function _claimPreviewOwner(target) {
    const id = _webContentsIdOf(target);
    if (id === null) return null;
    _previewOwnerIds.add(id);

    // DUA lifecycle yang berbeda, dan memakai yang salah persis cara kebocoran
    // ketiga lahir. BrowserWindow mengumumkan 'closed'. webview editor bukan
    // window: ia webContents yang tidak pernah mengirim 'closed' sama sekali dan
    // punya 'destroyed' sendiri. Keduanya dipasang di sini supaya pemanggil tidak
    // perlu tahu ia sedang menyerahkan yang mana.
    const win = (target && target.webContents) ? target : null;
    const wc = win ? win.webContents : target;
    const trackable = (win && typeof win.once === 'function') || (wc && typeof wc.once === 'function');

    if (trackable && !_ownerCleanupAttached.has(id)) {
        _ownerCleanupAttached.add(id);
        const release = () => { _previewOwnerIds.delete(id); _ownerCleanupAttached.delete(id); _disposeOverlay(id); };
        if (win && typeof win.once === 'function') win.once('closed', release);
        if (wc && typeof wc.once === 'function') wc.once('destroyed', release);
    }
    return { id, tracked: _ownerCleanupAttached.has(id) };
}

function _releasePreviewOwner(target) {
    const id = _webContentsIdOf(target);
    if (id !== null) _previewOwnerIds.delete(id);
}

/**
 * Daftarkan sebuah webview editor sebagai permukaan preview, apa pun modenya.
 *
 * Dipanggil saat webview-nya SIAP, bukan saat sebuah mode dijalankan. Live,
 * Per-scene, dan custom engine memakai webview yang sama; mengikatkan
 * perlindungan pada satu mode saja berarti Per-scene yang dibuka langsung
 * (tanpa pernah menyalakan Live) menulis ke progres pemain.
 *
 * Identitasnya datang dari webContents yang dikenal main, bukan dari flag
 * `isPreview` di dalam payload naskah: payload itu dirakit renderer, dan yang
 * paling berkepentingan mengaku bukan preview justru renderer preview.
 */
function registerPreviewSurface(webContentsId, contents) {
    if (typeof webContentsId !== 'number') return { success: false, message: 'webContentsId wajib angka.' };

    // Objek webContents-nya dibutuhkan, bukan cuma nomornya: tanpa itu tidak ada
    // yang bisa disambungkan ke 'destroyed', dan identitasnya akan tertinggal di
    // daftar selamanya. Editor mendaftarkan webview-nya DARI renderer editor, jadi
    // sender-nya bukan permukaan itu sendiri dan nomornya harus dicari dulu.
    let wc = (contents && contents.id === webContentsId) ? contents : null;
    if (!wc) {
        try {
            const electron = require('electron');
            wc = electron.webContents && electron.webContents.fromId(webContentsId);
        } catch (e) { /* di luar Electron: jatuh ke nomornya saja */ }
    }

    // Nomornya tetap diklaim walau objeknya tidak ketemu: melindungi lebih dulu,
    // baru mengeluh. Tapi hasilnya TIDAK dilaporkan sukses, karena tanpa objek
    // itu tidak ada yang bisa disambungkan ke 'destroyed' dan identitasnya akan
    // tertinggal di daftar selamanya. Identitas basi menolak permukaan gameplay
    // berikutnya yang mewarisi nomor yang sama, jadi ini kegagalan yang harus
    // kelihatan, bukan detail yang boleh ditelan pemanggil.
    const claim = _claimPreviewOwner(wc || { id: webContentsId });
    if (!claim || !claim.tracked) {
        return {
            success: false,
            protected: true,
            tracked: false,
            webContentsId,
            message: 'Permukaan preview ' + webContentsId + ' terlindungi, tetapi lifecycle-nya ' +
                'tidak dapat dipantau: webContents-nya tidak ditemukan.'
        };
    }
    return { success: true, protected: true, tracked: true, webContentsId };
}

/**
 * Awasi sebuah host renderer: tiap webview yang menempel padanya di dalam editor
 * langsung menjadi permukaan preview.
 *
 * Ini pendaftaran yang sebenarnya. Yang dilakukan editor lewat
 * `preview:register-surface` di dom-ready cuma konfirmasi, dan konfirmasi itu
 * datang TERLAMBAT: antara webview menempel dan dom-ready, guest-nya sudah boleh
 * memuat preload, menjalankan script, dan mengirim IPC. Menunggu dom-ready berarti
 * jendela itu terbuka lebar setiap kali preview dibuka.
 *
 * `did-attach-webview` menutupnya karena ia menyala di main SEBELUM guest-nya
 * berjalan sama sekali. Sekalian itu menangkap permukaan yang tidak ada yang
 * ingat mendaftarkan: preview hub di dalam editor dan preview di scriptEditor
 * memakai webview yang sama-sama menempel di sini.
 */
function watchPreviewHost(hostContents) {
    if (!hostContents || typeof hostContents.on !== 'function') return false;
    if (_watchedHosts.has(hostContents)) return false;
    _watchedHosts.add(hostContents);
    hostContents.on('did-attach-webview', (_event, guestContents) => {
        // Jendela yang sama juga memuat index.html beserta webview YouTube Music,
        // dan itu jelas bukan permukaan preview. Yang menentukan halaman yang
        // sedang dipegang host saat webview-nya menempel.
        if (!_isEditorHost(hostContents)) return;
        _claimPreviewOwner(guestContents);
    });
    return true;
}

function _isEditorHost(hostContents) {
    try {
        const url = hostContents.getURL ? String(hostContents.getURL() || '') : '';
        return /vnManager\.html/i.test(url);
    } catch (e) { return false; }
}

/** Lepaskan sebuah permukaan preview lebih awal, sebelum webContents-nya hancur. */
function releasePreviewSurface(webContentsId) {
    if (typeof webContentsId !== 'number') return { success: false, message: 'webContentsId wajib angka.' };
    _previewOwnerIds.delete(webContentsId);
    _disposeOverlay(webContentsId);
    return { success: true, webContentsId };
}

/** Apakah IPC dari webContents ini berasal dari permukaan preview. */
function isPreviewSender(senderId) {
    return _previewOwnerIds.has(senderId);
}

/**
 * Apakah sesi engine yang sedang dieksekusi milik preview.
 *
 * Cuma dua mode ini yang MENGAMBIL ALIH currentVNState dan mengembalikannya
 * nanti, jadi cuma keduanya yang membuat potret state jadi isi preview. Jendela
 * hub preview dan preview custom per-entri berdiri sendiri: gameplay di window
 * utama tetap berjalan dan tetap berhak menulis progresnya, jadi keduanya
 * sengaja TIDAK ikut di sini.
 *
 * Jawabannya diambil dari konteks sesi, bukan dari dua flag mode. Flag-nya tetap
 * ada karena jalur label dan chapter memakainya untuk memilih cabangnya sendiri,
 * tapi yang menentukan izin dan umur overlay cuma satu: ada konteks sesi preview
 * yang sedang memegang state atau tidak.
 */
function isPreviewSession() {
    return _previewSession !== null;
}

function _appRoot() {
    return path.dirname(__dirname);
}

function _chapterDirFor(storyTitle, chapter) {
    return path.join(_appRoot(), 'aset', 'game', 'visual_novels', storyTitle, chapter);
}

// --- Label Preview State ---
let isLabelPreviewMode = false;
let labelPreviewScriptBackup = null;
let labelPreviewStateBackup = null;
let labelPreviewIndexBackup = 0;
let labelPreviewHistoryBackup = [];
// Konteks identitas sesi gameplay (VN-05 D2). Dibackup bersama naskahnya dan
// dipulihkan dalam setState yang SAMA dengan naskah itu: core mengosongkan konteks
// setiap kali naskah diganti tanpa konteks, jadi memulihkannya terpisah atau lupa
// memulihkannya membuat save pemain sesudah preview kehilangan bloknya.
let labelPreviewIdentityBackup = null;
let labelPreviewLabelName = '';

// --- Chapter Preview State ---
// webview editor yang sedang dipakai playthrough tersemat. Dipegang terpisah
// karena ia BUKAN window buatan kita: tidak ada event 'closed' yang bisa
// melepasnya dari daftar pemilik preview, jadi pelepasannya manual saat restore.
let embeddedPlaythroughContents = null;
let isChapterPreviewMode = false;
let chapterPreviewScriptBackup = null;
let chapterPreviewStateBackup = null;
let chapterPreviewIndexBackup = 0;
let chapterPreviewHistoryBackup = [];
let chapterPreviewTitleBackup = '';
let chapterPreviewChapterBackup = '';
let chapterPreviewIdentityBackup = null;

function createPreviewWindow(basePath) {
    if (previewWindow && !previewWindow.isDestroyed()) {
        previewWindow.show();
        previewWindow.focus();
        return;
    }

    // Payload dari tombol Preview per-entri & Preview Label selalu berisi path aset
    // relatif-dari-root ("aset/game/visual_novels/<novel>/<chapter>/..."), bukan
    // bare filename — jadi basePath default-nya adalah root aplikasi, BUKAN folder
    // chapter (beda dari alur gameplay asli di core.js yang pakai bare filename).
    // Tanpa ini, state.basePath tetap kosong dan semua aset gagal resolve (layar hitam).
    currentPreviewBasePath = (basePath || _appRoot()).replace(/\\/g, '/');

    previewWindow = new BrowserWindow({
        width: 1280,
        height: 720,
        title: "Preview - Special Event",
        autoHideMenuBar: true,
        webPreferences: {
            nodeIntegration: true,
            contextIsolation: false,
            webSecurity: false
        }
    });

    _claimPreviewOwner(previewWindow);

    previewWindow.loadFile(path.join(path.dirname(__dirname), 'vn-player', 'player.html'));

    // Inject basePath once DOM is ready so asset paths resolve.
    // BUG (sudah ada sebelumnya): `state` bukan global — ia cuma binding lokal
    // hasil destructuring `const { state } = VNState` di dalam closure init.js.
    // `typeof state !== "undefined"` di sini SELALU false, jadi basePath tidak
    // pernah benar-benar ter-set. VNState sendiri yang global (window.VNState).
    //
    // BUG LEBIH PARAH (juga sudah ada sebelumnya): dom.charSprite1/2/Center
    // (referensi elemen sprite) hanya diisi oleh VNSprites.setupSpriteSlots(),
    // dan itu CUMA dipanggil dari handler 'vn-engine:set-chapter-context' /
    // 'preview:apply-player-config' — keduanya TIDAK PERNAH terkirim ke jendela
    // preview single-entry ini. Akibatnya dom.charSprite1 dkk. tetap null, dan
    // VNSprites.processCharSprites() (dipanggil TANPA SYARAT di awal
    // renderContent() untuk SETIAP tipe entri) melempar TypeError saat
    // mengakses .dataset pada null — meng-abort SISA renderContent(), termasuk
    // kotak dialog. Ini AKAR MASALAH kenapa preview dialogue/scene bisa tampak
    // "tidak menampilkan apa-apa" sama sekali walau background sudah benar.
    previewWindow.webContents.once('did-finish-load', () => {
        const initScript = `
            (function () {
                if (typeof VNState !== 'undefined' && ${JSON.stringify(!!currentPreviewBasePath)}) {
                    VNState.state.basePath = ${JSON.stringify(currentPreviewBasePath || '')};
                }
                if (typeof VNSprites !== 'undefined' && VNSprites.setupSpriteSlots) {
                    VNSprites.setupSpriteSlots(5);
                }
            })();
        `;
        previewWindow.webContents.executeJavaScript(initScript).catch(() => {});
    });

    previewWindow.on('closed', () => {
        previewWindow = null;
        currentPreviewBasePath = null;
    });
}

// Fungsi khusus untuk memproses update di mode preview label.
//
// Logikanya (label/jump/phase + pewarisan background/bgm/speaker) DIPINDAH ke
// `preview-payload.js` sebagai fungsi murni, karena preview player tersemat di
// editor kini memakai aturan yang sama (§9.2). Fungsi ini tinggal menerjemahkan
// hasilnya ke state engine + IPC — itulah bagian yang memang milik preview popup.
function processPreviewLabelUpdate() {
    if (!previewWindow || previewWindow.isDestroyed()) return;
    if (!isLabelPreviewMode) return;

    engineCore.invalidateChoiceIntent();

    const state = engineCore.getState();
    const hasil = buildPreviewPayload(state.currentVNScript, state.currentVNIndex, state.currentVNState);

    // Keadaan bawaan (background/bgm/speaker) dikembalikan ke state engine supaya
    // langkah berikutnya melanjutkan dari titik yang sama — persis seperti saat
    // logika ini masih inline di sini.
    state.currentVNState.backgroundStack = hasil.carry.backgroundStack;
    state.currentVNState.lastBgmState = hasil.carry.lastBgmState;
    state.currentVNState.lastSpeaker = hasil.carry.lastSpeaker;

    if (hasil.done) {
        const info = { labelName: labelPreviewLabelName };
        if (hasil.reason === 'jump') { info.finishedBy = 'jump'; info.jumpTarget = hasil.detail.jumpTarget; }
        else if (hasil.reason === 'jump-external') { info.finishedBy = 'jump-external'; info.jumpTarget = hasil.detail.jumpTarget; }
        else if (hasil.reason === 'phase') { info.finishedBy = 'phase'; info.phaseName = hasil.detail.phaseName; }
        else if (hasil.reason === 'loop-guard') { info.finishedBy = 'loop-guard'; }
        console.log('[Preview] Potongan selesai:', hasil.reason);
        previewWindow.webContents.send('vn-engine:preview-label-finished', info);
        return;
    }

    // Entri struktural mungkin dilewati di dalam builder → sinkronkan indeks.
    if (hasil.index !== state.currentVNIndex) {
        engineCore.setState({ currentVNIndex: hasil.index });
    }

    const payload = hasil.payload;
    if (payload.type === 'choice') {
        const preparedChoice = engineCore.prepareChoiceIntentPayload(payload);
        if (!preparedChoice.ok) {
            // Samakan perilaku dengan runtime: choice tanpa opsi yang lolos tidak
            // boleh membuat preview macet pada panel kosong.
            engineCore.incrementIndex();
            processPreviewLabelUpdate();
            return;
        }
    }
    payload.isPreview = true;
    payload.isLabelPreview = true;
    payload.labelPreviewInfo = {
        labelName: labelPreviewLabelName,
        currentIndex: hasil.index,
        totalEntries: state.currentVNScript.length
    };

    // Identitas sesi ikut dititipkan, sama seperti payload gameplay: popup label
    // mengembalikannya bersama permintaan entri berikutnya, jadi potongan label
    // yang sudah ditutup tidak bisa menggerakkan potongan label penggantinya.
    payload.sessionToken = captureSessionToken();

    console.log(`[Preview] Mengirim entri [${hasil.index}/${state.currentVNScript.length}]:`, payload.type);
    previewWindow.webContents.send('vn-engine:update-display', payload);

    if (hasil.historyEntry) state.vnDialogueHistory.push(hasil.historyEntry);
}

function restoreLabelPreviewState() {
    if (!isLabelPreviewMode) return;
    console.log('[Preview] Restoring engine state setelah preview label.');

    if (labelPreviewScriptBackup) {
        engineCore.setState({ currentVNScript: labelPreviewScriptBackup, currentVNIdentity: labelPreviewIdentityBackup });
    }
    if (labelPreviewStateBackup) {
        engineCore.setState({ currentVNState: labelPreviewStateBackup });
    }
    engineCore.setState({
        currentVNIndex: labelPreviewIndexBackup,
        vnDialogueHistory: labelPreviewHistoryBackup
    });

    isLabelPreviewMode = false;
    // Sesinya berakhir di sini, jadi overlay dan tokennya ikut berakhir. Preview
    // label berikutnya mulai dari progres pemain lagi, dan pekerjaan yang masih
    // menggantung dari potongan ini tidak lagi dikenali sebagai sesi sekarang.
    _endSession();
    labelPreviewScriptBackup = null;
    labelPreviewStateBackup = null;
    labelPreviewIndexBackup = 0;
    labelPreviewHistoryBackup = [];
    labelPreviewIdentityBackup = null;
    labelPreviewLabelName = '';
}

// VNPlayer.returnToHub/playChapter/exitToManager/loadGame mengirim IPC yang
// ditangani dengan getMainWindow() TANPA peduli siapa pengirimnya (dipakai apa
// adanya untuk gameplay asli, di mana "pemain" memang selalu mainWindow) — kalau
// dibiarkan apa adanya di popup preview ini, klik tombol "kembali ke hub" bawaan
// Custom Player bisa membajak window utama EDITOR yang sedang terbuka dan
// menggantinya dengan hub/gameplay novel yang di-preview. Timpa method-method
// navigasi itu di sisi popup supaya cuma menutup popup, bukan mempengaruhi
// window lain. save/load juga dimatikan agar tidak menulis ke slot save asli.
const CUSTOM_PREVIEW_SAFETY_SCRIPT = `
(function () {
    if (!window.VNPlayer) return;
    function closePreview() { try { window.close(); } catch (e) {} }
    function blockSaveLoad() { try { if (typeof toast === 'function') toast('Simpan/Muat dinonaktifkan pada preview entri.'); } catch (e) {} }
    VNPlayer.returnToHub = closePreview;
    VNPlayer.exitToManager = closePreview;
    VNPlayer.playChapter = closePreview;
    VNPlayer.replayChapter = closePreview;
    VNPlayer.saveGame = blockSaveLoad;
    VNPlayer.loadGame = blockSaveLoad;
})();
`;

// Bangun array `script` sintetis yang dikirim ke Custom Player.
//
// PENTING: field `_contextBackground`/`_contextVideo`/`_contextBgm*`/`_contextSpeaker`
// (dibaca entryEditorCard.js dari simulasi fase) adalah konvensi yang HANYA
// dimengerti vn-player/js/init.js (engine global). Custom Player adalah kode
// bebas milik kreator — ia cuma tahu field standar skrip (background/bgm/
// speaker/dst di level entri), sama sekali tidak tahu soal `_context*`. Kalau
// dikirim apa adanya, custom player akan mengabaikannya begitu saja (persis
// gejala yang dilaporkan: preview di DDLC "tidak bekerja" untuk BG/BGM/speaker
// yang seharusnya diwariskan).
//
// Perbaikannya BUKAN membuat Custom Player mengerti konvensi privat kita,
// melainkan menerjemahkan konteks itu ke bentuk yang SUDAH standar & wajib
// dipahami custom player mana pun agar bisa jalan normal saat gameplay asli:
//   - background/video/bgm konteks → entri `phase` sintetis di depan (tipe
//     'phase' diproses "lewat" tanpa jeda oleh loop mana pun yang benar,
//     persis seperti core.js memprosesnya).
//   - speaker konteks → ditulis langsung ke field `speaker` milik entri utama
//     (bukan lewat inheritance apa pun — custom player tak wajib melacak
//     lastSpeaker sendiri).
// Sprite-priming (`_spritePrimer`) SENGAJA tidak diterjemahkan ke sini: itu
// bergantung pada mekanisme animasi internal vn-player/js/sprite-manager.js
// (dataset.currentSrc sebagai posisi "sebelum") yang tidak punya padanan
// generik di kode custom — itu murni tanggung jawab custom player itu sendiri
// bila mau meniru transisi halus.
function _buildCustomPreviewScript(payload) {
    const contextPhase = { type: 'phase' };
    let hasContext = false;
    if (payload._contextBackground) { contextPhase.background = payload._contextBackground; contextPhase.backgroundMode = payload._contextBackgroundMode || 'cover'; hasContext = true; }
    else if (payload._contextVideo) { contextPhase.video = payload._contextVideo; hasContext = true; }
    if (payload._contextBgm) {
        contextPhase.bgm = payload._contextBgm;
        contextPhase.bgmVolume = payload._contextBgmVolume;
        contextPhase.bgmPan = payload._contextBgmPan;
        contextPhase.bgmDelay = payload._contextBgmDelay;
        contextPhase.bgmLoop = payload._contextBgmLoop;
        contextPhase.bgmFade = payload._contextBgmFade;
        hasContext = true;
    }

    const mainEntry = { ...payload, isPreview: true };
    if (!mainEntry.speaker && mainEntry._contextSpeaker) mainEntry.speaker = mainEntry._contextSpeaker;
    // Bersihkan metadata privat — custom player tak perlu (dan tak mengerti) ini.
    delete mainEntry._contextBackground; delete mainEntry._contextBackgroundMode; delete mainEntry._contextVideo;
    delete mainEntry._contextBgm; delete mainEntry._contextBgmVolume; delete mainEntry._contextBgmPan;
    delete mainEntry._contextBgmDelay; delete mainEntry._contextBgmLoop; delete mainEntry._contextBgmFade;
    delete mainEntry._contextSpeaker; delete mainEntry._spritePrimer;

    return hasContext ? [contextPhase, mainEntry] : [mainEntry];
}

// Preview satu entri lewat Custom Player (player.html) ASLI milik chapter —
// dipakai saat chapter yang diedit sudah opt-in ke Custom Player. Meniru bridge
// yang sama dipakai proceedToPlayChapter()/openPlayerPreview() di core.js, tapi
// script yang dikirim cuma array satu entri (sintetis), bukan seluruh chapter.
function openSingleEntryCustomPreview(novelTitle, chapterName, customPlayerPath, payload) {
    const rootBasePath = _appRoot().replace(/\\/g, '/');

    const sendEntry = (win) => {
        win.loadFile(customPlayerPath);
        win.webContents.once('did-finish-load', () => {
            try {
                const bridgePath = path.join(_appRoot(), 'vn-player', 'js', 'vn-player-api.js');
                const bridgeCode = fs.readFileSync(bridgePath, 'utf-8');
                win.webContents.executeJavaScript(bridgeCode)
                    .then(() => win.webContents.executeJavaScript(CUSTOM_PREVIEW_SAFETY_SCRIPT))
                    .then(() => {
                        win.webContents.send('vn-engine:set-player-context', {
                            storyTitle: novelTitle,
                            chapter: chapterName,
                            // Payload preview pakai path relatif-dari-root (lihat createPreviewWindow),
                            // jadi basePath/novelPath di sini disamakan ke root agar VNPlayer.resolveAsset
                            // (yang prepend basePath) menghasilkan file:// URL yang benar.
                            basePath: rootBasePath,
                            novelPath: rootBasePath,
                            script: _buildCustomPreviewScript(payload)
                        });
                    }).catch(err => console.error('[Preview] Gagal inject VNPlayer bridge (custom preview):', err));
            } catch (err) {
                console.error('[Preview] Gagal memuat Custom Player untuk preview entri:', err);
            }
        });
    };

    if (customEntryPreviewWindow && !customEntryPreviewWindow.isDestroyed()) {
        if (customEntryPreviewSourcePath === customPlayerPath) {
            customEntryPreviewWindow.show();
            customEntryPreviewWindow.focus();
            sendEntry(customEntryPreviewWindow);
            return;
        }
        customEntryPreviewWindow.close();
    }

    customEntryPreviewSourcePath = customPlayerPath;
    customEntryPreviewWindow = new BrowserWindow({
        width: 1280,
        height: 720,
        title: `Preview (Custom Player) — ${novelTitle} / ${chapterName}`,
        autoHideMenuBar: true,
        webPreferences: {
            nodeIntegration: true,
            contextIsolation: false,
            webSecurity: false
        }
    });
    // Jalur inilah yang dulu luput sepenuhnya: ia tidak memasang flag mode apa
    // pun, jadi predikat lama yang cuma membaca flag menganggapnya bukan preview,
    // dan IPC dari window ini berhasil mengubah hub-flags.json pemain.
    _claimPreviewOwner(customEntryPreviewWindow);
    customEntryPreviewWindow.on('closed', () => {
        customEntryPreviewWindow = null;
        customEntryPreviewSourcePath = null;
    });
    sendEntry(customEntryPreviewWindow);
}

// Kirim entri ke jendela preview. Kalau payload bawa `_spritePrimer` (dikirim
// entryEditorCard.js saat entri ini punya slot sprite dengan "Transisi Halus"
// aktif), tampilkan dulu frame diam berisi state sprite SEBELUM entri ini,
// baru susul entri aslinya sesaat kemudian — supaya animasi geser sprite di
// popup preview benar2 teranimasi dari posisi asal, bukan langsung "lompat"
// (jendela preview baru tidak punya histori render utk dianimasikan dari).
function _sendPreviewEntry(win, payload) {
    if (payload && payload._spritePrimer) {
        const { _spritePrimer, ...rest } = payload;
        win.webContents.send('vn-engine:update-display', { ..._spritePrimer, isPreview: true });
        setTimeout(() => {
            if (!win.isDestroyed()) win.webContents.send('vn-engine:update-display', { ...rest, isPreview: true });
        }, 120);
    } else {
        win.webContents.send('vn-engine:update-display', { ...payload, isPreview: true });
    }
}

function registerHandlers(options) {
    const canReadChapter = options && typeof options.canReadChapter === 'function'
        ? options.canReadChapter : () => ({ ok: true });

    function ensureReadableChapter(storyTitle, chapter) {
        const result = canReadChapter(storyTitle, chapter);
        if (result && result.ok === true) return null;
        return {
            success: false,
            message: (result && result.message) ||
                'Chapter belum dapat dipratinjau karena keadaan transaksinya tidak diketahui.',
            issues: (result && result.issues) || []
        };
    }
    // =============================================
    // §9.2 — entri NYATA dari script.json untuk preview player tersemat
    // =============================================
    // Editor TIDAK membangun payload sendiri. Kalau ia melakukannya, aturan main
    // (pewarisan background/bgm/speaker, label/jump) punya implementasi KETIGA dan
    // akan menyimpang diam-diam. Handler ini memakai `preview-payload.js` yang sama
    // dengan popup "Preview Label".
    //
    // Path aset SENGAJA dibuat relatif-ROOT APLIKASI, bukan relatif folder chapter:
    // itulah bentuk yang dipakai jalur preview (lihat catatan di createPreviewWindow)
    // dan yang dimengerti `state.basePath` yang disuntik editor ke webview.
    ipcMain.handle('preview:script-steps', async (event, { storyTitle, chapter, limit } = {}) => {
        try {
            if (!storyTitle) return { success: false, message: 'storyTitle kosong.' };
            const novelDir = path.join(_appRoot(), 'aset', 'game', 'visual_novels', storyTitle);
            if (!fs.existsSync(novelDir)) return { success: false, message: 'Novel tidak ditemukan.' };

            // Target Global tidak terikat satu chapter → pakai chapter PERTAMA yang
            // punya script, dan katakan chapter mana (preview harus jujur soal
            // dari mana contohnya diambil).
            let chapterDipakai = chapter || '';
            if (!chapterDipakai) {
                const kandidat = fs.readdirSync(novelDir, { withFileTypes: true })
                    .filter((d) => d.isDirectory())
                    .map((d) => d.name)
                    .filter((n) => fs.existsSync(path.join(novelDir, n, 'script.json')));
                chapterDipakai = kandidat[0] || '';
            }
            if (!chapterDipakai) return { success: false, message: 'Novel belum punya chapter ber-script.' };
            const blocked = ensureReadableChapter(storyTitle, chapterDipakai);
            if (blocked) return blocked;

            const chapterDir = path.join(novelDir, chapterDipakai);
            const scriptPath = path.join(chapterDir, 'script.json');
            if (!fs.existsSync(scriptPath)) return { success: false, message: 'script.json tidak ada.' };

            // Preview tema juga memuat chapter dari disk, jadi memakai kontrak yang
            // sama: overlay terjemahan ikut terkomposisi untuk bahasa aktif. Sumber
            // tetap pemilik urutan dan alur; ini contoh langkah, bukan playthrough.
            const read = readChapterScript({ chapterDir, language: engineCore.getLanguage(), fsImpl: fs });
            if (!read.ok) return { success: false, message: 'script.json tidak bisa dibaca: ' + read.error };
            summarizeReaderDiagnostics(read).forEach(d => console[d.level](`[Preview] ${d.message}`));
            const script = read.script;

            // berhentiDiPhase:false — di sini kita memutar SATU CHAPTER penuh, dan
            // `phase` cuma penanda bagian. (Script starter bawaan diawali phase.)
            const langkah = kumpulkanLangkah(script, limit || 200, { berhentiDiPhase: false });

            const prefix = ['aset', 'game', 'visual_novels', storyTitle, chapterDipakai].join('/') + '/';
            const steps = langkah.map((l) => {
                const p = Object.assign({}, l.payload, { isPreview: true, hideDebugHud: true });
                // Aset bare-filename (bentuk gameplay asli) dijadikan relatif-root.
                ['background', 'video', 'bgm'].forEach((k) => {
                    if (p[k] && typeof p[k] === 'string' && !/^([a-z]+:|\/|aset\/)/i.test(p[k])) {
                        p[k] = prefix + p[k];
                    }
                });
                return { index: l.index, payload: p };
            });

            return {
                success: true,
                chapter: chapterDipakai,
                usedFallbackChapter: !chapter,
                total: steps.length,
                steps
            };
        } catch (e) {
            return { success: false, message: e.message };
        }
    });

    // Playthrough tersemat (editor VN Player, mode Live): mulai / hentikan.
    // `webContentsId` = id webview preview di editor (webview.getWebContentsId()).
    //
    // `themeScopeChapter` = TARGET yang sedang disunting kreator di panel, bukan
    // chapter yang diputar. Lihat setPreviewThemeScope() untuk alasannya.
    ipcMain.handle('preview:play-chapter', (event, { storyTitle, chapter, webContentsId, themeScopeChapter } = {}) => {
        try {
            const blocked = ensureReadableChapter(storyTitle, chapter);
            if (blocked) return blocked;
            const { webContents } = require('electron');
            const wc = (webContentsId != null) ? webContents.fromId(webContentsId) : event.sender;
            if (wc && themeScopeChapter !== undefined) {
                setPreviewThemeScope(wc.id, { storyTitle, chapter: themeScopeChapter || '' });
            }
            return startEmbeddedPlaythrough(wc, storyTitle, chapter);
        } catch (e) { return { success: false, message: e.message }; }
    });
    ipcMain.handle('preview:stop-chapter', () => {
        try { return stopEmbeddedPlaythrough(); } catch (e) { return { success: false, message: e.message }; }
    });

    // Webview preview editor mendaftarkan dirinya begitu SIAP, sebelum modenya
    // ditentukan. Sengaja terpisah dari preview:play-chapter: Per-scene dan custom
    // engine tidak pernah memanggil play-chapter, dan memaksa kreator menyalakan
    // Live dulu supaya tulisannya tertahan jelas bukan perlindungan.
    ipcMain.handle('preview:register-surface', (event, { webContentsId } = {}) => {
        try {
            const sender = event && event.sender;
            return registerPreviewSurface(
                (typeof webContentsId === 'number') ? webContentsId : (sender && sender.id), sender);
        } catch (e) { return { success: false, message: e.message }; }
    });

    ipcMain.handle('preview:release-surface', (event, { webContentsId } = {}) => {
        try {
            return releasePreviewSurface(
                (typeof webContentsId === 'number') ? webContentsId : (event.sender && event.sender.id));
        } catch (e) { return { success: false, message: e.message }; }
    });

    // Preview Special Event
    ipcMain.on('vn-engine:preview-special-event', (event, payload) => {
        console.log('[Preview] Membuka Preview Special Event:', payload);

        // Chapter ini punya player.html sendiri (Custom Player)? Kalau ya, preview
        // WAJIB lewat file itu — vn-player/player.html generik tidak merepresentasikan
        // tampilan/mekanisme yang sebenarnya dipakai chapter ini.
        if (payload.novel && payload.chapter) {
            const chapterDir = _chapterDirFor(payload.novel, payload.chapter);
            const globalPlayerPath = path.join(_appRoot(), 'vn-player', 'player.html');
            // D2: level novel ikut dipertimbangkan (chapter → novel → global).
            const novelDir = path.join(_appRoot(), 'aset', 'game', 'visual_novels', payload.novel);
            const source = resolvePlayerSource(chapterDir, globalPlayerPath, novelDir);
            if (source.useBridge) {
                openSingleEntryCustomPreview(payload.novel, payload.chapter, source.filePath, payload);
                return;
            }
        }

        if (!previewWindow || previewWindow.isDestroyed()) {
            createPreviewWindow(payload.basePath);
            previewWindow.webContents.once('did-finish-load', () => {
                setTimeout(() => {
                    // Terapkan profil efektif dulu (tema/dialog/sprite/customCSS/theme.css),
                    // baru render entri — supaya preview = tampilan runtime, bukan gaya default.
                    _applyEffectiveProfileToPreview(previewWindow, payload.novel, payload.chapter);
                    _sendPreviewEntry(previewWindow, payload);
                }, 500);
            });
        } else {
            previewWindow.show();
            _applyEffectiveProfileToPreview(previewWindow, payload.novel, payload.chapter);
            _sendPreviewEntry(previewWindow, payload);
        }
    });

    // Tutup preview window
    ipcMain.on('vn-engine:close-preview-window', () => {
        console.log('[Preview] Menerima perintah tutup preview window.');
        if (isLabelPreviewMode) {
            restoreLabelPreviewState();
        }
        if (previewWindow && !previewWindow.isDestroyed()) {
            previewWindow.close();
        }
    });

    // Preview Label
    ipcMain.on('vn-engine:preview-label', (event, payload) => {
        // Aturan pengambilalihan dijalankan SEBELUM satu baris pun state disentuh.
        // Label kedua yang langsung memotret ulang menyimpan isi label pertama
        // sebagai "sesi gameplay", dan sesudah preview ditutup pemain mendarat di
        // potongan naskah milik editor, bukan di ceritanya sendiri.
        const claim = _claimSession('label', LABEL_SURFACE, 'Preview Label');
        if (!claim.ok) {
            _reportPreviewRefusal(event, claim, { labelName: payload && payload.labelName });
            return;
        }

        console.log('[Preview] Membuka Preview Label:', payload.labelName);
        labelPreviewLabelName = payload.labelName;

        const tempScript = [];
        const labelHeader = {
            type: 'label',
            name: payload.labelName,
            ...payload.context
        };
        tempScript.push(labelHeader);
        if (payload.entries && payload.entries.length > 0) {
            tempScript.push(...payload.entries);
        }

        console.log('[Preview] Skrip sementara dibuat dengan', tempScript.length, 'baris');

        // Backup state engine saat ini
        const currentState = engineCore.getState();
        labelPreviewScriptBackup = currentState.currentVNScript;
        labelPreviewStateBackup = JSON.parse(JSON.stringify(currentState.currentVNState));
        labelPreviewIndexBackup = currentState.currentVNIndex;
        labelPreviewHistoryBackup = JSON.parse(JSON.stringify(currentState.vnDialogueHistory));
        labelPreviewIdentityBackup = currentState.currentVNIdentity;

        isLabelPreviewMode = true;
        _beginSession('label', LABEL_SURFACE, _webContentsIdOf(previewWindow));

        engineCore.setState({
            currentVNScript: tempScript,
            currentVNIndex: 0,
            currentVNState: {
                backgroundStack: [{ type: null, src: null }],
                bgmState: { src: null, volume: undefined, pan: undefined, delay: undefined },
                lastSpeaker: null,
                variables: {},
                isLabelPreviewMode: true
            },
            vnDialogueHistory: []
        });

        if (!previewWindow || previewWindow.isDestroyed()) {
            createPreviewWindow(payload.basePath);
        } else {
            previewWindow.show();
            previewWindow.focus();
            processPreviewLabelUpdate();
        }
        // Jendelanya baru ada sesudah blok di atas. Tanpa baris ini sesi label
        // tidak punya nomor pengirim, dan IPC dari popup-nya sendiri akan dinilai
        // lewat overlay permukaan, bukan overlay sesi yang sedang ia mainkan.
        _bindSessionOwner(_webContentsIdOf(previewWindow));
    });

    // Request entri berikutnya dari preview label
    ipcMain.on('vn-engine:preview-label-next', (event, envelope) => {
        if (!_allowLabelContinuation(envelope)) return;
        if (!isLabelPreviewMode) return;
        const state = engineCore.getState();

        if (state.currentVNState.pendingJump) {
            const target = state.currentVNState.pendingJump;
            delete state.currentVNState.pendingJump;
            engineCore.commitChoiceTarget(target);
        } else {
            engineCore.incrementIndex();
        }
        processPreviewLabelUpdate();
    });

    // Preview label choice
    ipcMain.on('vn-engine:preview-label-choice-made', (event, intent, envelope) => {
        if (!_allowLabelContinuation(envelope)) return;
        if (!isLabelPreviewMode) return;
        const state = engineCore.getState();
        const resolved = engineCore.resolveChoiceIntent(intent);
        if (!resolved.ok) {
            console.warn(`[Preview] Intent choice ditolak: ${resolved.reason}`);
            return;
        }
        const choice = resolved.choice;
        const originalChoiceLine = resolved.entry;
        const choiceText = engineCore.interpolateVars(choice.text, state.currentVNState.variables || {});

        if (choice.setVariable) {
            if (!state.currentVNState.variables) state.currentVNState.variables = {};
            engineCore.applySetVar(state.currentVNState.variables, choice.setVariable.name, choice.setVariable.op, choice.setVariable.value, choice.setVariable.index);
        }

        if (originalChoiceLine.autoDialogue && choiceText) {
            const autoDialoguePayload = {
                type: 'dialogue',
                text: choiceText,
                bgm: state.currentVNState.lastBgmState?.src,
                bgmVolume: state.currentVNState.lastBgmState?.volume,
                background: state.currentVNState.backgroundStack[state.currentVNState.backgroundStack.length - 1]?.src,
                backgroundMode: state.currentVNState.backgroundStack[state.currentVNState.backgroundStack.length - 1]?.mode,
                sprite: originalChoiceLine.sprite,
                sprite2: originalChoiceLine.sprite2,
                spriteCenter: originalChoiceLine.spriteCenter,
                charSprites: originalChoiceLine.charSprites,
                isPreview: true,
                isLabelPreview: true
            };

            if (originalChoiceLine.autoDialogue === 'character' && state.currentVNState.lastSpeaker) {
                autoDialoguePayload.speaker = state.currentVNState.lastSpeaker;
            }

            if (autoDialoguePayload.speaker) {
                state.vnDialogueHistory.push({ speaker: autoDialoguePayload.speaker, text: autoDialoguePayload.text });
            }

            previewWindow.webContents.send('vn-engine:update-display', autoDialoguePayload);
            state.currentVNState.pendingJump = choice.jump;
            return;
        }

        engineCore.commitChoiceTarget(choice.jump);
        processPreviewLabelUpdate();
    });

    // Reset preview label
    ipcMain.on('vn-engine:preview-label-reset', () => {
        if (!isLabelPreviewMode) return;
        engineCore.setState({
            currentVNIndex: 0,
            currentVNState: {
                backgroundStack: [{ type: null, src: null }],
                bgmState: { src: null, volume: undefined, pan: undefined, delay: undefined },
                lastSpeaker: null,
                variables: {},
                isLabelPreviewMode: true
            },
            vnDialogueHistory: []
        });
        processPreviewLabelUpdate();
    });

    // Tutup preview label dan restore state
    ipcMain.on('vn-engine:preview-label-close', () => {
        console.log('[Preview] Menutup dan restore state.');
        restoreLabelPreviewState();
    });
}

/**
 * Kelanjutan yang datang dari popup preview label.
 *
 * Potongan label berikutnya memakai popup yang SAMA, jadi nomor pengirimnya tidak
 * berubah sedikit pun antara dua potongan. Yang membedakan cuma token yang dibawa
 * payload-nya. Kiriman tanpa token dibiarkan lewat: popup lama dan player custom
 * tidak tahu-menahu soal token, dan `isLabelPreviewMode` di baris berikutnya
 * masih menjadi penjaga bahwa ada preview label yang memang sedang berjalan.
 */
function _allowLabelContinuation(envelope) {
    const token = (envelope && typeof envelope === 'object') ? envelope.sessionToken : undefined;
    if (token === undefined || token === null) return true;
    if (isSessionTokenCurrent(token)) return true;
    console.warn('[Preview] Kelanjutan preview label diabaikan: potongan itu milik sesi yang sudah ditutup.');
    return false;
}

function isInPreviewMode() {
    return isLabelPreviewMode;
}

function getProcessPreviewLabelUpdate() {
    return processPreviewLabelUpdate;
}

function getPreviewWindow() {
    return previewWindow;
}

// =============================================
// Hub & Player Preview Windows
// =============================================
let hubPreviewWindow = null;
let hubPreviewSourcePath = null;
let playerPreviewWindow = null;

/**
 * @param {object} [options]
 * @param {object} [options.writeScope] pintu tulis novel dari perakitan ipc-handlers
 *   (VN-07 C3D), satu-satunya jalan materialisasi hub novel lama. Tanpa itu, atau
 *   selagi novelnya ditahan lock, tidak ada yang ditulis dan preview memakai renderer
 *   global yang baca-saja.
 */
function openHubPreview(novelTitle, hubConfig, visualNovelsDirectory, draftMetaData = {}, options = {}) {
    const novelPath = path.join(visualNovelsDirectory, novelTitle);
    const globalHubPath = path.join(path.dirname(__dirname), 'aset', 'game', 'hub-templates', '_global', 'novel-hub.html');
    // Konsisten dengan runtime: materialisasi hub lokal bila novel generated lama
    // belum punya file, agar preview pun mem-boot file milik novel itu sendiri.
    try {
        const local = require('./hub-scaffolder').ensureLocalHub(novelPath, hubConfig,
            { title: novelTitle, scope: (options || {}).writeScope });
        if (local && local.refusal) console.warn('[Preview] ' + local.refusal.message);
    } catch (err) {
        console.error('[Preview] ensureLocalHub gagal (lanjut pakai fallback):', err);
    }
    const source = resolveHubSource(novelPath, globalHubPath, hubConfig);

    if (hubPreviewWindow && !hubPreviewWindow.isDestroyed() && hubPreviewSourcePath === source.filePath) {
        // Push new config to existing window
        hubPreviewWindow.webContents.send('preview:apply-hub-config', hubConfig);
        hubPreviewWindow.webContents.send('preview:apply-hub-meta', draftMetaData);
        hubPreviewWindow.show();
        hubPreviewWindow.focus();
        return hubPreviewWindow;
    }
    if (hubPreviewWindow && !hubPreviewWindow.isDestroyed()) {
        hubPreviewWindow.close();
    }

    hubPreviewWindow = new BrowserWindow({
        width: 1280,
        height: 720,
        title: 'Hub Preview — ' + novelTitle,
        autoHideMenuBar: true,
        webPreferences: {
            nodeIntegration: true,
            contextIsolation: false,
            webSecurity: false
        }
    });

    // Pilih file hub sesuai hubType — sama seperti runtime di ipc-handlers.js
    hubPreviewSourcePath = source.filePath;
    _claimPreviewOwner(hubPreviewWindow);
    const openedHubPreviewWindow = hubPreviewWindow;
    hubPreviewWindow.loadFile(source.filePath);

    openedHubPreviewWindow.webContents.once('did-finish-load', () => {
        // Inject basePath and fire the existing context handler
        const novelPathNorm = novelPath.replace(/\\/g, '/') + '/';

        // Baca novel-meta.json agar preview mendapat metadata lengkap (sama seperti runtime)
        let metaData = {};
        try {
            const metaPath = path.join(novelPath, 'novel-meta.json');
            if (fs.existsSync(metaPath)) {
                metaData = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
                if (!metaData.cover) {
                    metaData.cover = fs.readdirSync(novelPath).find(file =>
                        /^cover\.(jpg|jpeg|png|webp|gif)$/i.test(file)
                    ) || '';
                }
                // UX-A07b: ekstensi nyata dari disk (mp4/webm), bukan tebakan video.mp4.
                if (!metaData.promotionalVideo) {
                    metaData.promotionalVideo = fs.readdirSync(novelPath).find(file =>
                        /^video\.(mp4|webm)$/i.test(file)
                    ) || '';
                }
            }
        } catch (err) {
            console.error('[Preview] Gagal membaca novel-meta.json untuk hub preview:', err);
        }
        metaData = { ...metaData, ...(draftMetaData || {}) };

        const contextPayload = {
            storyTitle: novelTitle,
            novelPath: novelPathNorm,
            metaData: metaData,
            hubConfig: hubConfig
        };
        const injectScript = `
            window.__previewMode = true;
            window.__previewNovelTitle = ${JSON.stringify(novelTitle)};
            window.__previewBasePath = ${JSON.stringify(novelPathNorm)};
            require('electron').ipcRenderer.emit('vn-engine:set-hub-context', null, ${JSON.stringify(contextPayload)});
        `;
        const sendContext = () => openedHubPreviewWindow.webContents.executeJavaScript(injectScript).catch(() => {});
        if (source.useBridge) {
            const jsDir = path.join(path.dirname(__dirname), 'vn-player', 'js');
            const bridgeCode = fs.readFileSync(path.join(jsDir, 'vn-hub-api.js'), 'utf-8');
            const runtimeCode = fs.readFileSync(path.join(jsDir, 'vn-hub-runtime.js'), 'utf-8');
            openedHubPreviewWindow.webContents.executeJavaScript(bridgeCode + '\n;\n' + runtimeCode).then(sendContext).catch(() => {});
        } else {
            sendContext();
        }
    });

    openedHubPreviewWindow.on('closed', () => {
        if (hubPreviewWindow === openedHubPreviewWindow) {
            hubPreviewWindow = null;
            hubPreviewSourcePath = null;
        }
    });
    return hubPreviewWindow;
}

function openPlayerPreview(novelTitle, playerProfile, visualNovelsDirectory, chapterName) {
    // Merge effective config (global + chapter override) agar preview = runtime
    const { buildEffectivePlayerConfig } = require('./hub-config-manager');
    let effectiveProfile = playerProfile;
    if (chapterName) {
        try {
            const hubConfigPath = path.join(visualNovelsDirectory, novelTitle, 'hub-config.json');
            if (fs.existsSync(hubConfigPath)) {
                const hubConfig = JSON.parse(fs.readFileSync(hubConfigPath, 'utf-8'));
                effectiveProfile = buildEffectivePlayerConfig(hubConfig, chapterName);
            }
        } catch (err) {
            console.error('[Preview] Gagal merge effective player config:', err);
        }
    }

    if (playerPreviewWindow && !playerPreviewWindow.isDestroyed()) {
        playerPreviewWindow.webContents.send('preview:apply-player-config', effectiveProfile);
        playerPreviewWindow.show();
        playerPreviewWindow.focus();
        return playerPreviewWindow;
    }

    const novelPath = path.join(visualNovelsDirectory, novelTitle);

    // --- Persiapkan chapter preview jika chapterName diberikan ---
    let chapterScript = null;
    let chapterPath = null;
    let chapterIdentity = null;
    if (chapterName) {
        chapterPath = path.join(novelPath, chapterName);
        // Preview dari disk memakai kontrak gameplay: overlay terjemahan ikut
        // terkomposisi untuk bahasa aktif. Sumber tetap pemilik urutan dan alur.
        // Konteks identitasnya ikut dibaca dari potret yang sama, supaya catatan
        // sudah-dibaca di overlay preview memakai aturan yang sama dengan pemain.
        const language = engineCore.getLanguage();
        const session = engineCore.readChapterSession(novelTitle, chapterName, chapterPath, language,
            dir => readChapterScript({ chapterDir: dir, language, fsImpl: fs }));
        const read = session.read;
        if (read.ok) {
            chapterScript = read.script;
            chapterIdentity = session.identity;
            summarizeReaderDiagnostics(read).forEach(d => console[d.level](`[Preview] ${d.message}`));
            console.log(`[Preview] Chapter script dimuat: ${chapterName} (${chapterScript.length} entri)`);
        } else {
            console.error(`[Preview] Gagal memuat naskah untuk chapter "${chapterName}":`, read.error);
            chapterScript = null;
        }
    }

    // Preview kedua TIDAK boleh menimpa backup milik preview yang sedang berjalan.
    // Aturannya sekarang dipusatkan di _claimSession() supaya pintu masuk label
    // memakai penjaga yang sama; dulu penjaga ini cuma ada di sini, dan preview
    // label kedua tetap menimpa backup sesi asal lewat pintu sebelah.
    if (chapterScript) {
        const claim = _claimSession('chapter', PLAYER_PREVIEW_SURFACE, 'Player preview');
        if (!claim.ok) return { success: false, code: claim.code, message: claim.message };
    }

    // Backup engine state dan load chapter script (jika ada)
    if (chapterScript) {
        const currentState = engineCore.getState();
        chapterPreviewScriptBackup = currentState.currentVNScript;
        chapterPreviewStateBackup = JSON.parse(JSON.stringify(currentState.currentVNState));
        chapterPreviewIndexBackup = currentState.currentVNIndex;
        chapterPreviewHistoryBackup = JSON.parse(JSON.stringify(currentState.vnDialogueHistory));
        chapterPreviewTitleBackup = currentState.currentStoryTitle;
        chapterPreviewChapterBackup = currentState.currentChapter;
        chapterPreviewIdentityBackup = currentState.currentVNIdentity;

        isChapterPreviewMode = true;
        _beginSession('chapter', PLAYER_PREVIEW_SURFACE, null);

        engineCore.setState({
            currentVNScript: chapterScript,
            currentVNIdentity: chapterIdentity,
            currentVNIndex: 0,
            currentVNState: {
                backgroundStack: [{ type: null, src: null }],
                bgmState: { src: null, volume: undefined },
                lastSpeaker: null,
                variables: {}
            },
            vnDialogueHistory: [],
            currentStoryTitle: novelTitle,
            currentChapter: chapterName
        });
    }

    playerPreviewWindow = new BrowserWindow({
        width: 1280,
        height: 720,
        title: chapterName
            ? `Player Preview — ${novelTitle} / ${chapterName}`
            : `Player Preview — ${novelTitle}`,
        autoHideMenuBar: true,
        webPreferences: {
            nodeIntegration: true,
            contextIsolation: false,
            webSecurity: false
        }
    });

    _claimPreviewOwner(playerPreviewWindow);

    // Set target window override agar processAndSendVNUpdate mengirim ke sini
    if (isChapterPreviewMode) {
        engineCore.setTargetWindow(playerPreviewWindow);
        // Jendelanya baru lahir sesudah state diambil alih, jadi sesinya baru bisa
        // dikaitkan ke pengirim di sini. Tanpa ini IPC dari jendela ini memakai
        // overlay permukaannya sendiri sementara interpreter membaca overlay sesi:
        // set flag lewat handler, lalu `load_hub_flags` di naskah yang sama tidak
        // menemukannya, dan naskah bercabang salah persis di dalam preview.
        _bindSessionOwner(_webContentsIdOf(playerPreviewWindow));
    }

    playerPreviewWindow.loadFile(path.join(path.dirname(__dirname), 'vn-player', 'player.html'));

    playerPreviewWindow.webContents.once('did-finish-load', () => {
        const playerDir = path.join(path.dirname(__dirname), 'vn-player');

        if (chapterScript && chapterPath) {
            // --- Chapter preview mode: kirim chapter context ---
            const basePathNorm = chapterPath.replace(/\\/g, '/');
            const novelPathNorm = novelPath.replace(/\\/g, '/');

            // Inject preview flag + player profile styling terlebih dahulu, lalu
            // chapter context (same as proceedToPlayChapter di core.js). Keduanya
            // dicatat core supaya Coba Lagi boot di jendela ini mengirim ulang
            // pasangan yang sama ke dokumen barunya.
            engineCore.sendChapterContext(playerPreviewWindow.webContents, {
                storyTitle: novelTitle,
                chapter: chapterName,
                basePath: basePathNorm,
                novelPath: novelPathNorm
            }, buildPlayerProfileInjectScript(effectiveProfile, playerDir));
        } else {
            // --- Styling-only preview (tanpa chapter) ---
            const basePath = 'file:///' + novelPath.replace(/\\/g, '/') + '/';
            const injectScript = `
                window.__previewMode = true;
                window.__previewPlayerProfile = ${JSON.stringify(effectiveProfile)};
                if (typeof state !== 'undefined') { state.basePath = ${JSON.stringify(basePath)}; }
            ` + buildPlayerProfileInjectScript(effectiveProfile, playerDir);
            playerPreviewWindow.webContents.executeJavaScript(injectScript).catch(() => {});
        }
    });

    playerPreviewWindow.on('closed', () => {
        restoreChapterPreviewState();
        playerPreviewWindow = null;
    });
    return playerPreviewWindow;
}

// Helper: build inject script untuk player profile styling
function buildPlayerProfileInjectScript(playerProfile, playerDir) {
    return `
        (function() {
            window.__previewMode = true;
            var profile = ${JSON.stringify(playerProfile || {})};

            // 1-2 & 4 DICABUT (N5): tema, gaya dialog, dan customCSS tak lagi
            // datang dari JSON. Preview memuat kosmetik lewat cascade berkas yang
            // sama dengan runtime — kalau ia menyuntikkan lapisannya sendiri di
            // sini, preview kembali berbohong (kelas paritas yang sama dengan
            // salinan aturan carry, lihat paritas-preview-runtime).

            // 3. Sprite slots
            var slotsCount = parseInt(profile.spriteSlots) || 5;
            if (typeof VNSprites !== 'undefined' && VNSprites.setupSpriteSlots) {
                VNSprites.setupSpriteSlots(slotsCount);
            }

            // 5. Restrictions
            //
            // Lewat VNState, BUKAN lewat "state" telanjang. Deklarasi
            // "const { dom, state } = VNState" di tiap modul player adalah binding
            // milik IIFE-nya dan tidak pernah jadi global, jadi pemeriksaan
            // "typeof state" di skrip suntikan ini selalu 'undefined'. Seluruh blok
            // ini tak pernah benar-benar jalan, dan preview diam-diam mengabaikan
            // restriksi yang sedang disetel kreator.
            if (profile.restrictions) {
                var bolehAuto = profile.restrictions.autoMode !== false;
                var bolehSkip = profile.restrictions.skipMode !== false;
                if (typeof VNState !== 'undefined' && VNState.state) {
                    VNState.state.isAutoModeAllowed = bolehAuto;
                    VNState.state.isSkipModeAllowed = bolehSkip;
                }
                if (typeof VNSkip !== 'undefined') VNSkip.setAllowed(bolehSkip);
            }
        })();
    `;
}

// Terapkan profil player EFEKTIF chapter (global + override) ke jendela preview
// generik single-entry: tema/gaya dialog/sprite slots/customCSS + cascade theme.css
// (novel & chapter). Tanpa ini, preview entri chapter engine-default tampil dengan
// gaya DEFAULT, bukan tampilan runtime sebenarnya. (Chapter Custom Player pakai
// jalur openSingleEntryCustomPreview yang render lewat player.html-nya sendiri.)
function _applyEffectiveProfileToPreview(win, novel, chapter) {
    if (!win || win.isDestroyed() || !novel) return;
    const novelsDir = path.join(_appRoot(), 'aset', 'game', 'visual_novels');

    let effectiveProfile = null;
    try {
        const hubConfigPath = path.join(novelsDir, novel, 'hub-config.json');
        if (fs.existsSync(hubConfigPath)) {
            const { buildEffectivePlayerConfig } = require('./hub-config-manager');
            const hubConfig = JSON.parse(fs.readFileSync(hubConfigPath, 'utf-8'));
            effectiveProfile = buildEffectivePlayerConfig(hubConfig, chapter || null);
        }
    } catch (e) {
        console.error('[Preview] Gagal hitung profil efektif single-entry:', e.message);
    }
    if (!effectiveProfile) return;

    // Bersihkan jejak profil sebelumnya (jendela bisa dipakai ulang antar chapter).
    win.webContents.executeJavaScript(`
        (function () {
            var b = document.body;
            if (b) b.className = b.className.replace(/\\btheme-\\S+/g, '').trim();
            var gc = document.getElementById('game-container');
            if (gc) gc.className = gc.className.replace(/\\bdialogue-style-\\S+/g, '').trim();
            // Sejak perbaikan cascade, kelas gaya dialog yang BERLAKU ada di
            // <html> (lihat css/dialogue-variants.css). Membersihkan #game-container
            // saja meninggalkan gaya lama menyala di jendela yang dipakai ulang —
            // dan itu terbaca seperti "preview tak mengikuti setelan".
            document.documentElement.className =
                document.documentElement.className.replace(/\\bdialogue-style-\\S+/g, '').trim();
            ['dynamic-theme-css', 'preview-custom-css', 'preview-novel-theme', 'preview-chapter-theme']
                .forEach(function (id) { var o = document.getElementById(id); if (o) o.remove(); });
        })();
    `).catch(() => {});

    // Terapkan profil (tema/dialog/sprite/customCSS) — pakai helper yang sama dgn Live preview.
    const playerDir = path.join(path.dirname(__dirname), 'vn-player');
    win.webContents.executeJavaScript(buildPlayerProfileInjectScript(effectiveProfile, playerDir)).catch(() => {});

    // Cascade lewat resolver kanonik. Chapter bertanda `replace-novel` sengaja
    // melewati CSS novel, sama seperti runtime dan preview embedded.
    const cssFiles = [];
    const novelDir = path.join(novelsDir, novel);
    const themes = resolveEffectiveThemeFiles({
        novelDir,
        chapterDir: chapter ? path.join(novelDir, chapter) : null
    });
    if (themes.novelPath) cssFiles.push({ id: 'preview-novel-theme', file: themes.novelPath });
    if (themes.chapterPath) cssFiles.push({ id: 'preview-chapter-theme', file: themes.chapterPath });
    if (cssFiles.length) {
        let js = '(function(){';
        cssFiles.forEach(function (f) {
            // Revision query mencegah CSS template lama bertahan ketika path
            // chapter sama tetapi isinya baru ditimpa.
            const href = toVersionedFileUrl(f.file);
            js += 'var l=document.createElement("link"); l.rel="stylesheet"; l.id=' + JSON.stringify(f.id) +
                '; l.href=' + JSON.stringify(href) + '; document.head.appendChild(l);';
        });
        js += '})();';
        win.webContents.executeJavaScript(js).catch(() => {});
    }
}

// Restore engine state setelah chapter preview selesai
function restoreChapterPreviewState() {
    if (!isChapterPreviewMode) return;
    console.log('[Preview] Restoring engine state setelah chapter preview.');

    engineCore.setTargetWindow(null);

    if (chapterPreviewScriptBackup) {
        engineCore.setState({ currentVNScript: chapterPreviewScriptBackup, currentVNIdentity: chapterPreviewIdentityBackup });
    }
    if (chapterPreviewStateBackup) {
        engineCore.setState({ currentVNState: chapterPreviewStateBackup });
    }
    engineCore.setState({
        currentVNIndex: chapterPreviewIndexBackup,
        vnDialogueHistory: chapterPreviewHistoryBackup,
        currentStoryTitle: chapterPreviewTitleBackup,
        currentChapter: chapterPreviewChapterBackup
    });

    // Identitas webview-nya SENGAJA tidak dilepas di sini, dan ini bukan kelalaian.
    //
    // Yang berakhir cuma sesi Live: currentVNState sudah kembali ke gameplay di
    // atas, jadi seen/autosave/story-vars boleh mencatat lagi. Webview editornya
    // sendiri masih hidup dan langsung dipakai mode Per-scene, yang mengirim
    // update-display ke webview yang sama persis. Berhenti menjalankan interpreter
    // tidak mengubah webview editor menjadi permukaan gameplay.
    //
    // Dulu baris di sini melepasnya, dan akibatnya IPC BARU dari webview itu
    // sesudah stop dianggap berasal dari gameplay lalu benar-benar menulis flag
    // pemain. Pelepasannya sekarang ikut lifecycle webContents ('destroyed') atau
    // permintaan eksplisit lewat releasePreviewSurface().
    //
    // Yang berakhir di sini SESI-nya, dan overlay sesi ikut dibuang bersamanya.
    // Sesudah stop, webview yang sama kembali memakai overlay permukaannya untuk
    // mode Per-scene: konteks baru, bukan sisa playthrough yang barusan ditutup.
    embeddedPlaythroughContents = null;

    isChapterPreviewMode = false;
    _endSession();
    chapterPreviewScriptBackup = null;
    chapterPreviewStateBackup = null;
    chapterPreviewIndexBackup = 0;
    chapterPreviewHistoryBackup = [];
    chapterPreviewTitleBackup = '';
    chapterPreviewChapterBackup = '';
    chapterPreviewIdentityBackup = null;
}

// =============================================
// PLAYTHROUGH TERSEMAT — engine loop ASLI menggerakkan webview preview DI EDITOR
// (bukan BrowserWindow baru). Menjawab bug: preview Live dulu hanya stepper
// `update-display` satu-payload (isPreview) yang TIDAK menjalankan command scene,
// jadi kartu judul (command `boot`) & scene lain terlewat.
//
// Reuse mesin yang sudah terbukti: setTargetWindow + state chapter-preview + restore.
// Bedanya dari openPlayerPreview(): TIDAK membuat window & TIDAK memuat file — webview
// editor sudah memuat player.html (shim) chapter yang BENAR (jadi scene/CSS-nya ikut).
// Kita cukup mengarahkan loop ke sana lalu mengirim `set-chapter-context` (jalur
// gameplay ASLI, BUKAN isPreview) sehingga command benar-benar jalan.
function startEmbeddedPlaythrough(webContents, novelTitle, chapterName) {
    if (!webContents || webContents.isDestroyed()) return { success: false, message: 'webContents preview tidak valid.' };
    if (!novelTitle || !chapterName) return { success: false, message: 'novel/chapter kosong.' };

    const chapterPath = _chapterDirFor(novelTitle, chapterName);
    // Live preview menggerakkan engine loop ASLI (jalur gameplay), jadi naskahnya
    // dibaca lewat pembaca bersama: overlay terjemahan ikut terkomposisi untuk
    // bahasa aktif, sama dengan yang dilihat pemain.
    const language = engineCore.getLanguage();
    const session = engineCore.readChapterSession(novelTitle, chapterName, chapterPath, language,
        dir => readChapterScript({ chapterDir: dir, language, fsImpl: fs }));
    const read = session.read;
    if (!read.ok) {
        return { success: false, message: 'Gagal membaca naskah: ' + read.error };
    }
    summarizeReaderDiagnostics(read).forEach(d => console[d.level](`[Preview] ${d.message}`));
    const chapterScript = read.script;

    // Aturan pengambilalihan yang sama dengan pintu masuk lain. Live yang ganti
    // chapter di webview yang SAMA mengambil alih dirinya sendiri: sesi lama
    // dipulihkan dulu di dalam _claimSession, jadi yang di-backup sesi berikutnya
    // tetap state gameplay yang asli. Preview milik permukaan lain ditolak.
    const claim = _claimSession('chapter', 'wc-' + webContents.id, 'Live');
    if (!claim.ok) return { success: false, code: claim.code, message: claim.message };

    // Backup state engine lalu muat chapter (persis pola openPlayerPreview).
    const cur = engineCore.getState();
    chapterPreviewScriptBackup = cur.currentVNScript;
    chapterPreviewStateBackup = JSON.parse(JSON.stringify(cur.currentVNState || {}));
    chapterPreviewIndexBackup = cur.currentVNIndex;
    chapterPreviewHistoryBackup = JSON.parse(JSON.stringify(cur.vnDialogueHistory || []));
    chapterPreviewTitleBackup = cur.currentStoryTitle;
    chapterPreviewChapterBackup = cur.currentChapter;
    chapterPreviewIdentityBackup = cur.currentVNIdentity;
    isChapterPreviewMode = true;
    _beginSession('chapter', 'wc-' + webContents.id, webContents.id);

    engineCore.setState({
        currentVNScript: chapterScript,
        currentVNIdentity: session.identity,
        currentVNIndex: 0,
        currentVNState: { backgroundStack: [{ type: null, src: null }], bgmState: { src: null, volume: undefined }, lastSpeaker: null, variables: {} },
        vnDialogueHistory: [],
        currentStoryTitle: novelTitle,
        currentChapter: chapterName
    });

    // Arahkan output engine loop ke webview tersemat. Bungkus MENIRU kontrak
    // BrowserWindow yang dipakai engine loop: `.webContents.send()` DAN `.isDestroyed()`
    // (processAndSendVNUpdate:627 & requestPrevLine:56 memanggil keduanya — lupa
    // isDestroyed = TypeError "isDestroyed is not a function" saat entri pertama).
    // webview editor, bukan window yang kita buat sendiri, jadi tidak ada event
    // 'closed' yang bisa melepasnya. Pelepasannya di restoreChapterPreviewState().
    _claimPreviewOwner(webContents);
    embeddedPlaythroughContents = webContents;

    engineCore.setTargetWindow({
        webContents: webContents,
        isDestroyed: function () { try { return webContents.isDestroyed(); } catch (e) { return true; } }
    });

    // Jalur gameplay ASLI: set-chapter-context → engine muat config+extension → kirim
    // sendiri 'vn-engine:ready' → main memanggil processAndSendVNUpdate (bukan label
    // preview) → entri 0 dikirim ke target. Klik di webview → request-next-line → maju.
    const novelPathNorm = path.join(_appRoot(), 'aset', 'game', 'visual_novels', novelTitle).replace(/\\/g, '/');
    engineCore.sendChapterContext(webContents, {
        storyTitle: novelTitle,
        chapter: chapterName,
        basePath: chapterPath.replace(/\\/g, '/'),
        novelPath: novelPathNorm,
        enginePath: path.join(_appRoot(), 'vn-player')
    });
    return { success: true, chapter: chapterName, entries: chapterScript.length };
}

// ============================================================
// SCOPE TEMA PREVIEW — "target menentukan berkas, chapter cuma penyedia isi"
//
// Preview Live adalah PLAYTHROUGH: ia wajib memutar sebuah chapter sungguhan.
// Waktu kreator menyunting target Global, tak ada chapter yang jadi miliknya,
// jadi satu chapter dipilih sekadar sebagai penyedia naskah.
//
// Masalahnya, engine me-resolve cascade theme.css-nya SENDIRI dari chapter yang
// sedang diputar (extension-loader.loadCSSCascade). Kalau chapter itu kebetulan
// punya theme.css ber-marka `replace-novel` — dan marka itu ditulis tiap kali
// template diterapkan ke sebuah chapter — maka theme.css NOVEL dilewati. Akibatnya
// kreator memilih template di Global, berkasnya benar-benar tertulis, tetapi
// preview di sebelahnya tak berubah sedikit pun. Ia tampak seperti fitur rusak.
//
// Perbaikannya ditaruh DI SINI, bukan di engine, dan itu disengaja: engine yang
// dikirim ke pemain tidak boleh tahu-menahu soal editor. Yang tahu cuma main,
// yang memang sudah memegang identitas webview preview lewat `webContentsId`.
//
// Kenapa bukan mencabut <link> dari sisi editor sesudah engine memasangnya:
//   - link yang disuntik extension-loader TIDAK ber-id, jadi harus dicari lewat
//     href;
//   - jalur hot-reload di init.js me-resolve ULANG tiap config didorong, jadi
//     tema chapter akan kembali sendiri;
//   - keduanya balapan waktu melawan pemuatan chapter.
// Mencegat di resolver membuat SEMUA pemanggil (extension-loader, init.js
// hot-reload, vn-player-api) menerima jawaban yang sama, sekali dan deterministik.
// ============================================================
const _previewThemeScope = new Map();   // webContents.id -> { storyTitle, chapter }

function setPreviewThemeScope(wcId, scope) {
    if (wcId == null) return;
    _previewThemeScope.set(wcId, scope || null);
}

function clearPreviewThemeScope(wcId) {
    if (wcId == null) _previewThemeScope.clear();
    else _previewThemeScope.delete(wcId);
}

/**
 * Scope tema yang berlaku untuk sebuah webContents preview, atau null bila ia
 * bukan preview editor (yaitu runtime sungguhan — yang TIDAK boleh disentuh).
 */
function getPreviewThemeScope(wcId) {
    if (wcId == null) return null;
    return _previewThemeScope.get(wcId) || null;
}

function stopEmbeddedPlaythrough() {
    restoreChapterPreviewState();   // setTargetWindow(null) + restore state + reset flags
    // Scope tema ikut dilepas: webview yang sama bisa dipakai ulang untuk target
    // lain, dan scope basi akan membuatnya merender berkas milik target kemarin.
    clearPreviewThemeScope(null);
    return { success: true };
}

function getHubPreviewWindow() { return hubPreviewWindow; }
function getPlayerPreviewWindow() { return playerPreviewWindow; }

function pushHubConfig(config) {
    if (hubPreviewWindow && !hubPreviewWindow.isDestroyed()) {
        hubPreviewWindow.webContents.send('preview:apply-hub-config', config);
    }
}

function pushHubMeta(metaData) {
    if (hubPreviewWindow && !hubPreviewWindow.isDestroyed()) {
        hubPreviewWindow.webContents.send('preview:apply-hub-meta', metaData);
    }
}

// J3 (audit): dulu selalu no-op senyap bila jendela preview tak ada / sudah
// ditutup, dan handler IPC-nya tetap melaporkan success:true — kegagalan
// hot-reload mustahil dideteksi pemanggil. Sekarang mengembalikan status
// penerima supaya editor bisa membedakan "terkirim" vs "tak ada penerima".
function pushPlayerConfig(config, options = {}) {
    if (playerPreviewWindow && !playerPreviewWindow.isDestroyed()) {
        const payload = options.refreshCss === false
            ? { __vnPlayerConfigEnvelope: true, profile: config, refreshCss: false }
            : config;
        playerPreviewWindow.webContents.send('preview:apply-player-config', payload);
        return { delivered: true };
    }
    return { delivered: false, reason: 'Jendela player preview tidak terbuka.' };
}

/**
 * Apakah pengirim IPC ini webview editor yang sedang menjalankan playthrough Live.
 *
 * Permukaan itu memulai playthrough-nya sendiri pada tiap dom-ready (editor memanggil
 * `preview:play-chapter`), jadi pihak lain yang memuat ulang webview tersebut tidak
 * boleh ikut mengirim context: dua context untuk satu dokumen berarti dua boot, dan
 * baris pertamanya terkirim dua kali.
 */
function isEmbeddedPlaythroughSender(sender) {
    const senderId = _webContentsIdOf(sender);
    return senderId !== null && senderId === _webContentsIdOf(embeddedPlaythroughContents);
}

/**
 * Ada preview mana pun yang sedang hidup, dalam bentuk apa pun.
 *
 * BUKAN dasar keputusan izin menulis, dan jangan dipakai begitu lagi. Keberadaan
 * sebuah window preview tidak mengatakan apa-apa tentang ASAL sebuah tulisan:
 * hub preview berdiri sendiri sementara pemain tetap bermain di window utama, dan
 * memakai predikat ini sebagai gerbang dulu membuat flag serta save pemain yang
 * masih sah ikut ditolak. Yang menjawab pertanyaan izin isPreviewSender() dan
 * isPreviewSession() di atas.
 *
 * Gunanya tinggal satu: memberi tahu gerbang bahwa tidak ada preview sama sekali,
 * supaya catatan diagnosisnya boleh dikosongkan.
 */
function isAnyPreviewActive() {
    if (isLabelPreviewMode || isChapterPreviewMode) return true;
    if (_previewOwnerIds.size > 0) return true;
    return _isWindowAlive(hubPreviewWindow) || _isWindowAlive(playerPreviewWindow) ||
        _isWindowAlive(previewWindow) || _isWindowAlive(customEntryPreviewWindow);
}

module.exports = {
    registerHandlers,
    isInPreviewMode,
    isInChapterPreviewMode() { return isChapterPreviewMode; },
    isAnyPreviewActive,
    isPreviewSender,
    isPreviewSession,
    registerPreviewSurface,
    releasePreviewSurface,
    watchPreviewHost,
    overlayForSender,
    overlayForSession,
    captureSessionToken,
    isSessionTokenCurrent,
    acceptsContinuation,
    currentSessionId,
    getProcessPreviewLabelUpdate,
    getPreviewWindow,
    openHubPreview,
    openPlayerPreview,
    getHubPreviewWindow,
    getPlayerPreviewWindow,
    startEmbeddedPlaythrough,
    stopEmbeddedPlaythrough,
    isEmbeddedPlaythroughSender,
    setPreviewThemeScope,
    clearPreviewThemeScope,
    getPreviewThemeScope,
    pushHubConfig,
    pushHubMeta,
    pushPlayerConfig
};
