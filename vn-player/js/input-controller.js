/**
 * VN Player - Input Controller
 * Klik panggung, papan ketik, dan transisi keluar.
 */

const VNInput = (() => {
    const { ipcRenderer } = (typeof VNEnginePort !== 'undefined') ? VNEnginePort : require('electron');
    const { dom, state } = VNState;

    // ============================================================================
    // 1. KEPEMILIKAN KLIK PANGGUNG
    // Satu pintu untuk memasang dan mencopot handler klik panggung, supaya ada satu
    // jawaban yang bisa dipercaya atas pertanyaan "kalau panggung diklik sekarang,
    // ceritanya maju atau tidak".
    // ============================================================================

    // Dulu add/removeEventListener dipanggil sendiri-sendiri di sepuluh tempat
    // (display-controller, init). Selama cuma mouse yang memakainya itu tak terasa:
    // kalau handler-nya kebetulan sedang tercopot, klik ya diam. Papan ketik tidak
    // sebaik itu nasibnya. Tombol Enter harus tahu kapan ia sedang berhak memajukan
    // cerita, dan menurunkan itu dari kondisi DOM berarti menyalin ulang sepuluh
    // keputusan tadi ke tempat yang pasti akan basi begitu salah satunya berubah.
    let _stageClickActive = false;

    function setStageClickEnabled(active) {
        const next = !!active;
        if (next === _stageClickActive) return;
        _stageClickActive = next;
        if (next) dom.gameContainer.addEventListener('click', handleGameContainerClick);
        else dom.gameContainer.removeEventListener('click', handleGameContainerClick);
    }

    function isStageClickEnabled() { return _stageClickActive; }

    // ============================================================================
    // 2. HANDLER KLIK PANGGUNG
    // ============================================================================

    /** Handler utama untuk klik di game container */
    function handleGameContainerClick() {
        VNAudio.ensureAudioContext();

        // Block saat special event aktif
        if (state.isEventBlocking) return;

        // UI sedang disembunyikan: input pertama mengembalikannya, bukan memajukan
        // cerita. Pemain yang menyembunyikan kotak dialog untuk melihat latar tidak
        // seharusnya kehilangan satu baris hanya karena ingin melihatnya lagi.
        if (_uiHidden) { setUIHidden(false); return; }

        advanceStory();
    }

    /**
     * Kirim permintaan baris berikutnya, kalau memang masih jadi hak kita.
     *
     * Hak itu satu per baris dan dipegang VNLifecycle. Yang menahan bukan kerapian:
     * balasan main process asinkron, jadi selama menunggu payload baru layar masih
     * menampilkan baris yang SAMA dan setiap pihak yang melihatnya menyimpulkan
     * "belum maju". `[nw]` yang menembak lebih dulu lalu disusul langkah skip
     * menghasilkan dua permintaan, dan baris di antaranya lewat tanpa pernah tampil.
     */
    function _mintaBarisBerikutnya() {
        if (!VNLifecycle.claimAdvance()) return false;
        if (state.isLabelPreviewMode) {
            ipcRenderer.send('vn-engine:preview-label-next', ...VNLifecycle.sessionArgs());
        } else {
            ipcRenderer.send('vn-engine:request-next-line', ...VNLifecycle.sessionArgs());
        }
        return true;
    }

    /**
     * Satu langkah maju cerita, tanpa aturan "input pertama mengembalikan UI" di
     * atas. Skip memanggil ini langsung, dan ia butuh JAWABAN: `true` berarti
     * permintaan baris berikutnya sedang menunggu balasan (dikirim barusan, sudah
     * dikirim pihak lain, atau pasti dikirim begitu transisi keluar selesai),
     * `false` berarti langkah ini cuma menuntaskan ketikan dan baris di layar masih
     * yang sama. Tanpa perbedaan itu skip tak bisa tahu kapan ia harus menunggu
     * render dan kapan ia harus melangkah lagi sendiri.
     */
    function advanceStory() {
        // Pemain memajukan sendiri, jadi kelanjutan otomatis yang menggantung
        // (auto mode maupun [nw]) dibatalkan. Tanpa ini keduanya mengirim
        // permintaan untuk baris yang sama dan satu baris terlewat.
        VNLifecycle.cancelSlot('auto');

        // Cek transisi keluar
        if (state.pendingExitTransition) {
            // Haknya diambil SEKARANG, bukan nanti saat transisinya selesai.
            // Di antara keduanya ada ratusan milidetik animasi, dan selama itu
            // layar masih menampilkan baris yang sama.
            if (!VNLifecycle.claimAdvance()) return true;
            const exitTransition = { ...state.pendingExitTransition };
            state.pendingExitTransition = null;

            // Digerbang epoch saat haknya diambil, dan sekali pakai.
            //
            // Hak yang diambil di atas berlaku untuk BARIS ITU. Di antara pengambilan
            // dan pemanggilan callback ini ada seluruh durasi animasi, dan barisnya
            // bisa berganti duluan lewat jalur lain: rollback, muat save, atau
            // payload yang datang sendiri. Saat itu `beginEntry` sudah melepas hak
            // lama, jadi memeriksa hak di sini justru salah arah: yang tersisa bukan
            // "apakah masih ada hak" melainkan "apakah hak ini masih hak yang sama".
            //
            // Mengambil `claimAdvance` kedua di sini juga salah: haknya sudah
            // dipegang sendiri, jadi permintaan kedua pasti ditolak dan transisi
            // yang masih sah tak pernah melanjutkan cerita.
            //
            // Sekali pakai karena callback ini diserahkan ke handler transisi,
            // termasuk milik kreator, dan tak ada yang menjamin ia cuma memanggilnya
            // sekali. Animasi dan pembersihan overlay tetap boleh selesai walau hak
            // mengirimnya sudah gugur; yang dijaga cuma perpindahan barisnya.
            let sudahMinta = false;
            const renderNextScene = VNLifecycle.guard(() => {
                if (sudahMinta) return;
                sudahMinta = true;
                ipcRenderer.send('vn-engine:request-next-line', ...VNLifecycle.sessionArgs());
            });

            // Haknya sudah diambil di atas, jadi handler yang gagal sebelum memanggil
            // callback-nya mengunci cerita: tiap klik berikutnya ditolak claimAdvance
            // dan tak ada yang akan mengirim permintaannya. Fallback-nya permintaan
            // itu sendiri, sekali pakai lewat `sudahMinta`, dengan overlay
            // dibersihkan. Digerbang epoch seperti callback-nya: penolakan yang
            // datang sesudah baris berganti tidak memajukan baris yang baru.
            const exitFailed = VNLifecycle.guard(() => {
                if (typeof VNTransitions !== 'undefined' && VNTransitions.clearOverlay) VNTransitions.clearOverlay();
                renderNextScene();
            });
            const runExitHandler = () => {
                let name = exitTransition.effect;
                let handler = VNRegistry.get('transition', name);
                if (!handler) {
                    name = 'cut';
                    handler = VNRegistry.get('transition', 'cut');
                }
                if (!handler) { renderNextScene(); return; }
                VNRegistry.callHandler('transition', name, handler,
                    [renderNextScene, exitTransition.sfx, exitTransition.volume, exitTransition.delay, exitTransition.pan, null],
                    exitFailed);
            };

            // Transisi gabungan: dua fade beruntun dilebur jadi satu animasi sambung.
            // Warna diambil dari NAMA efek pilihan kreator (fade_black -> 'black'),
            // bukan lagi hardcode putih ke hitam (audit G1). Kombinasi spesifik yang
            // terdaftar di registry (mis. dari extension) tetap menang lebih dulu.
            if (exitTransition.nextEffect &&
                exitTransition.effect.startsWith('fade_') &&
                exitTransition.nextEffect.startsWith('fade_')) {
                const combinedName = 'combined_' + exitTransition.effect + '_to_' + exitTransition.nextEffect;
                const specific = VNRegistry.get('transition', combinedName);
                if (specific) {
                    VNRegistry.callHandler('transition', combinedName, specific,
                        [renderNextScene, exitTransition.sfx, exitTransition.volume], exitFailed);
                } else if (typeof VNTransitions !== 'undefined' && VNTransitions.runCombinedFade) {
                    VNRegistry.callHandler('transition', combinedName, VNTransitions.runCombinedFade, [
                        exitTransition.effect.slice('fade_'.length),
                        exitTransition.nextEffect.slice('fade_'.length),
                        renderNextScene, exitTransition.sfx, exitTransition.volume
                    ], exitFailed);
                } else {
                    // Fallback defensif (transitions.js belum termuat): jalankan
                    // transisi keluar biasa daripada diam.
                    runExitHandler();
                }
            } else {
                // Transisi keluar normal
                runExitHandler();
            }
            return true;
        }

        // Text screen overlay
        if (dom.textScreenOverlay.style.display === 'flex') {
            // JANGAN sembunyikan overlay di sini (dulu: display='none' langsung).
            // Itu membuka celah flicker: layar di balik overlay (background/
            // sprite) sempat terlihat POLOS tanpa penutup selama round-trip IPC
            // sampai transisi entri berikutnya mulai menutup. renderContent()
            // sudah menyembunyikan overlay ini sendiri, tepat digerbang oleh
            // transisi entri berikutnya: biarkan itu satu-satunya yang
            // menyembunyikan (overlay tetap menutup layar sampai saat itu).
            _mintaBarisBerikutnya();
            return true;
        }

        // Ketikan belum tuntas
        if (state.isTyping) {
            // finishTyping melapor kalau ia sendiri sudah menjadwalkan lanjut
            // (tag [nw], atau auto mode). Meneruskan laporan itu apa adanya
            // mencegah skip mengirim permintaan kedua di atasnya.
            return VNTypewriter.finishTyping() === true;
        }

        // Default: minta baris berikutnya. Tetap melapor  walau haknya
        // sudah diambil pihak lain: permintaannya memang sedang menunggu balasan,
        // dan itulah yang perlu diketahui skip supaya tidak melangkah lagi.
        _mintaBarisBerikutnya();
        return true;
    }

    // ============================================================================
    // 3. SEMBUNYIKAN UI
    // Menyingkirkan kotak dialog dan tombol supaya latar serta sprite terlihat utuh.
    // ============================================================================

    // Yang disembunyikan ditunjuk lewat PERAN, bukan id. Player buatan kreator yang
    // menata ulang markupnya sendiri ikut tersembunyi tanpa menulis apa pun, asalkan
    // perannya tetap dinyatakan (kontrak yang sama dengan resolusi DOM di state.js).
    const HIDEABLE_ROLES = [
        'dialogue', 'choices', 'btn-hub', 'btn-rollback', 'btn-skip', 'btn-auto', 'btn-history'
    ];

    let _uiHidden = false;

    // Disembunyikan lewat style inline, bukan kelas CSS. Kotak dialog bawaan diatur
    // `#dialogue-box.visible` yang mengandung id, jadi aturan berbasis peran (tanpa
    // id) selalu kalah spesifisitas dan cuma bisa menang dengan `!important`.
    // Style inline menang tanpa perlu itu, dan mengosongkannya mengembalikan nilai
    // milik kelas apa adanya termasuk transisinya.
    function setUIHidden(hidden) {
        const next = !!hidden;
        _uiHidden = next;
        HIDEABLE_ROLES.forEach((role) => {
            document.querySelectorAll('[data-player-role="' + role + '"]').forEach((el) => {
                el.style.opacity = next ? '0' : '';
                el.style.pointerEvents = next ? 'none' : '';
            });
        });
        // Penanda untuk CSS kreator: `body[data-vn-ui="hidden"]`. Elemen di luar
        // daftar peran di atas (mis. HUD buatan sendiri) bisa ikut menghilang
        // dengan menumpang penanda ini.
        if (document.body) {
            if (next) document.body.setAttribute('data-vn-ui', 'hidden');
            else document.body.removeAttribute('data-vn-ui');
        }
    }

    function isUIHidden() { return _uiHidden; }

    // ============================================================================
    // 4. NAVIGASI PILIHAN
    // ============================================================================

    let _choiceIndex = 0;

    function choicesVisible() {
        const c = dom.makeChoiceContainer;
        if (!c || !c.classList) return false;
        // Mode input teks memakai wadah yang sama tapi isinya <input>: panah dan
        // Enter di sana milik formulir, bukan milik navigasi pilihan.
        return !!c.classList.contains('visible') && !c.classList.contains('text-input-mode');
    }

    function choiceButtons() {
        const c = dom.makeChoiceContainer;
        if (!c || !c.querySelectorAll) return [];
        const found = c.querySelectorAll('button.choice');
        return (found && found.length) ? Array.prototype.slice.call(found) : [];
    }

    function applyChoiceHighlight() {
        const buttons = choiceButtons();
        if (!buttons.length) return;
        if (_choiceIndex < 0) _choiceIndex = 0;
        if (_choiceIndex >= buttons.length) _choiceIndex = buttons.length - 1;
        buttons.forEach((btn, i) => btn.classList.toggle('choice-selected', i === _choiceIndex));
    }

    function moveChoice(step) {
        const buttons = choiceButtons();
        if (!buttons.length) return;
        _choiceIndex = (_choiceIndex + step + buttons.length) % buttons.length;
        applyChoiceHighlight();
    }

    function confirmChoice() {
        const buttons = choiceButtons();
        if (!buttons.length) return;
        const btn = buttons[Math.min(Math.max(_choiceIndex, 0), buttons.length - 1)];
        // .click() dipakai, bukan commitChoice: seluruh aturan komit (token one-shot,
        // pembatalan timer QTE, penguncian tombol saat timeout) hidup di onclick
        // milik display-controller dan tidak boleh punya salinan kedua di sini.
        if (btn) btn.click();
    }

    /** Dipanggil display-controller sesudah satu set pilihan tampil. */
    function onChoicesShown() {
        _choiceIndex = 0;
        applyChoiceHighlight();
    }

    // ============================================================================
    // 5. PAPAN KETIK
    // Tombol dipetakan ke AKSI bernama. Yang jadi kontrak ke luar adalah nama
    // aksinya, bukan tombolnya: custom player mengganti tombol lewat
    // VNPlayer.input.setBindings, dan array kosong berarti aksi itu mati sendiri
    // tanpa harus mematikan seluruh papan ketik.
    // ============================================================================

    // Yang dicocokkan adalah KeyboardEvent.key ('Enter', ' ', 'ArrowUp', 'h'),
    // bukan keyCode yang sudah usang. Huruf dibandingkan tanpa peduli besar-kecil
    // sehingga Shift+H tetap kena.
    const DEFAULT_BINDINGS = {
        advance:    ['Enter', ' '],
        skipHold:   ['Control'],
        rollback:   ['PageUp'],
        menu:       ['Escape'],
        backlog:    ['Tab'],
        quickSave:  ['F5'],
        quickLoad:  ['F9'],
        toggleUI:   ['h'],
        choicePrev: ['ArrowUp', 'ArrowLeft'],
        choiceNext: ['ArrowDown', 'ArrowRight'],
    };

    let _bindings = cloneBindings(DEFAULT_BINDINGS);
    let _keyboardEnabled = true;
    let _keyboardBound = false;

    function cloneBindings(src) {
        const out = {};
        Object.keys(src).forEach((k) => { out[k] = src[k].slice(); });
        return out;
    }

    function panels() {
        return (typeof VNPanels !== 'undefined') ? VNPanels : null;
    }

    const ACTIONS = {
        advance() {
            if (_uiHidden) { setUIHidden(false); return; }
            const p = panels();
            if (p && p.isAnyPanelOpen()) return;
            if (state.isEventBlocking) return;
            if (choicesVisible()) { confirmChoice(); return; }
            if (!_stageClickActive) return;
            handleGameContainerClick();
        },

        rollback() {
            // Berbeda dengan advance: UI dikembalikan DAN rollback tetap jalan.
            // Mundur satu baris tanpa kotak dialog yang terlihat tidak ada gunanya.
            if (_uiHidden) setUIHidden(false);
            const p = panels();
            if (p && p.requestRollback) p.requestRollback();
        },

        menu() {
            const p = panels();
            if (!p) return;
            // Escape mengupas satu lapis: settings, lalu save/load, lalu backlog.
            // Baru kalau tak ada yang terbuka, ia membuka menunya.
            if (p.closeTopPanel()) return;
            if (_uiHidden) { setUIHidden(false); return; }
            if (state.isEventBlocking) return;
            p.openBacklog();
        },

        backlog() {
            const p = panels();
            if (!p) return;
            if (p.isSaveLoadOpen() || p.isSettingsOpen()) return;
            if (p.isBacklogOpen()) p.closeBacklog();
            else p.openBacklog();
        },

        toggleUI() {
            const p = panels();
            if (p && p.isAnyPanelOpen()) return;
            setUIHidden(!_uiHidden);
        },

        // Simpan cepat tetap boleh saat UI disembunyikan atau saat pilihan tampil:
        // keduanya keadaan sah untuk mengamankan posisi, dan menyimpan tidak
        // memajukan apa pun. Yang dihalangi cuma saat ada panel di depan (pemain
        // sudah punya tombol Simpan di sana) dan saat special event menahan layar.
        quickSave() {
            const p = panels();
            if (p && p.isAnyPanelOpen()) return;
            if (state.isEventBlocking) return;
            if (p && p.quickSave) p.quickSave();
        },

        quickLoad() {
            const p = panels();
            if (p && p.isAnyPanelOpen()) return;
            if (state.isEventBlocking) return;
            if (p && p.quickLoad) p.quickLoad();
        },

        choicePrev() {
            if (_uiHidden || !choicesVisible()) return;
            moveChoice(-1);
        },

        choiceNext() {
            if (_uiHidden || !choicesVisible()) return;
            moveChoice(1);
        },
    };

    function isEditableTarget(target) {
        if (!target || !target.tagName) return false;
        const tag = target.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
        return target.isContentEditable === true;
    }

    function normalizeKey(key) {
        return (typeof key === 'string' && key.length === 1) ? key.toLowerCase() : key;
    }

    function matchesAction(action, key) {
        const keys = _bindings[action];
        if (!keys || !keys.length) return false;
        const wanted = normalizeKey(key);
        for (let i = 0; i < keys.length; i++) {
            if (normalizeKey(keys[i]) === wanted) return true;
        }
        return false;
    }

    function resolveAction(key) {
        const wanted = normalizeKey(key);
        const names = Object.keys(_bindings);
        for (let i = 0; i < names.length; i++) {
            const keys = _bindings[names[i]];
            if (!keys) continue;
            for (let j = 0; j < keys.length; j++) {
                if (normalizeKey(keys[j]) === wanted) return names[i];
            }
        }
        return null;
    }

    function skip() {
        return (typeof VNSkip !== 'undefined') ? VNSkip : null;
    }

    function handleKeyDown(e) {
        if (!_keyboardEnabled) return;
        // Tahan-tekan diabaikan. Mempercepat cerita dengan menahan Enter adalah
        // pekerjaan mode skip, bukan efek samping dari auto-repeat sistem operasi.
        if (e.repeat) return;
        // Formulir menang mutlak. Entri input teks bebas (nama pemain) memakai
        // <input> di dalam wadah pilihan; spasi di sana harus jadi spasi.
        if (isEditableTarget(e.target)) return;

        // Diperiksa SEBELUM penjaga modifier di bawah. Ctrl itu sendiri modifier:
        // penekanannya membawa `e.ctrlKey === true`, jadi kalau urutannya dibalik
        // tombol tahan-untuk-skip tersaring habis dan tak pernah sampai ke sini.
        if (matchesAction('skipHold', e.key)) {
            const s = skip();
            if (s) s.setHeld(true);
            e.preventDefault();
            return;
        }

        // Kombinasi bermodifier dibiarkan lewat: itu wilayah pintasan aplikasi
        // (mis. DevTools), dan menelannya di sini bikin susah dilacak.
        if (e.ctrlKey || e.altKey || e.metaKey) return;

        const action = resolveAction(e.key);
        if (!action) return;
        const handler = ACTIONS[action];
        if (!handler) return;

        e.preventDefault();
        handler();
    }

    // Sengaja TIDAK menghormati _keyboardEnabled: custom player yang mematikan
    // papan ketik di tengah tahanan Ctrl akan meninggalkan skip menyala selamanya
    // kalau pelepasannya ikut dimatikan. Melepas sesuatu yang tidak ditahan aman.
    function handleKeyUp(e) {
        if (!matchesAction('skipHold', e.key)) return;
        const s = skip();
        if (s) s.setHeld(false);
    }

    function setupKeyboard() {
        if (_keyboardBound) return;
        _keyboardBound = true;
        window.addEventListener('keydown', handleKeyDown);
        window.addEventListener('keyup', handleKeyUp);
        // Alt+Tab keluar dengan Ctrl masih tertekan tidak pernah mengirim keyup ke
        // halaman ini. Tanpa pelepasan paksa di sini, pemain kembali ke jendela yang
        // ceritanya sudah berjalan sendiri entah sejauh mana.
        window.addEventListener('blur', () => {
            const s = skip();
            if (s) s.setHeld(false);
        });
    }

    function setKeyboardEnabled(enabled) {
        _keyboardEnabled = !!enabled;
        return _keyboardEnabled;
    }

    function isKeyboardEnabled() { return _keyboardEnabled; }

    function getBindings() { return cloneBindings(_bindings); }

    /**
     * Ganti tombol untuk sebagian aksi. Aksi yang tak disebut tetap seperti semula,
     * dan nama aksi yang tak dikenal diabaikan diam-diam supaya salah ketik di
     * player kreator tidak mematikan papan ketik seluruhnya.
     */
    function setBindings(map) {
        if (!map || typeof map !== 'object') return getBindings();
        Object.keys(map).forEach((action) => {
            if (!Object.prototype.hasOwnProperty.call(DEFAULT_BINDINGS, action)) return;
            const value = map[action];
            if (Array.isArray(value)) {
                _bindings[action] = value.filter((k) => typeof k === 'string' && k.length > 0);
            } else if (typeof value === 'string' && value.length > 0) {
                _bindings[action] = [value];
            } else {
                _bindings[action] = [];
            }
        });
        return getBindings();
    }

    function resetBindings() {
        _bindings = cloneBindings(DEFAULT_BINDINGS);
        return getBindings();
    }

    return {
        handleGameContainerClick,
        advanceStory,
        setStageClickEnabled,
        isStageClickEnabled,
        setUIHidden,
        isUIHidden,
        onChoicesShown,
        setupKeyboard,
        setKeyboardEnabled,
        isKeyboardEnabled,
        getBindings,
        setBindings,
        resetBindings,
    };
})();
