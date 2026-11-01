// Epoch entri dan pembatalan pekerjaan tertunda (roadmap VN-03 A, audit F08/F09).
//
// Yang dijaga di sini satu kalimat: pekerjaan yang dijadwalkan sebuah baris tidak
// boleh menyala di atas baris berikutnya. Karena itu hampir semua test di bawah
// berpasangan, satu membuktikan yang basi berhenti dan satu lagi membuktikan yang
// masih sah tetap jalan. Pasangan kedua itu yang menahan "perbaikan" berikutnya
// dari membatalkan terlalu banyak, dan itu justru arah rusaknya yang lebih mahal:
// suara yang tak pernah bunyi lebih sulit dilacak daripada suara yang telat.
const test = require('node:test');
const assert = require('node:assert/strict');
const { buatPlayer } = require('./helpers/player-sandbox');
const { buatPlayerInit } = require('./helpers/player-init');

/** Beri antrean microtask kesempatan jalan, untuk jalur error yang async. */
function tungguMicrotask() {
    return new Promise((resolve) => setImmediate(resolve));
}

/** Timer mentah yang terdaftar di sandbox, untuk mensimulasikan callback yang sudah lepas. */
function timerBerdelay(player, ms) {
    return [...player.timer.values()].find((t) => t.ms === ms);
}

test('voice tertunda milik baris lama dibuang saat baris berganti', () => {
    const player = buatPlayer();
    const audio = player.muat('audio-manager.js', 'VNAudio');

    audio.playVoice('lama.ogg', 1, 1000);
    assert.ok(player.adaTimer(1000), 'prasyarat: voice ber-delay memang dijadwalkan');

    player.lifecycle.beginEntry();

    assert.equal(player.adaTimer(1000), false, 'timernya harus ikut dibuang');
    assert.equal(player.lifecycle.pendingCount(), 0);
    assert.equal(player.dom.voiceAudio.src, '');
});

test('voice tertunda yang callback-nya sudah lepas tetap berhenti di gerbang epoch', () => {
    // clearTimeout tidak selalu menang. Callback yang sudah masuk antrean event loop
    // tetap jalan walau timernya dibuang, jadi pembatalan tak boleh cuma mengandalkan
    // clearTimeout. Di sini fungsinya dipanggil tangan sesudah baris berganti.
    const player = buatPlayer();
    const audio = player.muat('audio-manager.js', 'VNAudio');

    audio.playVoice('lama.ogg', 1, 1000);
    const tertunda = timerBerdelay(player, 1000);
    player.lifecycle.beginEntry();
    tertunda.fn();

    assert.equal(player.dom.voiceAudio.src, '', 'voice baris lama tidak boleh jadi bunyi');
});

test('perintah voice baru membatalkan voice tertunda pada baris yang sama', () => {
    // Elemen voice cuma satu, jadi dua perintah dalam satu baris bukan dua suara
    // melainkan satu yang menggantikan yang lain (audit F08).
    const player = buatPlayer();
    const audio = player.muat('audio-manager.js', 'VNAudio');

    audio.playVoice('lama.ogg', 1, 1000);
    audio.playVoice('baru.ogg', 1, 0);

    assert.equal(player.dom.voiceAudio.src, 'baru.ogg');
    assert.equal(player.adaTimer(1000), false,
        'yang tertunda harus batal, kalau tidak ia menimpa voice yang sedang bunyi');
});

test('SFX tertunda milik baris lama dibuang saat baris berganti', () => {
    const player = buatPlayer();
    const audio = player.muat('audio-manager.js', 'VNAudio');

    audio.playSFX('lama.ogg', 1, 1000);
    player.lifecycle.beginEntry();

    assert.equal(player.adaTimer(1000), false);
    assert.equal(player.dom.sfxAudio.src, '');
});

test('dua SFX dalam satu baris sama-sama tetap dijadwalkan', () => {
    // SFX sengaja TIDAK memakai slot. sfxIn milik transisi dan sfx milik entri sah
    // berbunyi berurutan dalam satu baris; menyaring salah satunya menghilangkan
    // suara yang memang diminta naskah.
    const player = buatPlayer();
    const audio = player.muat('audio-manager.js', 'VNAudio');

    audio.playSFX('transisi.ogg', 1, 200);
    audio.playSFX('entri.ogg', 1, 500);

    assert.ok(player.adaTimer(200), 'sfx pertama tidak boleh ikut dibatalkan yang kedua');
    assert.ok(player.adaTimer(500));
});

test('sting bgmOneShot tetap hidup melintasi pergantian baris', () => {
    // Batas kepemilikan yang harus tetap begini: sting berdurasi empat detik wajib
    // mengembalikan musik sebelumnya walau pemain sudah maju tiga baris. Membuatnya
    // milik entri berarti musik yang tak pernah kembali.
    const player = buatPlayer();
    const audio = player.muat('audio-manager.js', 'VNAudio');

    audio.playBGM('sting.ogg', 0.5, 0, 0, { src: 'sebelumnya.ogg', volume: 0.5, duration: 4000 });
    player.lifecycle.beginEntry();

    assert.ok(player.adaTimer(4000), 'resume BGM bukan pekerjaan milik satu baris');
});

test('komit pilihan bertimer tidak terkirim setelah baris berganti', () => {
    const player = buatPlayer();
    const display = player.muat('display-controller.js', 'VNDisplay');

    display.displayChoices(
        [{ text: 'habis waktu', timeout: true }],
        { timeLimit: 1000, choiceToken: 'aktif' }
    );
    player.jalankanFrame(1200);
    assert.ok(player.adaTimer(420), 'prasyarat: jeda "reveal" sebelum komit memang dijadwalkan');

    player.lifecycle.beginEntry();

    assert.equal(player.adaTimer(420), false);
    assert.deepEqual(player.terkirim, [],
        'pilihan untuk baris yang sudah tidak ada di layar tidak boleh dikirim');
});

test('watchdog command terpasang walau handler-nya melempar error', () => {
    // Audit F09: watchdog dulu dipasang SESUDAH handler dipanggil, jadi throw sinkron
    // melompatinya. Klik panggung tinggal mati dan permainan terkunci tanpa pesan.
    const player = buatPlayer();
    const display = player.muat('display-controller.js', 'VNDisplay');
    player.sandbox.VNRegistry.get = () => () => { throw new Error('extension gagal'); };

    display.renderContent({ type: 'custom', command: 'rusak' });

    assert.ok(player.adaTimer(8000), 'watchdog paling dibutuhkan justru saat command gagal');
    assert.equal(player.state.stageClickEnabled, true,
        'pemain harus bisa memajukan cerita sendiri sesudah command gagal');
    assert.deepEqual(player.terkirim, [],
        'jalur error tidak mengirim request-next-line sendiri; itu bisa melompati satu baris');
});

test('watchdog command diam kalau barisnya sudah berganti', () => {
    const player = buatPlayer();
    const display = player.muat('display-controller.js', 'VNDisplay');
    player.sandbox.VNRegistry.get = () => () => {};   // handler yang lupa minta baris berikutnya

    display.renderContent({ type: 'custom', command: 'lupa' });
    const watchdog = timerBerdelay(player, 8000);
    assert.equal(player.state.stageClickEnabled, false, 'prasyarat: command memegang panggung');

    player.lifecycle.beginEntry();
    watchdog.fn();

    assert.equal(player.state.stageClickEnabled, false,
        'cerita sudah bergerak, jadi watchdog tidak boleh menyimpulkan macet dan membuka panggung');
});

test('render transisi baris lama tidak jadi menggambar setelah baris berganti', () => {
    // Handler transisi memanggil render di titik tengah animasinya, ratusan milidetik
    // sesudah dipanggil, sementara klik panggung sudah menyala. Pemain yang cepat bisa
    // memajukan cerita lebih dulu.
    const player = buatPlayer();
    let digambar = 0;
    const render = player.lifecycle.guard(() => { digambar++; });

    render();
    assert.equal(digambar, 1);

    player.lifecycle.beginEntry();
    render();

    assert.equal(digambar, 1, 'isi baris lama tidak boleh menimpa baris yang sudah tampil');
});

test('pekerjaan yang dijadwalkan baris baru tetap jalan', () => {
    const player = buatPlayer();
    player.lifecycle.beginEntry();

    let jalan = 0;
    player.lifecycle.after(() => { jalan++; }, 300);
    assert.equal(player.lifecycle.pendingCount(), 1);
    player.jalankanTimer(300);

    assert.equal(jalan, 1);
    assert.equal(player.lifecycle.pendingCount(), 0, 'yang sudah jalan dilepas dari daftar');
});

test('dispose membuang sisa pekerjaan dan menolak penjadwalan baru', () => {
    const player = buatPlayer();
    const audio = player.muat('audio-manager.js', 'VNAudio');

    audio.playVoice('lama.ogg', 1, 1000);
    player.lifecycle.dispose();

    assert.equal(player.adaTimer(1000), false);
    player.lifecycle.after(() => {}, 50);
    assert.equal(player.adaTimer(50), false,
        'dokumen sedang ditutup, tidak ada lagi yang boleh dijadwalkan di atasnya');
});

// ============================================================================
// Lewat handler IPC asli di init.js
// Yang di atas menguji modul satu per satu. Yang di bawah menguji KABELNYA:
// channel mana yang menaikkan epoch, dan callback mana yang ikut gugur bersamanya.
// Tanpa ini, "epoch dinaikkan di jalur payload masuk" cuma klaim dari membaca kode.
// ============================================================================

test('payload masuk menaikkan epoch tepat satu dan membuang voice baris lama', () => {
    const player = buatPlayerInit();
    const audio = player.muat('audio-manager.js', 'VNAudio');

    audio.playVoice('lama.ogg', 1, 1500);
    const sebelum = player.lifecycle.epoch();
    player.kirim('vn-engine:update-display', { type: 'dialogue', text: 'baru' });

    assert.equal(player.lifecycle.epoch(), sebelum + 1, 'satu baris satu epoch, bukan dua');
    assert.equal(player.adaTimer(1500), false);
    assert.deepEqual(player.digambar, ['baru']);
});

test('transisi independen yang basi tidak menggambar di atas entri penggantinya', () => {
    const player = buatPlayerInit({ state: { transitionDuration: 100 } });

    player.kirim('vn-engine:execute-transition', {
        effect: 'fade_black', payload: { background: 'lama.png' }
    });
    assert.equal(player.transisiTertunda.length, 1, 'prasyarat: callback titik-tengah ditahan');

    player.kirim('vn-engine:update-display', { type: 'dialogue', text: 'baru' });
    player.transisiTertunda[0]();

    assert.deepEqual(player.digambar, ['baru'],
        'latar payload lama tidak boleh menyusul sesudah baris baru tampil');
});

test('transisi independen yang basi tidak memajukan entri penggantinya', () => {
    const player = buatPlayerInit({ state: { transitionDuration: 100 } });

    player.kirim('vn-engine:execute-transition', { effect: 'fade_black', payload: {} });
    player.transisiTertunda[0]();
    assert.ok(player.adaTimer(200), 'prasyarat: kelanjutan dijadwalkan 2x durasi transisi');

    player.kirim('vn-engine:update-display', { type: 'dialogue', text: 'baru' });
    if (player.adaTimer(200)) player.jalankanTimer(200);

    assert.deepEqual(player.terkirim, [],
        'next dari transisi lama akan melompati satu baris yang belum pernah tampil');
});

test('transisi independen yang datang sesudah entri berganti tidak menjadwalkan apa pun', () => {
    // Urutan kebalikannya, dan justru ini yang paling gampang terlewat: menggerbang
    // render saja tidak cukup, karena penjadwalan kelanjutannya akan lahir di epoch
    // yang baru lalu memajukan cerita tanpa ada yang meminta.
    const player = buatPlayerInit({ state: { transitionDuration: 100 } });

    player.kirim('vn-engine:execute-transition', { effect: 'fade_black', payload: {} });
    player.kirim('vn-engine:update-display', { type: 'dialogue', text: 'baru' });
    player.transisiTertunda[0]();

    assert.equal(player.adaTimer(200), false,
        'kelanjutan milik transisi lama tidak boleh lahir lagi di epoch yang baru');
});

test('transisi independen yang masih sah tetap menggambar dan lanjut sekali', () => {
    const player = buatPlayerInit({ state: { transitionDuration: 100 } });

    player.kirim('vn-engine:execute-transition', {
        effect: 'fade_black', payload: { background: 'sah.png' }
    });
    player.transisiTertunda[0]();
    player.jalankanTimer(200);

    assert.deepEqual(player.digambar, ['sah.png']);
    assert.deepEqual(player.terkirim, [['vn-engine:request-next-line']]);
});

// ============================================================================
// Hak command custom untuk memajukan cerita
// ============================================================================

test('command yang barisnya sudah berganti tidak bisa lagi meminta baris berikutnya', () => {
    // Membatalkan watchdog milik command lama tidak mencabut hak command itu sendiri.
    // Command lambat yang menyimpan `api.ipc` bisa selesai jauh sesudah pemain maju.
    const player = buatPlayer();
    const display = player.muat('display-controller.js', 'VNDisplay');
    let lanjut;
    player.sandbox.VNRegistry.get = () => (_data, api) => {
        lanjut = () => api.ipc.send('vn-engine:request-next-line');
    };

    display.renderContent({ type: 'custom', command: 'tertunda' });
    player.lifecycle.beginEntry();
    lanjut();

    assert.deepEqual(player.terkirim, []);
});

test('alias api.ipcRenderer ikut kehilangan haknya', () => {
    // Dua nama untuk proxy yang sama; menutup satu saja berarti jalur lama tetap terbuka.
    const player = buatPlayer();
    const display = player.muat('display-controller.js', 'VNDisplay');
    let lanjut;
    player.sandbox.VNRegistry.get = () => (_data, api) => {
        lanjut = () => api.ipcRenderer.send('vn-engine:request-next-line');
    };

    display.renderContent({ type: 'custom', command: 'tertunda' });
    player.lifecycle.beginEntry();
    lanjut();

    assert.deepEqual(player.terkirim, []);
});

test('command hanya boleh meminta baris berikutnya sekali', () => {
    const player = buatPlayer();
    const display = player.muat('display-controller.js', 'VNDisplay');
    player.sandbox.VNRegistry.get = () => (_data, api) => {
        api.ipc.send('vn-engine:request-next-line');
        api.ipc.send('vn-engine:request-next-line');
    };

    display.renderContent({ type: 'custom', command: 'dobel' });

    assert.deepEqual(player.terkirim, [['vn-engine:request-next-line']],
        'kiriman kedua memajukan dua baris sekaligus');
});

test('command yang masih aktif tetap boleh meminta baris berikutnya', () => {
    const player = buatPlayer();
    const display = player.muat('display-controller.js', 'VNDisplay');
    let lanjut;
    player.sandbox.VNRegistry.get = () => (_data, api) => {
        api.markInteractive();
        lanjut = () => api.ipc.send('vn-engine:request-next-line');
    };

    display.renderContent({ type: 'custom', command: 'minigame' });
    lanjut();   // pemain menuntaskan minigame, baris masih yang sama

    assert.deepEqual(player.terkirim, [['vn-engine:request-next-line']]);
});

test('channel selain permintaan baris berikutnya tetap diteruskan apa adanya', () => {
    const player = buatPlayer();
    const display = player.muat('display-controller.js', 'VNDisplay');
    player.sandbox.VNRegistry.get = () => (_data, api) => {
        api.ipc.send('vn-engine:set-hub-flag', { nama: 'uji' });
    };

    display.renderContent({ type: 'custom', command: 'bendera' });

    assert.deepEqual(player.terkirim, [['vn-engine:set-hub-flag', { nama: 'uji' }]],
        'gerbangnya cuma untuk hak memajukan cerita, bukan penyaring IPC umum');
});

test('command interaktif yang menolak janjinya tetap memberi diagnosis dan mengembalikan panggung',
    async () => {
        // Gabungan terburuknya: handler async yang reject DAN sudah memanggil
        // markInteractive(), sehingga watchdog memang sengaja diam. Tanpa jalur
        // error async, yang tertinggal panggung terkunci tanpa satu pun pesan.
        const player = buatPlayer();
        const display = player.muat('display-controller.js', 'VNDisplay');
        const toast = [];
        player.sandbox.VNState.showToast = (...args) => { toast.push(args); };
        player.sandbox.VNRegistry.get = () => (_data, api) => {
            api.markInteractive();
            const janji = Promise.reject(new Error('gagal async'));
            janji.catch(() => {});   // cegah unhandled rejection milik test ini sendiri
            return janji;
        };

        display.renderContent({ type: 'custom', command: 'gagal_async' });
        await tungguMicrotask();

        assert.equal(toast.length, 1, 'kegagalan async harus terlihat pemain');
        assert.equal(player.state.stageClickEnabled, true);
        assert.deepEqual(player.terkirim, [],
            'jalur error tidak memajukan cerita sendiri; handler bisa saja sudah minta lanjut');
    });

test('penolakan yang datang setelah baris berganti tidak menyentuh baris baru', async () => {
    const player = buatPlayer();
    const display = player.muat('display-controller.js', 'VNDisplay');
    const toast = [];
    player.sandbox.VNState.showToast = (...args) => { toast.push(args); };
    let tolak;
    player.sandbox.VNRegistry.get = () => (_data, api) => {
        api.markInteractive();
        return new Promise((_resolve, reject) => { tolak = reject; });
    };

    display.renderContent({ type: 'custom', command: 'lambat' });
    player.lifecycle.beginEntry();
    // Baris baru mengunci panggung untuk command-nya sendiri.
    player.sandbox.VNInput.setStageClickEnabled(false);
    tolak(new Error('gagal sesudah barisnya lewat'));
    await tungguMicrotask();

    assert.equal(player.state.stageClickEnabled, false,
        'error command lama tidak boleh membuka panggung yang sedang sengaja dikunci baris baru');
    assert.deepEqual(toast, [], 'pesannya pun sudah tidak relevan dengan yang di layar');
});

// ============================================================================
// Identitas sesi yang menyeberangi IPC (VN-04 C)
// ============================================================================
// Epoch di atas cuma berlaku di dalam dokumen ini. Preview Live di editor memakai
// webview yang SAMA untuk sesi berikutnya, jadi kelanjutan yang sudah terlanjur
// menyeberang tidak lagi bisa dinilai dari sini. Yang dibawa payload dititipkan
// balik apa adanya, dan main yang memutuskan masih sah atau tidak.

test('kelanjutan membawa identitas sesi dari payload yang melahirkannya', () => {
    const player = buatPlayerInit();
    player.kirim('vn-engine:update-display', { type: 'dialogue', text: 'A', sessionToken: { sessionId: 7, preview: true } });
    player.terkirim.length = 0;

    // Transisi berdiri sendiri: payload-nya tidak membawa token, jadi yang dipakai
    // token payload terakhir. Persis keadaan pekerjaan tertunda yang sesungguhnya.
    player.kirim('vn-engine:execute-transition', { effect: 'cut', payload: {} });

    // Objek amplopnya lahir di dalam sandbox vm, jadi prototype-nya bukan milik
    // konteks test ini. Yang dibandingkan isinya, bukan identitas kelasnya.
    assert.equal(player.terkirim.length, 1);
    const [kanal, amplop] = player.terkirim[0];
    assert.equal(kanal, 'vn-engine:request-next-line');
    assert.equal(amplop.sessionToken.sessionId, 7,
        'Tanpa titipan ini, main tidak punya cara membedakan dua sesi berurutan ' +
        'di webview yang sama: nomor pengirimnya identik.');
    assert.equal(amplop.sessionToken.preview, true);
});

test('token yang lebih baru menggantikan yang lama', () => {
    const player = buatPlayerInit();
    player.kirim('vn-engine:update-display', { type: 'dialogue', text: 'A', sessionToken: { sessionId: 7 } });
    player.kirim('vn-engine:update-display', { type: 'dialogue', text: 'B', sessionToken: { sessionId: 8 } });
    player.terkirim.length = 0;

    player.kirim('vn-engine:execute-transition', { effect: 'cut', payload: {} });

    assert.equal(player.terkirim.length, 1);
    assert.equal(player.terkirim[0][1].sessionToken.sessionId, 8);
});

test('tanpa token, bentuk kirimannya sama persis seperti sebelumnya', () => {
    // Player yang dijalankan tanpa engine (preview satu entri, custom player) tidak
    // pernah menerima token. Menambahkan `undefined` di ujung tidak mengubah arti,
    // tapi mengubah bentuk kiriman yang dipakai perkakas lain sebagai patokan.
    const player = buatPlayerInit();
    player.kirim('vn-engine:execute-transition', { effect: 'cut', payload: {} });

    assert.deepEqual(player.terkirim, [['vn-engine:request-next-line']]);
});

test('token yang bukan objek diabaikan, bukan diteruskan', () => {
    const player = buatPlayer();
    player.lifecycle.adoptSession('bukan token');
    assert.equal(player.lifecycle.sessionArgs().length, 0,
        'Nilai asing yang diteruskan akan ditolak main lalu menghentikan cerita ' +
        'pemain, dan gejalanya cuma "klik tidak melakukan apa-apa".');
});

test('komit pilihan bertimer membawa identitas sesi yang melahirkannya', () => {
    // QTE: yang mengirim bukan pemain, melainkan pekerjaan tertunda milik baris
    // ini. Kalau sesinya keburu berganti, main yang harus menolaknya, dan main
    // cuma bisa melakukan itu kalau tokennya ikut menyeberang.
    const player = buatPlayer();
    const display = player.muat('display-controller.js', 'VNDisplay');
    player.lifecycle.adoptSession({ sessionId: 12, preview: true });

    display.displayChoices(
        [{ text: 'habis waktu', timeout: true }],
        { timeLimit: 1000, choiceToken: 'aktif' }
    );
    player.jalankanFrame(1200);
    player.jalankanTimer(420);

    assert.equal(player.terkirim.length, 1);
    const [kanal, , amplop] = player.terkirim[0];
    assert.equal(kanal, 'vn-engine:choice-made');
    assert.equal(amplop.sessionToken.sessionId, 12);
});

test('kelanjutan auto mode membawa identitas sesi yang melahirkannya', () => {
    // Jeda media dan auto mode sama-sama memajukan cerita tanpa diminta pemain.
    const player = buatPlayer({ state: { isAutoMode: true } });
    const display = player.muat('display-controller.js', 'VNDisplay');
    // Ketikan bukan yang diuji di sini; yang diuji penjadwalan kelanjutannya.
    player.sandbox.VNTypewriter = { typeWriter() {} };
    player.lifecycle.adoptSession({ sessionId: 13, preview: true });

    display.renderContent({ type: 'dialogue', text: 'Baris', duration: 500 });
    player.jalankanTimer(500);

    assert.equal(player.terkirim.length, 1);
    const [kanal, amplop] = player.terkirim[0];
    assert.equal(kanal, 'vn-engine:request-next-line');
    assert.equal(amplop.sessionToken.sessionId, 13);
});
