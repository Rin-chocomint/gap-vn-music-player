/**
 * VN Player — UI Panels
 * Logika untuk: backlog, save/load modal, settings modal, chapter end screen.
 */

const VNPanels = (() => {
    const { ipcRenderer } = (typeof VNEnginePort !== 'undefined') ? VNEnginePort : require('electron');
    const { dom, state } = VNState;

    function createPanelElement(tagName, cssText, text) {
        const element = document.createElement(tagName);
        if (cssText) element.style.cssText = cssText;
        if (text !== undefined) element.textContent = String(text);
        return element;
    }

    /**
     * Satu-satunya cara panel dibuka atau ditutup di berkas ini.
     *
     * Bukan kerapian: membuka panel HARUS ikut menjeda waktu cerita, dan sebelum
     * ini keduanya dua langkah terpisah di delapan tempat. Yang lupa langkah kedua
     * tidak akan berbunyi apa-apa, ia cuma memajukan cerita di belakang layar yang
     * sedang dibaca pemain. Digabung di sini, lupa menjadi tidak mungkin.
     *
     * Yang dikirim ke VNLifecycle keadaan GABUNGAN, bukan "satu panel dibuka".
     * Pengaturan yang dibuka dari dalam backlog lalu ditutup lagi masih
     * meninggalkan backlog di layar, dan cerita harus tetap diam.
     */
    function tampilkanPanel(el, terlihat) {
        if (el && el.style) el.style.display = terlihat ? 'flex' : 'none';
        VNLifecycle.setPause('panel', isAnyPanelOpen());
    }

    // === BACKLOG ===
    function openBacklog() {
        return ipcRenderer.invoke('vn-engine:get-history').then(history => {
            dom.backlogContent.textContent = '';
            for (const entry of history) {
                const paragraph = document.createElement('p');
                const speaker = document.createElement('strong');
                speaker.textContent = `${entry.speaker}:`;
                paragraph.appendChild(speaker);
                paragraph.appendChild(document.createTextNode(` ${entry.text}`));
                dom.backlogContent.appendChild(paragraph);
            }
            tampilkanPanel(dom.backlogOverlay, true);
            dom.backlogContent.scrollTop = dom.backlogContent.scrollHeight;
        });
    }

    function closeBacklog() {
        tampilkanPanel(dom.backlogOverlay, false);
    }

    // === SAVE/LOAD ===
    async function openSaveLoadModal(mode) {
        state.currentModalMode = mode;
        var _t = (typeof VNI18n !== 'undefined') ? VNI18n.t.bind(VNI18n) : (k => k);
        dom.saveLoadTitle.textContent = mode === 'save' ? _t('saveGame') : _t('loadGame');
        tampilkanPanel(dom.saveLoadModal, true);
        dom.slotsContainer.textContent = 'Loading slots...';

        const slots = await ipcRenderer.invoke('vn-engine:get-save-slots');
        renderSlots(slots);
    }

    // === SLOT SAVE ===
    // Dua slot khusus hidup berdampingan dengan slot bernomor: 'auto' yang ditulis
    // engine sendiri di batas fase dan sesudah tiap pilihan, dan 'quick' milik F5.
    // Keduanya sengaja bukan nomor; alasannya ada di vn-engine/save-system.js.
    const SLOT_KHUSUS = [
        { kunci: 'auto',  label: 'slotAuto',  bolehDitimpaManual: false },
        { kunci: 'quick', label: 'slotQuick', bolehDitimpaManual: true },
    ];

    /**
     * Nama berkas latar yang sedang tampil, untuk thumbnail slot.
     *
     * Nama aset diambil dari dataset yang ditulis changeBackground, bukan dibongkar
     * ulang dari string CSS. Regex lamanya berhenti di kurung tutup PERTAMA, jadi
     * nama seperti "latar (1).jpg" terpotong jadi "latar (1" dan thumbnail slot
     * lahir kosong.
     */
    function potretLatar() {
        if (dom.backgroundVideo && dom.backgroundVideo.style.opacity === '1') {
            const src = dom.backgroundVideo.getAttribute('src');
            return { previewType: 'video', previewImage: src ? src.split('/').pop() : '' };
        }
        const namaAset = dom.background.dataset.src;
        return { previewType: 'image', previewImage: namaAset ? namaAset.split('/').pop() : '' };
    }

    function preferensiPemain() {
        return {
            bgm: state.bgmVolumeMultiplier,
            voice: state.voiceVolumeMultiplier,
            sfx: state.sfxVolumeMultiplier,
            textSpeed: state.TYPE_SPEED,
            autoDelay: state.AUTO_MODE_DELAY
        };
    }

    function kirimSave(slotId) {
        const latar = potretLatar();
        ipcRenderer.send('vn-engine:save-game', {
            slotId,
            previewType: latar.previewType,
            previewImage: latar.previewImage,
            playerPreferences: preferensiPemain()
        });
    }

    function tutupPanelSave() {
        tampilkanPanel(dom.saveLoadModal, false);
        tampilkanPanel(dom.backlogOverlay, false);
    }

    /**
     * Path gambar pratinjau sebuah slot.
     *
     * Dirakit dari folder NOVEL, bukan relatif terhadap dokumen. Bentuk lamanya
     * `../<chapter>/<berkas>` benar sewaktu player.html masih tinggal di dalam
     * folder chapter: dari sana `..` menunjuk folder novel. Sejak player global
     * pindah ke `vn-player/`, `..` menunjuk akar aplikasi, jadi seluruh thumbnail
     * slot menunjuk berkas yang tak pernah ada dan kartunya tampil hitam polos.
     *
     * Slot bisa berasal dari chapter LAIN, jadi acuannya harus folder novel dan
     * bukan `resolveAssetPath` (yang berakar di chapter yang sedang dimainkan).
     */
    function pratinjauSlot(slotData) {
        if (!slotData || !slotData.previewImage) return '';
        const relatif = slotData.chapter + '/' + slotData.previewImage;
        // Player terisolasi: folder novel aktif lewat protokol player.
        if (typeof VNEnginePort !== 'undefined' && VNEnginePort.isolated) return VNEnginePort.novelAssetUrl(relatif);
        if (state.novelPath) return 'file:///' + state.novelPath + '/' + relatif;
        // Preview editor tak pernah menerima novelPath; biarkan bentuk lama supaya
        // tak ada yang berubah di sana.
        return '../' + relatif;
    }

    function buatKartuSlot(kunci, judul, slotData, bolehDitimpaManual) {
        var _t = (typeof VNI18n !== 'undefined') ? VNI18n.t.bind(VNI18n) : ((k) => k);
        const slotEl = document.createElement('div');
        slotEl.className = 'save-slot';
        slotEl.dataset.slotKind = (kunci === 'auto' || kunci === 'quick') ? kunci : 'numbered';
        slotEl.style.cssText = `
            background: #333; border: 2px solid #555; border-radius: 8px;
            overflow: hidden; cursor: pointer; position: relative;
            height: 200px; display: flex; flex-direction: column; transition: transform 0.2s;
        `;
        if (kunci === 'auto') slotEl.style.borderStyle = 'dashed';

        if (slotData) {
            const bgPath = pratinjauSlot(slotData);
            const date = new Date(slotData.timestamp).toLocaleString();

            const mediaArea = createPanelElement('div', 'flex:1;position:relative;background:#000;');
            if (slotData.previewType === 'video' && bgPath) {
                const video = createPanelElement('video', 'width:100%;height:100%;object-fit:cover;position:absolute;top:0;left:0;');
                video.src = bgPath;
                video.autoplay = true;
                video.muted = true;
                video.loop = true;
                mediaArea.appendChild(video);
            } else {
                const image = createPanelElement('div', 'width:100%;height:100%;background-size:cover;background-position:center;position:absolute;top:0;left:0;');
                image.style.backgroundImage = `url(${JSON.stringify(bgPath)})`;
                mediaArea.appendChild(image);
            }

            const metadata = createPanelElement('div', 'position:absolute;bottom:0;left:0;width:100%;background:rgba(0,0,0,0.7);padding:5px;');
            metadata.appendChild(createPanelElement('div', 'font-weight:bold;font-size:1.1em;', slotData.chapter));
            metadata.appendChild(createPanelElement('div', 'font-size:0.8em;color:#aaa;', date));
            mediaArea.appendChild(metadata);
            slotEl.appendChild(mediaArea);
            slotEl.appendChild(createPanelElement('div', 'padding:10px;text-align:center;background:#222;', judul));
        } else {
            slotEl.appendChild(createPanelElement('div', 'flex:1;display:flex;align-items:center;justify-content:center;background:#222;color:#555;', _t('emptySlot')));
            slotEl.appendChild(createPanelElement('div', 'padding:10px;text-align:center;background:#1a1a1a;', judul));
        }

        slotEl.onmouseenter = () => slotEl.style.transform = 'scale(1.05)';
        slotEl.onmouseleave = () => slotEl.style.transform = 'scale(1)';

        slotEl.onclick = () => {
            if (state.currentModalMode === 'save') {
                // Slot otomatis tidak boleh ditimpa manual: ia satu-satunya jaring
                // pengaman yang bekerja tanpa pemain menyadarinya, dan menimpanya
                // dari layar Simpan justru membuangnya persis saat ia paling
                // berguna. Engine sisi main juga menolaknya, ini cuma supaya
                // pemain dapat jawaban alih-alih klik yang tak berbunyi.
                if (!bolehDitimpaManual) {
                    VNState.showToast(_t('slotAutoLocked'), 'info');
                    return;
                }
                if (slotData && !confirm(_t('overwriteSlot'))) return;
                kirimSave(kunci);
                tutupPanelSave();
            } else {
                if (!slotData) return;
                if (confirm(_t('loadConfirm'))) {
                    ipcRenderer.send('vn-engine:load-game', { slotId: kunci });
                    tutupPanelSave();
                }
            }
        };

        return slotEl;
    }

    function renderSlots(slots) {
        var _t = (typeof VNI18n !== 'undefined') ? VNI18n.t.bind(VNI18n) : ((k) => k);
        dom.slotsContainer.textContent = '';

        SLOT_KHUSUS.forEach((spec) => {
            const slotData = slots.find(s => s.slotId === spec.kunci);
            dom.slotsContainer.appendChild(
                buatKartuSlot(spec.kunci, _t(spec.label), slotData, spec.bolehDitimpaManual));
        });

        for (let i = 1; i <= 6; i++) {
            const slotData = slots.find(s => s.slotId === i);
            dom.slotsContainer.appendChild(buatKartuSlot(i, `Slot ${i}`, slotData, true));
        }
    }

    // === SIMPAN CEPAT / MUAT CEPAT (F5 / F9) ===

    function quickSave() {
        kirimSave('quick');
    }

    /**
     * F9 memuat langsung tanpa membuka modal, TAPI tetap bertanya.
     *
     * Satu tombol yang membuang seluruh kemajuan sejak simpanan terakhir, tanpa
     * undo apa pun (memuat save membersihkan riwayat rollback), terlalu dekat
     * dengan jari pemain untuk dibiarkan tanpa pertanyaan. Yang "cepat" di sini
     * adalah tidak perlu membuka menu dan memilih slot, bukan tidak perlu yakin.
     */
    async function quickLoad() {
        var _t = (typeof VNI18n !== 'undefined') ? VNI18n.t.bind(VNI18n) : ((k) => k);
        let slots = [];
        try {
            slots = await ipcRenderer.invoke('vn-engine:get-save-slots');
        } catch (e) {
            slots = [];
        }
        const ada = (slots || []).some(s => s.slotId === 'quick');
        if (!ada) {
            VNState.showToast(_t('noQuickSave'), 'info');
            return;
        }
        if (!confirm(_t('quickLoadConfirm'))) return;
        ipcRenderer.send('vn-engine:load-game', { slotId: 'quick' });
    }

    function closeSaveLoadModal() {
        tampilkanPanel(dom.saveLoadModal, false);
    }

    // === REFERENSI PAPAN KETIK DI SETTINGS ===
    // Daftarnya dibangun dari VNInput.getBindings(), bukan ditulis di markup.
    // Markup settings punya salinan kedua di pustaka templat player, dan custom
    // player boleh mengganti tombolnya sendiri: daftar yang diketik tangan akan
    // berbohong di kedua keadaan itu.

    const KEY_ACTION_LABELS = {
        advance:    'keyAdvance',
        skipHold:   'keySkip',
        rollback:   'keyRollback',
        menu:       'keyMenu',
        backlog:    'keyBacklog',
        quickSave:  'keyQuickSave',
        quickLoad:  'keyQuickLoad',
        toggleUI:   'keyToggleUI',
        choicePrev: 'keyChoicePrev',
        choiceNext: 'keyChoiceNext',
    };

    // Hanya tombol yang tak enak dibaca apa adanya. Sisanya ditampilkan seperti
    // yang dikirim KeyboardEvent.key, dengan huruf tunggal dibesarkan.
    const KEY_DISPLAY = {
        ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→',
        Escape: 'Esc', Control: 'Ctrl',
    };

    function keyLabel(key, _t) {
        if (key === ' ') return _t('keySpace');
        if (KEY_DISPLAY[key]) return KEY_DISPLAY[key];
        return key.length === 1 ? key.toUpperCase() : key;
    }

    function renderKeyboardHelp() {
        if (typeof VNInput === 'undefined' || !VNInput.getBindings) return;
        if (!dom.settingsModal.querySelector) return;

        // Dua bentuk markup beredar. Player bawaan (dan shim, yang menyuntik markup
        // yang sama) punya .settings-body: blok ini masuk ke sana sebagai satu kartu
        // dalam grid. Custom player yang menyalin markup Settings versi lama tidak
        // punya wadah itu, dan di sana blok tetap disisipkan tepat di atas tombol
        // seperti dulu. Menghapus jalur kedua berarti daftar tombolnya lenyap dari
        // player-player itu tanpa pesan apa pun.
        const wadah = dom.settingsModal.querySelector('.settings-body');
        const anchor = wadah ? null : dom.settingsModal.querySelector('.settings-buttons');
        if (!wadah && (!anchor || !anchor.parentNode)) return;

        const old = dom.settingsModal.querySelector('[data-vn-keyboard-help]');
        if (old) old.remove();

        // Papan ketik yang dimatikan custom player tidak boleh tetap didaftar:
        // pemain akan menekan tombol yang memang sudah tidak ada artinya.
        if (!VNInput.isKeyboardEnabled()) return;

        const bindings = VNInput.getBindings();
        const skipMati = (typeof VNSkip !== 'undefined') && !VNSkip.isAllowed();
        const actions = Object.keys(KEY_ACTION_LABELS)
            .filter((action) => (bindings[action] || []).length > 0)
            // Novel yang mematikan skip lewat restrictions tidak boleh tetap
            // mendaftarkan tombolnya di sini: pemain akan menahan Ctrl dan
            // menyangka ada yang rusak.
            .filter((action) => !(action === 'skipHold' && skipMati));
        if (!actions.length) return;

        const _t = (typeof VNI18n !== 'undefined') ? VNI18n.t.bind(VNI18n) : ((k) => k);

        const wrap = document.createElement('section');
        wrap.setAttribute('data-vn-keyboard-help', '');
        if (wadah) {
            wrap.className = 'settings-card';
        } else {
            const divider = document.createElement('div');
            divider.className = 'settings-divider';
            wrap.appendChild(divider);
        }

        const title = document.createElement('div');
        title.className = 'settings-section-title';
        title.textContent = _t('sectionKeyboard');
        wrap.appendChild(title);

        const group = document.createElement('div');
        group.className = 'settings-group';
        actions.forEach((action) => {
            const row = document.createElement('div');
            row.className = 'settings-label';

            const name = document.createElement('span');
            name.textContent = _t(KEY_ACTION_LABELS[action]);

            const keys = document.createElement('span');
            keys.className = 'volume-value';
            keys.textContent = bindings[action].map((k) => keyLabel(k, _t)).join(' / ');

            row.appendChild(name);
            row.appendChild(keys);
            group.appendChild(row);
        });
        wrap.appendChild(group);

        if (wadah) wadah.appendChild(wrap);
        else anchor.parentNode.insertBefore(wrap, anchor);
    }

    // === SETTINGS MODAL ===
    async function openSettingsModal() {
        dom.settingBgmVolume.value = Math.round(state.bgmVolumeMultiplier * 100);
        dom.settingVoiceVolume.value = Math.round(state.voiceVolumeMultiplier * 100);
        dom.settingSfxVolume.value = Math.round(state.sfxVolumeMultiplier * 100);
        dom.bgmVolumeDisplay.textContent = `${Math.round(state.bgmVolumeMultiplier * 100)}%`;
        dom.voiceVolumeDisplay.textContent = `${Math.round(state.voiceVolumeMultiplier * 100)}%`;
        dom.sfxVolumeDisplay.textContent = `${Math.round(state.sfxVolumeMultiplier * 100)}%`;

        if (dom.settingTextSpeed) {
            dom.settingTextSpeed.value = state.TYPE_SPEED;
            dom.textSpeedDisplay.textContent = `${state.TYPE_SPEED}ms`;
        }
        if (dom.settingAutoDelay) {
            dom.settingAutoDelay.value = state.AUTO_MODE_DELAY;
            dom.autoDelayDisplay.textContent = `${(state.AUTO_MODE_DELAY / 1000).toFixed(1)}s`;
        }

        if (dom.settingSkipSeenOnly) {
            dom.settingSkipSeenOnly.checked = !!state.skipSeenOnly;
        }

        try {
            const isFullscreen = await ipcRenderer.invoke('window:is-fullscreen');
            dom.fullscreenToggle.checked = isFullscreen;
        } catch (e) { /* skip */ }

        renderKeyboardHelp();
        tampilkanPanel(dom.settingsModal, true);

        // Hook: player:settings-render — extensions bisa inject custom UI ke settings modal
        VNRegistry.runHooks('player:settings-render', { modal: dom.settingsModal });
    }

    function closeSettingsModal() {
        tampilkanPanel(dom.settingsModal, false);
    }

    // === STATUS PANEL ===
    // "Ada panel yang sedang menutupi layar?" ditanyakan rollback dan papan ketik
    // dengan jawaban yang harus sama persis. Dulu tiga perbandingan style.display
    // itu ditulis ulang di tiap pemanggil.
    function isPanelOpen(el) {
        return !!(el && el.style && el.style.display === 'flex');
    }
    function isBacklogOpen() { return isPanelOpen(dom.backlogOverlay); }
    function isSaveLoadOpen() { return isPanelOpen(dom.saveLoadModal); }
    function isSettingsOpen() { return isPanelOpen(dom.settingsModal); }
    function isAnyPanelOpen() { return isBacklogOpen() || isSaveLoadOpen() || isSettingsOpen(); }

    /**
     * Tutup SATU lapis teratas saja, dan laporkan apakah memang ada yang ditutup.
     * Dipakai Escape: pemain yang membuka Settings dari dalam backlog mengharapkan
     * tekanan pertama mengembalikannya ke backlog, bukan menutup dua-duanya.
     */
    function closeTopPanel() {
        if (isSettingsOpen()) { closeSettingsModal(); return true; }
        if (isSaveLoadOpen()) { closeSaveLoadModal(); return true; }
        if (isBacklogOpen()) { closeBacklog(); return true; }
        return false;
    }

    // === ROLLBACK ===
    // Mundur satu baris. Tiga pemicu masuk ke sini: tombol di layar, scroll-wheel
    // ke atas, dan PageUp lewat input-controller. Engine mengabaikan diam-diam bila
    // riwayatnya kosong; tombolnya sendiri di-disable lewat payload.canRollback
    // (lihat init.js).
    let _lastRollbackAt = 0;
    function requestRollback() {
        if (state.isLabelPreviewMode) return;
        if (state.isEventBlocking) return;
        if (isAnyPanelOpen()) return;
        // Scene apa pun yang sedang menyala memblokir rollback, bukan cuma layar
        // akhir. Dulu pengecekan ini menunjuk `#chapter-end-screen`, jadi ending
        // buatan kreator tidak ikut memblokir. `data-vn-scene` di <body> dipasang
        // VNPlayer.scene, sehingga berlaku untuk semua scene tanpa kecuali.
        if (document.body && document.body.hasAttribute('data-vn-scene')) return;
        const now = Date.now();
        if (now - _lastRollbackAt < 180) return; // redam spam scroll
        _lastRollbackAt = now;
        // Maju cepat dan mundur satu baris adalah dua niat yang berlawanan.
        // Dibiarkan menyala, skip langsung menarik pemain maju lagi sebelum ia
        // sempat membaca baris yang barusan ia cari.
        if (typeof VNSkip !== 'undefined') VNSkip.stop();
        ipcRenderer.send('vn-engine:request-prev-line', ...VNLifecycle.sessionArgs());
    }

    // === SETUP SEMUA EVENT LISTENERS UI ===
    function setupUIListeners() {
        if (dom.rollbackButton) {
            dom.rollbackButton.addEventListener('click', (e) => { e.stopPropagation(); requestRollback(); });
        }
        window.addEventListener('wheel', (e) => {
            if (e.deltaY >= 0) return;
            if (e.target && e.target.closest && e.target.closest('#backlog-overlay, #save-load-modal, #settings-modal')) return;
            requestRollback();
        }, { passive: true });

        // Backlog
        dom.historyButton.addEventListener('click', (e) => { e.stopPropagation(); openBacklog(); });
        dom.closeBacklogButton.addEventListener('click', (e) => { e.stopPropagation(); closeBacklog(); });
        dom.backlogOverlay.addEventListener('click', (e) => e.stopPropagation());

        // Save/Load
        dom.saveButton.addEventListener('click', () => openSaveLoadModal('save'));
        dom.loadButton.addEventListener('click', () => openSaveLoadModal('load'));
        dom.closeSaveLoadModal.onclick = closeSaveLoadModal;
        dom.saveLoadModal.addEventListener('click', (e) => e.stopPropagation());

        // Settings
        dom.settingButton.addEventListener('click', () => openSettingsModal());
        dom.closeSettingsBtn.addEventListener('click', closeSettingsModal);
        dom.saveSettingsBtn.addEventListener('click', () => {
            VNAudio.saveVolumeSettings();
            closeSettingsModal();
        });

        dom.settingsModal.addEventListener('click', (e) => {
            if (e.target === dom.settingsModal) closeSettingsModal();
            e.stopPropagation();
        });

        // Volume sliders
        dom.settingBgmVolume.addEventListener('input', () => {
            const val = parseInt(dom.settingBgmVolume.value);
            dom.bgmVolumeDisplay.textContent = `${val}%`;
            state.bgmVolumeMultiplier = val / 100;
            VNAudio.applyVolumeSettings();
        });

        dom.settingVoiceVolume.addEventListener('input', () => {
            const val = parseInt(dom.settingVoiceVolume.value);
            dom.voiceVolumeDisplay.textContent = `${val}%`;
            state.voiceVolumeMultiplier = val / 100;
            VNAudio.applyVolumeSettings();
        });

        dom.settingSfxVolume.addEventListener('input', () => {
            const val = parseInt(dom.settingSfxVolume.value);
            dom.sfxVolumeDisplay.textContent = `${val}%`;
            state.sfxVolumeMultiplier = val / 100;
        });

        // Fullscreen toggle
        dom.fullscreenToggle.addEventListener('change', () => {
            ipcRenderer.send('window:toggle-fullscreen', dom.fullscreenToggle.checked);
        });

        // Text speed slider
        if (dom.settingTextSpeed) {
            dom.settingTextSpeed.addEventListener('input', () => {
                const val = parseInt(dom.settingTextSpeed.value);
                dom.textSpeedDisplay.textContent = `${val}ms`;
                state.TYPE_SPEED = val;
            });
        }

        // Auto mode delay slider
        if (dom.settingAutoDelay) {
            dom.settingAutoDelay.addEventListener('input', () => {
                const val = parseInt(dom.settingAutoDelay.value);
                dom.autoDelayDisplay.textContent = `${(val / 1000).toFixed(1)}s`;
                state.AUTO_MODE_DELAY = val;
            });
        }

        // Kotak "lewati hanya teks yang sudah dibaca"
        if (dom.settingSkipSeenOnly) {
            dom.settingSkipSeenOnly.addEventListener('change', () => {
                state.skipSeenOnly = !!dom.settingSkipSeenOnly.checked;
            });
        }

        // Skip mode
        if (dom.skipModeButton) {
            dom.skipModeButton.addEventListener('click', (e) => {
                e.stopPropagation();
                if (typeof VNSkip !== 'undefined') VNSkip.toggle();
            });
        }

        // Auto mode
        dom.autoModeButton.addEventListener('click', (e) => {
            e.stopPropagation();
            // Auto dan skip sama-sama memajukan cerita sendiri; menyala bersama,
            // keduanya menjadwalkan baris yang sama dan cerita melompat dua langkah.
            if (typeof VNSkip !== 'undefined') VNSkip.stop();
            state.isAutoMode = !state.isAutoMode;
            dom.autoModeButton.classList.toggle('active', state.isAutoMode);
            if (state.isAutoMode) {
                if (!state.isTyping && !dom.makeChoiceContainer.classList.contains('visible')) {
                    VNTypewriter.finishTyping();
                }
            } else {
                VNLifecycle.cancelSlot('auto');
            }
        });

        // Back to hub — selalu lewat IPC routing (vn-engine:return-to-hub)
        dom.backToHubButton.addEventListener('click', (e) => {
            e.stopPropagation();
            if (state.isPreviewMode) {
                ipcRenderer.send('vn-engine:close-preview-window');
            } else if (state.storyTitle) {
                ipcRenderer.send('vn-engine:return-to-hub', { storyTitle: state.storyTitle });
            } else {
                ipcRenderer.send('vn-engine:exit-to-manager');
            }
        });
    }

    return {
        openBacklog,
        closeBacklog,
        openSaveLoadModal,
        closeSaveLoadModal,
        quickSave,
        quickLoad,
        openSettingsModal,
        closeSettingsModal,
        setupUIListeners,
        requestRollback,
        isBacklogOpen,
        isSaveLoadOpen,
        isSettingsOpen,
        isAnyPanelOpen,
        closeTopPanel,
    };
})();
