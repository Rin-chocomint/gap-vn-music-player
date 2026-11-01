// Aturan auto dan skip (roadmap VN-03 C, audit F07), beserta dua koreksi kecil
// yang ditarik ke awal C dari review VN-03 B.
//
// Satu kalimat yang dijaga: yang memajukan cerita sendiri harus memakai aturan
// yang SAMA di semua pintu masuknya, dan tidak boleh ada dua pihak yang memajukan
// satu baris yang sama. Rusaknya berbentuk baris yang hilang tanpa jejak, jadi
// tiap kasus di sini punya pasangan negatifnya.
const test = require('node:test');
const assert = require('node:assert/strict');
const { buatPlayer } = require('./helpers/player-sandbox');
const { buatPlayerInit } = require('./helpers/player-init');

/** Player dengan skip dan input asli, urutan muat seperti di player.html. */
function playerDenganSkip(currentData, opsiState) {
    const player = buatPlayer({
        state: Object.assign({ currentData: currentData }, opsiState)
    });
    const skip = player.muat('skip-controller.js', 'VNSkip');
    const input = player.muat('input-controller.js', 'VNInput');
    return { player, skip, input };
}

// ============================================================================
// 1. WATCHDOG COMMAND MENGHITUNG WAKTU AKTIF
// Koreksi review B: yang diukur berapa lama command DIAM, bukan berapa lama
// pemain membuka panel. Keduanya tidak sama, dan menyamakannya berarti menuduh
// command yang sehat lalu membuka lagi panggung yang sedang sengaja dikunci.
// ============================================================================

function commandYangDiam(player) {
    const display = player.muat('display-controller.js', 'VNDisplay');
    player.sandbox.VNRegistry.get = () => () => {};
    display.renderContent({ type: 'custom', command: 'lambat' });
    return display;
}

test('watchdog command menghitung waktu aktif, bukan waktu yang lewat', () => {
    const player = buatPlayer();
    commandYangDiam(player);
    assert.ok(player.adaTimer(8000), 'prasyarat: batas delapan detik dipasang');

    player.majukanJam(3000);              // tiga detik aktif terpakai
    player.state.panelTerbuka = true;
    assert.equal(player.adaTimer(8000), false, 'batasnya berhenti ikut berjalan');
    player.majukanJam(10000);             // pemain membaca panel sepuluh detik
    player.state.panelTerbuka = false;

    assert.ok(player.adaTimer(5000), 'sisa lima detik, bukan nol dan bukan delapan');
});

test('watchdog tidak berbunyi dan tidak membuka panggung selagi dijeda', () => {
    const player = buatPlayer();
    commandYangDiam(player);

    player.majukanJam(3000);
    player.state.panelTerbuka = true;
    player.majukanJam(10000);

    assert.equal(player.state.stageClickEnabled, false,
        'panggung yang sengaja dikunci command tidak boleh dibuka oleh alarm palsu');
});

test('watchdog tetap berbunyi setelah sisa waktu aktifnya habis', () => {
    // Pasangan negatifnya. Watchdog yang dijeda lalu tak pernah berbunyi lagi sama
    // saja dengan tidak punya watchdog, dan cerita yang macet kembali tanpa pesan.
    const player = buatPlayer();
    commandYangDiam(player);

    player.majukanJam(3000);
    player.state.panelTerbuka = true;
    player.majukanJam(10000);
    player.state.panelTerbuka = false;
    player.jalankanTimer(5000);

    assert.equal(player.state.stageClickEnabled, true, 'jalur pemulihan tetap ada');
});

test('command interaktif tidak dituduh macet walau batas waktunya habis', () => {
    const player = buatPlayer();
    const display = player.muat('display-controller.js', 'VNDisplay');
    player.sandbox.VNRegistry.get = () => (_data, api) => { api.markInteractive(); };

    display.renderContent({ type: 'custom', command: 'minigame' });
    player.jalankanTimer(8000);

    assert.equal(player.state.stageClickEnabled, false,
        'minigame yang menunggu pemain memang sah berjalan lama');
});

test('command yang sudah meminta baris berikutnya tidak dituduh macet', () => {
    const player = buatPlayer();
    const display = player.muat('display-controller.js', 'VNDisplay');
    player.sandbox.VNRegistry.get = () => (_data, api) => {
        api.ipc.send('vn-engine:request-next-line');
    };

    display.renderContent({ type: 'custom', command: 'patuh' });
    player.jalankanTimer(8000);

    assert.equal(player.state.stageClickEnabled, false);
    assert.deepEqual(player.terkirim, [['vn-engine:request-next-line']],
        'watchdog tidak menambah permintaan kedua');
});

// ============================================================================
// 2. IZIN LANJUT TRANSISI INDEPENDEN
// Koreksi review B: kelanjutannya mengirim request-next-line, jadi ia kemajuan
// cerita, bukan bagian animasi. Animasi dan pembersihan overlay tetap boleh
// selesai selagi dijeda; yang ditahan cuma izin berpindah barisnya.
// ============================================================================

test('transisi independen tidak memajukan cerita selagi dijeda', () => {
    const player = buatPlayerInit({ state: { transitionDuration: 100 } });

    player.kirim('vn-engine:execute-transition', {
        effect: 'fade_black', payload: { background: 'latar.png' }
    });
    player.transisiTertunda[0]();
    assert.deepEqual(player.digambar, ['latar.png'],
        'prasyarat: bagian menggambarnya memang sudah jalan');

    player.state.panelTerbuka = true;

    assert.equal(player.adaTimer(200), false);
    assert.deepEqual(player.terkirim, []);
});

test('transisi independen melanjutkan cerita setelah jedanya lepas', () => {
    const player = buatPlayerInit({ state: { transitionDuration: 100 } });

    player.kirim('vn-engine:execute-transition', { effect: 'fade_black', payload: {} });
    player.transisiTertunda[0]();
    player.state.panelTerbuka = true;
    player.state.panelTerbuka = false;
    player.jalankanTimer(200);

    assert.deepEqual(player.terkirim, [['vn-engine:request-next-line']]);
});

// ============================================================================
// 3. SATU DEFINISI "TERBACA" UNTUK SKIP
// Audit F07: pemeriksaan `seen` dulu cuma ada di jalur kelanjutan, tidak di jalur
// aktivasi. Menekan tombol SKIP di atas teks yang belum pernah dibaca justru
// melewatinya, persis kebalikan dari yang diminta pengaturannya.
// ============================================================================

test('menyalakan skip di atas teks yang belum pernah dibaca tidak melewatinya', () => {
    const { player, skip } = playerDenganSkip({ type: 'dialogue', seen: false });

    skip.afterRender(player.state.currentData);
    skip.setLatched(true);
    if (player.adaTimer(40)) player.jalankanTimer(40);

    assert.deepEqual(player.terkirim, []);
    assert.equal(skip.isActive(), false, 'skip tidak menyala di atas teks baru');
});

test('menahan Ctrl di atas teks yang belum pernah dibaca juga tidak melewatinya', () => {
    // Dua pintu masuk yang sama, dan dulu keduanya melewati pemeriksaan yang sama.
    const { player, skip } = playerDenganSkip({ type: 'dialogue', seen: false });

    skip.afterRender(player.state.currentData);
    skip.setHeld(true);
    if (player.adaTimer(40)) player.jalankanTimer(40);

    assert.deepEqual(player.terkirim, []);
});

test('menyalakan skip di atas teks yang sudah dibaca tetap melangkah', () => {
    const { player, skip } = playerDenganSkip({ type: 'dialogue', seen: true });

    skip.afterRender(player.state.currentData);
    skip.setLatched(true);
    player.jalankanTimer(40);

    assert.deepEqual(player.terkirim, [['vn-engine:request-next-line']]);
});

test('skip berhenti begitu sampai di teks yang belum pernah dibaca', () => {
    const { player, skip } = playerDenganSkip({ type: 'dialogue', seen: true });
    skip.setLatched(true);

    skip.afterRender({ type: 'dialogue', seen: false });

    assert.equal(skip.isActive(), false);
    assert.equal(player.adaTimer(40), false);
});

test('tanpa mode seen-only, teks yang belum dibaca tetap boleh dilewati', () => {
    const { player, skip } = playerDenganSkip(
        { type: 'dialogue', seen: false }, { skipSeenOnly: false });

    skip.afterRender(player.state.currentData);
    skip.setLatched(true);
    player.jalankanTimer(40);

    assert.deepEqual(player.terkirim, [['vn-engine:request-next-line']]);
});

test('payload tanpa field seen tidak menghentikan skip', () => {
    // Preview editor dan custom player tidak mencatat apa-apa, jadi field-nya
    // memang tidak ada. Itu bukan "belum dibaca", itu "tidak sedang dicatat".
    const { player, skip } = playerDenganSkip({ type: 'dialogue' });

    skip.afterRender(player.state.currentData);
    skip.setLatched(true);
    player.jalankanTimer(40);

    assert.deepEqual(player.terkirim, [['vn-engine:request-next-line']]);
});

// ============================================================================
// 4. SKIP DAN JEDA
// ============================================================================

test('langkah skip berhenti selagi dokumen tersembunyi, lalu lanjut lagi', () => {
    const { player, skip } = playerDenganSkip({ type: 'dialogue', seen: true });
    skip.setLatched(true);
    assert.ok(player.adaTimer(40), 'prasyarat: langkah pertama dijadwalkan');

    player.lifecycle.pause('tersembunyi');
    assert.equal(player.adaTimer(40), false, 'tidak boleh memuntahkan baris di layar yang tak dilihat');

    player.lifecycle.resume('tersembunyi');
    assert.ok(player.adaTimer(40));
    player.jalankanTimer(40);
    assert.deepEqual(player.terkirim, [['vn-engine:request-next-line']]);
});

test('menahan lalu melepas Ctrl lewat papan ketik menyalakan lalu mematikan skip', () => {
    // Jalur yang sebenarnya dipakai pemain, lewat handler papan ketik asli. Tahanan
    // yang tidak pernah dilepas berarti cerita terus berjalan sendiri di tangan
    // pemain yang mengira sudah berhenti menekan apa pun.
    const { player, skip, input } = playerDenganSkip({ type: 'dialogue', seen: true });
    input.setupKeyboard();

    player.picuJendela('keydown', { key: 'Control' });
    assert.equal(skip.isActive(), true);

    player.picuJendela('keyup', { key: 'Control' });

    assert.equal(skip.isActive(), false);
    assert.equal(player.adaTimer(40), false, 'langkah yang menggantung ikut dibatalkan');
});

test('melepas Ctrl tidak mematikan skip yang dikunci lewat tombol SKIP', () => {
    // Dua saklar terpisah. Pemain yang mengunci skip lalu kebetulan menekan dan
    // melepas Ctrl tidak sedang meminta skipnya berhenti.
    const { player, skip, input } = playerDenganSkip({ type: 'dialogue', seen: true });
    input.setupKeyboard();
    skip.setLatched(true);

    player.picuJendela('keydown', { key: 'Control' });
    player.picuJendela('keyup', { key: 'Control' });

    assert.equal(skip.isActive(), true);
    assert.equal(skip.isLatched(), true);
});

test('melepas tahanan Ctrl saat jendela kehilangan fokus mematikan skip', () => {
    const { player, skip, input } = playerDenganSkip({ type: 'dialogue', seen: true });
    input.setupKeyboard();
    skip.setHeld(true);
    assert.equal(skip.isActive(), true);

    player.picuJendela('blur');

    assert.equal(skip.isActive(), false,
        'keyup tidak pernah sampai ke halaman ini saat Alt+Tab, jadi blur yang melepasnya');
    assert.equal(player.adaTimer(40), false);
});

// ============================================================================
// 5. TIDAK ADA DUA PIHAK YANG MEMAJUKAN SATU BARIS
// ============================================================================

test('skip yang melangkah di atas [nw] hanya menghasilkan satu permintaan', () => {
    const { player, skip } = playerDenganSkip({ type: 'dialogue', seen: true });
    const typewriter = player.muat('typewriter.js', 'VNTypewriter');

    typewriter.typeWriter('halo[nw]', player.dom.dialogueText);
    typewriter.finishTyping();
    assert.ok(player.adaTimer(60), 'prasyarat: kelanjutan [nw] menggantung');

    skip.setLatched(true);
    player.jalankanTimer(40);

    assert.equal(player.adaTimer(60), false, 'kelanjutan [nw] dibatalkan langkah skip');
    assert.deepEqual(player.terkirim, [['vn-engine:request-next-line']]);
});

test('auto dimatikan saat skip dinyalakan, jeda autonya ikut dibuang', () => {
    // Keduanya memajukan cerita sendiri. Dibiarkan menyala bersama, mereka
    // menjadwalkan baris yang sama dan cerita melompat dua langkah per baris.
    const { player, skip } = playerDenganSkip({ type: 'dialogue', seen: true },
        { isAutoMode: true });
    const typewriter = player.muat('typewriter.js', 'VNTypewriter');

    typewriter.typeWriter('halo', player.dom.dialogueText);
    typewriter.finishTyping();
    assert.ok(player.adaTimer(2000), 'prasyarat: jeda auto menggantung');

    skip.setLatched(true);

    assert.equal(player.state.isAutoMode, false);
    assert.equal(player.adaTimer(2000), false);
});

// ============================================================================
// 6. SKIP MENUNGGU COMMAND, DI SEMUA PINTU MASUKNYA
// Kontrak command custom: IA yang memanggil request-next-line, termasuk minigame
// yang menunggu pemain berdetik-detik. Penjaganya dulu cuma dipasang di
// afterRender, jadi menyalakan SKIP SESUDAH command tampil tetap melewatinya.
// ============================================================================

/** Render satu entri command yang tidak pernah minta lanjut sendiri. */
function commandMenunggu(player, handler) {
    const display = player.muat('display-controller.js', 'VNDisplay');
    player.sandbox.VNRegistry.get = (jenis) => (jenis === 'command' ? (handler || (() => {})) : null);
    display.renderContent(player.state.currentData);
    return display;
}

test('menyalakan skip saat command memegang panggung tidak melewati command', () => {
    const { player, skip, input } = playerDenganSkip({ type: 'custom', command: 'menunggu' });
    commandMenunggu(player);
    assert.equal(input.isStageClickEnabled(), false, 'prasyarat: command memegang panggung');

    skip.setLatched(true);
    if (player.adaTimer(40)) player.jalankanTimer(40);

    assert.deepEqual(player.terkirim, []);
});

test('menahan Ctrl saat command memegang panggung juga tidak melewatinya', () => {
    const { player, skip } = playerDenganSkip({ type: 'custom', command: 'menunggu' });
    commandMenunggu(player);

    skip.setHeld(true);
    if (player.adaTimer(40)) player.jalankanTimer(40);

    assert.deepEqual(player.terkirim, []);
});

test('skip yang menunggu command tidak dimatikan, cuma ditahan', () => {
    // Bedanya penting. Dimatikan berarti pemain harus menekan SKIP lagi sesudah
    // command selesai; ditahan berarti ia lanjut sendiri begitu barisnya tergambar.
    const { player, skip } = playerDenganSkip({ type: 'custom', command: 'menunggu' });
    commandMenunggu(player);
    skip.setLatched(true);

    assert.equal(skip.isActive(), true);

    // Urutan yang sama dengan init.js: `currentData` diisi payload baru DULU, baru
    // barisnya digambar. Skip membaca keduanya, jadi urutan itu bagian dari kontrak.
    player.lifecycle.beginEntry();
    player.state.currentData = { type: 'dialogue', seen: true };
    skip.afterRender(player.state.currentData);
    player.jalankanTimer(40);

    assert.deepEqual(player.terkirim, [['vn-engine:request-next-line']],
        'sesudah barisnya benar-benar tergambar, skip melanjutkan sendiri');
});

test('skip yang aktif tidak menghalangi command meminta kelanjutannya sendiri', () => {
    const { player, skip } = playerDenganSkip({ type: 'custom', command: 'patuh' });
    let lanjut;
    commandMenunggu(player, (_data, api) => {
        lanjut = () => api.ipc.send('vn-engine:request-next-line');
    });
    skip.setLatched(true);

    lanjut();

    assert.deepEqual(player.terkirim, [['vn-engine:request-next-line']]);
});

test('pemulihan watchdog tetap membuka jalan walau skip sedang menunggu command', () => {
    // Command yang benar-benar macet tidak boleh mengunci cerita selamanya. Skip
    // memang menahan diri di sini, tapi pemain harus tetap bisa maju sendiri.
    const { player, skip, input } = playerDenganSkip({ type: 'custom', command: 'macet' });
    commandMenunggu(player);
    skip.setLatched(true);

    player.jalankanTimer(8000);
    assert.equal(input.isStageClickEnabled(), true, 'watchdog mengembalikan panggung');
    input.advanceStory();

    assert.deepEqual(player.terkirim, [['vn-engine:request-next-line']]);
});

// ============================================================================
// 7. SATU PERMINTAAN PER BARIS, DARI SUMBER MANA PUN
// Balasan main process asinkron. Selama menunggunya layar masih menampilkan baris
// yang SAMA, jadi tiap pihak yang melihatnya akan menyimpulkan "belum maju".
// ============================================================================

test('[nw] yang menembak lebih dulu tidak disusul permintaan kedua dari skip', () => {
    const { player, skip } = playerDenganSkip({ type: 'dialogue', seen: true });
    const typewriter = player.muat('typewriter.js', 'VNTypewriter');

    typewriter.typeWriter('halo[nw]', player.dom.dialogueText);
    typewriter.finishTyping();
    player.majukanJam(50);              // [nw] sisa 10 ms
    skip.setLatched(true);             // langkah skip baru tiba 40 ms lagi
    player.majukanJam(10);
    player.jalankanTimer(60);
    assert.equal(player.terkirim.length, 1, 'prasyarat: [nw] yang menembak duluan');

    // Balasan payload sengaja ditahan: IPC bukan panggilan sinkron.
    player.majukanJam(30);
    if (player.adaTimer(40)) player.jalankanTimer(40);

    assert.equal(player.terkirim.length, 1);
});

test('klik pemain saat langkah skip masih tertunda tidak menghasilkan permintaan kedua', () => {
    const { player, skip, input } = playerDenganSkip({ type: 'dialogue', seen: true });
    input.setStageClickEnabled(true);
    skip.setLatched(true);

    input.handleGameContainerClick();
    assert.equal(player.terkirim.length, 1);
    if (player.adaTimer(40)) player.jalankanTimer(40);

    assert.equal(player.terkirim.length, 1);
});

test('langkah skip yang menembak lebih dulu membatalkan [nw] yang masih tertunda', () => {
    const { player, skip } = playerDenganSkip({ type: 'dialogue', seen: true });
    const typewriter = player.muat('typewriter.js', 'VNTypewriter');

    typewriter.typeWriter('halo[nw]', player.dom.dialogueText);
    typewriter.finishTyping();
    skip.setLatched(true);
    player.jalankanTimer(40);

    assert.equal(player.adaTimer(60), false);
    assert.equal(player.terkirim.length, 1);
});

test('melepas lalu menyalakan ulang skip selagi menunggu balasan tidak membuka permintaan kedua', () => {
    const { player, skip } = playerDenganSkip({ type: 'dialogue', seen: true });
    skip.setLatched(true);
    player.jalankanTimer(40);
    assert.equal(player.terkirim.length, 1);

    skip.setLatched(false);
    skip.setLatched(true);
    if (player.adaTimer(40)) player.jalankanTimer(40);

    assert.equal(player.terkirim.length, 1,
        'balasan payload belum datang, jadi baris di layar masih yang sama');
});

test('klik yang cuma menuntaskan ketikan tidak dianggap sudah memindahkan baris', () => {
    const { player, input } = playerDenganSkip({ type: 'dialogue', seen: true });
    const typewriter = player.muat('typewriter.js', 'VNTypewriter');

    typewriter.typeWriter('halo panjang sekali', player.dom.dialogueText);
    input.advanceStory();              // klik pertama: selesaikan ketikan

    assert.equal(player.lifecycle.advanceClaimed(), false);
    assert.deepEqual(player.terkirim, []);

    input.advanceStory();              // klik kedua: baru maju

    assert.deepEqual(player.terkirim, [['vn-engine:request-next-line']]);
});

test('haknya kembali tersedia setelah payload baris berikutnya diterima', () => {
    // Pasangan negatif yang paling penting: hak yang tidak pernah dilepas berarti
    // cerita yang tidak bisa dimajukan lagi sama sekali.
    const { player, input } = playerDenganSkip({ type: 'dialogue', seen: true });
    input.advanceStory();
    assert.equal(player.terkirim.length, 1);

    player.lifecycle.beginEntry();     // payload baru tiba
    input.advanceStory();

    assert.equal(player.terkirim.length, 2);
});

// ============================================================================
// 8. HAK LANJUT TRANSISI KELUAR
// Transisi keluar mengambil haknya SEBELUM animasinya mulai, supaya klik kedua
// selama animasi tidak menghasilkan permintaan kedua. Di antara pengambilan dan
// penyelesaian animasi ada ratusan milidetik, dan barisnya bisa berganti duluan
// lewat jalur lain. Hak itu berlaku untuk BARIS ITU, bukan selamanya.
// ============================================================================

/** Mulai transisi keluar dan kembalikan callback penyelesaiannya yang masih ditahan. */
function transisiKeluarBerjalan(opsiState) {
    const player = buatPlayer({
        state: Object.assign({
            currentData: { type: 'scene' },
            pendingExitTransition: { effect: 'fade_black' }
        }, opsiState)
    });
    const input = player.muat('input-controller.js', 'VNInput');
    let selesai;
    player.sandbox.VNRegistry.get = () => (cb) => { selesai = cb; };

    input.advanceStory();
    assert.equal(player.lifecycle.advanceClaimed(), true, 'prasyarat: haknya diambil di depan');
    assert.deepEqual(player.terkirim, [], 'prasyarat: belum mengirim apa pun sebelum animasinya selesai');
    return { player, input, selesai: () => selesai() };
}

test('transisi keluar yang masih sah memajukan cerita tepat sekali', () => {
    const { player, selesai } = transisiKeluarBerjalan();

    selesai();

    assert.deepEqual(player.terkirim, [['vn-engine:request-next-line']]);
});

test('klik kedua selama animasi transisi keluar tidak menambah permintaan', () => {
    const { player, input, selesai } = transisiKeluarBerjalan();

    input.advanceStory();              // pemain mengklik lagi selagi animasinya jalan
    selesai();

    assert.deepEqual(player.terkirim, [['vn-engine:request-next-line']]);
});

test('transisi keluar yang barisnya sudah berganti tidak memajukan baris baru', () => {
    const { player, selesai } = transisiKeluarBerjalan();

    player.lifecycle.beginEntry();     // rollback atau payload pengganti tiba duluan
    player.state.currentData = { type: 'dialogue', text: 'entri pengganti' };
    selesai();

    assert.deepEqual(player.terkirim, [],
        'hak baris lama tidak berlaku lagi sesudah barisnya berganti');
});

test('transisi keluar yang selesai sesudah dokumen dibongkar juga diam', () => {
    const { player, selesai } = transisiKeluarBerjalan();

    player.lifecycle.dispose();
    selesai();

    assert.deepEqual(player.terkirim, []);
});

test('handler transisi yang memanggil callback dua kali tetap satu permintaan', () => {
    // Callback ini diserahkan ke handler transisi, termasuk milik kreator, dan tak
    // ada yang menjamin ia cuma memanggilnya sekali.
    const { player, selesai } = transisiKeluarBerjalan();

    selesai();
    selesai();

    assert.deepEqual(player.terkirim, [['vn-engine:request-next-line']]);
});

test('transisi gabungan memakai callback yang sama dan ikut terjaga', () => {
    // Jalur fade berantai menerima `renderNextScene` yang sama persis. Kalau
    // penjagaannya dipasang di satu cabang saja, cabang lain tetap bocor.
    const player = buatPlayer({
        state: {
            currentData: { type: 'scene' },
            pendingExitTransition: { effect: 'fade_black', nextEffect: 'fade_white' }
        }
    });
    const input = player.muat('input-controller.js', 'VNInput');
    let selesai;
    player.sandbox.VNRegistry.get = (_jenis, nama) => (
        nama === 'combined_fade_black_to_fade_white' ? ((cb) => { selesai = cb; }) : null);

    input.advanceStory();
    assert.equal(typeof selesai, 'function', 'prasyarat: jalur gabungan yang dipakai');
    player.lifecycle.beginEntry();
    selesai();

    assert.deepEqual(player.terkirim, []);
});
