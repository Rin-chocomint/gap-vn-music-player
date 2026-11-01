/**
 * VN Player - Lifecycle
 * Pemilik epoch entri dan jeda cerita: siapa yang masih berhak menyelesaikan
 * pekerjaan tertunda, dan kapan waktu cerita boleh berjalan sama sekali.
 */

const VNLifecycle = (() => {
    // ========================================================================
    // 1. EPOCH ENTRI
    // Satu baris cerita = satu epoch. Pekerjaan yang dijadwalkan lewat modul ini
    // membawa nomor epoch saat ia didaftarkan, dan begitu barisnya berganti nomor
    // itu basi: timernya dibuang, dan yang terlanjur menyala berhenti di gerbang.
    // ========================================================================

    // Yang dijaga bukan kerapian, tapi satu kelas bug yang sudah berulang di sini.
    // Voice ber-delay satu detik dari baris yang barusan ditinggalkan tetap mulai
    // di atas baris berikutnya. Watchdog command yang commandnya sudah lewat tetap
    // berteriak "macet" lalu menyalakan lagi klik panggung yang sedang sengaja
    // dimatikan. Transisi yang belum sampai titik tengahnya menggambar ulang isi
    // baris LAMA di atas baris yang baru saja tampil. Ketiganya bentuk yang sama:
    // pekerjaan tanpa pemilik, tak ada satu pun yang berwenang membatalkannya.
    //
    // Yang TIDAK boleh masuk sini: pekerjaan yang memang hidup melintasi baris.
    // Fade BGM, loop-point, dan sting `bgmOneShot` semuanya sengaja lebih panjang
    // dari satu baris. Membatalkannya saat baris berganti akan meninggalkan musik
    // separuh redup atau tak pernah kembali. Milik mereka scope sesi, bukan entri.
    let _epoch = 1;
    let _nomor = 0;
    let _bubar = false;
    const _pekerjaan = new Map();   // nomor -> catatan pekerjaan
    const _slot = new Map();        // nama slot -> nomor pekerjaan

    function _sekarang() {
        return (typeof performance !== 'undefined' && performance.now)
            ? performance.now() : Date.now();
    }

    function epoch() { return _epoch; }

    function isCurrent(nilai) { return !_bubar && nilai === _epoch; }

    function _lepas(nomor) {
        const kerja = _pekerjaan.get(nomor);
        if (!kerja) return;
        _pekerjaan.delete(nomor);
        if (kerja.slot && _slot.get(kerja.slot) === nomor) _slot.delete(kerja.slot);
    }

    function cancel(nomor) {
        const kerja = _pekerjaan.get(nomor);
        if (!kerja) return false;
        if (kerja.timerId) clearTimeout(kerja.timerId);
        _lepas(nomor);
        return true;
    }

    /**
     * Batalkan pekerjaan tertunda pada satu slot.
     *
     * Slot dipakai untuk sumber yang cuma punya SATU alat. Elemen voice cuma ada
     * satu, jadi dua perintah voice pada baris yang sama bukan dua suara melainkan
     * satu suara yang menggantikan yang lain. Begitu juga kelanjutan otomatis:
     * `[nw]` dan auto mode sama-sama memajukan cerita tanpa diminta pemain, jadi
     * keduanya memakai slot yang sama dan hanya boleh ada satu yang menunggu.
     */
    function cancelSlot(nama) {
        if (!nama || !_slot.has(nama)) return false;
        return cancel(_slot.get(nama));
    }

    function _pasang(nomor, kerja) {
        kerja.mulai = _sekarang();
        kerja.timerId = setTimeout(() => {
            kerja.timerId = 0;
            _lepas(nomor);
            // Gerbang kedua. clearTimeout tidak selalu menang: callback yang sudah
            // masuk antrean event loop tetap jalan walau timernya sudah dibuang.
            if (!isCurrent(kerja.epochAsal)) return;
            kerja.fn();
        }, kerja.sisa);
    }

    function _daftarkan(fn, ms, slot, ikutJeda) {
        if (_bubar) return 0;
        if (slot) cancelSlot(slot);
        const nomor = ++_nomor;
        const kerja = {
            fn, slot: slot || '', epochAsal: _epoch, ikutJeda: !!ikutJeda,
            sisa: Math.max(0, Number(ms) || 0), mulai: 0, timerId: 0
        };
        _pekerjaan.set(nomor, kerja);
        if (slot) _slot.set(slot, nomor);
        // Pekerjaan yang lahir selagi cerita dijeda menunggu di tempat: hitung
        // mundurnya baru mulai saat jedanya dilepas.
        if (!(kerja.ikutJeda && isPaused())) _pasang(nomor, kerja);
        return nomor;
    }

    /** setTimeout yang mati bersama barisnya. */
    function after(fn, ms, slot) {
        return _daftarkan(fn, ms, slot, false);
    }

    /**
     * Seperti `after`, tapi sisa waktunya BERHENTI selagi cerita dijeda.
     *
     * Bedanya penting justru pada yang memajukan cerita sendiri. Auto mode dengan
     * jeda dua detik yang dijadwalkan lewat `after` akan tetap menembak di balik
     * panel Pengaturan yang terbuka, dan pemain kembali ke baris yang sudah bukan
     * baris yang ia tinggalkan. Lewat sini, dua detiknya tetap dua detik berapa
     * lama pun panelnya dibuka.
     */
    function afterAwake(fn, ms, slot) {
        return _daftarkan(fn, ms, slot, true);
    }

    /**
     * Bungkus callback supaya diam bila barisnya sudah berganti.
     *
     * Dipakai untuk pekerjaan yang timernya BUKAN milik kita. Handler transisi
     * (termasuk milik kreator, yang tak bisa kita sentuh) memegang sendiri
     * setTimeout-nya dan memanggil render di titik tengah animasi. Membatalkan
     * timer itu bukan pilihan: timer yang sama juga yang membersihkan overlay,
     * dan overlay yang tak pernah dibersihkan berarti layar tinggal gelap.
     */
    function guard(fn) {
        const epochAsal = _epoch;
        return function () {
            if (!isCurrent(epochAsal)) return undefined;
            return fn.apply(this, arguments);
        };
    }

    function _bersihkan() {
        _pekerjaan.forEach((kerja) => { if (kerja.timerId) clearTimeout(kerja.timerId); });
        _pekerjaan.clear();
        _slot.clear();
    }

    /**
     * Baris berganti: buang sisa pekerjaan baris sebelumnya.
     *
     * Dipanggil dari jalur payload masuk di init.js, bukan dari tiap modul yang
     * merasa barisnya berganti. Maju, rollback, muat save, dan mulai ulang
     * semuanya berakhir di jalur yang sama, jadi satu pemanggil sudah menutup
     * keempatnya. Pemanggil kedua yang menebak sendiri kapan baris berganti justru
     * membuka celah baru: epoch naik dua kali untuk satu baris, dan pekerjaan yang
     * baru saja dijadwalkan baris itu ikut terbuang.
     *
     * Alasan jeda SENGAJA tidak ikut dibersihkan. Panel yang terbuka tidak menutup
     * dirinya cuma karena cerita bergerak di belakangnya, dan memang bisa bergerak:
     * memuat save dilakukan dari panel Muat. Jeda milik keadaan layar, bukan milik
     * baris.
     */
    function beginEntry() {
        _bersihkan();
        _sudahDiminta = false;
        _epoch++;
        return _epoch;
    }

    /** Dokumen ditutup. Sesudah ini tidak ada lagi yang boleh dijadwalkan. */
    function dispose() {
        _bersihkan();
        _alasan.clear();
        _jedaSejak = 0;
        _sudahDiminta = false;
        _bubar = true;
        _epoch++;
    }

    // ========================================================================
    // 1b. PEMILIK SESI DI SISI SEBERANG
    // Epoch di atas menjaga batas BARIS di dalam satu dokumen. Yang tidak bisa
    // dilihat dari sini adalah batas SESI: engine di main process bisa berpindah
    // dari preview ke gameplay tanpa dokumen ini dimuat ulang sedikit pun.
    // ========================================================================

    // Kenapa perlu, padahal epoch sudah membatalkan pekerjaan basi. Karena epoch
    // cuma berlaku di dalam dokumen ini. Preview Live di editor memakai webview
    // yang SAMA untuk sesi berikutnya, jadi kelanjutan yang terlanjur terkirim
    // tidak dinilai lagi oleh siapa pun sesudah menyeberang: nomor pengirimnya
    // identik, dan di seberang sana sesinya sudah berganti.
    //
    // Yang disimpan token milik payload TERAKHIR yang datang. Ia dikembalikan apa
    // adanya bersama tiap kelanjutan, dan main yang memutuskan masih sah atau
    // tidak. Renderer sengaja tidak menafsirkan isinya: yang tahu sesi mana yang
    // sedang berjalan cuma pemilik state-nya.
    let _sessionToken = null;

    /** Simpan identitas sesi dari payload yang baru datang. */
    function adoptSession(token) {
        if (token && typeof token === 'object') _sessionToken = token;
    }

    /**
     * Argumen tambahan untuk kelanjutan cerita, siap di-spread:
     * `ipc.send('vn-engine:request-next-line', ...VNLifecycle.sessionArgs())`.
     *
     * Bentuknya daftar, bukan satu nilai, supaya kirimannya benar-benar SAMA
     * seperti sebelumnya ketika belum ada payload yang membawa token (mis.
     * 'ready' saat boot, atau player yang dijalankan tanpa engine). Menambahkan
     * `undefined` di ujung memang tidak mengubah arti di sisi penerima, tapi ia
     * mengubah bentuk kiriman yang dipakai perkakas lain sebagai patokan.
     *
     * Isinya objek amplop, bukan token telanjang, supaya kontraknya bisa tumbuh
     * tanpa mengubah tanda tangan tiap pemanggil.
     */
    function sessionArgs() {
        return _sessionToken ? [{ sessionToken: _sessionToken }] : [];
    }

    /**
     * Token sesi yang berlaku SEKARANG, atau null bila belum ada.
     *
     * Dipakai pemanggil yang tidak bisa menambah argumen di ujung: sebagian
     * handler menerima tokennya di dalam payload yang sudah ada (`set-variable`),
     * dan sebagian pekerjaan perlu MENYIMPAN tokennya saat pekerjaan itu dibuat
     * lalu memakainya jauh kemudian. Yang kedua itu bedanya dengan `sessionArgs()`
     * yang selalu membaca nilai terkini: pekerjaan yang menanyakan token saat ia
     * selesai akan mengaku milik sesi yang sedang berjalan, dan itu persis
     * kesalahan yang sedang dijaga.
     */
    function sessionToken() {
        return _sessionToken;
    }

    // ========================================================================
    // 2. JEDA BERALASAN
    // Cerita berhenti karena ALASAN yang bisa bertumpuk, bukan karena satu saklar
    // boolean. Pemain yang membuka Pengaturan dari dalam backlog lalu menutup
    // Pengaturan saja masih berada di backlog, dan ceritanya harus tetap diam.
    // ========================================================================

    // Kenapa bukan satu flag per panel. Tiga panel hari ini, dan tiap penambahan
    // berikutnya (galeri, peta, minigame) berarti satu flag lagi ditambah SATU
    // pemeriksaan lagi di tiap tempat yang menjadwalkan waktu. Yang terlewat tidak
    // akan berbunyi: ia cuma memajukan cerita di belakang layar yang sedang dibaca.
    //
    // Dua alasan bawaan hari ini:
    //   'panel'       backlog, save/load, atau pengaturan sedang menutupi layar
    //   'tersembunyi' dokumennya tidak terlihat sama sekali (jendela diminimalkan)
    //
    // KEBIJAKAN KEHILANGAN FOKUS. Jendela yang kehilangan fokus tapi MASIH TERLIHAT
    // tidak menjeda apa pun, dan itu keputusan sadar. Preview di editor berjalan
    // dalam webview yang hampir selalu tidak fokus selagi kreator mengetik di
    // panel sebelahnya; menjeda pada blur berarti preview yang membeku permanen
    // tanpa satu pun pesan. Yang dipakai `document.hidden`, yaitu benar-benar tak
    // terlihat. Tahanan tombol skip tetap dilepas saat blur, dan itu urusan
    // input-controller: melepas tombol yang tak bisa lagi dilihat terangkat bukan
    // menjeda waktu, melainkan mencegah skip berjalan terus tanpa yang menahannya.
    const _alasan = new Set();
    let _jedaSejak = 0;     // penanda waktu saat jeda mulai
    let _totalJeda = 0;     // akumulasi seluruh durasi jeda sepanjang sesi

    function isPaused() { return _alasan.size > 0; }

    /** Daftar alasan yang sedang menahan cerita; dibaca test dan debug HUD. */
    function pauseReasons() { return Array.from(_alasan); }

    /**
     * Nyalakan atau matikan satu alasan. Yang berubah cuma alasan yang disebut;
     * alasan lain tetap menahan, dan cerita baru jalan lagi saat semuanya lepas.
     */
    function setPause(alasan, aktif) {
        if (!alasan) return isPaused();
        const sebelum = isPaused();
        if (aktif) _alasan.add(alasan);
        else _alasan.delete(alasan);
        const sesudah = isPaused();
        if (sesudah === sebelum) return sesudah;

        if (sesudah) {
            _jedaSejak = _sekarang();
            _pekerjaan.forEach((kerja) => {
                if (!kerja.ikutJeda || !kerja.timerId) return;
                clearTimeout(kerja.timerId);
                kerja.timerId = 0;
                kerja.sisa = Math.max(0, kerja.sisa - (_sekarang() - kerja.mulai));
            });
        } else {
            _totalJeda += _sekarang() - _jedaSejak;
            _jedaSejak = 0;
            _pekerjaan.forEach((kerja, nomor) => {
                if (!kerja.ikutJeda || kerja.timerId) return;
                _pasang(nomor, kerja);
            });
        }
        return sesudah;
    }

    function pause(alasan) { return setPause(alasan, true); }
    function resume(alasan) { return setPause(alasan, false); }

    /**
     * Total waktu yang sudah dihabiskan dalam keadaan dijeda, sampai detik ini.
     *
     * Ini untuk hitung mundur yang digambar sendiri lewat requestAnimationFrame,
     * yang tidak bisa dibekukan seperti setTimeout. Pemakainya mencatat nilai ini
     * saat mulai, lalu mengurangkan selisihnya dari waktu yang sudah lewat.
     *
     * Cara ini dipilih daripada mendengarkan kejadian jeda karena rAF BERHENTI
     * TOTAL selagi dokumen tersembunyi. Penghitung yang menunggu frame berikutnya
     * untuk mencatat awal jeda tidak akan pernah dapat frame itu, dan sepuluh
     * detik jendela yang diminimalkan masuk utuh ke hitungan pemain.
     */
    function pausedElapsed() {
        return _totalJeda + (isPaused() ? (_sekarang() - _jedaSejak) : 0);
    }

    // ========================================================================
    // 3. SATU KEMAJUAN PER BARIS
    // Empat pihak bisa meminta baris berikutnya: klik pemain, tombol Enter, mode
    // auto beserta `[nw]`, dan mode skip. Semuanya sah. Yang tidak sah adalah dua
    // di antaranya meminta untuk baris yang SAMA.
    // ========================================================================

    // Kenapa slot saja tidak cukup. Slot 'auto' menjamin cuma ada satu kelanjutan
    // otomatis yang menunggu, dan slot 'skip' menjamin cuma ada satu langkah skip.
    // Tapi keduanya slot yang BERBEDA, jadi `[nw]` yang menembak di milidetik ke-60
    // dan langkah skip yang menembak di milidetik ke-90 masing-masing merasa dirinya
    // satu-satunya. Hasilnya dua permintaan untuk satu baris, dan baris sesudahnya
    // lewat tanpa pernah tampil.
    //
    // Yang menutupnya harus sesuatu yang dipegang bersama, dan batas alaminya persis
    // batas epoch: permintaan berlaku sampai payload penggantinya datang. Balasan
    // main process itu asinkron; selama menunggu, layar masih menampilkan baris yang
    // sama dan setiap pihak yang melihatnya akan menyimpulkan "belum maju".
    //
    // Yang TIDAK termasuk: klik yang cuma menuntaskan ketikan. Itu tidak memindahkan
    // baris, jadi ia tidak mengambil hak ini dan klik berikutnya tetap boleh maju.
    let _sudahDiminta = false;

    /**
     * Ambil hak meminta baris berikutnya untuk baris yang sedang tampil.
     * @returns {boolean} true bila pemanggil ini yang berhak mengirim; false bila
     * sudah ada yang meminta lebih dulu dan balasannya masih ditunggu.
     */
    function claimAdvance() {
        if (_bubar || _sudahDiminta) return false;
        _sudahDiminta = true;
        return true;
    }

    /** Sudah ada permintaan yang menunggu balasan untuk baris ini? */
    function advanceClaimed() { return _sudahDiminta; }

    return {
        epoch,
        isCurrent,
        after,
        afterAwake,
        cancel,
        cancelSlot,
        guard,
        beginEntry,
        adoptSession,
        sessionArgs,
        sessionToken,
        dispose,
        pause,
        resume,
        setPause,
        claimAdvance,
        advanceClaimed,
        isPaused,
        pauseReasons,
        pausedElapsed,
        /** Sisa pekerjaan yang masih menggantung; dibaca test dan debug. */
        pendingCount: () => _pekerjaan.size,
    };
})();
