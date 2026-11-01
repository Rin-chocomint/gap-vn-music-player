/**
 * VN Player — Init
 * Bootstrap file — menginisialisasi semua modul dan mendaftarkan IPC listeners.
 * File ini harus di-load terakhir setelah semua modul lain sudah tersedia.
 */

(() => {
    // Transport dari engine-port.js (VN-06 C2). Tanpa port (harness lama yang memuat
    // modul ini sendirian) jatuh ke ipcRenderer dokumen ber-Node seperti dulu.
    const { ipcRenderer } = (typeof VNEnginePort !== 'undefined') ? VNEnginePort : require('electron');
    const isolated = typeof VNEnginePort !== 'undefined' && VNEnginePort.isolated === true;
    const { dom, state } = VNState;

    // Track semua IPC listeners
    const _ipcListeners = new Map();

    function registerIPCListener(channel, handler) {
        // Remove old listener jika ada
        if (_ipcListeners.has(channel)) {
            ipcRenderer.removeListener(channel, _ipcListeners.get(channel));
        }
        
        // Register new listener
        ipcRenderer.on(channel, handler);
        _ipcListeners.set(channel, handler);
    }

    // Cleanup function
    function cleanupIPCListeners() {
        _ipcListeners.forEach((handler, channel) => {
            ipcRenderer.removeListener(channel, handler);
        });
        _ipcListeners.clear();
    }

    // Dokumen tak terlihat = waktu cerita berhenti. Yang dipakai `document.hidden`
    // (jendela diminimalkan, tab tersembunyi), BUKAN kehilangan fokus. Preview di
    // editor berjalan dalam webview yang hampir selalu tidak fokus selagi kreator
    // mengetik di panel sebelahnya; menjeda pada blur berarti preview membeku
    // permanen tanpa satu pun pesan. Kebijakan lengkapnya ada di lifecycle.js.
    //
    // Keadaan dibaca ulang dari `document.hidden` tiap kejadian, bukan dihitung
    // dari urutan hide/show. Bookkeeping yang salah hitung sekali akan meninggalkan
    // cerita terkunci selamanya, dan tak ada satu pun pesan yang menunjukkannya.
    function sinkronkanJedaVisibilitas() {
        VNLifecycle.setPause('tersembunyi', !!document.hidden);
    }
    document.addEventListener('visibilitychange', sinkronkanJedaVisibilitas);
    // Dibaca sekali di sini juga, bukan cuma menunggu kejadian berikutnya. Dokumen
    // bisa SUDAH tersembunyi saat modul ini dimuat: jendela yang dibuka dalam
    // keadaan minimal, atau webview preview yang belum ditampilkan editor. Menunggu
    // visibilitychange berarti kelanjutan otomatis sempat berjalan di layar yang
    // tidak dilihat siapa pun, dan tak ada kejadian yang akan datang membetulkannya
    // selama keadaannya memang tidak berubah.
    sinkronkanJedaVisibilitas();

    // Register cleanup
    window.addEventListener('beforeunload', cleanupIPCListeners);
    // Dokumen ditutup (ganti chapter, kembali ke hub, tutup preview). Pekerjaan
    // tertunda yang tersisa dibuang di sini supaya tak ada callback yang menyala
    // di atas dokumen yang sudah setengah dibongkar.
    window.addEventListener('beforeunload', () => VNLifecycle.dispose());
    // Pembersih milik extension ikut dijalankan, sekali. Boot yang masih menunggu
    // (dialog persetujuan, init extension) dicabut haknya lebih dulu.
    window.addEventListener('beforeunload', () => {
        bootState = 'disposed';
        clearTimeout(bootNoticeTimer);
        VNExtensionLoader.dispose();
    });

    // Built-in transitions dan extensions sudah self-register via VNRegistry

    // Root engine (folder vn-player/). Untuk player global `__dirname` sudah benar,
    // TAPI untuk engine-shim (audit E1) dokumen hidup di folder CHAPTER sehingga
    // `__dirname` menunjuk ke sana — path themes/<x>/theme.css akan meleset.
    // Main mengirim `enginePath` di set-chapter-context; nilai itu dipakai bila ada.
    // Dokumen terisolasi tidak punya `__dirname` sama sekali.
    let ENGINE_DIR = (typeof __dirname !== 'undefined') ? __dirname : '';

    // === HELPER: RESOLVE PATH ASET ===
    // Karena player.html sekarang di vn-player/, path aset relatif dari chapter
    // tidak bisa langsung dipakai. Fungsi ini prepend basePath ke path relatif.
    //
    // Player terisolasi tidak memakai file:// sama sekali: aset diminta lewat
    // `vn-player://player/novel/...`, yang cuma melayani folder novel aktif.
    // Rujukan file:// absolut di naskah tetap dikembalikan apa adanya, dan di sana
    // memang ditolak Chromium.
    window.resolveAssetPath = function(relativePath) {
        if (!relativePath) return '';
        if (isolated) return VNEnginePort.assetUrl(relativePath);
        // Skip kalau sudah absolute URL atau data URI
        if (relativePath.startsWith('file://') || 
            relativePath.startsWith('http://') || 
            relativePath.startsWith('https://') ||
            relativePath.startsWith('data:') ||
            relativePath.startsWith('blob:')) {
            return relativePath;
        }
        // Prepend base path dari chapter folder
        if (state.basePath) {
            return `file:///${state.basePath}/${relativePath}`;
        }
        return relativePath;
    };

    // === BOOT CHAPTER: cerita mulai sesudah extension benar-benar siap ===
    //
    // Keadaan: 'idle' (belum pernah menerima chapter context; preview per-scene
    // editor hidup di sini), 'loading', 'ready', 'failed', 'disposed'.
    //
    // Main mengirim baris pertama tepat sesudah 'vn-engine:ready', jadi 'ready' di
    // sini berarti izin cerita mulai. Ia dikirim sekali per boot yang berhasil,
    // hanya untuk generasi yang masih aktif, sesudah loader menyatakan semua
    // extension siap atau pemain sendiri memilih lanjut tanpa yang gagal. Dulu
    // loader dibalap timeout empat detik yang RESOLVE: pemain yang masih membaca
    // dialog persetujuan mendapati cerita sudah jalan, dan command pertama milik
    // extension itu dilewati sebagai "tidak terdaftar".
    //
    // Tiap set-chapter-context membuka generasi baru. Pekerjaan async generasi
    // lama (config hub, loader) yang selesai belakangan berhenti di isBootCurrent
    // tanpa menyentuh apa pun. Preview Live memakai webview yang sama untuk chapter
    // berikutnya, jadi jawaban telat untuk chapter lama memang terjadi.
    const BOOT_NOTICE_DELAY_MS = 1500;
    let bootState = 'idle';
    let bootGeneration = 0;
    let readyGeneration = 0;
    let bootContext = null;
    let bootFailures = [];
    let bootStatus = null;
    let bootRetryRefusal = '';
    let bootNoticeTimer = 0;
    let bootOverlay = null;

    function isBootCurrent(generation) {
        return generation === bootGeneration && bootState !== 'disposed';
    }

    function beginChapterBoot(context) {
        const generation = ++bootGeneration;
        bootState = 'loading';
        bootContext = context;
        bootFailures = [];
        bootStatus = null;
        bootRetryRefusal = '';
        removeBootOverlay();
        // Extension chapter sebelumnya dibongkar DI SINI, sebelum await pertama
        // handler context, bukan menunggu loadAll() berikutnya. Config chapter baru
        // bisa tertahan, dan selama itu listener lama tetap mendengar, sedangkan
        // persetujuan atau init lama yang baru selesai masih berhak memasang
        // registrasi ke chapter yang sudah bukan miliknya.
        VNExtensionLoader.unloadExtensions('chapter context baru');
        // Chapter yang berganti di dokumen yang sama (preview Live) masih bisa
        // menyisakan klik panggung, kelanjutan otomatis, atau skip milik chapter
        // sebelumnya. Satu klik di sini akan memajukan sesi baru sebelum baris
        // pertamanya tampil.
        VNInput.setStageClickEnabled(false);
        if (typeof VNSkip !== 'undefined') VNSkip.stop();
        VNLifecycle.beginEntry();
        scheduleBootNotice(generation);
        return generation;
    }

    function scheduleBootNotice(generation) {
        clearTimeout(bootNoticeTimer);
        // Boot normal selesai dalam hitungan milidetik; layar status yang berkedip
        // tiap ganti chapter lebih mengganggu daripada menolong. Ia baru tampil
        // kalau boot memang tertahan, mis. menunggu jawaban dialog persetujuan.
        bootNoticeTimer = setTimeout(() => {
            if (isBootCurrent(generation) && bootState === 'loading') renderBootOverlay();
        }, BOOT_NOTICE_DELAY_MS);
    }

    function setBootStatus(generation, status) {
        if (!isBootCurrent(generation)) return;
        bootStatus = status;
        if (bootOverlay && bootState === 'loading') renderBootOverlay();
    }

    // `context.extensionState` hanya ada bila main memuat save yang membawa state
    // extension (VN-06 B); bloknya sudah diperiksa main sebelum sesi diganti. Loader
    // memulihkannya sesudah semua init dan SEBELUM hasilnya dilaporkan, jadi ready di
    // bawah, dan baris pertama sesudahnya, tidak pernah mendahului pemulihan state.
    async function runExtensionBoot(generation, context) {
        let result;
        try {
            result = await VNExtensionLoader.loadAll({
                onStatus: (status) => setBootStatus(generation, status),
                extensionState: context ? context.extensionState : undefined
            });
        } catch (e) {
            result = {
                status: 'failed',
                failures: [{ kind: 'unexpected', scope: '', label: 'Extension', name: 'loader',
                    reason: 'Pemuatan extension gagal: ' + (e && e.message ? e.message : String(e)) }]
            };
        }
        if (!isBootCurrent(generation) || !result || result.status === 'cancelled') return;
        if (result.status === 'ready') completeBoot(generation, false);
        else failBoot(result.failures || []);
    }

    function failBoot(failures) {
        clearTimeout(bootNoticeTimer);
        bootState = 'failed';
        bootFailures = failures;
        console.error('[Player] Boot chapter tertahan: extension yang dibutuhkan tidak siap.', failures);
        renderBootOverlay();
    }

    function completeBoot(generation, degraded) {
        if (!isBootCurrent(generation) || readyGeneration === generation) return;
        readyGeneration = generation;
        bootState = 'ready';
        clearTimeout(bootNoticeTimer);
        removeBootOverlay();
        if (degraded) {
            console.warn('[Player] Cerita dilanjutkan tanpa extension yang gagal, atas pilihan pemain:', bootFailures);
            VNBus.emit('extension:boot-degraded', { failures: bootFailures.slice() });
        }

        // Kirim ready signal setelah context di-set & extension siap. Namespace state
        // yang sudah dipulihkan generasi ini ikut dilaporkan: main memakainya untuk
        // memutuskan apakah save dari jendela ini wajib memotret state extension.
        ipcRenderer.send('vn-engine:ready', { extensionState: VNExtensionLoader.describeState() });

        // Discord RPC
        const context = bootContext || {};
        if (context.storyTitle && context.storyTitle !== 'VN Player') {
            ipcRenderer.send('update-rpc-activity', {
                details: `Membaca: ${context.storyTitle}`,
                state: context.chapter,
                largeImageKey: 'vn_icon',
                smallImageKey: 'main_icon',
                smallImageText: 'Sedang Membaca'
            });
        }

        VNInput.setStageClickEnabled(true);
    }

    // Coba Lagi memuat DOKUMEN BARU lewat main, bukan memuat ulang berkas extension
    // di dokumen ini. Berkas yang gagal sudah sempat berjalan di realm ini, dan
    // `let`/`const`/`class` top-level-nya tetap tinggal: memuatnya lagi di sini
    // pasti gagal "has already been declared" walau kreator sudah membetulkannya.
    // Global, listener, dan node yang ditinggalkan percobaan pertama pun ikut hilang
    // bersama dokumennya.
    //
    // Main yang memegang ikatannya: dokumen ini cuma menyebut chapter mana yang
    // gagal. Main menolak permintaan untuk chapter yang sudah bukan miliknya, lalu
    // mengirim ulang context yang dulu IA kirim ke jendela ini, hanya bila sesinya
    // masih sesi yang sama saat dokumen baru selesai dimuat. Ready tetap lahir sekali,
    // dari boot dokumen baru, dan posisi naskah di main tidak disentuh.
    function retryBoot() {
        if (bootState !== 'failed') return;
        const generation = bootGeneration;
        bootState = 'loading';
        bootStatus = { phase: 'reload' };
        bootRetryRefusal = '';
        // Ditampilkan langsung, tanpa jeda: pemain baru saja menekan tombol dan
        // perlu melihat bahwa tekanannya didengar.
        renderBootOverlay();
        const failed = bootContext || {};
        let request;
        try {
            request = ipcRenderer.invoke('vn-engine:retry-boot', {
                context: { storyTitle: failed.storyTitle, chapter: failed.chapter }
            });
        } catch (e) {
            request = Promise.reject(e);
        }
        Promise.resolve(request).then((answer) => {
            // Diterima: dokumen ini sebentar lagi diganti, tak ada lagi yang perlu dilakukan.
            if (answer && answer.ok) return;
            refuseRetry(generation, (answer && answer.reason) || 'main tidak memberi alasan.');
        }, (error) => {
            refuseRetry(generation, (error && error.message) ? error.message : String(error));
        });
    }

    // Jawaban untuk context yang sudah digantikan tidak menyentuh apa pun: context
    // baru sudah membuka boot-nya sendiri.
    function refuseRetry(generation, reason) {
        if (!isBootCurrent(generation) || bootState !== 'loading') return;
        console.error('[Player] Coba Lagi ditolak:', reason);
        bootState = 'failed';
        bootStatus = null;
        bootRetryRefusal = reason;
        renderBootOverlay();
    }

    // Kegagalan state extension (VN-06 B) tidak bisa "dilanjutkan tanpa yang gagal".
    // Loader sudah membongkar semua extension generasi itu, dan cerita yang jalan
    // tanpa state yang tersimpan akan menuliskan state awal, atau tanpa namespace
    // itu sama sekali, ke save berikutnya. Jalan keluarnya cuma Coba Lagi (dokumen
    // baru, instance bersih) atau kembali ke menu; berkas save tidak diubah.
    function hasStateFailure() {
        return bootFailures.some((item) => item && item.state);
    }

    function continueWithoutFailed() {
        if (bootState !== 'failed' || hasStateFailure()) return;
        completeBoot(bootGeneration, true);
    }

    // Payload cerita hanya sah sesudah 'ready'. Selama boot tertahan atau gagal,
    // yang bisa datang cuma sisa sesi lama (balasan yang sudah di jalan sebelum
    // context berganti). Menjalankannya berarti command sesi lama berjalan di atas
    // boot baru, atau cerita maju sebelum extension-nya ada: command yang belum
    // terdaftar justru "dilewati" dengan meminta baris berikutnya.
    function acceptsStoryPayload(channel) {
        if (bootState === 'idle' || bootState === 'ready') return true;
        console.warn(`[Player] ${channel} diabaikan: boot chapter belum siap (${bootState}).`);
        return false;
    }

    function removeBootOverlay() {
        if (!bootOverlay) return;
        bootOverlay.remove();
        bootOverlay = null;
    }

    function bootElement(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text) node.textContent = text;
        return node;
    }

    function bootButton(action, label, handler) {
        const button = bootElement('button', 'vn-boot-button', label);
        button.type = 'button';
        button.dataset.bootAction = action;
        button.onclick = handler;
        return button;
    }

    function describeBootStatus(status) {
        if (status && status.phase === 'approval') {
            return `Menunggu persetujuan untuk extension "${status.name}". Cerita dimulai sesudah persetujuan dijawab.`;
        }
        if (status && status.phase === 'init') {
            return `Menunggu extension "${status.name}" selesai bersiap.`;
        }
        if (status && status.phase === 'restore') {
            return `Memulihkan state extension "${status.name}".`;
        }
        if (status && status.phase === 'reload') {
            return 'Memuat ulang player supaya extension dijalankan lagi dari awal.';
        }
        return 'Memeriksa dan memuat extension chapter ini.';
    }

    function describeBootFailure(failure) {
        const where = failure.scope === 'novel' ? 'extension novel'
            : failure.scope === 'chapter' ? 'extension chapter' : 'extension';
        // Blok state save yang rusak tidak punya extension pemilik untuk disebut.
        if (!failure.name) return failure.reason;
        return `"${failure.name}" (${where}): ${failure.reason}`;
    }

    // Dibangun dari elemen, bukan innerHTML: nama dan alasan kegagalan datang dari
    // berkas extension dan pesan error, dan harus tampil sebagai teks.
    function renderBootOverlay() {
        if (!document.body) return;
        removeBootOverlay();
        const failed = bootState === 'failed';
        const overlay = bootElement('div', 'vn-boot-status');
        overlay.id = 'vn-boot-status';
        overlay.dataset.bootState = bootState;
        overlay.setAttribute('role', failed ? 'alert' : 'status');
        const panel = bootElement('div', 'vn-boot-panel');
        overlay.appendChild(panel);

        const actions = bootElement('div', 'vn-boot-actions');
        let firstAction = null;
        if (failed) {
            panel.appendChild(bootElement('h2', '', 'Extension cerita gagal disiapkan'));
            panel.appendChild(bootElement('p', '', 'Cerita belum dimulai karena extension yang dibutuhkan chapter ini tidak siap.'));
            const list = bootElement('ul', 'vn-boot-failures');
            bootFailures.forEach((item) => list.appendChild(bootElement('li', '', describeBootFailure(item))));
            panel.appendChild(list);
            if (bootRetryRefusal) {
                panel.appendChild(bootElement('p', 'vn-boot-note', `Coba Lagi tidak dapat dijalankan: ${bootRetryRefusal}`));
            }
            firstAction = actions.appendChild(bootButton('retry', 'Coba Lagi', retryBoot));
            if (!hasStateFailure()) {
                actions.appendChild(bootButton('continue', 'Lanjutkan tanpa Extension yang Gagal', continueWithoutFailed));
            }
        } else {
            panel.appendChild(bootElement('h2', '', 'Menyiapkan extension cerita'));
            panel.appendChild(bootElement('p', '', describeBootStatus(bootStatus)));
        }
        actions.appendChild(bootButton('leave', 'Kembali ke Menu', () => SCENE_ACTIONS.hub()));
        panel.appendChild(actions);
        if (failed && hasStateFailure()) {
            panel.appendChild(bootElement('p', 'vn-boot-note',
                'State extension tidak dapat dipulihkan, jadi cerita tidak dilanjutkan tanpanya: save berikutnya akan ' +
                'kehilangan state itu. Perbaiki atau perbarui extension-nya lalu Coba Lagi, atau kembali ke menu. ' +
                'Berkas save tidak diubah.'));
        } else if (failed) {
            panel.appendChild(bootElement('p', 'vn-boot-note',
                'Bila dilanjutkan, bagian cerita yang memakai extension yang gagal tidak akan berjalan.'));
        }

        document.body.appendChild(overlay);
        bootOverlay = overlay;
        if (firstAction) firstAction.focus();
    }

    // === IPC: TERIMA CHAPTER CONTEXT ===
    registerIPCListener('vn-engine:set-chapter-context', async (event, context) => {
        console.log('[Player] Chapter context diterima:', context);
        const generation = beginChapterBoot(context);
        state.basePath = context.basePath;
        state.novelPath = context.novelPath;
        state.storyTitle = context.storyTitle;
        state.chapterName = context.chapter;
        if (context.enginePath) ENGINE_DIR = context.enginePath;   // E1: shim-aware
        document.title = `${context.storyTitle} | ${context.chapter}`;

        // Wallpaper video kini JALAN TERUS antar entri (lihat playBackgroundVideo
        // di display-controller.js), dan yang menahannya adalah dataset.src pada
        // elemen video. Batas chapter adalah potongan keras: dataset dikosongkan
        // supaya chapter baru memulai videonya dari detik 0, bukan menyambung
        // sisa putaran chapter sebelumnya kalau kebetulan berkasnya sama.
        if (dom.backgroundVideo) delete dom.backgroundVideo.dataset.src;

        // Hub Config & Chapter Config Integration (Fase 3)
        try {
            const result = await ipcRenderer.invoke('get-hub-config', context.storyTitle);
            if (!isBootCurrent(generation)) return;
            if (result && result.success && result.config) {
                // Merge: playerProfile (novel default) → chapterConfig (chapter override).
                // Hanya kunci PLAYER yang menimpa (audit I3) — `hidden`/`badge` adalah
                // metadata Chapter Select milik tab Story dan TIDAK boleh bocor ke
                // config efektif. Acuan kanonik: buildEffectivePlayerConfig()
                // di vn-engine/hub-config-manager.js.
                const profile = result.config.playerProfile || {};
                const chapterOverride = (result.config.chapterConfig || {})[context.chapter];
                let chapterCfg = null;
                if (chapterOverride) {
                    chapterCfg = { ...profile };
                    ['spriteSlots'].forEach((k) => {
                        if (chapterOverride[k] !== undefined) chapterCfg[k] = chapterOverride[k];
                    });
                    chapterCfg.restrictions = { ...profile.restrictions, ...(chapterOverride.restrictions || {}) };
                } else if (Object.keys(profile).length > 0) {
                    chapterCfg = { ...profile };
                }
                state.chapterConfig = chapterCfg;
                
                if (chapterCfg) {
                    // N5: `playerTheme`, `dialogueStyle`, dan `customCSS` TIDAK lagi
                    // dibaca dari config. Ketiganya kini hidup sebagai CSS di berkas
                    // milik kreator (`<novel|chapter>/theme.css`, cascade lapis 4-5)
                    // — satu rumah yang terlihat di pohon berkas dan bisa disunting.
                    // Novel lama dimigrasi `tools/materialisasi-tema-n5.js`.
                    // Yang tersisa di sini murni PERILAKU, bukan kosmetik.

                    // Apply custom sprite slots if defined, otherwise 5
                    const slotsCount = parseInt(chapterCfg.spriteSlots) || 5;
                    VNSprites.setupSpriteSlots(slotsCount, true);


                    // Apply restrictions
                    if (chapterCfg.restrictions) {
                        state.isAutoModeAllowed = chapterCfg.restrictions.autoMode !== false;
                        state.isSkipModeAllowed = chapterCfg.restrictions.skipMode !== false;

                        if (!state.isAutoModeAllowed && dom.autoModeButton) {
                            dom.autoModeButton.style.display = 'none';
                        }
                    } else {
                        state.isAutoModeAllowed = true;
                        state.isSkipModeAllowed = true;
                    }
                    // Tombol SKIP diurus VNSkip sendiri (ia yang menyembunyikan
                    // tombolnya sekaligus mematikan tombol Ctrl), supaya cuma ada
                    // satu tempat yang tahu apa artinya skip dilarang.
                    if (typeof VNSkip !== 'undefined') VNSkip.setAllowed(state.isSkipModeAllowed);
                } else {
                    state.chapterConfig = null;
                    VNSprites.setupSpriteSlots(5, true);
                }
            } else {
                VNSprites.setupSpriteSlots(5, true);
            }
        } catch (error) {
            if (!isBootCurrent(generation)) return;
            console.error('[Player] Gagal mengambil konfigurasi chapter:', error);
            VNSprites.setupSpriteSlots(5, true); // Fallback slots
        }

        // Restore player preferences dari save data (jika load game)
        if (context.playerPreferences) {
            const prefs = context.playerPreferences;
            if (prefs.bgm != null) state.bgmVolumeMultiplier = prefs.bgm;
            if (prefs.voice != null) state.voiceVolumeMultiplier = prefs.voice;
            if (prefs.sfx != null) state.sfxVolumeMultiplier = prefs.sfx;
            if (prefs.textSpeed != null) state.TYPE_SPEED = prefs.textSpeed;
            if (prefs.autoDelay != null) state.AUTO_MODE_DELAY = prefs.autoDelay;
            VNAudio.applyVolumeSettings();
            console.log('[Player] Player preferences di-restore dari save data.');
        }

        // Sekarang update extension loader path (novel context terdeteksi).
        // (N5: lapisan `customCSS` dari JSON sudah tak ada; kosmetik paling lokal
        // kini `<chapter>/theme.css`, yang dimuat loadCSSCascade() di awal loadAll.)
        //
        // DITUNGGU sebelum 'ready': hook dan command extension wajib terdaftar
        // SEBELUM engine mengirim baris pertama. Tidak ada timeout yang meloloskan
        // boot. Extension yang menggantung berakhir sebagai boot gagal dengan
        // pilihan untuk pemain (batas init ada di loader), sedangkan dialog
        // persetujuan memang boleh ditunggu selama pemain belum menjawab.
        await runExtensionBoot(generation, context);
    });

    // === IPC: POTRET STATE EXTENSION UNTUK SAVE (VN-06 B) ===
    // Main memotret state engine tepat saat mengirim permintaan ini, dan payload yang
    // ia kirim sebelumnya sudah diproses di sini lebih dulu (urutan satu pengirim).
    // Jadi potretnya diambil SEKARANG, sinkron, tanpa await: menunggu apa pun berarti
    // payload berikutnya sempat jalan dan state extension tidak lagi milik titik yang
    // dipotret main. Kelanjutan cerita yang sempat dikirim sebelum jawaban ini
    // dinilai main sendiri (potretnya diulang).
    registerIPCListener('vn-engine:extension-state-request', (event, request) => {
        const requestId = request && typeof request.requestId === 'string' ? request.requestId : '';
        if (!requestId) return;
        const context = bootContext || {};
        let answer;
        if (bootState !== 'ready') {
            answer = { ok: false, reason: `player belum siap memotret state extension (${bootState})` };
        } else if (request.storyTitle !== context.storyTitle || request.chapter !== context.chapter) {
            answer = { ok: false, reason: 'permintaan potret menyebut chapter yang bukan milik dokumen ini' };
        } else {
            try {
                answer = VNExtensionLoader.captureState();
            } catch (e) {
                answer = { ok: false, reason: 'potret state extension melempar error: ' + (e && e.message ? e.message : String(e)) };
            }
        }
        const reply = { requestId, ok: !!(answer && answer.ok), context: { storyTitle: context.storyTitle, chapter: context.chapter } };
        if (reply.ok) reply.block = answer.block;
        else reply.reason = (answer && answer.reason) || 'tanpa alasan';
        ipcRenderer.send('vn-engine:extension-state-reply', reply);
    });

    // === INISIALISASI ===

    // Responsive scaling
    VNSprites.updateResponsiveScaling();
    let resizeTimeout;
    window.addEventListener('resize', () => {
        VNSprites.updateResponsiveScaling();
        clearTimeout(resizeTimeout);
        resizeTimeout = setTimeout(() => VNSprites.refreshSpriteScales(), 100);
    });

    // Muat volume settings dari localStorage
    VNAudio.loadVolumeSettings();

    // Lokalkan string UI player ke bahasa aktif (async, aman diabaikan hasilnya).
    if (typeof VNI18n !== 'undefined') VNI18n.init();

    // Setup semua UI event listeners
    VNPanels.setupUIListeners();
    VNInput.setupKeyboard();

    // === IPC LISTENERS ===

    function clearTransitionOverlay() {
        if (typeof VNTransitions !== 'undefined' && VNTransitions.clearOverlay) VNTransitions.clearOverlay();
    }

    // Listener utama: update display dari engine
    registerIPCListener('vn-engine:update-display', (event, data) => {
        if (!acceptsStoryPayload('update-display')) return;
        console.log('%c[Player] Data payload baru:', 'color: lightblue; font-weight: bold;', data);

        // Baris berganti. Ini SATU-SATUNYA tempat epoch dinaikkan untuk gameplay,
        // dan itu disengaja: maju, rollback, muat save, dan mulai ulang chapter
        // semuanya berakhir di payload yang masuk lewat sini. Menaikkannya juga
        // dari tempat lain berarti pekerjaan yang baru saja dijadwalkan baris ini
        // ikut terbuang sebelum sempat berjalan.
        VNLifecycle.beginEntry();
        // Identitas sesi milik payload ini dipegang sampai payload berikutnya, lalu
        // dikembalikan bersama tiap kelanjutan yang lahir darinya.
        VNLifecycle.adoptSession(data.sessionToken);

        // Preview mode detection
        if (data.isPreview) {
            state.isPreviewMode = true;
            // Tandai DOM sedang di PREVIEW. Preview merender satu entri, bukan
            // memutar cerita dari awal — jadi hook/command boot (mis. yang
            // menutup kartu judul lalu membukanya) tak pernah jalan. CSS "cover
            // frame pertama" milik kreator harus mengecualikan penanda ini
            // (`body:not([data-vn-preview])`) supaya tak nyangkut menutupi preview.
            if (document.body) document.body.setAttribute('data-vn-preview', '1');

            if (data.isLabelPreview && data.labelPreviewInfo) {
                state.isLabelPreviewMode = true;
                state.labelPreviewInfo = data.labelPreviewInfo;
                document.title = `Preview Label: ${state.labelPreviewInfo.labelName} [${state.labelPreviewInfo.currentIndex + 1}/${state.labelPreviewInfo.totalEntries}]`;
            }

            // Context visual dari editor
            if (data._contextBackground && !data.background) {
                data.background = data._contextBackground;
                data.backgroundMode = data._contextBackgroundMode || 'cover';
            }
            if (data._contextVideo && !data.video) data.video = data._contextVideo;
            if (data._contextBgm && !data.bgm) {
                data.bgm = data._contextBgm;
                if (data.bgmVolume === undefined) data.bgmVolume = data._contextBgmVolume;
                if (data.bgmPan === undefined) data.bgmPan = data._contextBgmPan;
                if (data.bgmDelay === undefined) data.bgmDelay = data._contextBgmDelay;
                if (data.bgmLoop === undefined) data.bgmLoop = data._contextBgmLoop;
                if (data.bgmFade === undefined) data.bgmFade = data._contextBgmFade;
            }
            if (data._contextSpeaker && !data.speaker) data.speaker = data._contextSpeaker;

            VNDebugHUD.updateDebugHUD(data);
        }

        // Restore BGM mute
        if (state.isPhaseBgmCurrentlyMuted) {
            dom.bgmAudio.volume = state.originalPhaseBgmVolume;
            state.isPhaseBgmCurrentlyMuted = false;
        }

        state.pendingExitTransition = null;
        if (dom.voiceAudio && !dom.voiceAudio.paused) {
            dom.voiceAudio.pause();
            dom.voiceAudio.currentTime = 0;
        }

        hideEngineScene();
        VNInput.setStageClickEnabled(true);
        state.currentData = data;

        // Rollback: sinkronkan tombol ◀ dengan ketersediaan riwayat di engine.
        // Payload tanpa field ini (mis. autoDialogue sintetis) = nonaktif.
        if (dom.rollbackButton) {
            dom.rollbackButton.classList.toggle('disabled', data.canRollback !== true);
        }
        // Kelanjutan otomatis baris sebelumnya tidak dibatalkan di sini: beginEntry
        // di awal handler ini sudah membuang seluruh pekerjaan tertunda baris lama,
        // slot 'auto' termasuk. Pembatalan kedua cuma akan terbaca seolah ada
        // pemilik lain.
        dom.makeChoiceContainer.classList.remove('visible');

        // Wrapper untuk renderContent.
        //
        // Digerbang epoch karena handler transisi memanggilnya di TITIK TENGAH
        // animasinya, ratusan milidetik sesudah dipanggil. Klik panggung sudah
        // menyala saat itu, jadi pemain yang cepat bisa memajukan cerita sebelum
        // render lama sempat jalan; tanpa gerbang ini isi baris LAMA digambar di
        // atas baris yang baru saja tampil. Yang dibungkus hanya render-nya,
        // bukan timernya: timer yang sama juga yang membersihkan overlay transisi,
        // dan overlay yang tak pernah dibersihkan berarti layar tinggal gelap.
        //
        // Sekali pakai: render menjalankan command custom dan efek baris ini, jadi
        // handler (termasuk milik kreator) yang memanggilnya dua kali, atau fallback
        // yang menyusul handler yang sudah sempat memanggilnya, akan menjalankan
        // command itu dua kali.
        let rendered = false;
        const renderCallback = VNLifecycle.guard((isHard = false) => {
            if (rendered) return;
            rendered = true;
            VNDisplay.renderContent(data, isHard);
        });

        // Jalankan transisi + render.
        //
        // Saat skip menyala, transisi apa pun dipangkas jadi 'cut'. Tanpa ini satu
        // fade 500 ms per entri membuat maju cepat terasa sama lambatnya dengan
        // membaca: pemain menahan Ctrl berdetik-detik sambil menonton layar
        // berkedip hitam-terang, dan itu justru lebih melelahkan daripada mengklik.
        // Diputuskan SEBELUM hook supaya extension yang menimpa transisi tetap
        // punya kata terakhir.
        const skipMenyala = (typeof VNSkip !== 'undefined') && VNSkip.isActive();
        const transitionType = skipMenyala ? 'cut' : (data.transition || 'cut');

        // Hook: player:before-transition — extensions bisa modify transisi atau cancel
        const hookResult = VNRegistry.runHooks('player:before-transition', {
            transition: transitionType, data
        });
        if (hookResult === false) return;
        const finalTransition = hookResult?.transition ?? transitionType;

        let transitionName = finalTransition;
        let handler = VNRegistry.get('transition', transitionName);
        if (!handler) {
            transitionName = 'cut';
            handler = VNRegistry.get('transition', 'cut');
        }

        // Handler yang gagal (throw atau Promise ditolak) tidak boleh membawa barisnya
        // ikut hilang. Gagal sebelum sempat memanggil render: baris digambar seperti
        // cut. Gagal sesudahnya: render sekali pakai di atas menolak ulangan. Overlay
        // dibersihkan di kedua kasus, karena handler yang berhenti di tengah jalan
        // tak akan pernah sampai ke timer pembersihnya sendiri. Digerbang epoch:
        // penolakan yang tiba sesudah baris berganti tidak boleh menggambar baris
        // lama atau mencabut overlay milik transisi baris yang baru.
        const transitionFailed = VNLifecycle.guard(() => {
            clearTransitionOverlay();
            renderCallback(false);
        });

        if (handler) {
            // Durasi per-entry (findings §3): field `transitionDuration` (ms) pada
            // entri meng-override durasi default HANYA untuk transisi ini. Aman karena
            // semua handler membaca state.transitionDuration secara sinkron saat invokasi.
            const prevDuration = state.transitionDuration;
            const perEntry = Number(data.transitionDuration);
            if (perEntry > 0) state.transitionDuration = perEntry;
            try {
                VNRegistry.callHandler('transition', transitionName, handler,
                    [renderCallback, data.sfxIn, data.sfxInVolume, data.sfxInDelay, data.sfxInPan, data],
                    transitionFailed);
            } finally {
                state.transitionDuration = prevDuration;
            }
        } else {
            // Fallback: langsung render tanpa transisi
            renderCallback(false);
        }
    });

    // Transisi independen
    registerIPCListener('vn-engine:execute-transition', (event, data) => {
        if (!acceptsStoryPayload('execute-transition')) return;
        // Transisi berdiri sendiri = baris sebelumnya sudah selesai, walau payload
        // penggantinya baru datang setelah transisinya kelar. Voice tertunda atau
        // watchdog milik baris itu tidak boleh menyala di tengah layar transisi.
        VNLifecycle.beginEntry();
        VNLifecycle.adoptSession(data.sessionToken);
        const { effect, payload } = data;
        let transitionName = effect;
        let handler = VNRegistry.get('transition', transitionName);
        if (!handler) {
            transitionName = 'cut';
            handler = VNRegistry.get('transition', 'cut');
        }

        dom.dialogueBox.classList.remove('visible');
        dom.makeChoiceContainer.classList.remove('visible');
        dom.makeChoiceContainer.innerHTML = '';

        const allSpriteImgs = dom.charSpritesLayer.querySelectorAll('.char-sprite-img');
        allSpriteImgs.forEach(img => { img.style.opacity = '0'; });
        VNSprites.clearDynamicCharSprites();

        const renderAssets = () => {
            if (payload.background) VNDisplay.playBackgroundImage(payload.background, false, payload.backgroundMode);
            else if (payload.video) VNDisplay.playBackgroundVideo(payload.video);
            VNAudio.playBGM(payload.bgm);
        };

        if (effect === 'cut') {
            renderAssets();
            ipcRenderer.send('vn-engine:request-next-line', ...VNLifecycle.sessionArgs());
        } else {
            // SELURUH callback titik-tengah digerbang, bukan cuma render-nya.
            //
            // Menaikkan epoch di atas tidak dengan sendirinya melindungi callback
            // yang tak pernah memeriksa epoch itu, dan transisi ini punya dua hak
            // sekaligus: menggambar latar/BGM payload lama, dan memajukan cerita
            // dua kali durasi transisi sesudahnya. Kalau entri pengganti (atau layar
            // akhir) keburu datang, keduanya harus gugur bersama. Render saja tidak
            // cukup: penjadwalan lanjutannya akan lahir di epoch yang baru, lalu
            // memajukan cerita satu baris tanpa ada yang memintanya.
            //
            // Timer milik handler transisi sendiri sengaja tidak disentuh. Timer
            // itu juga yang membersihkan overlay, jadi membatalkannya berarti layar
            // tinggal gelap. Yang gugur hak menggambar dan memajukan, bukan animasinya.
            //
            // Kelanjutannya `afterAwake`, karena mengirim request-next-line itu
            // KEMAJUAN CERITA, bukan bagian dari animasi. Panel yang dibuka saat
            // transisinya berjalan boleh membiarkan animasi dan pembersihan overlay
            // selesai, tapi tidak boleh membiarkan cerita berpindah di belakangnya.
            //
            // Sekali pakai, dengan alasan yang sama seperti render update-display:
            // titik tengah kedua menggambar aset dua kali dan memasang kelanjutan
            // kedua.
            let midpointDone = false;
            const titikTengah = VNLifecycle.guard(() => {
                if (midpointDone) return;
                midpointDone = true;
                renderAssets();
                VNLifecycle.afterAwake(() => {
                    if (VNLifecycle.claimAdvance()) ipcRenderer.send('vn-engine:request-next-line', ...VNLifecycle.sessionArgs());
                }, state.transitionDuration * 2);
            });
            // Handler yang gagal sebelum titik tengahnya meninggalkan cerita tanpa
            // kelanjutan sama sekali: tak ada lagi yang akan meminta baris
            // berikutnya. Fallback-nya titik tengah itu sendiri, jadi aset tetap
            // digambar dan durasinya tetap ditunggu seperti transisi yang sehat.
            const midpointFallback = VNLifecycle.guard(() => {
                clearTransitionOverlay();
                titikTengah();
            });
            // Urutan argumen sama dengan dua pemanggil handler transisi lainnya:
            // (render, sfx, volume, delay, pan, data). Label berlatar tidak punya SFX.
            // Payload yang ditaruh di posisi kedua diputar handler bawaan sebagai SFX,
            // dan di player terisolasi berubah jadi permintaan berkas "[object Object]".
            if (handler) VNRegistry.callHandler('transition', transitionName, handler,
                [titikTengah, undefined, undefined, undefined, undefined, payload], midpointFallback);
            else titikTengah();
        }
    });

    // Volume global
    registerIPCListener('global-volume-changed', (event, newVol) => {
        state.globalVolume = newVol;
        if (!dom.bgmAudio.paused && !state.isPhaseBgmCurrentlyMuted) {
            dom.bgmAudio.volume = state.originalPhaseBgmVolume * state.globalVolume;
        }
    });

    // =============================================
    // Layar akhir = SCENE, bukan simpul DOM milik engine
    // =============================================
    // Dulu engine memegang `#chapter-end-screen` beserta tiga tombolnya lewat id
    // tetap. Akibatnya layar akhir tak pernah benar-benar bisa diganti: player yang
    // menulis versinya sendiri tetap harus membiarkan markup engine ada di dokumen.
    // Sekarang engine cuma tahu SATU hal — cari scene bernama "end" dan nyalakan.
    // Siapa pemilik markupnya (player bawaan, template, atau tulisan kreator) bukan
    // urusannya lagi.
    //
    // `data-scene-action` adalah kontrak terbuka: tombol ber-atribut ini dikaitkan
    // engine di scene MANA PUN, jadi ending buatan kreator dapat perilaku standar
    // tanpa menulis IPC sendiri.
    const SCENE_ACTIONS = {
        // Intent saja: main process yang menentukan chapter berikutnya dari
        // chapters.json/fallback order, memeriksa lock, lalu memasukkannya ke
        // pipeline play-chapter canonical (security + source resolver). Memajukan
        // baris di EOF hanya akan menampilkan end screen yang sama berulang kali.
        next: () => ipcRenderer.send('vn-engine:play-next-chapter'),
        replay: () => ipcRenderer.send('vn-engine:replay-chapter'),
        hub: () => {
            // Serahkan ke main process untuk menentukan hub mana yang dimuat
            // (kustom vs default vs legacy — routing terpusat di ipc-handlers.js)
            if (state.storyTitle) {
                ipcRenderer.send('vn-engine:return-to-hub', { storyTitle: state.storyTitle });
            } else {
                // Fallback: kembali ke VN Manager (daftar novel)
                ipcRenderer.send('vn-engine:exit-to-manager');
            }
        }
    };

    // …dan sampai sekarang kalimat di atas TIDAK benar. Satu-satunya pemanggil
    // `wireSceneActions` adalah `showEngineScene`, dan itu hanya pernah dipanggil
    // untuk scene 'end'. Jadi tombol `data-scene-action` di scene yang dinyalakan
    // KREATOR sendiri (lewat VNPlayer.scene.show) tak pernah dikaitkan siapa pun —
    // ia diam. Kontrak yang dijanjikan komentar cuma berlaku untuk satu scene.
    //
    // Delegasi di document menutupnya: tombol di scene MANA PUN ikut, termasuk
    // scene yang markup-nya baru masuk belakangan (template, shim, extension) —
    // tanpa perlu ada yang mengaitkan ulang saat markup bertambah.
    // `btn.onclick` yang sudah terpasang MENANG: itu jalur `opts.actions`
    // (mis. preview label mengganti arti 'replay'), dan menjalankan keduanya
    // berarti aksi berjalan dua kali.
    document.addEventListener('click', (e) => {
        const btn = e.target && e.target.closest && e.target.closest('[data-scene-action]');
        if (!btn || btn.onclick) return;
        const handler = SCENE_ACTIONS[btn.getAttribute('data-scene-action')];
        if (handler) handler();
    });

    function wireSceneActions(sceneEl, opts) {
        if (!sceneEl) return;
        const o = opts || {};
        sceneEl.querySelectorAll('[data-scene-action]').forEach((btn) => {
            const act = btn.getAttribute('data-scene-action');
            // 'next' disembunyikan bila memang tak ada chapter berikutnya — kreator
            // tak perlu mengurus ini sendiri di tiap ending yang ia tulis.
            if (act === 'next' && o.hasNextChapter === false) { btn.style.display = 'none'; return; }
            if (act === 'next') btn.style.display = '';
            const handler = (o.actions && o.actions[act]) || SCENE_ACTIONS[act];
            if (handler) btn.onclick = handler;
        });
    }

    // Scene terakhir yang dinyalakan ENGINE. Dilacak supaya baris cerita berikutnya
    // hanya menutup layar milik engine — scene yang kreator nyalakan sendiri tidak
    // ikut dimatikan secara diam-diam.
    let _engineScene = '';
    function showEngineScene(id, opts) {
        const el = document.querySelector('[data-player-scene="' + id + '"]');
        if (!el) return false;            // player ini memang tak punya layar itu
        wireSceneActions(el, opts);
        _engineScene = id;
        return VNPlayer.scene.show(id);
    }
    function hideEngineScene() {
        if (!_engineScene) return;
        const el = document.querySelector('[data-player-scene="' + _engineScene + '"]');
        if (el) el.classList.remove('vn-scene-active');
        if (document.body && document.body.getAttribute('data-vn-scene') === _engineScene) {
            document.body.removeAttribute('data-vn-scene');
        }
        _engineScene = '';
    }

    // End of chapter
    registerIPCListener('vn-engine:end-of-chapter', (event, data) => {
        if (!acceptsStoryPayload('end-of-chapter')) return;
        // Layar akhir datang lewat channel sendiri, bukan lewat update-display,
        // jadi skip tidak akan pernah melihat render yang membuatnya berhenti.
        // Dibiarkan, tombolnya tetap menyala di layar akhir seolah masih bekerja.
        // Alasan yang sama berlaku untuk pekerjaan tertunda baris terakhir: tanpa
        // ini voice ber-delay atau watchdog command-nya menyusul di atas layar akhir.
        VNLifecycle.beginEntry();
        if (typeof VNSkip !== 'undefined') VNSkip.stop();
        VNInput.setStageClickEnabled(false);
        VNSprites.clearAllSprites();
        dom.dialogueBox.classList.add('visible');
        dom.characterName.textContent = "";
        dom.dialogueText.textContent = "Chapter telah berakhir.";
        // Hook player:end-screen — beri extension/player kesempatan MENGGANTI layar
        // akhir dengan scene ending pilihannya sendiri (mis. ending bercabang).
        // return false → engine tidak menyalakan apa pun; pemanggil hook yang urus.
        // Tanpa hook terdaftar, runHooks mengembalikan context (≠ false) → perilaku baku.
        const endScreenCtx = VNRegistry.runHooks('player:end-screen', {
            hasNextChapter: !!data.hasNextChapter,
            storyTitle: state.storyTitle
        });
        if (endScreenCtx !== false) {
            showEngineScene('end', { hasNextChapter: !!data.hasNextChapter });
        }
    });

    // Preview label finished
    registerIPCListener('vn-engine:preview-label-finished', (event, data) => {
        let msg = `Label "${data.labelName}" telah selesai di-preview.`;
        if (data.finishedBy === 'jump') {
            if (data.jumpTarget === '##FINISH_PARENT##') msg = `Label "${data.labelName}" selesai. (Jump ke parent)`;
            else if (data.jumpTarget === '##SKIP_ALL_LABEL##') msg = `Label "${data.labelName}" selesai. (Skip semua)`;
            else if (data.jumpTarget.startsWith('fase:') || data.jumpTarget.startsWith('phase:')) {
                msg = `Label "${data.labelName}" selesai. (Fase: ${data.jumpTarget.replace(/^(fase:|phase:)/, '')})`;
            } else msg = `Label "${data.labelName}" selesai. (Jump: ${data.jumpTarget})`;
        } else if (data.finishedBy === 'jump-external') msg = `Label "${data.labelName}" selesai. (Eksternal: ${data.jumpTarget})`;
        else if (data.finishedBy === 'phase') msg = `Label "${data.labelName}" selesai. (Fase: ${data.phaseName})`;

        // Sama seperti layar akhir chapter: datang lewat channel sendiri, jadi
        // skip tak akan pernah melihat render yang menghentikannya, dan pekerjaan
        // tertunda entri terakhir tak akan pernah dibatalkan siapa pun.
        VNLifecycle.beginEntry();
        if (typeof VNSkip !== 'undefined') VNSkip.stop();
        VNInput.setStageClickEnabled(false);
        dom.dialogueBox.classList.add('visible');
        dom.characterName.textContent = "Preview Selesai";
        dom.dialogueText.textContent = msg;
        // Layar "Preview Selesai" menumpang scene 'end' yang sama (dulu ia menumpang
        // simpul DOM #chapter-end-screen). Aksinya DIGANTI di sini — itulah gunanya
        // `opts.actions`: perilaku standar bisa ditimpa tanpa menyentuh markup.
        const previewShown = showEngineScene('end', {
            hasNextChapter: false,
            actions: {
                replay: () => {
                    hideEngineScene();
                    ipcRenderer.send('vn-engine:preview-label-reset');
                    VNInput.setStageClickEnabled(true);
                },
                hub: () => ipcRenderer.send('vn-engine:close-preview-window')
            }
        });
        if (previewShown) {
            const sceneEl = document.querySelector('[data-player-scene="end"]');
            const replayBtn = sceneEl && sceneEl.querySelector('[data-scene-action="replay"]');
            const hubBtn = sceneEl && sceneEl.querySelector('[data-scene-action="hub"]');
            if (replayBtn) replayBtn.textContent = "Ulang Preview";
            if (hubBtn) hubBtn.textContent = "Tutup Preview";
        }
    });

    // Save success notification
    registerIPCListener('vn-engine:save-success', (event, slotId) => {
        const _t = (typeof VNI18n !== 'undefined') ? VNI18n.t.bind(VNI18n) : ((k) => k);
        // Slot cepat tidak punya nomor, jadi "tersimpan di Slot quick" adalah
        // kalimat yang tak berarti apa-apa buat pemain.
        const pesan = (slotId === 'quick')
            ? _t('quickSaved')
            : _t('savedToSlot').replace('{slot}', slotId);
        VNState.showToast(pesan, 'success');
    });

    // Save error notification
    registerIPCListener('vn-engine:save-error', (event, data) => {
        VNState.showToast(data && data.message ? data.message : 'Gagal menyimpan game.', 'error', 5000);
    });

    // Load error notification. save-system mengirim alasannya di `error`; membaca
    // `message` saja membuat diagnosis penolakan (naskah berubah, posisi tidak
    // terbukti, berkas rusak) tidak pernah sampai ke pemain, yang tampil selalu
    // pesan umum. Durasinya lebih lama karena alasan itu bisa dua-tiga kalimat.
    registerIPCListener('vn-engine:load-error', (event, data) => {
        const pesan = data && (data.error || data.message);
        VNState.showToast(pesan || 'Gagal memuat save.', 'error', pesan ? 12000 : 5000);
    });

    // Direct special event trigger dari editor
    registerIPCListener('vn-engine:special-event', (event, data) => {
        VNEffects.executeSpecialEvent(data);
    });

    // === HOT-RELOAD: preview config push from editor ===
    registerIPCListener('preview:apply-player-config', async (event, payload) => {
        // Editor dapat mengirim envelope config-only untuk perubahan perilaku
        // (spriteSlots/restrictions). Payload lama tetap didukung dan dianggap perlu
        // refresh CSS, sehingga preview eksternal/custom yang belum bermigrasi aman.
        const isEnvelope = !!(payload && payload.__vnPlayerConfigEnvelope === true);
        const profile = isEnvelope ? payload.profile : payload;
        const refreshCss = !isEnvelope || payload.refreshCss !== false;
        if (!profile) return;
        console.log('[Player] Hot-reload: playerProfile diperbarui dari editor.');

        // N5: tak ada lagi lapisan tema dari JSON yang perlu dipasang/dicabut
        // di sini. Yang di-refresh tinggal berkas milik kreator.

        // J1 (audit): hot-reload dulu TIDAK menyentuh cascade theme.css novel/chapter
        // (itu hanya dimuat sekali saat boot lewat loadAll), sehingga kreator yang
        // membuat/mengubah theme.css harus boot ulang. Sekarang link cascade
        // di-refresh di sini juga — memakai resolver yang sama dengan custom player.
        if (refreshCss) {
            try {
                const css = await ipcRenderer.invoke('vn-engine:resolve-effective-css', {
                    storyTitle: state.storyTitle,
                    chapter: state.chapterName
                });
                ['hot-novel-theme', 'hot-chapter-theme'].forEach((id) => {
                    const old = document.getElementById(id);
                    if (old) old.remove();
                });
                [['hot-novel-theme', css && css.novelUrl], ['hot-chapter-theme', css && css.chapterUrl]]
                    .forEach(([id, href]) => {
                        if (!href) return;
                        const link = document.createElement('link');
                        link.rel = 'stylesheet';
                        link.id = id;
                        // cache-bust agar perubahan isi file ikut terbaca
                        link.href = href + (href.indexOf('?') >= 0 ? '&' : '?') + 't=' + Date.now();
                        document.head.appendChild(link);
                    });
            } catch (e) { /* resolver tak tersedia — lanjutkan tanpa cascade file */ }

            // NORMALISASI URUTAN (koreksi audit #2/#3): appendChild memindahkan node
            // yang sudah ada, jadi re-append berurutan = penegakan cascade kanonik
            // yang murah & idempoten. Menjamin urutan akhir <head> benar TERLEPAS
            // dari cabang mana yang barusan menyentuhnya (refresh cascade, atau
            // injeksi preview-* dari editor yang datang balapan).
            // (N5: `dynamic-theme-css` & `*-custom-css` dicabut bersama lapisan JSON-nya.)
            ['preview-novel-theme', 'hot-novel-theme',
             'preview-chapter-theme', 'hot-chapter-theme'
            ].forEach((id) => {
                const el = document.getElementById(id);
                if (el) document.head.appendChild(el);
            });
        }

        // N5: gaya dialog TIDAK lagi disapu-lalu-dipasang dari config di sini.
        // Menyapu `dialogue-style-*` di jalur hot-reload dulu bahkan MENGHAPUS gaya
        // yang baru saja dipasang shim dari atribut `data-dialogue-style` (FB5) —
        // editor sampai perlu menurunkan nilainya dari FILE hanya untuk menambal itu.
        // Dengan lapisan JSON dicabut, tambalannya tak lagi punya alasan.

        // Update sprite slots
        if (typeof VNSprites !== 'undefined' && VNSprites.setupSpriteSlots) {
            const slotsCount = parseInt(profile.spriteSlots) || 5;
            VNSprites.setupSpriteSlots(slotsCount);
        }

        // Update restrictions
        if (profile.restrictions) {
            state.isAutoModeAllowed = profile.restrictions.autoMode !== false;
            state.isSkipModeAllowed = profile.restrictions.skipMode !== false;
            if (!state.isAutoModeAllowed && dom.autoModeButton) {
                dom.autoModeButton.style.display = 'none';
            } else if (state.isAutoModeAllowed && dom.autoModeButton) {
                dom.autoModeButton.style.display = '';
            }
            if (typeof VNSkip !== 'undefined') VNSkip.setAllowed(state.isSkipModeAllowed);
        }
    });

    // === DOM READY: Fallback untuk preview mode (tanpa chapter context) ===
    document.addEventListener('DOMContentLoaded', () => {
        // Preview mode: tidak menerima set-chapter-context, langsung ready
        // Timeout kecil untuk memberi waktu IPC context sampai duluan
        setTimeout(() => {
            // `__vnSuppressPreviewFallback`: editor menyetelnya saat mode PLAYTHROUGH
            // tersemat — di sana `set-chapter-context` (jalur gameplay asli) yang datang,
            // jadi fallback preview-mode ini justru salah (menyalakan data-vn-preview →
            // mematikan kartu judul & memaksa mode single-entry). Untuk player global,
            // init.js sudah termuat sebelum DOMContentLoaded sehingga fallback ini bisa
            // menyala; flag mencegahnya. (Shim: init.js termuat SETELAH DOMContentLoaded,
            // listener tak pernah terpasang → fallback tak menyala; flag jadi cadangan.)
            if (!state.basePath && !window.__vnSuppressPreviewFallback) {
                console.log('[Player] Preview mode terdeteksi: tidak ada chapter context.');
                state.isPreviewMode = true;
                if (document.body) document.body.setAttribute('data-vn-preview', '1');
                ipcRenderer.send('vn-engine:ready');
                VNInput.setStageClickEnabled(true);
            }
        }, 300);
    });
})();
