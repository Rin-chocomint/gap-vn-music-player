/**
 * VN Player - Skip Controller
 * Mode lewati teks: tombol SKIP (kunci) dan tombol Ctrl (tahan).
 */

const VNSkip = (() => {
    const { dom, state } = VNState;

    // ============================================================================
    // 1. CARA SKIP BERGERAK
    // Skip TIDAK menembak `request-next-line` dari sebuah interval bebas. Ia maju
    // satu langkah, lalu menunggu barisnya benar-benar tergambar sebelum meminta
    // yang berikutnya.
    // ============================================================================

    // Alasannya bukan kerapian. IPC ke main process itu asinkron: interval yang
    // menembak lebih cepat daripada engine menjawab akan mengirim permintaan kedua
    // sebelum permintaan pertama sempat menghasilkan layar. Kalau yang pertama
    // ternyata mendarat di sebuah pilihan, permintaan kedua sudah kepalang lewat
    // dan pemain kehilangan percabangan tanpa pernah melihatnya. Menunggu render
    // membuat setiap keputusan berhenti (pilihan, layar akhir, teks belum terbaca)
    // dibaca dari layar yang sudah jadi, bukan ditebak dari waktu.
    //
    // Jeda ini yang tersisa untuk diatur: cukup cepat supaya terasa seperti maju
    // cepat, cukup lambat supaya satu baris masih sempat terbaca sekilas dan
    // pemain punya kesempatan melepas Ctrl sebelum kelewat jauh.
    const LANGKAH_MS = 40;

    let _diizinkan = true;    // restrictions.skipMode dari config novel/chapter
    let _terkunci = false;    // tombol SKIP ditekan (menyala sampai ditekan lagi)
    let _ditahan = false;     // tombol Ctrl sedang ditekan
    // Permintaan baris sudah dikirim dan layarnya belum datang. Selama ini true,
    // skip tidak boleh mengirim permintaan kedua; yang membangunkannya kembali
    // adalah afterRender, bukan timer.
    let _menunggu = false;

    function isActive() { return _diizinkan && (_terkunci || _ditahan); }

    function panels() {
        return (typeof VNPanels !== 'undefined') ? VNPanels : null;
    }

    function _choicesVisible() {
        const c = dom.makeChoiceContainer;
        return !!(c && c.classList && c.classList.contains('visible'));
    }

    /**
     * Apa artinya "sudah terbaca", dan ini SATU-SATUNYA definisinya.
     *
     * Bukan "sudah tergambar" dan bukan "ketikannya sudah selesai", melainkan
     * sudah pernah dibaca di playthrough SEBELUMNYA. Yang memutuskan engine, bukan
     * player: `payload.seen` diisi seen-tracker dari sidik jari teks mentahnya,
     * dan bernilai false tepat saat baris itu baru pertama kali muncul.
     *
     * Field-nya cuma ada untuk baris dialog/pilihan yang catatannya memang sedang
     * dipegang engine. Preview editor ikut mengirimkannya, tapi dari catatan
     * SEMENTARA milik sesinya sendiri: kreator yang menguji pengaturan ini di
     * preview harus melihat perilaku yang sama dengan pemain, tanpa satu baris pun
     * masuk ke riwayat baca pemain. Bila field-nya tidak ada sama sekali (custom
     * player yang menjalankan interpreternya sendiri), engine memang tidak sedang
     * mencatat apa-apa: di sana skip berlaku seperti mode "semua teks", bukan
     * berhenti di baris pertama karena datanya kebetulan kosong.
     *
     * Dipakai DUA tempat yang dulu berbeda jawabannya: saat skip dinyalakan, dan
     * saat skip memutuskan melangkah lagi. Yang pertama dulu tak memeriksa sama
     * sekali, jadi menekan tombol SKIP di atas teks yang belum pernah dibaca justru
     * langsung melewatinya. Persis kebalikan dari yang diminta pengaturannya.
     */
    function _belumTerbaca(data) {
        return !!(state.skipSeenOnly && data && data.seen === false);
    }

    // Apa yang menghalangi skip melangkah, dan seberapa serius.
    //
    //   ''      tidak ada, lanjut.
    //   'jeda'  cerita yang berhenti, bukan pemain yang membatalkan. Skip tetap
    //           menyala dan berjalan lagi begitu cerita bergerak.
    //   'henti' pemain sengaja meninggalkan cerita. Skip dicabut sepenuhnya.
    //
    // Bedanya penting justru di pilihan. Dulu pilihan diperlakukan 'henti', dan
    // akibatnya: pemain menahan Ctrl, sampai di pilihan skip mati, ia memilih, lalu
    // TIDAK ADA yang terjadi walau jarinya masih menekan Ctrl. Tahanan tombol itu
    // fakta fisik tentang papan ketik, bukan mode yang boleh kita matikan sepihak.
    // Pilihan adalah jeda di tengah jalan, bukan ujung jalan.
    // `data` boleh diisi baris yang BARU saja digambar; tanpa itu yang dibaca baris
    // yang sedang tampil. Dua pemanggilnya memang beda sudut pandang: afterRender
    // sudah memegang payloadnya, sedangkan aktivasi skip cuma tahu apa yang di layar.
    // Aturannya sendiri harus satu, dan dulu tidak: pemeriksaan command hanya ada di
    // afterRender, jadi menyalakan SKIP SESUDAH command tampil tetap melewatinya.
    //
    // Keduanya menjawab sama karena `state.currentData` sudah diisi payload baru di
    // init.js SEBELUM barisnya digambar. Kalau urutan itu suatu saat dibalik, jalur
    // aktivasi akan membaca baris yang sudah lewat.
    function _halangan(data) {
        const baris = data || state.currentData;
        // Special event yang menahan layar akan lewat sendiri.
        if (state.isEventBlocking) return 'jeda';
        // Backlog, save/load, atau settings yang terbuka = pemain memang sedang
        // berhenti untuk melihat sesuatu. Melanjutkan skip begitu panelnya ditutup
        // akan menyeretnya maju tepat saat ia baru selesai membaca.
        const p = panels();
        if (p && p.isAnyPanelOpen()) return 'henti';
        // Layar apa pun yang menyala (kartu judul, galeri, ending buatan kreator)
        // menandai dirinya di <body> lewat VNPlayer.scene. Layar akhir chapter tidak
        // sampai ke sini: ia datang lewat channel sendiri dan sudah memanggil stop().
        if (document.body && document.body.hasAttribute('data-vn-scene')) return 'jeda';
        // Command custom memegang kemudinya sendiri: kontraknya mewajibkan IA yang
        // memanggil request-next-line, termasuk untuk minigame yang menunggu input
        // pemain berdetik-detik. Skip yang melangkah di atasnya berarti melewati
        // command yang belum selesai bekerja.
        //
        // Tidak semua command memasang layar; yang tanpa overlay tetap memakai
        // kontrak yang sama, jadi penjaga `data-vn-scene` di atas tidak menangkapnya.
        // Dan `seen` tidak bisa dipakai di sini: payload command memang boleh tidak
        // membawanya sama sekali.
        if (baris && baris.type === 'custom') return 'jeda';
        if (_choicesVisible()) return 'jeda';
        return '';
    }

    // ============================================================================
    // 2. PENGGERAK
    // ============================================================================

    // Langkah skip dipegang VNLifecycle di slot 'skip', bukan setTimeout sendiri.
    // Tiga hal yang datang gratis dari situ, dan ketiganya pernah jadi bug di sini.
    //
    // Ia BERHENTI selagi cerita dijeda. Skip yang tetap berdetak di balik jendela
    // yang diminimalkan memuntahkan puluhan baris yang tak dilihat siapa pun, dan
    // pemain kembali ke posisi cerita yang sama sekali bukan tempat ia pergi.
    //
    // Ia mati bersama barisnya, jadi langkah yang dijadwalkan baris lama tidak bisa
    // menembak satu permintaan di atas baris baru.
    //
    // Dan slot menjamin cuma ada satu yang menunggu, tanpa perlu penjaga "sudah ada
    // timer?" yang dulu memakai nomor timer sendiri. Nomor semacam itu jadi basi
    // begitu lifecycle membuang pekerjaannya saat baris berganti, dan penjaga yang
    // membaca nomor basi akan menolak menjadwalkan langkah berikutnya selamanya.
    function _jadwalkan() {
        VNLifecycle.afterAwake(_langkah, LANGKAH_MS, 'skip');
    }

    function _batalkanTimer() {
        VNLifecycle.cancelSlot('skip');
    }

    function _langkah() {
        if (!isActive()) return;
        const halangan = _halangan();
        if (halangan === 'henti') { stop(); return; }
        // Jeda: jangan jadwalkan ulang. Yang membangunkan skip adalah render baris
        // berikutnya, dan itu baru datang setelah pemain menuntaskan urusannya.
        // Menjadwalkan ulang di sini cuma menghasilkan timer yang berdetak percuma
        // selama pemain menimbang pilihan.
        if (halangan) return;
        if (_menunggu) return;

        // advanceStory melapor apakah ia benar-benar meminta baris berikutnya.
        // Kalau tidak, yang barusan terjadi cuma "ketikan diselesaikan" dan baris
        // di layar masih yang sama: tak ada render yang akan datang, jadi skip
        // harus menjadwalkan langkahnya sendiri atau ia berhenti diam-diam di
        // baris pertama yang panjang.
        const diminta = VNInput.advanceStory();
        if (diminta) { _menunggu = true; return; }
        _jadwalkan();
    }

    /** Dipanggil display-controller sesudah satu baris selesai digambar. */
    function afterRender(data) {
        // Langkah yang masih menggantung dibatalkan dulu. Baris di layar sudah
        // berganti, jadi keputusannya harus dihitung ulang dari baris yang BARU:
        // langkah lama dijadwalkan untuk baris sebelumnya, dan dibiarkan hidup ia
        // bisa menembak satu permintaan di atas baris yang justru menyuruh skip
        // berhenti. Bisa terjadi setiap kali sesuatu selain skip yang memajukan
        // cerita lebih dulu, mis. tag [nw].
        _batalkanTimer();
        _menunggu = false;
        if (!isActive()) return;

        const halangan = _halangan(data);
        if (halangan === 'henti') { stop(); return; }
        if (halangan) return;

        if (_belumTerbaca(data)) { stop(); return; }

        _jadwalkan();
    }

    // ============================================================================
    // 3. SAKLAR
    // ============================================================================

    function _perbaruiTombol() {
        const btn = dom.skipModeButton;
        if (btn && btn.classList) btn.classList.toggle('active', isActive());
    }

    // Auto dan skip sama-sama memajukan cerita sendiri. Dibiarkan menyala bersama,
    // keduanya menjadwalkan request-next-line untuk baris yang sama dan cerita
    // melompat dua langkah per baris.
    function _matikanAuto() {
        if (!state.isAutoMode) return;
        state.isAutoMode = false;
        VNLifecycle.cancelSlot('auto');
        if (dom.autoModeButton && dom.autoModeButton.classList) {
            dom.autoModeButton.classList.remove('active');
        }
    }

    function _mulaiKalauPerlu() {
        if (!isActive()) return;
        _matikanAuto();
        _menunggu = false;
        // Baris yang sedang tampil diperiksa dengan aturan yang SAMA seperti saat
        // skip memutuskan melangkah lagi. Tanpa ini, menyalakan skip di atas teks
        // yang belum pernah dibaca langsung melewatinya, dan pemain kehilangan
        // baris justru karena memilih "hanya lewati teks yang sudah dibaca".
        //
        // `_halangan` ikut diperiksa dengan alasan yang sama, dan yang paling
        // penting di sini command custom: menyalakan SKIP sesudah command tampil
        // dulu tetap melewatinya, karena penjaganya cuma dipasang di afterRender.
        // 'jeda' TIDAK mematikan skip, cuma menunda langkahnya sampai baris
        // berikutnya benar-benar tergambar.
        const halangan = _halangan();
        if (halangan === 'henti') { stop(); return; }
        if (halangan) return;
        if (_belumTerbaca(state.currentData)) { stop(); return; }
        _jadwalkan();
    }

    /**
     * Cabut skip sepenuhnya, termasuk tahanan tombol yang mungkin masih ditekan.
     *
     * Dipakai untuk yang benar-benar mengakhiri: chapter usai, rollback, auto mode
     * dinyalakan, panel dibuka, novel melarang skip, dan teks yang belum dibaca saat
     * mode "hanya teks terbaca". Untuk cerita yang cuma BERHENTI SEBENTAR (pilihan,
     * kartu judul, command custom) jangan panggil ini: lihat 'jeda' di _halangan().
     */
    function stop() {
        _terkunci = false;
        _ditahan = false;
        _batalkanTimer();
        _perbaruiTombol();
    }

    function setHeld(held) {
        const next = !!held && _diizinkan;
        if (next === _ditahan) return;
        _ditahan = next;
        _perbaruiTombol();
        if (next) _mulaiKalauPerlu();
        else if (!_terkunci) _batalkanTimer();
    }

    function setLatched(on) {
        const next = !!on && _diizinkan;
        if (next === _terkunci) return;
        _terkunci = next;
        _perbaruiTombol();
        if (next) _mulaiKalauPerlu();
        else if (!_ditahan) _batalkanTimer();
    }

    function toggle() { setLatched(!_terkunci); return _terkunci; }

    function isLatched() { return _terkunci; }

    /**
     * Ikuti `restrictions.skipMode` milik novel/chapter. Novel yang melarang skip
     * juga kehilangan tombolnya; membiarkan tombol yang tak berbuat apa-apa lebih
     * membingungkan daripada tidak ada tombol sama sekali.
     */
    function setAllowed(allowed) {
        _diizinkan = allowed !== false;
        if (!_diizinkan) stop();
        const btn = dom.skipModeButton;
        if (btn && btn.style) btn.style.display = _diizinkan ? '' : 'none';
        return _diizinkan;
    }

    function isAllowed() { return _diizinkan; }

    function setSeenOnly(on) {
        state.skipSeenOnly = !!on;
        return state.skipSeenOnly;
    }

    function isSeenOnly() { return !!state.skipSeenOnly; }

    return {
        isActive,
        isAllowed,
        setAllowed,
        setHeld,
        setLatched,
        isLatched,
        toggle,
        stop,
        afterRender,
        setSeenOnly,
        isSeenOnly,
    };
})();
