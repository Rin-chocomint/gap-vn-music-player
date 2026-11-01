// =============================================
// Rin.js — IPC Handlers
// Registrasi semua IPC handler untuk VN engine
// =============================================

const path = require('path');
const fs = require('fs');
const { ipcMain, dialog, shell } = require('electron');
const engineCore = require('./core');
const securityScanner = require('./security-scanner');
const extensionValidator = require('./extension-validator');
const previewManager = require('./preview-manager');
const { resolveHubSource } = require('./hub-source-resolver');
const hubScaffolder = require('./hub-scaffolder');
const { createNovelWriteScope } = require('./novel-write-scope');
const targetViewport = require('./target-viewport');
const hostViewport = require('./host-viewport');
const novelRpc = require('./novel-rpc');
const { resolveEffectiveThemeFiles, toVersionedFileUrl } = require('./player-theme-resolver');
const { createStoryContinuation } = require('./story-continuation');
const legacyTrust = require('./legacy-player-trust');

// State tracking untuk permission internet per-novel
let novelSecurityPermissions = {};

// Chapter terakhir yang dimainkan — dipakai untuk memberi tahu hub bahwa pemain
// BARU SAJA kembali dari chapter (lifecycle onChapterReturn di VNHub). Diset saat
// chapter mulai, dikonsumsi & dibersihkan saat kembali ke hub.
let _lastPlayed = null;

// Disimpan saat registerHandlers supaya `returnToNovelHub` — yang hidup di luar
// closure itu — bisa ikut memperbarui Discord RPC. Tanpa ini, RPC hanya berubah
// saat chapter DIMULAI: pemain yang sedang berada di Hub novel akan melihat
// status chapter terakhir yang sudah ia tinggalkan, dan gambar novel tak pernah
// tampil bagi pemain yang belum menekan Mulai.
let _updateRpc = null;
let _visualNovelsDir = null;

// Pintu tulis materialisasi hub novel generated lama (VN-07 C3D), dari koordinator
// perakitan yang SAMA dengan writer novel lain. Dipakai returnToNovelHub dan dioper
// ke preview hub; keduanya tidak pernah memegang lease lain saat memanggilnya.
let _localHubScope = null;

/** Gambar RPC milik sebuah novel, atau undefined bila tidak diatur. */
function _gambarRpcNovel(storyTitle) {
    try {
        if (!_visualNovelsDir) return undefined;
        const safe = String(storyTitle || '').replace(/[\\/]/g, '');
        if (!safe) return undefined;
        return novelRpc.dariNovel(path.join(_visualNovelsDir, safe)).largeImage || undefined;
    } catch (e) {
        // Gambar RPC tak boleh jadi alasan novel gagal dibuka.
        return undefined;
    }
}

// Helper: validasi path tetap di dalam direktori yang diizinkan.
// Implementasi tunggal di path-utils.js — dipakai juga novel-crud.js &
// hub-config-manager.js (audit K1/K2/K5).
const { isPathSafe, resolveNovelChapterPath } = require('./path-utils');

// Helper: sanitize nama yang akan digunakan sebagai komponen path
function sanitizePathComponent(name) {
    if (!name || typeof name !== 'string') return '';
    return name.replace(/[\/\\:*?"<>|\x00-\x1f]/g, '_').replace(/^\.\.?$/, '_').replace(/\.\./g, '_');
}

// =============================================
// KELANJUTAN CERITA: yang mengirim harus pemilik sesi yang digerakkannya
// =============================================
// Handler di bawah ini semuanya memindahkan cerita: maju satu baris, menjawab
// pilihan, menuntaskan transisi, menyerahkan isian teks. Dulu tak satu pun
// memeriksa siapa pengirimnya, dan itu lubang yang tidak kelihatan sampai preview
// masuk: pekerjaan yang dijadwalkan sebuah sesi preview (QTE, jeda media, command
// async, kelanjutan sesudah transisi) selesai BELAKANGAN. Saat kreator menekan
// stop, sesi gameplay sudah dipulihkan, lalu kelanjutan milik preview mendarat di
// situ dan memajukan cerita PEMAIN satu baris tanpa ada yang memintanya. Kalau
// baris itu kebetulan `custom`, riwayat rollback-nya sekalian dibuang.
//
// Yang menilai preview-manager, karena cuma dia yang tahu sesi mana yang sedang
// berjalan dan siapa pemiliknya. Dua bentuk bukti diterima, dan keduanya perlu:
// token yang dititipkan payload saat pekerjaan dibuat (satu-satunya yang bisa
// membedakan dua sesi berurutan di webview yang sama), dan identitas pengirim
// untuk kiriman yang tidak membawa token sama sekali (custom player milik kreator
// dan novel lama tidak tahu-menahu soal token, dan menolak semuanya berarti
// novel-novel itu berhenti bisa dimainkan).
function _tokenOf(envelope) {
    return (envelope && typeof envelope === 'object') ? envelope.sessionToken : undefined;
}

function _allowContinuation(event, envelope, channel) {
    if (previewManager.acceptsContinuation(event && event.sender, _tokenOf(envelope))) return true;
    console.warn('[VN Engine] ' + channel + ' diabaikan: pekerjaan itu milik sesi yang sudah berakhir, ' +
        'bukan sesi yang sedang berjalan.');
    return false;
}

// Dokumen player yang sedang diganti main karena Ulangi Chapter (VN-06 B). Sesi
// engine sudah direset saat permintaan replay diterima; kelanjutan yang masih
// dikirim dokumen lama sebelum ia dibongkar (klik, auto, command yang baru selesai)
// tidak membawa token yang membedakannya dari sesi baru, jadi ditolak sampai dokumen
// penggantinya selesai dimuat. Ready dokumen baru baru datang sesudah itu.
const _replacedDocuments = new Set();   // webContents.id

// Jawaban untuk kelanjutan yang ditolak atau gugur. Kanal invoke butuh jawaban yang
// bisa dibaca pemanggilnya; kanal `send` tidak membaca apa pun.
function _refusedContinuation(channel) {
    return channel === 'set-variable' ? { ok: false, reason: 'sesi kedaluwarsa' } : undefined;
}

// Selama state extension sebuah player sedang dipotret untuk save, kelanjutan
// dari player itu ditahan lalu dijalankan berurutan sesudah jawabannya datang (atau
// gagal). Kelanjutan yang tertahan juga tanda bahwa renderer sudah maju melewati
// titik potret engine; potretnya diulang. Bila sesi atau dokumen pemilik potret itu
// berganti selama menunggu, kelanjutannya gugur, tidak dijalankan pada sesi baru.
// Lihat extension-state-snapshot.js.
//
// Sesi yang dipegang player global terisolasi (VN-06 C2) tidak digerakkan kanal
// lama sama sekali. Dokumen itu bicara lewat pintu capability; yang masih bisa
// mengirim ke kanal ini cuma dokumen lain, misalnya shim chapter sebelumnya yang
// kirimannya masih di jalan saat chapter berikutnya dibuka terisolasi. Berlaku juga
// untuk kanal yang mereset atau mengganti sesi (Ulangi Chapter, chapter berikutnya):
// klik kedua di layar akhir shim jangan sampai mereset sesi terisolasi yang baru
// dibuka klik pertama. Host memanggil fungsi yang sama langsung, tidak lewat sini.
function _isolatedSessionRefuses(channel) {
    if (typeof engineCore.hasSessionSink !== 'function' || !engineCore.hasSessionSink()) return false;
    console.warn('[VN Engine] ' + channel + ' diabaikan: sesi yang berjalan milik player global terisolasi.');
    return true;
}

// Penilai umur intent yang menunggu dialog keamanan (lihat playChapterCanonical).
// Tanpa penilai (hub, play-chapter) perilakunya tetap seperti dulu. Penilai yang
// melempar dibaca basi: webContents yang sudah hancur melempar dari getURL().
function _intentStillCurrent(isIntentCurrent) {
    if (typeof isIntentCurrent !== 'function') return true;
    try {
        return isIntentCurrent() === true;
    } catch (e) {
        return false;
    }
}

// Dokumen kanal lama yang menyatakan intent: dokumen itu masih yang tampil di
// webContents pengirimnya. Hash diabaikan, sama dengan pintu capability. Reload ke
// URL yang sama tidak terlihat dari sini; yang memicunya untuk dokumen ber-Node
// (Ulangi Chapter, chapter atau save lain) sudah mengganti penanda sesi lebih dulu.
// Penilainya dipakai bersama pintu muat save (VN-06 D2), jadi tinggal di
// legacy-player-trust.js.
const _senderDocumentOwner = legacyTrust.senderDocumentOwner;

// Player global produk. Dokumen ber-Node lain yang menerima context chapter dari
// main adalah engine-shim milik novel: memuat ulangnya menjalankan kode proyek lagi.
const GLOBAL_PLAYER_PATH = path.join(path.dirname(__dirname), 'vn-player', 'player.html');

function _isLegacyDocument(sender) {
    const file = legacyTrust.documentPath(sender);
    return !!file && !legacyTrust.samePath(file, GLOBAL_PLAYER_PATH);
}

function _heldContinuation(channel, handler) {
    return (event, ...args) => {
        const sender = event && event.sender;
        if (_isolatedSessionRefuses(channel)) return _refusedContinuation(channel);
        if (sender && _replacedDocuments.has(sender.id)) {
            console.warn('[VN Engine] ' + channel + ' diabaikan: dokumen player ini sedang diganti (Ulangi Chapter).');
            return _refusedContinuation(channel);
        }
        const held = engineCore.extensionStateSnapshot.holdContinuation(event, channel, () => handler(event, ...args),
            _refusedContinuation(channel));
        if (!held) return handler(event, ...args);
        held.catch((error) => console.error('[VN Engine] ' + channel + ' yang ditahan gagal saat dilepas:', error));
        return held;
    };
}

/**
 * Registrasi semua IPC handler VN engine
 * @param {object} deps - Dependencies dari main.js
 * @param {function} deps.getMainWindow - Fungsi untuk ambil mainWindow
 * @param {string} deps.visualNovelsDirectory - Path ke folder visual_novels
 * @param {object} deps.chapterCoordinator - Koordinator perakitan engine (wajib)
 * @param {function} deps.updateRpcActivity - Fungsi update Discord RPC
 * @param {object} deps.versionsManifest - Manifest versi & security
 */
function registerHandlers(deps) {
    const { getMainWindow, visualNovelsDirectory, updateRpcActivity, versionsManifest } = deps;
    // Dirakit paling awal: tanpa koordinator yang lengkap tidak ada satu handler pun
    // yang terpasang, alih-alih runtime yang diam-diam memmaterialisasi hub tanpa lock.
    _localHubScope = createNovelWriteScope({
        coordinator: deps.chapterCoordinator,
        visualNovelsRoot: visualNovelsDirectory,
        owner: 'ipc-handlers.registerHandlers'
    });
    // Langkah core yang sama dipakai pintu capability player terisolasi.
    const continuation = createStoryContinuation(engineCore);
    _updateRpc = updateRpcActivity || null;
    _visualNovelsDir = visualNovelsDirectory || null;
    const trustedDomains = versionsManifest?.security?.trustedDomains || [];

    // ---- Security scan IPC ----
    ipcMain.handle('security:scan-novel', async (event, { storyTitle, chapter }) => {
        const safeTitle = sanitizePathComponent(storyTitle);
        const safeChapter = sanitizePathComponent(chapter);
        const novelPath = path.join(visualNovelsDirectory, safeTitle);
        const scriptPath = path.join(novelPath, safeChapter, 'script.json');

        if (!isPathSafe(scriptPath, visualNovelsDirectory)) {
            console.warn(`[Security] BLOCKED: Novel scan path traversal attempt`);
            return { storyTitle, chapter, hasSecurityConcerns: true, error: 'invalid-path' };
        }

        console.log(`[Security] Scanning novel: ${safeTitle} / ${safeChapter}`);
        const scriptWarnings = securityScanner.scanNovelScript(scriptPath, trustedDomains);
        const folderWarnings = securityScanner.scanNovelFolder(novelPath, trustedDomains);

        const result = {
            storyTitle,
            chapter,
            hasSecurityConcerns: scriptWarnings.hasCustomJs ||
                scriptWarnings.hasDangerousCode ||
                scriptWarnings.hasExternalUrls ||
                folderWarnings.externalResources.length > 0,
            script: scriptWarnings,
            folder: folderWarnings,
            timestamp: new Date().toISOString()
        };

        console.log('[Security] Scan result:', JSON.stringify(result, null, 2));
        return result;
    });

    ipcMain.handle('security:get-novel-permission', async (event, { storyTitle, chapter }) => {
        const novelKey = `${storyTitle}::${chapter}`;
        return novelSecurityPermissions[novelKey] || { allowInternet: true };
    });

    // ---- Lint aset — cek keberadaan sprite/background/bgm/sfx/voice yang dirujuk script ----
    // Dipanggil editor (editorToolbar.js) setelah save, melengkapi lint jump/label yang
    // sudah ada (yang tidak menyentuh keberadaan file aset sama sekali).
    ipcMain.handle('lint-novel-assets', async (event, { storyTitle, chapter, scriptData }) => {
        try {
            const safeTitle = sanitizePathComponent(storyTitle);
            const safeChapter = sanitizePathComponent(chapter);
            const chapterPath = path.join(visualNovelsDirectory, safeTitle, safeChapter);
            if (!isPathSafe(chapterPath, visualNovelsDirectory)) {
                return { success: false, missing: [], message: 'Path tidak valid.' };
            }
            const missing = securityScanner.lintScriptAssets(chapterPath, scriptData);
            return { success: true, missing };
        } catch (error) {
            console.error('[Lint] Gagal mengecek aset:', error);
            return { success: false, missing: [], message: error.message };
        }
    });

    // ---- Extension Manifest & Safety  ----

    /**
     * Validasi extension.json manifest
     * Dipanggil dari extension-loader.js di renderer
     */
    ipcMain.handle('security:validate-extension-manifest', async (event, { manifestPath }) => {
        // Path traversal protection: validate path stays within visual_novels
        if (!isPathSafe(manifestPath, visualNovelsDirectory)) {
            console.warn(`[Security] BLOCKED: Extension manifest path traversal attempt: ${manifestPath}`);
            return { valid: false, manifest: null, errors: ['Path tidak valid: di luar direktori novel.'] };
        }
        console.log(`[Security] Validating extension manifest: ${manifestPath}`);
        return extensionValidator.validateManifest(manifestPath);
    });

    /**
     * Scan file JS extension untuk kode berbahaya
     * Dipanggil dari extension-loader.js di renderer
     */
    ipcMain.handle('security:scan-extension-file', async (event, { filePath, permissions }) => {
        // Path traversal protection
        if (!isPathSafe(filePath, visualNovelsDirectory)) {
            console.warn(`[Security] BLOCKED: Extension file path traversal attempt: ${filePath}`);
            return { clean: false, risk: 'blocked', reasons: ['Path tidak valid: di luar direktori novel.'], violations: [], warnings: [] };
        }
        console.log(`[Security] Scanning extension file: ${path.basename(filePath)}`);

        const scanResult = extensionValidator.scanExtensionCode(filePath, permissions || []);
        const fakeManifest = { permissions: permissions || [] };
        const risk = extensionValidator.assessExtensionRisk(fakeManifest, scanResult);

        return {
            clean: scanResult.clean,
            risk: risk.level,
            reasons: risk.reasons,
            violations: scanResult.violations,
            warnings: scanResult.warnings
        };
    });

    /**
     * Minta approval user untuk extension dengan permission berbahaya
     * Tampilkan dialog dengan detail permission yang diminta
     */
    ipcMain.handle('security:approve-extension', async (event, { name, version, author, description, dangerousPermissions }) => {
        const mainWindow = getMainWindow();
        if (!mainWindow) return false;

        const permLabels = {
            ipc: 'IPC (komunikasi ke main process)',
            fs: 'Filesystem (baca/tulis file)',
            network: 'Network (akses internet)'
        };

        const permList = dangerousPermissions
            .map(p => `  • ${permLabels[p] || p}`)
            .join('\n');

        const detail = `Extension "${name}" v${version} oleh ${author}\n` +
            (description ? `${description}\n\n` : '\n') +
            `Meminta permission sensitif:\n${permList}\n\n` +
            `Permission ini memberikan akses yang bisa berbahaya.\n` +
            `Pastikan kamu mempercayai pembuat extension ini.`;

        const result = await dialog.showMessageBox(mainWindow, {
            type: 'warning',
            title: '⚡ Extension Permission',
            message: `Extension meminta permission sensitif`,
            detail,
            buttons: ['Izinkan', 'Tolak'],
            defaultId: 1,
            cancelId: 1,
            noLink: true
        });

        const approved = result.response === 0;
        console.log(`[Security] Extension "${name}" ${approved ? 'DIIZINKAN' : 'DITOLAK'} oleh user`);
        return approved;
    });

    /**
     * Validasi semua extension untuk satu novel (novel + semua chapter)
     * Dipanggil dari hub atau sebelum play
     */
    ipcMain.handle('security:validate-novel-extensions', async (event, { storyTitle }) => {
        const novelPath = path.join(visualNovelsDirectory, storyTitle);
        console.log(`[Security] Validating all extensions for novel: ${storyTitle}`);
        return extensionValidator.validateNovelExtensions(novelPath);
    });

    // ---- Play Chapter ----
    // Satu pipeline canonical untuk SEMUA pintu masuk chapter. Hub/custom player
    // mengirim `play-chapter`; tombol ending mengirim intent
    // `vn-engine:play-next-chapter` dan main process me-resolve targetnya sebelum
    // masuk ke fungsi yang sama. Dengan begitu security scan, permission, RPC,
    // lifecycle Hub, serta resolver global/engine-shim/custom tidak bercabang.
    //
    // `isIntentCurrent` (opsional) diikat pemanggil SEBELUM fungsi ini dipanggil dan
    // dinilai sesudah dialog keamanan, sebelum efek apa pun (lihat playNextChapter).
    // Di atasnya selalu ada dua pengikat milik pipeline sendiri (VN-06 D2): penanda
    // sesi saat maksud diterima, dan nomor maksud navigasi. Permintaan yang lebih baru
    // dari pintu mana pun (hub, chapter berikutnya, muat save) membuat jawaban dialog
    // yang masih terbuka basi, lanjut maupun batal.
    //
    // engine-shim dan custom player (sumber selain 'global' dari resolver core) tidak
    // memakai dialog pemindai di bawah. Mereka selalu ditanya persetujuan menjalankan
    // kode proyek, walau pemindai bersih; temuan pemindai, bila ada, digabung ke dialog
    // yang sama supaya pemain tidak ditanya dua kali untuk satu pemuatan.
    const playChapterCanonical = async (storyTitle, chapter, opsi = {}, isIntentCurrent = null) => {
        const mainWindow = getMainWindow();
        if (!mainWindow) return false;

        if (!storyTitle || !chapter) {
            console.error('[VN Engine] Play chapter ditolak: story/chapter tidak valid.');
            dialog.showErrorBox('Gagal Membuka Chapter', 'Novel atau chapter tujuan tidak valid.');
            return false;
        }

        const latestNavigation = legacyTrust.beginNavigation();
        const sessionAtIntent = engineCore.sessionMarker();
        const intentCurrent = () => latestNavigation() && engineCore.sessionMarker() === sessionAtIntent &&
            _intentStillCurrent(isIntentCurrent);

        console.log(`[Security] Memulai security scan: ${storyTitle} / ${chapter}`);

        const novelPath = path.join(visualNovelsDirectory, storyTitle);
        const scriptPath = path.join(novelPath, chapter, 'script.json');

        const scriptWarnings = securityScanner.scanNovelScript(scriptPath, trustedDomains);
        const folderWarnings = securityScanner.scanNovelFolder(novelPath, trustedDomains);

        // Scan extension files juga
        const novelExtDir = path.join(novelPath, 'extensions');
        const chapterExtDir = path.join(novelPath, chapter, 'extensions');
        const novelExtScan = securityScanner.scanExtensionsFolder(novelExtDir, trustedDomains);
        const chapterExtScan = securityScanner.scanExtensionsFolder(chapterExtDir, trustedDomains);
        const hasExtensionConcerns = novelExtScan.hasAnyDangerousCode || chapterExtScan.hasAnyDangerousCode ||
            novelExtScan.hasAnyExternalUrls || chapterExtScan.hasAnyExternalUrls;

        const scanResult = {
            storyTitle,
            chapter,
            hasSecurityConcerns: scriptWarnings.hasCustomJs ||
                scriptWarnings.hasDangerousCode ||
                scriptWarnings.hasExternalUrls ||
                folderWarnings.externalResources.length > 0 ||
                hasExtensionConcerns,
            script: scriptWarnings,
            folder: folderWarnings,
            extensions: { novel: novelExtScan, chapter: chapterExtScan }
        };

        console.log('[Security] Scan selesai:', scanResult.hasSecurityConcerns ? 'ADA MASALAH' : 'BERSIH');

        const playerSource = engineCore.resolveChapterPlayerSource(storyTitle, chapter);
        if (legacyTrust.isLegacySource(playerSource)) {
            const scanMessage = scanResult.hasSecurityConcerns
                ? securityScanner.buildWarningMessage(scanResult,
                    securityScanner.readNovelMetadata(storyTitle, visualNovelsDirectory))
                : null;
            const decision = await legacyTrust.requestTrust({
                dialog, window: mainWindow, storyTitle, chapter, source: playerSource, scanMessage,
                isIntentCurrent: intentCurrent,
                resolveSource: () => engineCore.resolveChapterPlayerSource(storyTitle, chapter)
            });
            if (decision.outcome === 'proceed') {
                // Tanpa pilihan internet: jalur ber-Node tidak punya penyaring yang bisa
                // menegakkannya, jadi yang dicatat apa adanya (tidak dibatasi).
                return startPlayChapter(storyTitle, chapter, true, deps,
                    Object.assign({}, opsi, { legacyTrust: decision.grant }));
            }
            if (decision.outcome === 'cancel') {
                returnToNovelHub(storyTitle, mainWindow);
            } else if (decision.outcome === 'source-changed' && dialog && typeof dialog.showErrorBox === 'function') {
                dialog.showErrorBox('Chapter Tidak Dibuka',
                    'Berkas player chapter ini berubah selama menunggu persetujuan, jadi persetujuan tadi tidak dipakai. ' +
                    'Buka chapter ini lagi untuk meninjau ulang.');
            }
            return false;
        }

        if (scanResult.hasSecurityConcerns) {
            const novelInfo = securityScanner.readNovelMetadata(storyTitle, visualNovelsDirectory);
            const message = securityScanner.buildWarningMessage(scanResult, novelInfo);

            const hasExternalUrls = scriptWarnings.hasExternalUrls || folderWarnings.externalResources.length > 0;
            let buttons = ['Lanjutkan Tetap', 'Batalkan'];
            if (hasExternalUrls) {
                buttons = ['Izinkan Akses Internet', 'Jalankan Tanpa Internet', 'Batalkan'];
            }

            const result = await dialog.showMessageBox(mainWindow, {
                type: 'warning',
                title: '⚠️ Peringatan Keamanan Novel',
                message: `Peringatan Keamanan`,
                detail: message,
                buttons: buttons,
                defaultId: buttons.length - 1,
                cancelId: buttons.length - 1,
                noLink: true
            });

            // Dialog ini bisa terbuka lama, dan keadaan di belakangnya tidak ikut
            // berhenti: hub membuka chapter lain, dokumen player diganti atau ditutup.
            // Jawaban untuk pemilik yang sudah berganti dibuang dua arah. Lanjut akan
            // membuka chapter milik sesi lama di atas sesi baru; batal akan melempar
            // pemain sesi baru ke hub novel lama. Pemiliknya TIDAK diambil ulang di sini.
            if (!intentCurrent()) {
                console.warn(`[Security] Jawaban dialog untuk ${storyTitle} / ${chapter} dibuang: ` +
                    'sesi atau dokumen yang meminta sudah berganti.');
                return false;
            }

            const userDecision = {
                proceed: result.response !== buttons.length - 1,
                allowInternet: hasExternalUrls ? result.response === 0 : true
            };

            if (userDecision.proceed) {
                console.log(`[Security] User melanjutkan. Akses internet: ${userDecision.allowInternet}`);
                return startPlayChapter(storyTitle, chapter, userDecision.allowInternet, deps, opsi);
            } else {
                console.log('[Security] User membatalkan. Kembali ke hub.');
                returnToNovelHub(storyTitle, mainWindow);
                return false;
            }
        } else {
            return startPlayChapter(storyTitle, chapter, true, deps, opsi);
        }
    };

    // Hub dan custom player (VNPlayer.playChapter/replayChapter). Dokumen pengirim jadi
    // pemilik maksud: jawaban dialog yang tiba sesudah dokumen itu berganti dibuang.
    ipcMain.on('play-chapter', async (event, { storyTitle, chapter } = {}) => {
        await playChapterCanonical(storyTitle, chapter, {}, _senderDocumentOwner(event && event.sender));
    });

    // Keputusan internet untuk pintu yang tidak bertanya (muat save ke player global
    // terisolasi, VN-06 D1): jawaban pipeline di atas saat pemain TIDAK ditawari
    // pilihan internet. Naskah/folder yang memicu tawaran "Jalankan Tanpa Internet"
    // dijawab false karena belum ada yang mengizinkannya. Hasil pindai yang tidak
    // utuh (naskah hilang atau rusak) juga false.
    const networkAllowedWithoutPrompt = (storyTitle, chapter) => {
        const { novelDir, chapterDir } = resolveNovelChapterPath(visualNovelsDirectory, storyTitle, chapter);
        if (!chapterDir) return false;
        const scriptWarnings = securityScanner.scanNovelScript(path.join(chapterDir, 'script.json'), trustedDomains);
        if (!scriptWarnings || scriptWarnings.error || typeof scriptWarnings.hasExternalUrls !== 'boolean') return false;
        const folderWarnings = securityScanner.scanNovelFolder(novelDir, trustedDomains);
        const external = (folderWarnings && folderWarnings.externalResources) || [];
        return !scriptWarnings.hasExternalUrls && external.length === 0;
    };

    // Tombol ending hanya menyatakan intent. Target selalu diambil dari state
    // engine + resolver canonical agar payload renderer tidak dapat memilih target
    // lain, urutan manifest dihormati, side story tidak tersisip, dan chapter
    // terakhir/terkunci tidak membuka chapter apa pun.
    //
    // Pemilik intent diikat di sini, sebelum pipeline sempat menunggu dialog keamanan:
    // penanda sesi, novel/chapter asal, dan `ownerCurrent` dokumen peminta dari
    // pemanggil (host terisolasi atau kanal lama). Novel/chapter ikut dibandingkan
    // karena startPlayChapter memasangnya sebelum proceedToPlayChapter mengganti
    // penanda, dan naskah yang gagal dibaca di sana meninggalkan penanda lama.
    const playNextChapter = async (ownerCurrent) => {
        if (previewManager.isInPreviewMode() || previewManager.isInChapterPreviewMode()) {
            console.log('[VN Engine] Play next chapter diabaikan selama preview.');
            return false;
        }

        const nextChapter = engineCore.getNextChapterSync();
        if (!nextChapter) {
            console.log('[VN Engine] Tidak ada chapter berikutnya yang dapat dimainkan.');
            return false;
        }

        const { currentStoryTitle, currentChapter } = engineCore.getState();
        const session = engineCore.sessionMarker();
        const isIntentCurrent = () => {
            const state = engineCore.getState();
            return engineCore.sessionMarker() === session &&
                state.currentStoryTitle === currentStoryTitle && state.currentChapter === currentChapter &&
                (typeof ownerCurrent !== 'function' || ownerCurrent() === true);
        };
        return playChapterCanonical(currentStoryTitle, nextChapter, { lanjutkanUrutan: true }, isIntentCurrent);
    };
    ipcMain.on('vn-engine:play-next-chapter', async (event) => {
        if (_isolatedSessionRefuses('vn-engine:play-next-chapter')) return;
        await playNextChapter(_senderDocumentOwner(event && event.sender));
    });

    // ---- Engine Ready ----
    // Ikut digerbang: 'ready' dari permukaan yang bukan pemilik sesi sekarang akan
    // mengirim ulang baris milik sesi lain ke jendela yang bukan tujuannya.
    ipcMain.on('vn-engine:ready', _heldContinuation('vn-engine:ready', (event, envelope) => {
        if (!_allowContinuation(event, envelope, 'vn-engine:ready')) return;
        // Namespace state extension yang dipulihkan generasi ini. Save berikutnya
        // dari jendela ini wajib membawa semuanya (extension-state-snapshot.js).
        engineCore.extensionStateSnapshot.noteReady(event && event.sender, envelope);
        console.log('[VN Engine] Renderer siap. Mengirim baris pertama.');
        if (previewManager.isInPreviewMode()) {
            previewManager.getProcessPreviewLabelUpdate()();
        } else {
            continuation.ready();
        }
    }));

    // ---- Request Next Line ----
    ipcMain.on('vn-engine:request-next-line', _heldContinuation('request-next-line', (event, envelope) => {
        if (!_allowContinuation(event, envelope, 'request-next-line')) return;
        if (previewManager.isInPreviewMode()) {
            const state = engineCore.getState();
            if (state.currentVNState.pendingJump) {
                const target = state.currentVNState.pendingJump;
                delete state.currentVNState.pendingJump;
                engineCore.commitChoiceTarget(target);
            } else {
                engineCore.incrementIndex();
            }
            previewManager.getProcessPreviewLabelUpdate()();
            return;
        }
        continuation.next();
    }));

    // ---- Set Variable (dari custom command / minigame) ----
    // Membiarkan command kustom menaruh hasilnya (skor minigame, kata pilihan,
    // teks bebas) langsung ke variabel cerita HIDUP, sehingga dialog berikutnya
    // bisa menginterpolasinya lewat {nama}. Ini jalur yang benar untuk aliran
    // minigame→cerita DALAM chapter yang sama: tanpa round-trip berkas
    // (hub-flags.json + load_hub_flags) yang rawan balapan tulis-vs-baca dan
    // meninggalkan sisa antar-sesi. Command tetap memanggil request-next-line
    // sendiri sesudah invoke ini resolve. Memakai applySetVar yang sama dengan
    // entri `set_var`/`choice.setVariable`, jadi semua operator (=, +=, dst.)
    // konsisten. Return {ok} agar pemanggil bisa await sebelum lanjut.
    ipcMain.handle('vn-engine:set-variable', _heldContinuation('set-variable', (event, { name, op, value, sessionToken } = {}) => {
        // Command async yang selesai sesudah sesinya bubar tidak boleh menaruh
        // hasilnya ke variabel sesi yang sedang berjalan sekarang.
        if (!_allowContinuation(event, { sessionToken }, 'set-variable')) return { ok: false, reason: 'sesi kedaluwarsa' };
        return continuation.setVariable(name, op, value);
    }));

    // ---- Request Prev Line (rollback satu baris) ----
    // Player global: tombol ◀ / scroll-wheel ke atas. Diabaikan diam-diam bila
    // riwayat kosong (baris pertama / terpotong batas choice-custom) atau saat
    // preview label (alur preview punya state juggling sendiri).
    ipcMain.on('vn-engine:request-prev-line', _heldContinuation('request-prev-line', (event, envelope) => {
        if (!_allowContinuation(event, envelope, 'request-prev-line')) return;
        if (previewManager.isInPreviewMode()) return;
        continuation.prev();
    }));

    // ---- Choice Made ----
    ipcMain.on('vn-engine:choice-made', _heldContinuation('choice-made', (event, intent, envelope) => {
        if (!_allowContinuation(event, envelope, 'choice-made')) return;
        if (previewManager.isInPreviewMode()) {
            const state = engineCore.getState();
            const resolved = engineCore.resolveChoiceIntent(intent);
            if (!resolved.ok) {
                console.warn(`[VN Engine] Intent choice preview ditolak: ${resolved.reason}`);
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

                const pw = previewManager.getPreviewWindow();
                if (pw) pw.webContents.send('vn-engine:update-display', autoDialoguePayload);
                state.currentVNState.pendingJump = choice.jump;
                return;
            }

            engineCore.commitChoiceTarget(choice.jump);
            previewManager.getProcessPreviewLabelUpdate()();
            return;
        }

        // === Handler normal (bukan preview) ===
        // Payload dialog otomatis dikirim ke jendela utama apa adanya, tanpa token
        // sesi, sama seperti sebelum langkahnya dipindah ke story-continuation.js.
        continuation.choose(intent, {
            allowLegacyCustom: true,
            sendAutoDialogue: (payload) => {
                const mainWindow = getMainWindow();
                if (mainWindow) mainWindow.webContents.send('vn-engine:update-display', payload);
            }
        });
    }));

    // ---- Text Input Submitted (choice.inputType === 'text') ----
    ipcMain.on('vn-engine:text-input-submitted', _heldContinuation('text-input-submitted', (event, { value } = {}, envelope) => {
        if (!_allowContinuation(event, envelope, 'text-input-submitted')) return;
        continuation.submitText(value);
    }));

    ipcMain.on('vn-engine:preview-label-text-input-submitted', (event, { value } = {}) => {
        continuation.applyTextInput(value);
        previewManager.getProcessPreviewLabelUpdate()();
    });

    // ---- Get History ----
    ipcMain.handle('vn-engine:get-history', async () => {
        return engineCore.getState().vnDialogueHistory;
    });

    // Persetujuan untuk memuat ulang dokumen engine-shim (Ulangi Chapter, Coba Lagi).
    // Persetujuan saat chapter dibuka tidak dipakai lagi: dokumen baru adalah pemuatan
    // kode proyek yang baru. Yang dimuat ulang harus berkas yang SEKARANG dipilih
    // resolver untuk chapter itu; kalau resolver sudah menunjuk berkas lain, reload
    // ditolak tanpa bertanya. `isStillOwned` diikat pemanggil sebelum dialog.
    // Hasil true = izin sudah dipakai untuk reload ini.
    //
    // Cuma dokumen di jendela game. Jendela preview yang memuat berkas chapter tetap
    // memuat ulang tanpa bertanya: preview di luar VN-06 D2 dan memang belum terisolasi.
    const isLegacyGameDocument = (sender) => {
        const win = getMainWindow();
        return !!win && win.webContents === sender && _isLegacyDocument(sender);
    };
    const askLegacyReload = async (sender, storyTitle, chapter, isStillOwned, label) => {
        const source = engineCore.resolveChapterPlayerSource(storyTitle, chapter);
        if (!legacyTrust.isLegacySource(source) || !legacyTrust.samePath(source.filePath, legacyTrust.documentPath(sender))) {
            console.warn(`[Security] ${label} ditolak: dokumen ini bukan lagi player ${storyTitle} / ${chapter}.`);
            return false;
        }
        const latestNavigation = legacyTrust.beginNavigation();
        const owner = _senderDocumentOwner(sender);
        const decision = await legacyTrust.requestTrust({
            dialog, window: getMainWindow(), storyTitle, chapter, source,
            isIntentCurrent: () => latestNavigation() && owner() && isStillOwned(),
            resolveSource: () => engineCore.resolveChapterPlayerSource(storyTitle, chapter)
        });
        return decision.outcome === 'proceed' && legacyTrust.consumeGrant(decision.grant, storyTitle, chapter, source);
    };

    // ---- Replay Chapter ----
    // Tanpa state extension (chapter tanpa extension, extension tanpa state, custom
    // player) perilakunya tetap: state engine direset dan baris pertama dikirim ke
    // dokumen yang sama.
    //
    // Dengan state extension (VN-06 B) dokumen yang sama tidak cukup: instance
    // extension tetap hidup dengan state putaran sebelumnya, dan save sesudah replay
    // menulis skor lama pada indeks 0. Dokumennya dimuat ulang seperti Coba Lagi
    // (lifecycle A, instance bersih, tanpa registry/listener ganda), lalu context
    // chapter yang sama dikirim TANPA blok extensionState: putaran baru mulai dari
    // `initial` tiap namespace, bukan dari save yang kebetulan tercatat pada context itu.
    // Ready, dan baris pertama, baru datang sesudah pemulihan initial selesai di dokumen
    // baru. Reset engine tetap terjadi saat permintaan diterima, seperti sebelumnya;
    // potret yang sedang menunggu ikut gugur bersama kelanjutan yang ditahannya.
    //
    // Pengecualiannya engine-shim (VN-06 D2): memuat ulang dokumennya menjalankan kode
    // proyek lagi, jadi pemain ditanya dulu dan reset baru terjadi sesudah disetujui.
    // Batal atau jawaban basi membiarkan sesi dan dokumen apa adanya.
    const _pendingReplayReload = new Set();
    ipcMain.on('vn-engine:replay-chapter', (event) => {
        if (_isolatedSessionRefuses('vn-engine:replay-chapter')) return;
        console.log('[VN Engine] Mengulang chapter...');
        const sender = event && event.sender;
        const { currentStoryTitle, currentChapter } = engineCore.getState();
        const usable = !!sender && typeof sender.reload === 'function' &&
            !(typeof sender.isDestroyed === 'function' && sender.isDestroyed());
        const record = usable ? engineCore.chapterContextForDocument(sender) : null;
        const reboot = !!record && record.context.storyTitle === currentStoryTitle &&
            record.context.chapter === currentChapter && engineCore.extensionStateSnapshot.needsSnapshot(sender);
        if (reboot && (_replacedDocuments.has(sender.id) || _pendingReplayReload.has(sender.id))) {
            console.log('[VN Engine] Ulangi Chapter untuk jendela ini sedang berjalan; permintaan berikutnya diabaikan.');
            return;
        }
        if (reboot && !previewManager.isEmbeddedPlaythroughSender(sender) && isLegacyGameDocument(sender)) {
            const session = engineCore.sessionMarker();
            _pendingReplayReload.add(sender.id);
            askLegacyReload(sender, currentStoryTitle, currentChapter,
                () => engineCore.sessionMarker() === session && engineCore.chapterContextForDocument(sender) === record,
                'Ulangi Chapter')
                .then((granted) => {
                    _pendingReplayReload.delete(sender.id);
                    if (!granted) return;
                    engineCore.resetState();
                    reloadPlayer();
                }, (error) => {
                    _pendingReplayReload.delete(sender.id);
                    console.error('[VN Engine] Persetujuan Ulangi Chapter gagal:', error);
                });
            return;
        }
        engineCore.resetState();
        if (!reboot) {
            engineCore.processAndSendVNUpdate();
            return;
        }

        // Preview Live: editor memulai playthrough baru sendiri tiap webview selesai
        // dimuat (sama dengan Coba Lagi), jadi main cuma memuat ulang permukaannya.
        if (previewManager.isEmbeddedPlaythroughSender(sender)) {
            console.log('[VN Engine] Ulangi Chapter dengan state extension: memuat ulang permukaan preview Live.');
            _pendingReplayReload.add(sender.id);
            sender.once('did-finish-load', () => { _pendingReplayReload.delete(sender.id); });
            sender.reload();
            return;
        }
        reloadPlayer();

        function reloadPlayer() {
            const context = Object.assign({}, record.context);
            delete context.extensionState;
            const binding = {
                url: sender.getURL(),
                sessionId: previewManager.currentSessionId(),
                session: engineCore.sessionMarker()
            };
            _replacedDocuments.add(sender.id);
            sender.once('did-finish-load', () => {
                _replacedDocuments.delete(sender.id);
                if (sender.isDestroyed()) return;
                const sameSession = sender.getURL() === binding.url &&
                    previewManager.currentSessionId() === binding.sessionId &&
                    engineCore.sessionMarker() === binding.session;
                if (!sameSession) {
                    console.warn('[VN Engine] Ulangi Chapter dibatalkan: sesi sudah berganti selagi dokumen baru dimuat.');
                    return;
                }
                engineCore.sendChapterContext(sender, context, record.prelude);
            });
            console.log(`[VN Engine] Ulangi Chapter dengan state extension: memuat ulang player untuk ${context.storyTitle} / ${context.chapter}.`);
            sender.reload();
        }
    });

    // ---- Coba Lagi boot extension: dokumen player baru, context yang sama ----
    //
    // Player meminta ini dari layar "Extension cerita gagal disiapkan". Memuat
    // ulang berkas extension di dokumen yang sama tidak cukup: `let`/`const`/`class`
    // top-level dari percobaan yang gagal masih ada di realm itu. Dokumennya yang
    // dimuat ulang, lalu context yang SAMA dikirim lagi seperti jalur play-chapter
    // mengirimnya sesudah did-finish-load. State naskah tidak disentuh sama sekali:
    // ready belum pernah terkirim untuk boot yang gagal, jadi posisi di sini masih
    // posisi yang dituju (awal chapter, atau entri hasil muat save).
    //
    // Yang dikirim ulang adalah catatan main sendiri untuk pengirim itu
    // (core.sentChapterContextFor), bukan context yang disebut renderer. Renderer
    // cuma menyebut chapter mana yang gagal, dan sebutan itu harus cocok dengan
    // catatannya. Pengirim yang tidak pernah menerima context dari main, atau yang
    // catatannya milik sesi yang sudah lewat, ditolak tanpa memuat ulang apa pun.
    //
    // Ikatan itu diperiksa lagi saat dokumen baru selesai dimuat. Kalau sesinya
    // berganti di antaranya (chapter lain dimulai, chapter yang sama dimulai ulang,
    // preview mengambil alih, jendelanya pindah halaman), context lama tidak dikirim:
    // yang memulai sesi baru mengirim context miliknya sendiri.
    const _pendingBootRetry = new Set();
    ipcMain.handle('vn-engine:retry-boot', (event, { context } = {}) => {
        const sender = event && event.sender;
        if (!sender || typeof sender.reload !== 'function' || sender.isDestroyed()) {
            return { ok: false, reason: 'jendela player tidak tersedia.' };
        }
        if (!_allowContinuation(event, undefined, 'retry-boot')) {
            return { ok: false, reason: 'jendela ini bukan pemilik sesi yang sedang berjalan.' };
        }
        const record = engineCore.sentChapterContextFor(sender);
        if (!record || !context || typeof context !== 'object' ||
            context.storyTitle !== record.context.storyTitle || context.chapter !== record.context.chapter) {
            return { ok: false, reason: 'chapter yang gagal sudah bukan chapter yang sedang berjalan.' };
        }
        if (_pendingBootRetry.has(sender.id)) return { ok: true };

        // Preview Live memulai playthrough baru sendiri tiap kali webview-nya selesai
        // dimuat. Context dari sini akan menjadi context kedua untuk dokumen yang sama.
        if (previewManager.isEmbeddedPlaythroughSender(sender)) {
            console.log('[VN Engine] Coba Lagi boot: memuat ulang permukaan preview Live.');
            _pendingBootRetry.add(sender.id);
            sender.once('did-finish-load', () => { _pendingBootRetry.delete(sender.id); });
            sender.reload();
            return { ok: true };
        }

        const binding = {
            url: sender.getURL(),
            sessionId: previewManager.currentSessionId(),
            index: engineCore.getState().currentVNIndex,
            record
        };
        // engine-shim: dokumen baru = kode proyek dijalankan lagi (VN-06 D2).
        if (isLegacyGameDocument(sender)) {
            _pendingBootRetry.add(sender.id);
            const stillOwned = () => previewManager.currentSessionId() === binding.sessionId &&
                engineCore.sentChapterContextFor(sender) === binding.record &&
                engineCore.getState().currentVNIndex === binding.index;
            return askLegacyReload(sender, record.context.storyTitle, record.context.chapter, stillOwned, 'Coba Lagi')
                .then((granted) => {
                    _pendingBootRetry.delete(sender.id);
                    return granted ? reloadPlayer() : { ok: false, reason: 'kode proyek novel tidak dijalankan ulang.' };
                }, (error) => {
                    _pendingBootRetry.delete(sender.id);
                    console.error('[VN Engine] Persetujuan Coba Lagi gagal:', error);
                    return { ok: false, reason: 'persetujuan kode proyek gagal ditanyakan.' };
                });
        }
        return reloadPlayer();

        function reloadPlayer() {
            _pendingBootRetry.add(sender.id);
            sender.once('did-finish-load', () => {
                _pendingBootRetry.delete(sender.id);
                if (sender.isDestroyed()) return;
                const sameSession = sender.getURL() === binding.url &&
                    previewManager.currentSessionId() === binding.sessionId &&
                    engineCore.sentChapterContextFor(sender) === binding.record &&
                    engineCore.getState().currentVNIndex === binding.index;
                if (!sameSession) {
                    console.warn('[VN Engine] Coba Lagi boot dibatalkan: sesi sudah berganti selagi dokumen baru dimuat.');
                    return;
                }
                engineCore.sendChapterContext(sender, binding.record.context, binding.record.prelude);
            });
            console.log(`[VN Engine] Coba Lagi boot: memuat ulang player untuk ${record.context.storyTitle} / ${record.context.chapter}.`);
            sender.reload();
            return { ok: true };
        }
    });

    // ---- Get Next Chapter ----
    ipcMain.handle('get-next-chapter', async () => {
        return engineCore.getNextChapterSync();
    });

    // ---- Transition selesai (dari label dengan background) ----
    ipcMain.on('vn-engine:transition-done', _heldContinuation('transition-done', (event, envelope) => {
        if (!_allowContinuation(event, envelope, 'transition-done')) return;
        continuation.transitionDone();
    }));

    // ---- Jawaban potret state extension dari player (VN-06 B) ----
    // Pengirim, frame, sesi, dan generasinya dinilai extension-state-snapshot.js;
    // jawaban yang tidak cocok dengan permintaan mana pun diabaikan di sana.
    ipcMain.on('vn-engine:extension-state-reply', (event, reply) => {
        engineCore.extensionStateSnapshot.handleReply(event, reply);
    });

    // ---- Kembali ke Hub (dari player, setelah chapter selesai) ----
    const returnToHub = (storyTitle) => {
        // Blokir return-to-hub saat chapter preview aktif
        if (previewManager.isInChapterPreviewMode()) {
            console.log('[IPC] return-to-hub diblokir: sedang dalam chapter preview mode.');
            return false;
        }
        // Snapshot variabel sesi terakhir → story-vars.json (dibaca hub via
        // VNHub.getStoryVars()) sebelum window berpindah ke hub.
        engineCore.persistStoryVars('return-to-hub');
        const mainWindow = getMainWindow();
        if (!mainWindow) return false;
        returnToNovelHub(storyTitle, mainWindow);
        return true;
    };
    ipcMain.on('vn-engine:return-to-hub', (event, { storyTitle }) => {
        returnToHub(storyTitle);
    });

    // ---- Buka Hub Novel (dari vnManager, saat play novel) ----
    ipcMain.on('vn-engine:open-novel-hub', (event, { storyTitle }) => {
        const mainWindow = getMainWindow();
        if (mainWindow) {
            // Target viewport diterapkan DI SINI, bukan di `returnToNovelHub`.
            // Fungsi itu dipakai bersama oleh `vn-engine:return-to-hub`, jadi
            // menaruhnya di sana berarti menegaskan ulang ukuran window tiap kali
            // pemain kembali dari chapter — melawan pemain yang sudah menarik
            // window sendiri di tengah permainan. Satu penerapan per sesi novel.
            try {
                const safe = String(storyTitle || '').replace(/[\\/]/g, '');
                if (safe) {
                    const target = targetViewport.dariNovel(path.join(visualNovelsDirectory, safe));
                    if (!target.bawaan) hostViewport.terapkan(mainWindow, target);
                }
            } catch (e) {
                // Ukuran window tidak boleh jadi alasan sebuah novel gagal dibuka.
                console.warn('[IPC] Target viewport dilewati:', e.message);
            }
            returnToNovelHub(storyTitle, mainWindow);
        }
    });

    // ---- i18n: set/get bahasa aktif (dipakai UI Settings Hub via VNHub.settings) ----
    // Engine memilih script.<lang>.json saat memuat chapter (lihat core.resolveLocalizedScriptPath).
    ipcMain.on('vn-engine:set-language', (event, code) => {
        engineCore.setLanguage(code);
    });
    ipcMain.handle('vn-engine:get-language', async () => {
        return engineCore.getLanguage();
    });

    // ---- Keluar dari Hub, kembali ke VN Manager (daftar novel) ----
    const exitToManager = () => {
        const mainWindow = getMainWindow();
        if (!mainWindow) return false;
        // Kembalikan ukuran window ke keadaan sebelum novel memintanya.
        // TANPA ini, panel Options (yang membaca ukuran window yang SEDANG
        // BERLAKU) akan menampilkan ukuran pilihan novel, dan tombol Apply
        // menjadikannya preferensi tersimpan pemain. Itu mencuri setting
        // orang tanpa satu pun dialog.
        hostViewport.pulihkan(mainWindow);
        _lastPlayed = null; // jangan bocorkan sinyal return ke hub novel berikutnya
        const vnManagerPath = path.join(path.dirname(__dirname), 'aset', 'game', 'vnManager.html');
        mainWindow.loadFile(vnManagerPath);
        console.log('[VN Engine] Kembali ke VN Manager dari hub.');
        return true;
    };
    ipcMain.on('vn-engine:exit-to-manager', () => {
        exitToManager();
    });

    // ---- Open in external editor / folder ----
    // =============================================
    // DETEKTOR STALL — lihat vn-engine/stall-detector.js untuk alasannya.
    //
    // Log ditaruh di folder aplikasi (bukan userData) supaya user bisa
    // menemukannya dan mengirimkannya tanpa dipandu mencari folder tersembunyi.
    // Renderer melapor lewat IPC; main mendeteksi utasnya sendiri.
    // =============================================
    (function pasangDetektorStall() {
        const { buatDetektor } = require('./stall-detector');
        const dirLog = path.join(path.dirname(__dirname), 'logs');
        const berkas = path.join(dirLog, 'stall.log');

        function tulis(rec) {
            try {
                if (!fs.existsSync(dirLog)) fs.mkdirSync(dirLog, { recursive: true });
                const kerja = (rec.sedangBerjalan || []).map((m) => m.nama).join(' > ') || '(tak ada penanda)';
                fs.appendFileSync(berkas,
                    `${rec.waktu}  ${String(rec.utas).padEnd(9)} ${String(rec.stallMs).padStart(6)}ms  ${kerja}\n`,
                    'utf-8');
            } catch (e) { /* log yang gagal jangan pernah menjatuhkan aplikasi */ }
        }

        const det = buatDetektor({ utas: 'main', lapor: tulis });
        det.mulai();
        // Diekspos supaya jalur main yang berat bisa menandai dirinya.
        module.exports._stall = det;

        ipcMain.on('stall:report', (event, rec) => {
            if (rec && typeof rec === 'object') tulis(rec);
        });

        // Jejak preview: dicatat di berkas yang SAMA supaya urutannya terbaca
        // bersama stall — "webContents naik jadi 7, lalu stall 9600 ms" adalah
        // satu cerita, dan memisahkannya ke dua berkas menyembunyikan itu.
        const { webContents, app: electronApp } = require('electron');
        ipcMain.on('preview:rebuilt', (event, info) => {
            try {
                // TOTAL saja menyesatkan. Log sesi user menunjukkan garis dasar
                // 620–806 MB SEBELUM apply pertama, dan pertambahan tiap reload
                // hanya ~10 MB — artinya yang membunuh bukan preview-nya,
                // melainkan siapa pun yang sudah memegang ratusan MB itu.
                // Aplikasi ini juga menampung webview YouTube Music (`[KELUAR
                // dari YT Music]` di log navigasi), jadi tersangkanya banyak.
                //
                // Memori diambil per-PROSES lalu disambungkan ke webContents
                // lewat `getOSProcessId()` — hanya dengan begitu angkanya bisa
                // menyebut NAMA, bukan sekadar jumlah.
                const metrik = {};
                (electronApp.getAppMetrics() || []).forEach((m) => {
                    metrik[m.pid] = Math.round(((m.memory && m.memory.workingSetSize) || 0) / 1024);
                });

                const baris = [];
                let total = 0;
                webContents.getAllWebContents().forEach((c) => {
                    let pid = 0, url = '';
                    try { pid = c.getOSProcessId(); } catch (e) {}
                    try { url = c.getURL(); } catch (e) {}
                    const mb = metrik[pid] || 0;
                    total += mb;
                    // URL dipendekkan dari BELAKANG: bagian yang membedakan
                    // (nama berkas/host) ada di ujung, bukan di awal.
                    const pendek = url.length > 52 ? '…' + url.slice(-52) : (url || '(kosong)');
                    baris.push(`      pid=${String(pid).padEnd(6)} ${String(mb).padStart(5)} MB  ${pendek}`);
                });

                // Ukuran DOM editor dikirim renderer — `workingSetSize` di sini
                // TIDAK melihat heap Oilpan tempat objek DOM tinggal (terukur:
                // 199 MB vs 455 MB yang dilaporkan GC untuk proses yang sama).
                const d = (info && info.dom) || {};
                // `node` hanya menghitung DOM yang MASIH TERPASANG. Heap Oilpan
                // 457 MB dengan 1120 node terpasang membuktikan yang menumpuk
                // adalah DOM TERLEPAS — jadi hitungan jalur render di bawah yang
                // menunjuk siapa membangun-lalu-membuangnya.
                const r = d.render || {};
                const domBaris = (d.node !== undefined)
                    ? `      editor: node=${d.node} · webview=${d.webview}` +
                      (d.jsHeapMB !== undefined ? ` · jsHeapMB=${d.jsHeapMB}` : '') +
                      `\n      render: cssVars=${r.cssVars || 0} · template=${r.template || 0}` +
                      ` · initPreview=${r.initPreview || 0}`
                    : '      editor: (ukuran DOM tak terbaca)';

                tulis({
                    utas: 'preview',
                    waktu: new Date().toISOString(),
                    stallMs: total,
                    sedangBerjalan: [{ nama:
                        `${(info && info.jenis) || '?'} · webContents=${baris.length} · totalMB=${total}\n` +
                        domBaris + '\n' + baris.join('\n') }],
                });
            } catch (e) { /* diagnostik tak boleh menjatuhkan aplikasi */ }
        });
        ipcMain.handle('stall:log-path', async () => ({ path: berkas, ada: fs.existsSync(berkas) }));
    })();

    ipcMain.handle('open-in-external-editor', async (event, { novelTitle, editor }) => {
        const novelPath = path.join(visualNovelsDirectory, novelTitle);
        if (!fs.existsSync(novelPath)) {
            return { success: false, message: 'Folder novel tidak ditemukan.' };
        }
        // Validate novelPath stays within visualNovelsDirectory
        const resolvedNovel = path.resolve(novelPath);
        if (!isPathSafe(resolvedNovel, visualNovelsDirectory)) {
            return { success: false, message: 'Path tidak valid.' };
        }
        if (resolvedNovel.includes('"')) {
            return { success: false, message: 'Path mengandung karakter tidak valid.' };
        }
        try {
            if (editor === 'vscode') {
                const { exec } = require('child_process');
                exec(`code "${resolvedNovel}"`);
            } else {
                shell.openPath(resolvedNovel);
            }
            return { success: true };
        } catch (err) {
            return { success: false, message: err.message };
        }
    });

    // ---- Preview Hub / Player ----
    // `success` di sini berarti jendela preview terbuka, bukan hub lokal tersimpan.
    // Materialisasi yang ditahan lock jatuh ke renderer global baca-saja (lihat
    // openHubPreview).
    ipcMain.handle('vn-engine:preview-hub', async (event, { novelTitle, hubConfig, metaData }) => {
        try {
            const safeTitle = sanitizePathComponent(novelTitle);
            previewManager.openHubPreview(safeTitle, hubConfig, visualNovelsDirectory, metaData,
                { writeScope: _localHubScope });
            return { success: true };
        } catch (err) {
            return { success: false, message: err.message };
        }
    });

    ipcMain.handle('vn-engine:preview-player', async (event, { novelTitle, playerProfile, chapterName }) => {
        try {
            const safeTitle = sanitizePathComponent(novelTitle);
            const safeChapter = chapterName ? sanitizePathComponent(chapterName) : null;
            previewManager.openPlayerPreview(safeTitle, playerProfile, visualNovelsDirectory, safeChapter);
            return { success: true };
        } catch (err) {
            return { success: false, message: err.message };
        }
    });

    ipcMain.handle('vn-engine:push-hub-config', async (event, { config }) => {
        previewManager.pushHubConfig(config);
        return { success: true };
    });

    ipcMain.handle('vn-engine:push-hub-meta', async (event, { metaData }) => {
        previewManager.pushHubMeta(metaData);
        return { success: true };
    });

    // J3: teruskan status penerima apa adanya — `success` menyatakan handler
    // berjalan, `delivered` menyatakan ada/tidaknya jendela yang menerima.
    ipcMain.handle('vn-engine:push-player-config', async (event, { config, refreshCss } = {}) => {
        const res = previewManager.pushPlayerConfig(config, { refreshCss }) || {};
        return { success: true, delivered: res.delivered === true, reason: res.reason };
    });

    // Resolver SATU untuk runtime engine, preview editor, dan custom player.
    // Default: baseline engine -> novel -> chapter. Theme chapter hasil menerapkan
    // template dapat membawa `@vn-theme-cascade: replace-novel`; dalam mode itu
    // baseline + chapter tetap dimuat tetapi novel dilewati. Tanpa marker perilaku
    // overlay lama dipertahankan untuk file buatan kreator.
    ipcMain.handle('vn-engine:resolve-effective-css', async (event, { storyTitle, chapter } = {}) => {
        const out = {};
        const root = path.dirname(__dirname);

        // PREVIEW EDITOR: target yang sedang disunting menentukan berkas mana yang
        // dirender, bukan chapter yang kebetulan diputar playthrough.
        //
        // Hanya berlaku untuk webContents yang TERDAFTAR sebagai preview editor
        // (lihat setPreviewThemeScope di preview-manager). Runtime sungguhan tak
        // pernah ada di peta itu, jadi jawabannya tak pernah berubah untuk pemain —
        // dan itu syarat mutlak: preview boleh berbohong soal chapter mana yang
        // dipakai, runtime tidak boleh berbohong sama sekali.
        const scopePreview = previewManager.getPreviewThemeScope(event.sender && event.sender.id);
        if (scopePreview && scopePreview.storyTitle === storyTitle) {
            chapter = scopePreview.chapter || '';
            out.previewScopeApplied = true;
        }

        try {
            // G2 (audit): baseline `themes/default/theme.css` diikutkan supaya custom
            // player mendapat lapisan yang SAMA dengan engine (engine memuatnya lewat
            // <link> statis di player.html).
            //
            // N5: parameter `theme` DICABUT. Tema tak lagi berupa mode yang dipilih
            // dari JSON — kosmetik non-baseline hidup di `theme.css` milik kreator,
            // yang justru dua baris di bawah ini. Yang tersisa cuma baseline.
            const target = storyTitle
                ? resolveNovelChapterPath(visualNovelsDirectory, storyTitle, chapter || '')
                : { novelDir: null, chapterDir: null };
            const resolved = resolveEffectiveThemeFiles({
                engineThemePath: path.join(root, 'vn-player', 'themes', 'default', 'theme.css'),
                novelDir: target.novelDir,
                chapterDir: target.chapterDir
            });
            if (resolved.themePath) out.themeUrl = toVersionedFileUrl(resolved.themePath);
            if (resolved.novelPath) out.novelUrl = toVersionedFileUrl(resolved.novelPath);
            if (resolved.chapterPath) out.chapterUrl = toVersionedFileUrl(resolved.chapterPath);
            out.cascadeMode = resolved.cascadeMode;
            out.novelSkipped = resolved.novelSkipped;
        } catch (e) { /* abaikan */ }
        return out;
    });

    // Pintu yang sama untuk host player terisolasi (VN-06 C2): operasi bernama di
    // sana memanggil fungsi ini langsung, bukan meneruskan amplop ke kanal lama.
    return Object.freeze({
        playChapter: playChapterCanonical,
        playNextChapter,
        returnToHub,
        exitToManager,
        networkAllowedWithoutPrompt
    });
}

// Helper — mulai play chapter (setelah security check)
// Chapter engine-shim/custom butuh izin persetujuan kode proyek di `opsi.legacyTrust`
// (VN-06 D2). Diperiksa di sini SEBELUM izin internet, RPC, dan state disentuh;
// core memeriksanya lagi dan memakainya. Mengembalikan false bila ditolak.
function startPlayChapter(storyTitle, chapter, allowInternet, deps, opsi = {}) {
    const { getMainWindow, updateRpcActivity, visualNovelsDirectory } = deps;
    const mainWindow = getMainWindow();

    const playerSource = engineCore.resolveChapterPlayerSource(storyTitle, chapter);
    if (legacyTrust.isLegacySource(playerSource) &&
        !legacyTrust.grantCovers(opsi.legacyTrust, storyTitle, chapter, playerSource)) {
        console.warn(`[Security] ${storyTitle} / ${chapter} tidak dimulai: ${playerSource.kind} butuh persetujuan ` +
            'kode proyek yang cocok dengan chapter dan berkas player ini.');
        return false;
    }

    // Store permission
    const novelKey = `${storyTitle}::${chapter}`;
    novelSecurityPermissions[novelKey] = { allowInternet };

    // Update Discord RPC
    if (updateRpcActivity) {
        // Gambar besar milik novel (opsional). Dikirim apa adanya —
        // `sanitizeRpcLargeImage()` di main.js tetap gerbang terakhirnya, sama
        // seperti untuk cover musik. URL yang ditolak di sana jatuh ke ikon
        // bawaan, jadi kegagalan di sini tidak pernah merusak apa pun.
        updateRpcActivity({
            details: `Bermain: ${storyTitle}`,
            state: `Chapter: ${chapter}`,
            largeImageKey: _gambarRpcNovel(storyTitle)
        });
    }

    // Set state di core
    engineCore.setState({
        currentStoryTitle: storyTitle,
        currentChapter: chapter
    });

    // Catat chapter ini agar saat kembali ke hub, VNHub bisa memancarkan
    // event 'vnhub:chapter-return' (lifecycle onChapterReturn).
    _lastPlayed = { storyTitle, chapter };

    // Masuk ke proses play
    return engineCore.proceedToPlayChapter(storyTitle, chapter, allowInternet, opsi) !== false;
}

// Helper — kembali ke novel hub.
// Prinsip: SELALU boot file hub milik novel sendiri. Urutan:
//   hub.html (code-first, bridge) → index.html (legacy self-contained) → VN Manager.
// Novel "generated" lama tanpa file lokal di-materialisasi dulu (ensureLocalHub →
// scaffold hub.html dari hub-config). novel-hub.html global TIDAK lagi di-boot.
function returnToNovelHub(storyTitle, mainWindow) {
    if (!mainWindow) return;

    // Status Discord untuk layar Hub novel. Dipasang di sini — bukan hanya saat
    // chapter dimulai — karena dua alasan: pemain yang masih memilih chapter pun
    // sedang berada "di dalam" novel itu, dan tanpa ini status akan mandek
    // menyebut chapter yang sudah ditinggalkan setelah pemain kembali ke Hub.
    // Throttle global SET_ACTIVITY di main.js yang menjaga frekuensinya.
    if (_updateRpc) {
        try {
            _updateRpc({
                details: `Menjelajah: ${storyTitle}`,
                state: 'Di menu novel',
                largeImageKey: _gambarRpcNovel(storyTitle)
            });
        } catch (e) { /* RPC tak boleh jadi alasan hub gagal dibuka */ }
    }

    // Clear security permissions saat keluar dari chapter
    for (const key of Object.keys(novelSecurityPermissions)) {
        if (key.startsWith(`${storyTitle}::`)) {
            delete novelSecurityPermissions[key];
        }
    }

    // Akar perakitan, akar yang sama dengan lock materialisasi di bawah. Di produk ini
    // folder aplikasi yang sama persis; path yang dirakit ulang dari __dirname akan
    // ditolak scope sebagai luar akar begitu perakitnya memakai akar lain.
    const novelPath = path.join(_visualNovelsDir, storyTitle);
    const metaPath = path.join(novelPath, 'novel-meta.json');
    const newHubPath = path.join(path.dirname(__dirname), 'aset', 'game', 'hub-templates', '_global', 'novel-hub.html');
    const hubConfigData = readHubConfig(novelPath);

    // Materialisasi hub lokal bila novel generated lama belum punya hub.html/index.html.
    // Ditahan = tidak ada yang ditulis. Resolver di bawah lalu jatuh ke renderer global
    // yang baca-saja, dan materialisasinya dicoba lagi saat hub dibuka berikutnya.
    try {
        const local = hubScaffolder.ensureLocalHub(novelPath, hubConfigData,
            { title: storyTitle, scope: _localHubScope });
        if (local && local.refusal) console.warn('[VN Engine] ' + local.refusal.message);
    } catch (err) {
        console.error('[VN Engine] ensureLocalHub gagal (lanjut pakai fallback):', err);
    }

    const source = resolveHubSource(novelPath, newHubPath, hubConfigData);

    // Konsumsi sinyal "baru kembali dari chapter" (hanya bila untuk novel yang sama),
    // lalu bersihkan agar tidak bocor ke pembukaan hub berikutnya.
    const returnedFromChapter = (_lastPlayed && _lastPlayed.storyTitle === storyTitle)
        ? _lastPlayed.chapter : null;
    _lastPlayed = null;

    if (!source.filePath || !fs.existsSync(source.filePath)) {
        mainWindow.loadFile(path.join(path.dirname(__dirname), 'aset', 'game', 'vnManager.html'));
        console.log('[VN Engine] Hub tidak ditemukan, kembali ke VN Manager');
        return;
    }

    const sendContext = () => {
        try {
            const metaData = readNovelMeta(metaPath);
            mainWindow.webContents.send('vn-engine:set-hub-context', {
                storyTitle,
                novelPath: novelPath.replace(/\\/g, '/'),
                metaData,
                hubConfig: hubConfigData,
                returnedFromChapter
            });
        } catch (err) {
            console.error('[VN Engine] Gagal mengirim hub context:', err);
        }
    };

    console.log(`[VN Engine] Memuat ${source.kind} Hub: ${source.filePath}`);
    mainWindow.loadFile(source.filePath);

    mainWindow.webContents.once('did-finish-load', () => {
        if (source.useBridge) {
            // Hub code-first: inject bridge API + shared runtime, lalu kirim context.
            try {
                const jsDir = path.join(path.dirname(__dirname), 'vn-player', 'js');
                const bridgeCode = fs.readFileSync(path.join(jsDir, 'vn-hub-api.js'), 'utf-8');
                const runtimeCode = fs.readFileSync(path.join(jsDir, 'vn-hub-runtime.js'), 'utf-8');
                mainWindow.webContents.executeJavaScript(bridgeCode + '\n;\n' + runtimeCode)
                    .then(sendContext)
                    .catch(err => console.error('[VN Engine] Gagal inject bridge API:', err));
            } catch (err) {
                console.error('[VN Engine] Error saat setup hub kustom:', err);
            }
        } else {
            // Hub legacy index.html (self-contained) / fallback global: context dikirim
            // (diabaikan dengan aman oleh hub legacy yang tidak memakainya).
            sendContext();
        }
    });
}

// Helper — baca novel-meta.json dengan aman
function readNovelMeta(metaPath) {
    try {
        if (fs.existsSync(metaPath)) {
            const metaData = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
            const novelPath = path.dirname(metaPath);
            if (!metaData.cover && fs.existsSync(novelPath)) {
                metaData.cover = fs.readdirSync(novelPath).find(file =>
                    /^cover\.(jpg|jpeg|png|webp|gif)$/i.test(file)
                ) || '';
            }
            // UX-A07b: pindai ekstensi nyata, bukan menebak video.mp4 — novel yang
            // video promosinya WebM dulu dianggap tak punya video sama sekali.
            if (!metaData.promotionalVideo && fs.existsSync(novelPath)) {
                metaData.promotionalVideo = fs.readdirSync(novelPath).find(file =>
                    /^video\.(mp4|webm)$/i.test(file)
                ) || '';
            }
            return metaData;
        }
    } catch (err) {
        console.error('[VN Engine] Gagal parse novel-meta.json:', err);
    }
    return {};
}

// Helper — baca hub-config.json dengan aman, merge dengan default
function readHubConfig(novelFolderPath) {
    const defaultConfig = {
        hubType: 'default',
        hubModeConfirmed: false,
        bootSequence: [],
        warningScreen: { enabled: false, text: '', style: 'default' },
        menu: { bgm: '', layout: '', items: [], background: { type: '', src: '' } },
        chapterConfig: {}
    };
    try {
        const configPath = path.join(novelFolderPath, 'hub-config.json');
        if (fs.existsSync(configPath)) {
            const fileData = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
            return { ...defaultConfig, ...fileData };
        }
    } catch (err) {
        console.error('[VN Engine] Gagal parse hub-config.json:', err);
    }
    return defaultConfig;
}

module.exports = { registerHandlers };
