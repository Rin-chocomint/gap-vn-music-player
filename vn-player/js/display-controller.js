/**
 * VN Player — Display Controller
 * Handler utama untuk rendering konten VN.
 * Menangani: background, video, dialogue, choices, scene types, transitions.
 */

const VNDisplay = (() => {
    // Transport dari engine-port.js; di player terisolasi `api.ipc` command di bawah
    // ikut membungkus adapter tertutup itu, bukan ipcRenderer.
    const { ipcRenderer } = (typeof VNEnginePort !== 'undefined') ? VNEnginePort : require('electron');
    const { dom, state } = VNState;

    /**
     * Bungkus path aset jadi nilai CSS `url(...)` yang tahan nama berkas apa pun.
     *
     * Dulu di sini kutipnya dirakit tangan: `url('${resolvedBg}')`. Satu apostrof
     * di nama folder sudah cukup meruntuhkannya — chapter "End - Mina's vengeful
     * sorrow" menutup string CSS tepat di `Mina'`, sisa path jadi sampah, dan
     * Chromium MEMBUANG seluruh deklarasi. Tak ada error di konsol, tak ada
     * gambar rusak: layar cuma hitam padahal script.json-nya benar.
     *
     * `JSON.stringify` memberi string berkutip ganda dengan escape yang persis
     * sama dengan aturan string CSS, jadi apostrof, kutip ganda, maupun backslash
     * ikut selamat. Panel save/load sudah memakai cara ini sejak lama
     * (ui-panels.js) — jalur background-lah yang tertinggal.
     */
    function cssUrl(resolvedPath) {
        return 'url(' + JSON.stringify(resolvedPath) + ')';
    }

    /** Ganti background image dengan fade opsional */
    function changeBackground(newBackground, withFade = true, mode = 'cover') {
        const resolvedBg = resolveAssetPath(newBackground);
        if (!resolvedBg) return;

        // Dibandingkan PERSIS, bukan lewat `includes`: Chromium menormalkan nilai
        // backgroundImage ke bentuk berkutip ganda yang sama dengan keluaran
        // cssUrl(), jadi kesamaan string sudah cukup dan tak bisa cocok separuh.
        const nilaiCss = cssUrl(resolvedBg);
        if (dom.background.style.backgroundImage === nilaiCss) return;

        const bgSize = (mode === 'contain') ? 'contain' : 'cover';

        // Nama aset MENTAH dicatat di dataset supaya pembaca lain (thumbnail slot
        // save) tak perlu membongkar string CSS untuk mendapatkannya kembali.
        dom.background.dataset.src = newBackground;

        if (withFade) {
            dom.backgroundNext.style.backgroundSize = bgSize;
            dom.backgroundNext.style.backgroundImage = nilaiCss;
            dom.backgroundNext.classList.add('visible');
            setTimeout(() => {
                dom.background.style.backgroundSize = bgSize;
                // Dibaca dari backgroundNext, bukan dari nilaiCss yang tertangkap
                // closure: kalau latar berganti lagi sebelum 500 ms habis, yang
                // mendarat harus yang TERBARU, bukan yang menjadwalkan timer ini.
                dom.background.style.backgroundImage = dom.backgroundNext.style.backgroundImage;
                dom.backgroundNext.classList.remove('visible');
            }, 500);
        } else {
            dom.background.style.backgroundSize = bgSize;
            dom.background.style.backgroundImage = nilaiCss;
        }
    }

    /** Tampilkan background gambar (sembunyikan video) */
    function playBackgroundImage(imageSrc, withFade = true, mode = 'cover') {
        if (!imageSrc) return;

        if (dom.backgroundVideo.style.opacity !== '0' || !dom.backgroundVideo.paused) {
            dom.backgroundVideo.style.opacity = 0;
            if (!dom.backgroundVideo.paused) dom.backgroundVideo.pause();
        }
        if (dom.background.style.opacity !== '1') {
            dom.background.style.opacity = 1;
        }
        changeBackground(imageSrc, withFade, mode);
    }

    /**
     * Putar background video (sembunyikan gambar).
     *
     * Sumbernya hanya dimuat ULANG kalau memang berganti berkas. Dulu `.src`
     * ditulis tiap kali fungsi ini dipanggil, dan menulis `.src` — walau isinya
     * string yang sama persis — memerintahkan Chromium menjalankan media load
     * algorithm dari nol. Padahal story-carry menempelkan `video` yang sedang
     * aktif ke SETIAP payload entri berikutnya (vn-engine/story-carry.js, latar
     * lengket), jadi tiap klik lanjut memanggil fungsi ini dengan src itu-itu
     * juga: wallpaper video melompat balik ke detik 0 di setiap baris dialog.
     * Sekarang video jalan terus melintasi entri, seperti BGM.
     *
     * Nama aset MENTAH disimpan di dataset — cara yang sama dipakai
     * changeBackground untuk gambar — supaya pembandingnya tidak bergantung
     * pada normalisasi URL absolut yang dilakukan properti `.src`.
     *
     * `restart: true` adalah jalan keluar eksplisit untuk kasus yang memang
     * ingin mengulang, mis. scene cutscene yang diputar lagi dari awal padahal
     * berkasnya sama dengan yang sedang jadi wallpaper.
     */
    function playBackgroundVideo(videoSrc, shouldMute = true, restart = false) {
        if (!videoSrc) return;
        dom.background.style.opacity = 0;
        dom.backgroundNext.classList.remove('visible');

        if (dom.backgroundVideo.dataset.src !== videoSrc) {
            dom.backgroundVideo.dataset.src = videoSrc;
            dom.backgroundVideo.src = resolveAssetPath(videoSrc);
        } else if (restart && dom.backgroundVideo.readyState > 0) {
            // Berkas yang sama cukup digulung balik; memuat ulang berarti buffer
            // yang sudah panas dibuang percuma dan layar sempat berkedip hitam.
            dom.backgroundVideo.currentTime = 0;
        }

        dom.backgroundVideo.muted = shouldMute;
        dom.backgroundVideo.style.opacity = 1;

        // Yang sudah bermain dibiarkan: play() pada elemen yang sedang jalan
        // memang tak menggulung waktu, tapi menyisakan promise yang gampang
        // ditolak saat entri berganti cepat dan mengotori konsol. Yang paused
        // (mis. baru saja tertutup background gambar) dilanjutkan dari posisi
        // terakhirnya, bukan dari awal.
        if (dom.backgroundVideo.paused) {
            dom.backgroundVideo.play().catch(e => {
                console.error("Gagal memutar video:", e);
                VNState.showToast('Gagal memutar video: ' + (videoSrc.split('/').pop() || videoSrc), 'error');
            });
        }
    }

    // Video load error fallback
    dom.backgroundVideo.addEventListener('error', function () {
        VNState.showToast('Video tidak dapat dimuat.', 'error');
        dom.backgroundVideo.style.opacity = 0;
        dom.background.style.opacity = 1;
        // Dataset dikosongkan supaya percobaan berikutnya ke berkas yang sama
        // benar-benar memuat ulang, bukan disangka "sudah terpasang, lanjut saja".
        delete dom.backgroundVideo.dataset.src;
    });

    /** Tampilkan text screen overlay */
    function showTextScreen(text, duration) {
        dom.textScreenOverlay.querySelector('p').textContent = text || '';
        dom.textScreenOverlay.style.display = 'flex';

        if (state.isAutoMode) {
            VNLifecycle.afterAwake(() => {
                // JANGAN sembunyikan overlay di sini — itu membuka celah (durasi
                // satu round-trip IPC + separuh transisi masuk entri berikutnya)
                // di mana layar di baliknya (background/sprite) sempat terlihat
                // polos tanpa penutup apa pun sebelum transisi baru menutupinya
                // lagi. renderContent() sudah menyembunyikan overlay ini sendiri
                // (baris atas fungsi), TEPAT saat digerbang oleh transisi entri
                // berikutnya — biarkan itu satu-satunya yang menyembunyikan.
                if (VNLifecycle.claimAdvance()) ipcRenderer.send('vn-engine:request-next-line', ...VNLifecycle.sessionArgs());
            }, parseInt(duration) || 3000, 'auto');
        }
    }

    // ---- Timed choice (QTE) — timer aktif saat ini ----
    // Hanya satu choice bertimer boleh aktif pada satu waktu. Disimpan di scope
    // modul agar bisa dibatalkan dari mana pun (pilih manual, render entri baru,
    // keluar dari player). Lihat startChoiceTimer/cancelChoiceTimer.
    let _choiceTimer = null;

    /** Batalkan timer QTE yang sedang berjalan (jika ada). */
    function cancelChoiceTimer() {
        if (!_choiceTimer) return;
        if (_choiceTimer.rafId) cancelAnimationFrame(_choiceTimer.rafId);
        _choiceTimer = null;
    }

    /**
     * Jalankan hitung mundur untuk sebuah choice bertimer.
     * @param {HTMLElement} bar   elemen bar yang menyusut (width 100%→0)
     * @param {number} limitMs    durasi total (ms)
     * @param {Function} onExpire dipanggil sekali saat waktu habis
     *
     * Memakai performance.now() + rAF, bukan CSS transition + setTimeout, supaya
     * bisa DIJEDA. Hitung mundur yang tetap berjalan di balik panel Pengaturan
     * yang terbuka membakar waktu pemain persis saat ia tidak sedang bermain.
     *
     * Waktu jeda tidak dipotong dari `startTime` lewat pendengar kejadian,
     * melainkan dikurangkan dari akumulasi milik VNLifecycle. Alasannya rAF
     * BERHENTI TOTAL selagi dokumen tersembunyi: penghitung yang menunggu frame
     * berikutnya untuk mencatat awal jeda tak akan pernah dapat frame itu, dan
     * sepuluh detik jendela yang diminimalkan masuk utuh ke hitungan pemain.
     */
    function startChoiceTimer(bar, limitMs, onExpire) {
        cancelChoiceTimer();
        const timer = { rafId: null, expired: false };
        _choiceTimer = timer;

        const startTime = performance.now();
        const jedaAwal = VNLifecycle.pausedElapsed();

        const tick = function (now) {
            if (timer !== _choiceTimer || timer.expired) return;
            // Selagi dijeda barnya memang tidak bergerak, dan yang lebih penting:
            // tidak ada jalan sama sekali menuju kedaluwarsa dari sini.
            if (VNLifecycle.isPaused()) { timer.rafId = requestAnimationFrame(tick); return; }
            const elapsed = (now - startTime) - (VNLifecycle.pausedElapsed() - jedaAwal);
            const remaining = Math.max(0, limitMs - elapsed);
            const frac = remaining / limitMs;
            if (bar) {
                bar.style.width = (frac * 100) + '%';
                bar.classList.toggle('urgent', remaining <= 1500);
            }
            if (remaining <= 0) {
                timer.expired = true;
                cancelChoiceTimer();
                onExpire();
                return;
            }
            timer.rafId = requestAnimationFrame(tick);
        };
        timer.rafId = requestAnimationFrame(tick);
    }

    /** Tampilkan pilihan (choice buttons). Mendukung QTE bila data.timeLimit diisi. */
    function displayChoices(choices, entry) {
        cancelChoiceTimer();
        VNInput.setStageClickEnabled(false);
        dom.makeChoiceContainer.innerHTML = "";
        dom.makeChoiceContainer.classList.remove('timed');

        const timeLimit = entry && typeof entry.timeLimit === 'number' && entry.timeLimit > 0
            ? entry.timeLimit : 0;

        // Kirim pilihan (manual maupun timeout) lewat satu jalur — pastikan timer
        // dibatalkan lebih dulu supaya expiry tidak ikut memicu setelah pemain pilih.
        const commitChoice = (optionIndex) => {
            cancelChoiceTimer();
            // Renderer hanya mengirim intent minimal. `text`, `setVariable`,
            // `condition`, dan `jump` selalu di-resolve ulang dari script canonical
            // oleh main process; choiceToken juga membuat commit one-shot.
            const intent = {
                choiceToken: entry && entry.choiceToken,
                optionIndex
            };
            if (state.isLabelPreviewMode) {
                ipcRenderer.send('vn-engine:preview-label-choice-made', intent, ...VNLifecycle.sessionArgs());
            } else {
                ipcRenderer.send('vn-engine:choice-made', intent, ...VNLifecycle.sessionArgs());
            }
            dom.makeChoiceContainer.classList.remove('visible', 'timed');
            VNInput.setStageClickEnabled(true);
        };

        const buttons = [];
        choices.forEach((choice, optionIndex) => {
            const button = document.createElement("button");
            button.className = "choice";
            button.textContent = choice.text;
            button.onclick = (event) => {
                event.stopPropagation();
                commitChoice(optionIndex);
            };
            dom.makeChoiceContainer.appendChild(button);
            buttons.push({ button, choice, optionIndex });
        });

        // QTE: bar hitung mundur + auto-pilih opsi timeout saat waktu habis.
        if (timeLimit) {
            dom.makeChoiceContainer.classList.add('timed');
            const track = document.createElement('div');
            track.className = 'choice-timer-track';
            if (entry.timeLimitLabel) {
                const cap = document.createElement('div');
                cap.className = 'choice-timer-label';
                cap.textContent = entry.timeLimitLabel;
                track.appendChild(cap);
            }
            const bar = document.createElement('div');
            bar.className = 'choice-timer-bar';
            bar.style.width = '100%';
            track.appendChild(bar);
            dom.makeChoiceContainer.appendChild(track);

            // Opsi timeout = yang ber-flag timeout:true (di antara opsi yang LOLOS
            // filter kondisi, jadi selalu valid untuk dipilih). Fallback: opsi
            // terakhir yang tampil — konvensi "ragu = pilihan pasif/terakhir".
            let timeoutEntry = buttons.find(b => b.choice && b.choice.timeout);
            if (!timeoutEntry && buttons.length) timeoutEntry = buttons[buttons.length - 1];

            startChoiceTimer(bar, timeLimit, () => {
                if (!timeoutEntry) return;
                // Kunci input manual selama jendela "reveal" agar klik nyasar tidak
                // memicu choice-made kedua sebelum commit timeout berjalan.
                buttons.forEach(b => { b.button.onclick = null; });
                timeoutEntry.button.classList.add('timed-out');
                buttons.forEach(b => { if (b !== timeoutEntry) b.button.classList.add('dimmed'); });
                // Jeda kecil agar pemain melihat opsi mana yang terpilih otomatis.
                //
                // `afterAwake`, bukan `after`, dan bedanya bukan detail. Hitung
                // mundurnya sendiri sudah berhenti saat panel dibuka, tapi kalau
                // pemain membuka backlog TEPAT di 420 ms ini, komitnya tetap
                // terkirim di balik panel: pilihan yang menentukan cabang cerita
                // diambil tanpa ia melihatnya. Sisa reveal-nya dilanjutkan setelah
                // panelnya ditutup, jadi kelanjutannya tidak hilang, cuma ditahan.
                //
                // Pembatalan saat baris berganti tetap berlaku (rollback, muat
                // save, command yang memaksa maju): pilihan untuk baris yang sudah
                // tidak ada di layar tidak boleh dikirim.
                VNLifecycle.afterAwake(() => commitChoice(timeoutEntry.optionIndex), 420);
            });
        }

        dom.makeChoiceContainer.classList.add('visible');
        // Sorot opsi pertama supaya panah dan Enter punya titik mulai yang terlihat.
        VNInput.onChoicesShown();
    }

    /** Tampilkan input teks bebas (choice.inputType === 'text') — mis. nama pemain. */
    function displayTextInput(data) {
        VNInput.setStageClickEnabled(false);
        dom.makeChoiceContainer.innerHTML = "";
        dom.makeChoiceContainer.classList.add('text-input-mode');

        const form = document.createElement('form');
        form.className = 'choice-text-input-form';

        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'choice-text-input';
        input.placeholder = data.placeholder || '';
        input.maxLength = (typeof data.maxLength === 'number' && data.maxLength > 0) ? data.maxLength : 30;
        input.value = data.defaultValue || '';

        const submitBtn = document.createElement('button');
        submitBtn.type = 'submit';
        submitBtn.className = 'choice-text-input-submit';
        submitBtn.textContent = data.submitLabel || 'OK';

        form.appendChild(input);
        form.appendChild(submitBtn);

        const finish = () => {
            dom.makeChoiceContainer.classList.remove('visible', 'text-input-mode');
            VNInput.setStageClickEnabled(true);
        };
        form.addEventListener('submit', (event) => {
            event.preventDefault();
            event.stopPropagation();
            const value = input.value.trim() || (data.defaultValue || '');
            const channel = state.isLabelPreviewMode
                ? 'vn-engine:preview-label-text-input-submitted'
                : 'vn-engine:text-input-submitted';
            ipcRenderer.send(channel, { value });
            finish();
        });

        dom.makeChoiceContainer.appendChild(form);
        dom.makeChoiceContainer.classList.add('visible');
        setTimeout(() => input.focus(), 50);
    }

    /** Handler efek visual sederhana (shake legacy) */
    function handleEffect(effectData) {
        if (!effectData) return;
        if (effectData.name === 'shake') {
            dom.gameContainer.style.animation = `shake ${effectData.duration || 500}ms`;
            setTimeout(() => { dom.gameContainer.style.animation = ''; }, effectData.duration || 500);
        }
    }

    /**
     * Render konten halaman VN — dipanggil oleh transition handler
     */
    function renderContent(data, isHardTransition = false) {
        cancelChoiceTimer(); // amankan: jangan pernah biarkan timer QTE lama nyangkut ke entri baru
        dom.textScreenOverlay.style.display = 'none';

        // Background
        if (isHardTransition && data.background) {
            playBackgroundImage(data.background, false, data.backgroundMode);
        } else if (!isHardTransition && data.background) {
            playBackgroundImage(data.background, true, data.backgroundMode);
        } else if (data.video && data.type !== 'scene') {
            playBackgroundVideo(data.video, true);
        }

        // Sprites
        VNSprites.processCharSprites(data);

        // SFX umum (bukan sfx transisi)
        if (data.type !== 'scene') {
            VNAudio.playSFX(data.sfx, data.sfxVolume, data.sfxDelay, data.sfxPan);
        }

        // BGM Mute Logic
        if (data.mutePhaseBgm === true && dom.bgmAudio.volume > 0 && !dom.bgmAudio.paused) {
            if (!state.isPhaseBgmCurrentlyMuted) {
                state.originalPhaseBgmVolume = dom.bgmAudio.volume;
                dom.bgmAudio.volume = 0;
                state.isPhaseBgmCurrentlyMuted = true;
            }
        }

        // Audio
        // bgmOneShot: sting yang otomatis kembali ke BGM sebelumnya (bgmResumeSrc/
        // bgmResumeVolume/bgmResumePan, dihitung core.js dari lastBgmState SEBELUM
        // entri ini) setelah bgmOneShotDuration ms. Lihat vn-engine/core.js.
        // bgmLoopStart/bgmLoopEnd (detik): loop-point — intro dimainkan sekali,
        // pengulangan mulai dari loopStart (findings §4).
        // bgmFade (detik) & bgmLoop: keduanya sudah lama ditulis editor + dibawa core,
        // tapi renderer tak pernah membacanya (G1). Kini diteruskan ke playBGM.
        VNAudio.playBGM(data.bgm, data.bgmVolume, data.bgmDelay, data.bgmPan, data.bgmOneShot ? {
            src: data.bgmResumeSrc, volume: data.bgmResumeVolume, pan: data.bgmResumePan, duration: data.bgmOneShotDuration
        } : null, {
            loopStart: data.bgmLoopStart, loopEnd: data.bgmLoopEnd,
            fade: data.bgmFade, loop: data.bgmLoop
        });
        // ambient: channel loop kedua (suasana: hujan, keramaian) — hidup berdampingan
        // dengan BGM; "none"/ambientStop dihentikan core sebelum payload sampai sini.
        VNAudio.playAmbient(data.ambient, data.ambientVolume);
        // Channel bernama (G1): daftar otoritatif per entri — channel yang tak lagi
        // disebut dihentikan. Persistensinya dirawat core.js lewat `lastChannelState`,
        // pola yang SAMA dengan bgm/ambient, sehingga save/load & rollback ikut benar.
        VNAudio.applyAudioChannels(data.audioChannels);
        VNAudio.playVoice(data.voice, data.voiceVolume, data.voiceDelay, data.voicePan);
        handleEffect(data.effect);

        // Special Event
        if (data.specialEvent) {
            VNEffects.executeSpecialEvent(data.specialEvent);
        }

        // Custom Command Execution (Fase 4C → Fase 6: VNAPI)
        if (data.type === 'custom' && data.command) {
            // Selama command berjalan, panggung BERHENTI menerima klik-maju.
            //
            // Kontraknya jelas: command yang memanggil request-next-line, bukan
            // pemain. Tapi handler update-display menyalakan klik panggung untuk
            // SETIAP payload, termasuk payload custom, jadi selama command jalan
            // ada dua pihak yang sama-sama berhak memajukan cerita. Gejalanya
            // persis seperti yang dilaporkan: kartu judul tampil dua detik, pemain
            // mengklik beberapa kali karena mengira harus diklik, tiap klik maju
            // satu baris, lalu timer kartu judul menambah satu lagi. Entri
            // sesudahnya (dalam laporan itu: kotak isian nama) terlewat tanpa
            // pernah tampil.
            //
            // Command interaktif tak dirugikan: kartu judul mode "tunggu klik" dan
            // galeri memasang listener sendiri di elemen scene-nya masing-masing.
            // Klik panggung dinyalakan lagi oleh update-display berikutnya.
            VNInput.setStageClickEnabled(false);

            const handler = VNRegistry.get('command', data.command);
            if (handler) {
                console.log(`[VNDisplay] Mengeksekusi custom command: ${data.command}`);

                // Watchdog: kontrak command custom mewajibkan handler memanggil
                // 'vn-engine:request-next-line' SENDIRI (termasuk di semua jalur error).
                // Kalau lupa, cerita macet permanen tanpa pesan/timeout/recovery apa pun.
                // Proxy tipis di sini cuma menjaga kanal yang memang menggerakkan
                // cerita: yang lain diteruskan apa adanya, bukan monkey-patch global
                // ipcRenderer. Hak maju dijaga pada satu kanal ini saja; identitas
                // sesi ikut dititipkan pada daftar kanal di bawah.
                //
                // Dua hal yang dijaganya, dan keduanya berakhir sama: satu baris dialog
                // terlewat tanpa pernah tampil.
                //
                // Pertama, HAK YANG KEDALUWARSA. Membatalkan watchdog milik command lama
                // tidak mencabut hak command itu sendiri. Command lambat yang menyimpan
                // `api.ipc`, lewat watchdog, lalu selesai setelah pemain terlanjur maju
                // sendiri akan mengirim next untuk baris yang bukan miliknya lagi.
                //
                // Kedua, KIRIMAN GANDA. Kontraknya satu command satu kelanjutan; dua
                // kiriman memajukan dua baris sekaligus.
                //
                // Batasnya jujur: ini gerbang pada API yang engine sediakan, bukan
                // sandbox. Command yang me-`require('electron')` sendiri tetap lewat.
                // Kontrak trust penuh milik VN-06.
                // Ketiga, SESI YANG SUDAH BERGANTI. Epoch cuma tahu batas baris di
                // dalam dokumen ini, dan ada jendela yang tidak dijaganya sama
                // sekali: main sudah menghentikan sesi lama lalu memulai sesi baru,
                // tapi payload pertama sesi baru belum sampai ke renderer. Selama
                // jendela itu epoch command lama masih current, nomor webview-nya
                // sama persis, dan next-nya diterima sebagai kelanjutan sesi BARU.
                //
                // Karena itu tokennya ditangkap DI SINI, saat API-nya dibuat, lalu
                // dibawa apa adanya sampai command benar-benar memakainya. Menanyakan
                // token terbaru ke VNLifecycle saat command lama akhirnya selesai
                // justru menyamarkan hasil sesi lama sebagai hasil sesi sekarang:
                // itu bukan penjaga, itu stempel palsu.
                const epochCommand = VNLifecycle.epoch();
                const commandToken = VNLifecycle.sessionToken();
                const commandEnvelope = commandToken ? [{ sessionToken: commandToken }] : [];

                // Kanal yang handler-nya di main membaca amplop sesi pada argumen
                // TERAKHIR. Daftarnya kontrak dengan ipc-handlers.js dan
                // preview-manager.js; kanal di luar daftar diteruskan apa adanya
                // supaya bentuk kirimannya tidak berubah bagi pemanggil lama.
                const ENVELOPE_CHANNELS = [
                    'vn-engine:request-next-line',
                    'vn-engine:request-prev-line',
                    'vn-engine:transition-done',
                    'vn-engine:choice-made',
                    'vn-engine:text-input-submitted',
                    'vn-engine:preview-label-next',
                    'vn-engine:preview-label-choice-made'
                ];

                // Handler yang menerima tokennya DI DALAM payload, bukan sebagai
                // argumen tambahan: bentuknya sudah satu objek opsi sejak awal.
                function _withSessionToken(payload) {
                    if (!commandToken) return payload;
                    return Object.assign({}, payload || {}, { sessionToken: commandToken });
                }

                let _nextLineRequested = false;
                const ipcProxy = new Proxy(ipcRenderer, {
                    get(target, prop) {
                        if (prop === 'invoke') {
                            // `set-variable` menaruh hasil command ke variabel cerita
                            // HIDUP. Tanpa token, hasil minigame milik sesi yang sudah
                            // ditutup mendarat di sesi yang sedang berjalan, dan epoch
                            // tidak menjaga jalur ini sama sekali.
                            return function (channel, ...args) {
                                if (channel === 'vn-engine:set-variable') {
                                    return target.invoke(channel, _withSessionToken(args[0]));
                                }
                                return target.invoke(channel, ...args);
                            };
                        }
                        if (prop === 'send') {
                            return function(channel, ...args) {
                                if (channel === 'vn-engine:request-next-line') {
                                    if (!VNLifecycle.isCurrent(epochCommand)) {
                                        console.warn(`[VNDisplay] Command '${data.command}' meminta baris berikutnya ` +
                                            `sesudah barisnya berganti. Diabaikan: cerita sudah bergerak tanpa dia.`);
                                        return undefined;
                                    }
                                    // Hak yang SAMA dengan klik, auto, dan skip.
                                    // Penghitung lokal kedua di sini cuma menutup
                                    // separuhnya: ia tak tahu apa-apa soal klik
                                    // pemain yang mendahului command-nya.
                                    if (!VNLifecycle.claimAdvance()) {
                                        console.warn(`[VNDisplay] Command '${data.command}' meminta baris berikutnya ` +
                                            `padahal sudah ada permintaan yang menunggu balasan. Diabaikan supaya tidak ada baris terlompati.`);
                                        return undefined;
                                    }
                                    _nextLineRequested = true;
                                }
                                if (ENVELOPE_CHANNELS.indexOf(channel) >= 0) {
                                    return target.send(channel, ...args, ...commandEnvelope);
                                }
                                return target.send(channel, ...args);
                            };
                        }
                        const val = target[prop];
                        return (typeof val === 'function') ? val.bind(target) : val;
                    }
                });

                // Command INTERAKTIF (minigame, teka-teki) sah menunggu input pemain
                // jauh lebih lama dari 8 dtk, dan watchdog akan salah-alarm.
                // Handler memanggil `vnapi.markInteractive()` untuk menyatakan "aku
                // yang mengurus lanjutnya; jangan awasi durasi". Kontrak tetap: ia
                // WAJIB memanggil request-next-line saat pemain menuntaskan interaksi.
                let _interactive = false;
                const vnapi = {
                    dom,
                    state,
                    audio: (typeof VNAudio !== 'undefined' ? VNAudio : null),
                    bus: (typeof VNBus !== 'undefined' ? VNBus : null),
                    registry: VNRegistry,
                    ipc: ipcProxy,
                    // Backward compat
                    ipcRenderer: ipcProxy,
                    vnhub: (typeof VNHub !== 'undefined' ? VNHub : null),
                    markInteractive: () => { _interactive = true; }
                };

                // Watchdog dipasang SEBELUM handler dijalankan, dan itu urutan yang
                // tidak boleh ditukar balik. Dulu ia dipasang sesudah, sehingga
                // handler yang throw sinkron melompatinya sama sekali: klik panggung
                // tetap mati (dimatikan beberapa baris di atas), tak ada watchdog,
                // tak ada pesan. Permainan benar-benar terkunci, dan justru pada
                // command yang gagal itulah penjaganya paling dibutuhkan.
                // `afterAwake`: yang diukur WAKTU AKTIF, bukan waktu yang lewat.
                // Pemain yang membuka backlog sepuluh detik di tengah command yang
                // sehat-sehat saja akan membuat watchdog menuduhnya macet, membuka
                // lagi klik panggung yang sedang sengaja dikunci command itu, dan
                // menampilkan toast yang salah. Delapan detiknya sekarang berhenti
                // ikut berhenti: tiga detik terpakai, jeda berapa lama pun, lalu
                // lanjut dengan sisa lima detik.
                //
                // Yang dijeda HANYA timer penilaian ini. Pekerjaan command-nya
                // sendiri tetap berjalan; engine tak punya cara menghentikannya,
                // dan berpura-pura punya justru menyesatkan.
                const WATCHDOG_MS = 8000;
                VNLifecycle.afterAwake(() => {
                    if (_nextLineRequested || _interactive) return;
                    console.error(
                        `[VNDisplay] ⚠️ WATCHDOG: Custom command '${data.command}' belum memanggil ` +
                        `'vn-engine:request-next-line' setelah ${WATCHDOG_MS}ms — cerita kemungkinan MACET ` +
                        `PERMANEN. Command ini kemungkinan lupa memenuhi kontrak (wajib request-next-line ` +
                        `di semua jalur, termasuk error). Jalankan window.__vnForceNextLine() di console ini ` +
                        `untuk memaksa lanjut, atau perbaiki command '${data.command}'.`
                    );
                    window.__vnForceNextLine = () => ipcRenderer.send('vn-engine:request-next-line', ...VNLifecycle.sessionArgs());
                    // Kembalikan klik panggung. Watchdog sudah menyimpulkan command
                    // ini tidak akan memanggil request-next-line sendiri, dan tanpa
                    // ini pemain benar-benar terkurung: klik dimatikan di atas justru
                    // supaya command yang BENAR tidak ditembus, bukan supaya command
                    // yang rusak mengunci permainan.
                    VNInput.setStageClickEnabled(true);
                    VNState.showToast(`⚠️ Command '${data.command}' tampak macet (tak lanjut ${WATCHDOG_MS / 1000}s). Lihat console.`, 'error', 6000);
                }, WATCHDOG_MS);

                // Satu jalur error untuk gagal sinkron maupun gagal async.
                //
                // Sengaja TIDAK mengirim request-next-line dari sini. Handler yang gagal
                // di tengah jalan bisa saja sudah mengirimnya lebih dulu, dan permintaan
                // kedua akan melompati satu baris tanpa pernah tampil. Yang dikembalikan
                // cuma kemudinya: klik panggung menyala lagi supaya pemain bisa maju
                // sendiri, dan watchdog tetap berjalan sebagai jaring terakhir.
                //
                // Digerbang epoch karena kegagalan bisa datang jauh belakangan. Command
                // yang menolak janjinya sesudah pemain terlanjur maju tidak boleh
                // menyalakan klik panggung di baris baru: baris itu mungkin sedang
                // sengaja mengunci panggung untuk command-nya sendiri.
                const gagalCommand = VNLifecycle.guard((e) => {
                    console.error(`[VNDisplay] Command custom '${data.command}' gagal:`, e);
                    VNState.showToast(`Command '${data.command}' gagal dijalankan. Lihat console.`, 'error', 6000);
                    VNInput.setStageClickEnabled(true);
                });

                let hasil;
                try {
                    hasil = handler(data, vnapi);
                } catch (e) {
                    gagalCommand(e);
                }
                // Handler async yang menolak dulu hilang tanpa jejak: try/catch cuma
                // menangkap throw sinkron, dan nilai baliknya tak pernah dilihat siapa
                // pun. Paling parah pada command yang sudah memanggil markInteractive(),
                // karena di sana watchdog memang sengaja diam. Yang tertinggal panggung
                // terkunci tanpa satu pun pesan, dan tak ada apa pun yang akan datang.
                if (hasil && typeof hasil.then === 'function') {
                    Promise.resolve(hasil).catch(gagalCommand);
                }

                // Jika command tidak punya teks dialog, dan bukan tipe yang nunggu interaksi lama,
                // engine biasanya butuh dipancing lanjut kecuali di-handle di dalam command.
                // Tapi kita serahkan ke kreator plugin untuk memanggil nextLine jika butuh.
            } else {
                console.warn(`[VNDisplay] Custom command '${data.command}' tidak terdaftar di VNRegistry! skip...`);
                if (VNLifecycle.claimAdvance()) ipcRenderer.send('vn-engine:request-next-line', ...VNLifecycle.sessionArgs());
            }
        }

        // Dialogue
        if (data.type === 'dialogue' || data.type === 'choice') {
            // Hook: player:before-dialogue — extensions bisa modify speaker/text atau cancel
            const hookResult = VNRegistry.runHooks('player:before-dialogue', {
                speaker: data.speaker, text: data.text, type: data.type, data
            });
            if (hookResult === false) {
                // Hook cancelled dialogue rendering
            } else {
                const speaker = hookResult?.speaker ?? data.speaker;
                const text = hookResult?.text ?? data.text;
                dom.dialogueBox.classList.add('visible');
                dom.characterName.textContent = speaker || "";
                VNTypewriter.typeWriter(text, dom.dialogueText);
                // Hook: player:after-dialogue — notifikasi setelah dialogue dimulai
                VNRegistry.runHooks('player:after-dialogue', { speaker, text, type: data.type });
            }
        } else {
            dom.dialogueBox.classList.remove('visible');
        }

        // Choices — inputType 'text' (mis. isi nama pemain) vs pilihan-ganda biasa
        if (data.type === 'choice' && data.inputType === 'text') {
            displayTextInput(data);
        } else if (data.type === 'choice' && data.choices) {
            displayChoices(data.choices, data);
        }

        // Scene handling
        if (data.type === 'scene') {
            switch (data.sceneType) {
                case 'video':
                    playBackgroundVideo(data.video, data.videoMuted ?? true, data.videoRestart === true);
                    break;
                case 'text_screen':
                    showTextScreen(data.text, data.duration);
                    break;
            }

            // Setup transisi keluar
            if (data.transitionOut && data.persistBackground !== true) {
                state.pendingExitTransition = {
                    effect: data.transitionOut,
                    sfx: data.sfxOut,
                    volume: data.sfxOutVolume,
                    delay: data.sfxOutDelay,
                    pan: data.sfxOutPan,
                    nextEffect: data.nextTransition || null
                };
            }
        }

        // Skip: dijadwalkan di sini, sesudah seluruh isi baris terpasang, supaya
        // keputusan "lanjut atau berhenti" dibaca dari layar yang sudah jadi
        // (pilihan sudah tampil, scene sudah menyala) dan bukan ditebak dari
        // payload mentah. Lihat skip-controller.js.
        if (typeof VNSkip !== 'undefined') VNSkip.afterRender(data);

        // Auto mode scheduling
        if (state.isAutoMode && data.duration && data.sceneType !== 'text_screen' && !dom.makeChoiceContainer.classList.contains('visible')) {
            const autoDuration = parseInt(data.duration, 10);
            VNLifecycle.afterAwake(() => {
                if (!state.isAutoMode) return;
                if (VNLifecycle.claimAdvance()) ipcRenderer.send('vn-engine:request-next-line', ...VNLifecycle.sessionArgs());
            }, autoDuration, 'auto');
        }
    }

    return {
        changeBackground,
        playBackgroundImage,
        playBackgroundVideo,
        showTextScreen,
        displayChoices,
        handleEffect,
        renderContent,
    };
})();
