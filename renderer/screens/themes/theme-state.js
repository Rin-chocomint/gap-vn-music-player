// ============================================================================
// 5. SUMBER DATA KAPABILITAS TEMA (renderer)
// Mengumpulkan keadaan aplikasi yang boleh dibaca tema, lalu menjalankan
// perintah tema pada jalur yang sama dengan tombol bawaan.
//
// Sumber datanya masih DOM dan sessionStorage, bukan store tersendiri. Itu
// pilihan sadar: bentuk yang dijanjikan ke tema sudah rapi (lihat snapshot di
// bawah), sementara pipanya boleh diganti store sungguhan nanti tanpa satu pun
// tema ikut berubah. Yang tidak boleh terjadi adalah kebalikannya, yaitu bentuk
// DOM bocor jadi bentuk kontrak.
//
// Perubahan dideteksi dengan membandingkan cuplikan tiap beberapa ratus mili,
// bukan MutationObserver di belasan tempat. Untuk empat kapabilitas ini itu
// lebih murah dirawat, dan bedanya tak terasa di layar.
// ============================================================================

const guiThemeState = (() => {
    const POLL_MS = 700;

    const state = {
        timer: null,
        kirim: null,
        terakhir: {},
        appVersion: '',
        update: { status: 'belum dicek', latestVersion: '' }
    };

    function teks(id) {
        const el = document.getElementById(id);
        return el ? String(el.textContent || '').trim() : '';
    }

    // `controlMode` milik options-quit.js menunjuk sumber yang berbunyi dan
    // dipakai kontrol Default. `activePlaylistSource` cuma daftar yang sedang
    // ditampilkan, jadi jangan dipakai untuk memutuskan perintah.
    function playingSource() {
        return (typeof controlMode !== 'undefined' && controlMode === 'webview') ? 'online' : 'local';
    }

    // ---- Pembacaan ----

    function bacaProfile() {
        const gambar = document.getElementById('profile-picture');
        const isi = document.getElementById('level-fill');
        const persen = isi ? parseFloat(String(isi.style.width || '0')) : 0;
        return {
            name: teks('profile-name'),
            level: teks('profile-level'),
            levelPercent: Number.isFinite(persen) ? persen : 0,
            description: teks('profile-description'),
            avatarUrl: gambar ? gambar.src : ''
        };
    }

    function bacaWallpaper() {
        const video = document.getElementById('character-background');
        const gambar = document.getElementById('character-background-image');
        const daftar = (typeof wallpapers !== 'undefined' && Array.isArray(wallpapers)) ? wallpapers : [];
        const indeks = (typeof currentWallpaperIndex === 'number') ? currentWallpaperIndex : -1;
        const aktif = daftar[indeks] || null;

        const videoTampil = video && getComputedStyle(video).display !== 'none';
        const angka = (kunci, bawaan) => {
            const nilai = parseFloat(sessionStorage.getItem(kunci));
            return Number.isFinite(nilai) ? nilai : bawaan;
        };

        return {
            name: aktif ? aktif.name : teks('wallpaper-name').replace(/^Current:\s*/, ''),
            index: indeks,
            count: daftar.length,
            mediaType: videoTampil ? 'video' : (gambar && getComputedStyle(gambar).display !== 'none' ? 'image' : 'none'),
            src: videoTampil ? (video.currentSrc || video.src || '') : (gambar ? gambar.src : ''),
            paused: video ? !!video.paused : true,
            filter: {
                darkness: angka('savedDarkness', 30),
                blur: angka('savedBlur', 0),
                grayscale: angka('savedGrayscale', 0),
                zoom: angka('savedZoom', 1)
            }
        };
    }

    function bacaPing() {
        const nilai = document.querySelector('#connection-status #ping-indicator .ping-value');
        const titik = document.querySelector('#connection-status #ping-indicator .ping-dot');
        const kelas = titik ? titik.className : '';
        const angka = parseInt(String(nilai ? nilai.textContent : '').replace(/[^\d]/g, ''), 10);
        // Keadaan OFFLINE juga memasang kelas `poor` (titik merah) dengan teks
        // "Offline". Yang membedakan terhubung dari putus cuma ada angka latensi.
        const hasLatency = Number.isFinite(angka);
        const mutu = hasLatency ? (['good', 'moderate', 'poor'].find((m) => kelas.includes(m)) || '') : '';
        return {
            connected: !!mutu,
            latencyMs: hasLatency ? angka : null,
            quality: mutu
        };
    }

    // Palet warna album art. Diambil sendiri, bukan menumpang fitur Dynamic
    // Music Player Styling, supaya tema tetap dapat warnanya walau pengguna
    // mematikan fitur itu. Hasilnya disimpan per alamat gambar: ekstraksi cuma
    // jalan sekali tiap ganti lagu.
    const palet = { src: '', data: null, sedang: false };

    function mintaPalet(src) {
        if (!src || palet.sedang || palet.src === src) return;
        if (typeof Vibrant === 'undefined') return;
        palet.sedang = true;
        Vibrant.from(src).getPalette()
            .then((hasil) => {
                const hex = (contoh) => (contoh ? contoh.getHex() : null);
                palet.src = src;
                palet.data = {
                    vibrant: hex(hasil.Vibrant),
                    darkVibrant: hex(hasil.DarkVibrant),
                    lightVibrant: hex(hasil.LightVibrant),
                    muted: hex(hasil.Muted),
                    darkMuted: hex(hasil.DarkMuted),
                    lightMuted: hex(hasil.LightMuted)
                };
            })
            .catch(() => { palet.src = src; palet.data = null; })
            .then(() => { palet.sedang = false; });
    }

    // Sampul lagu online berupa alamat https, dan halaman tema dipagari dari
    // jaringan. Alamatnya dititipkan ke main process untuk diambil, lalu dipakai
    // sebagai data URI. Selama masih diambil, tema menerima string kosong dan
    // akan dapat kabar lagi begitu gambarnya siap.
    const sampulLuar = { asal: '', hasil: '', sedang: false };

    function sampulSiapPakai(alamat) {
        if (!alamat || !/^https?:/i.test(alamat)) return alamat;
        if (sampulLuar.asal === alamat) return sampulLuar.hasil;
        if (!sampulLuar.sedang) {
            sampulLuar.sedang = true;
            ipcRenderer.invoke('gui-theme:cover-data-url', alamat)
                .then((data) => { sampulLuar.asal = alamat; sampulLuar.hasil = data || ''; })
                .catch(() => { sampulLuar.asal = alamat; sampulLuar.hasil = ''; })
                .then(() => { sampulLuar.sedang = false; });
        }
        return '';
    }

    function bacaMusicPlayer() {
        if (typeof buildPlayerState !== 'function') return null;

        let asal;
        try {
            asal = buildPlayerState();
        } catch (e) {
            return null;
        }

        // Palet dibaca dari gambar yang benar-benar dipakai tema. Membacanya dari
        // alamat https akan gagal diam-diam: canvas-nya tercemar lintas asal.
        const sampul = sampulSiapPakai(asal.coverSrc || '');
        mintaPalet(sampul);

        const durasi = Number(asal.duration) || 0;
        const posisi = Number(asal.currentTime) || 0;

        return {
            title: asal.title || '',
            artist: asal.artist || '',
            albumArtUrl: sampul,
            // Sumber yang sedang berbunyi, bukan daftar yang sedang ditampilkan.
            // Keduanya sering beda: daftar online bisa dibuka sambil lagu lokal jalan.
            source: playingSource(),
            playing: !!asal.isPlaying,
            shuffle: (typeof isShuffleOn !== 'undefined') ? !!isShuffleOn : false,
            volume: Number(asal.volume) || 0,
            index: Number(asal.currentSongIndex) || 0,
            position: {
                // Dibulatkan supaya perbandingan cuplikan tidak berubah puluhan
                // kali per detik untuk perubahan yang tak terlihat di layar.
                currentTime: Math.round(posisi * 10) / 10,
                duration: Math.round(durasi * 10) / 10,
                percent: durasi > 0 ? Math.round((posisi / durasi) * 1000) / 10 : 0
            },
            queue: (Array.isArray(asal.playlist) ? asal.playlist : []).map((lagu) => ({
                title: (lagu && lagu.title) || '',
                artist: (lagu && lagu.artist) || ''
            })),
            // Daftar playlist YouTube Music yang terakhir terbaca dari webview.
            // Kosong sampai webview-nya dibuka dan playlist-nya dipindai; tema
            // sebaiknya menawarkan openOnline() saat kosong.
            onlineQueue: (Array.isArray(asal.onlinePlaylist) ? asal.onlinePlaylist : []).map((lagu) => ({
                title: (lagu && lagu.title) || '',
                artist: (lagu && lagu.artist) || ''
            })),
            palette: palet.src === sampul ? palet.data : null
        };
    }

    function bacaSystem() {
        return {
            appVersion: state.appVersion,
            update: Object.assign({}, state.update)
        };
    }

    const PEMBACA = {
        profile: bacaProfile,
        wallpaper: bacaWallpaper,
        musicPlayer: bacaMusicPlayer,
        ping: bacaPing,
        system: bacaSystem
    };

    // Katalog pengaturan sengaja tidak ikut PEMBACA: membaca puluhan kontrol
    // tiap 700 ms untuk data yang hampir tak pernah berubah itu boros. Ia
    // dikirim sekali di konteks awal, lalu tiap kali tema memintanya lewat
    // perintah options.
    function readOptions() {
        return (typeof guiThemeOptions !== 'undefined') ? guiThemeOptions.snapshot() : null;
    }

    function sendOptions() {
        if (state.kirim) state.kirim('options', readOptions());
    }

    function snapshot() {
        const hasil = {};
        for (const [nama, baca] of Object.entries(PEMBACA)) hasil[nama] = baca();
        hasil.options = readOptions();
        return hasil;
    }

    // ---- Pemantauan ----

    function periksa() {
        if (!state.kirim) return;
        for (const [nama, baca] of Object.entries(PEMBACA)) {
            const isi = baca();
            const sidik = JSON.stringify(isi);
            if (state.terakhir[nama] === sidik) continue;
            state.terakhir[nama] = sidik;
            state.kirim(nama, isi);
        }
    }

    async function start(kirim) {
        stop();
        state.kirim = kirim;
        state.terakhir = {};
        for (const [nama, baca] of Object.entries(PEMBACA)) {
            state.terakhir[nama] = JSON.stringify(baca());
        }
        state.timer = setInterval(periksa, POLL_MS);

        // Versi aplikasi dibaca sekali dari sumber yang sama dengan yang dipakai
        // panel Pembaruan, supaya tema tidak pernah menampilkan angka berbeda.
        try {
            const sekarang = await ipcRenderer.invoke('updater:get-current');
            state.appVersion = (sekarang && (sekarang.version || sekarang.current)) || '';
            if (state.kirim) state.kirim('system', bacaSystem());
        } catch (e) {
            console.warn('[GuiTheme] Versi aplikasi tidak terbaca:', e.message);
        }
    }

    function stop() {
        if (state.timer) clearInterval(state.timer);
        state.timer = null;
        state.kirim = null;
    }

    // ---- Perintah ----

    function klik(id) {
        const el = document.getElementById(id);
        if (el) el.click();
    }

    const PERINTAH = {
        wallpaper: {
            next() {
                if (typeof changeWallpaper === 'function') changeWallpaper();
            },
            pause(inginPause) {
                const video = document.getElementById('character-background');
                if (!video) return;
                const sedangPause = !!video.paused;
                const target = inginPause === undefined ? !sedangPause : !!inginPause;
                // Lewat tombolnya, bukan lewat video.pause() langsung: tombol itu
                // yang juga mengurus label dan penanda "dipause manual".
                if (target !== sedangPause) klik('pause-wallpaper');
            },
            // Jalurnya sama dengan slider wallpaper di settings.js: sessionStorage
            // untuk tampilan sekarang, save-settings untuk sesudah restart, dan
            // kedua slider ikut digeser supaya panel opsi tidak menampilkan angka
            // lama lalu menimpanya begitu disentuh. Rentangnya mengikuti
            // normalizeUserSettings di main.js; tanpa dijepit di sini, tampilan
            // sekarang bisa memakai nilai yang besoknya dibaca berbeda.
            setFilter(nilai) {
                if (!nilai || typeof nilai !== 'object') return;
                const fields = {
                    darkness: { storageKey: 'savedDarkness', settingKey: 'darkness', slider: 'wallpaper-darkness', min: 0, max: 100 },
                    blur: { storageKey: 'savedBlur', settingKey: 'wallpaperBlur', slider: 'wallpaper-blur', min: 0, max: 100 },
                    grayscale: { storageKey: 'savedGrayscale', settingKey: 'wallpaperGrayscale', slider: 'wallpaper-grayscale', min: 0, max: 100 },
                    zoom: { storageKey: 'savedZoom', settingKey: 'wallpaperZoom', slider: 'wallpaper-zoom', min: 0.1, max: 5 }
                };
                const toSave = {};
                for (const [nama, field] of Object.entries(fields)) {
                    if (nilai[nama] === undefined) continue;
                    const angka = Number(nilai[nama]);
                    if (!Number.isFinite(angka)) continue;
                    const aman = Math.min(field.max, Math.max(field.min, angka));
                    sessionStorage.setItem(field.storageKey, String(aman));
                    toSave[field.settingKey] = aman;
                    const sliders = [
                        document.getElementById(field.slider),
                        document.querySelector(`#wallpaper-options-pane .${field.slider}`)
                    ];
                    sliders.forEach((el) => { if (el) el.value = String(aman); });
                }
                if (Object.keys(toSave).length === 0) return;
                ipcRenderer.send('save-settings', toSave);
                if (typeof applyWallpaperStyles === 'function') applyWallpaperStyles();
            }
        },
        musicPlayer: {
            toggle() { klik('play-pause'); },
            next() { klik('next-music'); },
            prev() { klik('prev-music'); },
            shuffle() { klik('shuffle-music'); },
            seek(detik) {
                const angka = Number(detik);
                if (!Number.isFinite(angka)) return;
                // Lagu online berbunyi di dalam webview; elemen audio lokal saat
                // itu dijeda dan posisinya tidak ada hubungannya. Jalurnya sama
                // dengan bar progres Default: sendMusicCommand('seek').
                if (playingSource() === 'online') {
                    const durasi = (typeof webviewDuration === 'number') ? webviewDuration : 0;
                    // Durasi 0 berarti metadata layanan belum datang, dan detik
                    // yang dijepit ke 0 malah memulangkan lagu ke awal.
                    if (!(durasi > 0) || typeof sendMusicCommand !== 'function') {
                        console.warn('[GuiTheme] seek ditolak: durasi lagu online belum diketahui.');
                        return;
                    }
                    Promise.resolve(sendMusicCommand('seek', Math.min(durasi, Math.max(0, angka))))
                        .catch((e) => console.warn('[GuiTheme] seek online gagal:', e && e.message));
                    return;
                }
                const audio = document.getElementById('background-audio');
                if (!audio) return;
                audio.currentTime = Math.max(0, angka);
            },
            // Lewat main, bukan applyGlobalVolume langsung: main yang menyimpan
            // globalVolume dan menyiarkannya ke semua jendela termasuk player VN.
            // Elemen audio di sini ikut berubah lewat siaran global-volume-changed.
            setVolume(nilai) {
                const angka = Number(nilai);
                if (!Number.isFinite(angka)) return;
                ipcRenderer.send('set-global-volume', Math.min(1, Math.max(0, angka)));
            },
            playIndex(indeks) {
                const i = Number(indeks);
                const daftar = (typeof songs !== 'undefined' && Array.isArray(songs)) ? songs : [];
                if (!Number.isInteger(i) || i < 0 || i >= daftar.length) {
                    console.warn('[GuiTheme] playIndex di luar daftar lokal:', indeks);
                    return;
                }
                if (typeof playLocalSongAt === 'function') playLocalSongAt(i);
            },
            playOnlineIndex(indeks) {
                const i = Number(indeks);
                const daftar = (typeof latestOnlinePlaylistData !== 'undefined' && Array.isArray(latestOnlinePlaylistData))
                    ? latestOnlinePlaylistData
                    : [];
                if (!Number.isInteger(i) || i < 0 || i >= daftar.length || !daftar[i] || !daftar[i].title) {
                    console.warn('[GuiTheme] playOnlineIndex di luar daftar online:', indeks);
                    return;
                }
                // Jalur yang sama dengan memilih lagu online dari overlay: lagu
                // dicari menurut judul di halaman YouTube Music yang terbuka.
                if (typeof playOnlineSongByTitle === 'function') playOnlineSongByTitle(daftar[i].title);
            },
            // Tanpa argumen tetap membuka YouTube Music, supaya tema yang sudah ada
            // berperilaku sama. Layanan dipilih lewat atribut data-service ikonnya;
            // ikon YouTube Music memang tidak punya atribut itu.
            openOnline(layanan) {
                const pilihan = layanan === undefined ? 'ytmusic' : String(layanan);
                let ikon = null;
                if (pilihan === 'spotify') {
                    ikon = document.querySelector('.online-icon[data-service="spotify"]');
                } else if (pilihan === 'ytmusic') {
                    ikon = document.querySelector('.online-icon:not([data-service])');
                } else {
                    console.warn('[GuiTheme] openOnline: layanan tidak dikenal:', layanan);
                    return;
                }
                if (ikon) ikon.click();
            },

            // Menyerahkan kendali ke pemutar milik aplikasi, lengkap dengan
            // playlist dan pintu musik online di dalamnya. Perlu diangkat di atas
            // permukaan tema, kalau tidak ia termuat tapi tak pernah terlihat.
            openPlayer() {
                const kontrol = document.getElementById('music-control');
                if (!kontrol) return;
                document.body.classList.add('gui-theme-pemutar-diangkat');
                kontrol.style.display = '';
                if (kontrol.classList.contains('collapsed')) klik('expand-collapse');
            },

            closePlayer() {
                const kontrol = document.getElementById('music-control');
                if (!kontrol) return;
                if (!kontrol.classList.contains('collapsed')) klik('expand-collapse');
                document.body.classList.remove('gui-theme-pemutar-diangkat');
            }
        },
        ping: {
            connect() { klik('connect-button'); },
            disconnect() { klik('disconnect-button'); }
        },
        // Tiap perintah mengirim katalog terbaru begitu selesai. Apply di
        // Default berjalan async (membaca setelan lalu menyimpan), jadi katalog
        // sesudah apply dikirim agak belakangan supaya yang terbaca sudah final.
        options: {
            refresh() { return guiThemeOptions.refresh().then(sendOptions); },
            set(kunci, nilai) { return guiThemeOptions.set(kunci, nilai).then(sendOptions); },
            apply() {
                return guiThemeOptions.apply().then(() => {
                    sendOptions();
                    setTimeout(sendOptions, 600);
                });
            },
            run(kunci) {
                return guiThemeOptions.run(kunci).then(() => setTimeout(sendOptions, 300));
            }
        },
        system: {
            notify(pesan, jenis) {
                if (typeof showNotification !== 'function') return;
                const kelas = ['notification-success', 'notification-error', 'notification-warning'].includes(jenis)
                    ? jenis
                    : 'notification-success';
                showNotification(String(pesan || ''), kelas);
            },
            async checkUpdate() {
                state.update = { status: 'sedang dicek', latestVersion: '' };
                if (state.kirim) state.kirim('system', bacaSystem());
                try {
                    const info = await ipcRenderer.invoke('updater:check');
                    state.update = {
                        status: info && info.updateAvailable ? 'tersedia' : 'terbaru',
                        latestVersion: (info && (info.latestVersion || info.version)) || ''
                    };
                } catch (e) {
                    state.update = { status: 'gagal', latestVersion: '' };
                }
                if (state.kirim) state.kirim('system', bacaSystem());
            }
        }
    };

    function runCommand(domain, aksi, argumen) {
        const kelompok = PERINTAH[domain];
        const fungsi = kelompok && kelompok[aksi];
        if (typeof fungsi !== 'function') {
            console.warn('[GuiTheme] Perintah tidak dikenal:', domain, aksi);
            return;
        }
        try {
            fungsi(...(argumen || []));
        } catch (e) {
            console.warn('[GuiTheme] Perintah gagal dijalankan:', domain, aksi, e.message);
        }
        // Hasil perintah biasanya terlihat di frame berikutnya, bukan di detik
        // berikutnya. Periksa sekali di luar jadwal supaya tema tidak menunggu.
        setTimeout(periksa, 120);
    }

    return { snapshot, start, stop, runCommand };
})();
