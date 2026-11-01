// Jeda beralasan (roadmap VN-03 B, audit F06).
//
// Satu kalimat yang dijaga: selagi pemain sedang membaca sesuatu yang lain, waktu
// cerita berhenti dan tidak ada satu pun baris yang lewat di belakangnya. Rusaknya
// tidak berbunyi, jadi hampir semua test di sini berpasangan: satu membuktikan
// waktunya berhenti, satu lagi membuktikan waktunya jalan lagi. Yang kedua justru
// yang lebih penting, karena jeda yang tak pernah lepas berarti cerita membeku
// permanen tanpa error apa pun.
const test = require('node:test');
const assert = require('node:assert/strict');
const { buatPlayer } = require('./helpers/player-sandbox');
const { buatPlayerInit } = require('./helpers/player-init');

/**
 * Alasan jeda sebagai array milik realm test.
 *
 * Modul player hidup di dalam vm, jadi array yang keluar dari sana punya prototype
 * realm lain dan assert.deepEqual menolaknya walau isinya sama persis.
 */
function alasanJeda(player) {
    return Array.from(player.lifecycle.pauseReasons());
}

/** Bar hitung mundur yang dibuat displayChoices, untuk membaca sisa waktunya. */
function barQTE(player) {
    return player.elemenDibuat.find((el) => el.className === 'choice-timer-bar');
}

// ============================================================================
// 1. ALASAN YANG BERTUMPUK
// ============================================================================

test('menutup satu alasan tidak melepas jeda selagi alasan lain masih menahan', () => {
    const player = buatPlayer();
    const hidup = player.lifecycle;

    hidup.pause('panel');
    hidup.pause('tersembunyi');
    assert.equal(hidup.isPaused(), true);

    hidup.resume('tersembunyi');

    assert.equal(hidup.isPaused(), true, 'panelnya masih menutupi layar');
    assert.deepEqual(alasanJeda(player), ['panel']);
});

test('cerita jalan lagi setelah alasan terakhir dilepas', () => {
    const player = buatPlayer();
    const hidup = player.lifecycle;

    hidup.pause('panel');
    hidup.pause('tersembunyi');
    hidup.resume('panel');
    hidup.resume('tersembunyi');

    assert.equal(hidup.isPaused(), false);
    assert.deepEqual(alasanJeda(player), []);
});

test('alasan yang sama dinyalakan dua kali tetap lepas dengan sekali resume', () => {
    // Set, bukan penghitung. Panel yang "dibuka" dua kali karena sinkronisasi
    // dipanggil dua kali tidak boleh butuh dua kali penutupan untuk lepas.
    const player = buatPlayer();
    const hidup = player.lifecycle;

    hidup.pause('panel');
    hidup.pause('panel');
    hidup.resume('panel');

    assert.equal(hidup.isPaused(), false);
});

test('panel yang terbuka tetap menjeda walau baris cerita berganti', () => {
    // Memuat save dilakukan DARI panel Muat, jadi baris memang bisa berganti
    // selagi panelnya terbuka. Jeda milik keadaan layar, bukan milik baris.
    const player = buatPlayer();

    player.state.panelTerbuka = true;
    player.lifecycle.beginEntry();

    assert.equal(player.lifecycle.isPaused(), true);
});

// ============================================================================
// 2. HITUNG MUNDUR QTE
// ============================================================================

test('QTE sisa dua detik tetap dua detik setelah panel terbuka sepuluh detik', () => {
    const player = buatPlayer();
    const display = player.muat('display-controller.js', 'VNDisplay');

    display.displayChoices(
        [{ text: 'habis waktu', timeout: true }],
        { timeLimit: 3000, choiceToken: 'aktif' }
    );
    player.jalankanFrame(1100);           // satu detik terpakai, sisa dua detik
    const sisaSebelum = barQTE(player).style.width;

    player.state.panelTerbuka = true;
    player.majukanJam(10000);             // pemain membaca panel sepuluh detik
    player.state.panelTerbuka = false;
    player.jalankanFrame(11100);

    assert.equal(barQTE(player).style.width, sisaSebelum,
        'sepuluh detik membaca panel tidak boleh mengurangi sisa waktu sedikit pun');
    assert.deepEqual(player.terkirim, []);
});

test('QTE tidak kedaluwarsa selagi panel terbuka walau waktunya sudah lewat', () => {
    const player = buatPlayer();
    const display = player.muat('display-controller.js', 'VNDisplay');
    player.state.panelTerbuka = true;

    display.displayChoices(
        [{ text: 'habis waktu', timeout: true }],
        { timeLimit: 1000, choiceToken: 'aktif' }
    );
    player.jalankanFrame(1200);
    if (player.adaTimer(420)) player.jalankanTimer(420);

    assert.deepEqual(player.terkirim, [],
        'tidak boleh ada pilihan yang terkirim selagi pemain sedang membaca panel');
});

test('QTE berjalan lagi dan tetap bisa kedaluwarsa setelah panel ditutup', () => {
    // Pasangan negatifnya. Jeda yang tak pernah lepas berarti QTE yang tak pernah
    // habis, dan pemain menunggu bar yang membeku tanpa tahu apa yang ditunggu.
    const player = buatPlayer();
    const display = player.muat('display-controller.js', 'VNDisplay');

    display.displayChoices(
        [{ text: 'habis waktu', timeout: true }],
        { timeLimit: 1000, choiceToken: 'aktif' }
    );
    player.state.panelTerbuka = true;
    player.majukanJam(5000);
    player.jalankanFrame(5100);
    assert.deepEqual(player.terkirim, [], 'prasyarat: masih dijeda');

    player.state.panelTerbuka = false;
    player.jalankanFrame(6200);           // 1100 ms berjalan di luar jeda
    player.jalankanTimer(420);

    assert.equal(player.terkirim.length, 1, 'waktunya benar-benar habis sesudah jeda lepas');
});

// ============================================================================
// 3. KELANJUTAN OTOMATIS
// ============================================================================

test('auto mode tidak memajukan cerita selagi panel terbuka', () => {
    const player = buatPlayer();
    const typewriter = player.muat('typewriter.js', 'VNTypewriter');
    player.state.isAutoMode = true;
    player.state.panelTerbuka = true;

    typewriter.typeWriter('x', player.dom.dialogueText);
    typewriter.finishTyping();
    if (player.adaTimer(2000)) player.jalankanTimer(2000);

    assert.deepEqual(player.terkirim, []);
});

test('jeda auto dilanjutkan dari sisanya, bukan diulang dari awal', () => {
    // Diulang dari awal berarti pemain yang mengintip panel sebentar dihukum
    // menunggu dua detik penuh lagi; dihabiskan diam-diam berarti barisnya lewat.
    const player = buatPlayer();
    let jalan = 0;

    player.lifecycle.afterAwake(() => { jalan++; }, 2000, 'auto');
    player.majukanJam(500);
    player.state.panelTerbuka = true;
    player.majukanJam(10000);
    player.state.panelTerbuka = false;

    assert.ok(player.adaTimer(1500), 'sisa 1500 ms, bukan 2000 dan bukan nol');
    player.jalankanTimer(1500);
    assert.equal(jalan, 1);
});

test('kelanjutan yang lahir selagi dijeda baru mulai menghitung setelah jedanya lepas', () => {
    const player = buatPlayer();
    player.state.panelTerbuka = true;

    player.lifecycle.afterAwake(() => {}, 2000, 'auto');
    assert.equal(player.adaTimer(2000), false, 'belum boleh berdetak sama sekali');

    player.state.panelTerbuka = false;

    assert.ok(player.adaTimer(2000), 'baru mulai dari nol setelah panel ditutup');
});

test('[nw] ikut berhenti selagi panel terbuka', () => {
    const player = buatPlayer();
    const typewriter = player.muat('typewriter.js', 'VNTypewriter');
    player.state.panelTerbuka = true;

    typewriter.typeWriter('halo[nw]', player.dom.dialogueText);
    typewriter.finishTyping();

    assert.equal(player.adaTimer(60), false);
    assert.deepEqual(player.terkirim, []);
});

test('[nw] tetap melanjutkan cerita saat tidak ada yang menjeda', () => {
    const player = buatPlayer();
    const typewriter = player.muat('typewriter.js', 'VNTypewriter');

    typewriter.typeWriter('halo[nw]', player.dom.dialogueText);
    typewriter.finishTyping();
    player.jalankanTimer(60);

    assert.deepEqual(player.terkirim, [['vn-engine:request-next-line']]);
});

test('pemain yang memajukan sendiri membatalkan kelanjutan [nw] yang menggantung', () => {
    // Dulu `[nw]` memakai setTimeout telanjang yang tak dipegang siapa pun, jadi
    // klik cepat di jendela 60 ms itu menghasilkan DUA permintaan untuk satu baris
    // dan baris sesudahnya lewat tanpa pernah tampil.
    const player = buatPlayer();
    const typewriter = player.muat('typewriter.js', 'VNTypewriter');
    const input = player.muat('input-controller.js', 'VNInput');

    typewriter.typeWriter('halo[nw]', player.dom.dialogueText);
    typewriter.finishTyping();
    assert.ok(player.adaTimer(60), 'prasyarat: kelanjutan [nw] memang menggantung');

    input.advanceStory();

    assert.equal(player.adaTimer(60), false, 'kelanjutan lama harus batal');
    assert.deepEqual(player.terkirim, [['vn-engine:request-next-line']],
        'satu klik satu permintaan, bukan dua');
});

// ============================================================================
// 4. KEBIJAKAN VISIBILITAS, LEWAT KABEL init.js
// ============================================================================

test('dokumen yang tersembunyi menjeda cerita, dan terlihat lagi melepasnya', () => {
    const player = buatPlayerInit();

    player.sandbox.document.hidden = true;
    player.picuDokumen('visibilitychange');
    assert.deepEqual(alasanJeda(player), ['tersembunyi']);

    player.sandbox.document.hidden = false;
    player.picuDokumen('visibilitychange');
    assert.equal(player.lifecycle.isPaused(), false);
});

test('kehilangan fokus saja tidak menjeda cerita', () => {
    // Keputusan sadar, bukan kelalaian. Preview di editor berjalan dalam webview
    // yang hampir selalu tidak fokus selagi kreator mengetik di panel sebelahnya;
    // menjeda pada blur berarti preview yang membeku permanen tanpa satu pun pesan.
    const player = buatPlayerInit();

    player.picuJendela('blur');

    assert.deepEqual(alasanJeda(player), [],
        'yang jadi masukan cuma document.hidden, bukan fokus');
});

test('keadaan jeda dibaca ulang dari document.hidden, bukan dihitung dari urutan', () => {
    // Kejadian visibilitas bisa datang berulang untuk keadaan yang sama. Penghitung
    // yang salah sekali akan meninggalkan cerita terkunci selamanya.
    const player = buatPlayerInit();

    player.sandbox.document.hidden = true;
    player.picuDokumen('visibilitychange');
    player.picuDokumen('visibilitychange');
    player.sandbox.document.hidden = false;
    player.picuDokumen('visibilitychange');

    assert.equal(player.lifecycle.isPaused(), false);
});

// ============================================================================
// 5. FASE REVEAL QTE
// Hitung mundurnya berhenti saat panel dibuka, tapi sesudah waktunya habis masih
// ada 420 ms "reveal" sebelum pilihannya dikirim. Panel yang dibuka TEPAT di
// jendela itu dulu tetap kebobolan: pilihan yang menentukan cabang cerita diambil
// di balik layar yang sedang dibaca pemain.
// ============================================================================

/** Player dengan modul panel ASLI, bukan `VNPanels` tiruan milik sandbox. */
function playerDenganPanelAsli() {
    const player = buatPlayer();
    const panel = player.muat('ui-panels.js', 'VNPanels');
    const display = player.muat('display-controller.js', 'VNDisplay');
    return { player, panel, display };
}

/** Jalankan QTE sampai kedaluwarsa, sisakan jeda reveal 420 ms yang menggantung. */
function sampaiFaseReveal(player, display) {
    display.displayChoices(
        [{ text: 'habis waktu', timeout: true }],
        { timeLimit: 1000, choiceToken: 'aktif' }
    );
    player.jalankanFrame(1200);
    assert.ok(player.adaTimer(420), 'prasyarat: jeda reveal memang menggantung');
}

test('komit QTE tidak terkirim di balik backlog yang dibuka saat fase reveal', async () => {
    const { player, panel, display } = playerDenganPanelAsli();
    sampaiFaseReveal(player, display);

    await panel.openBacklog();
    assert.equal(player.lifecycle.isPaused(), true, 'prasyarat: backlog benar-benar menjeda');
    player.majukanJam(10000);
    if (player.adaTimer(420)) player.jalankanTimer(420);

    assert.deepEqual(player.terkirim, [],
        'pilihan yang menentukan cabang cerita tidak boleh diambil tanpa pemain melihatnya');
});

test('komit QTE dilanjutkan tepat sekali setelah backlog ditutup', async () => {
    // Pasangan negatifnya, dan yang paling penting: menahan komit tidak boleh jadi
    // menghilangkannya. Pilihan yang tak pernah terkirim berarti cerita macet di
    // layar pilihan yang tombolnya sudah dimatikan semua.
    const { player, panel, display } = playerDenganPanelAsli();
    sampaiFaseReveal(player, display);

    await panel.openBacklog();
    panel.closeBacklog();
    assert.ok(player.adaTimer(420));
    player.jalankanTimer(420);

    assert.equal(player.terkirim.length, 1);
    assert.equal(player.terkirim[0][0], 'vn-engine:choice-made');
});

test('sisa fase reveal dilanjutkan dari sisanya, bukan diulang penuh', async () => {
    const { player, panel, display } = playerDenganPanelAsli();
    sampaiFaseReveal(player, display);

    player.majukanJam(200);            // 200 ms dari 420 ms sudah terpakai
    await panel.openBacklog();
    player.majukanJam(10000);
    panel.closeBacklog();

    assert.ok(player.adaTimer(220), 'sisa 220 ms, bukan 420 dan bukan nol');
    player.jalankanTimer(220);
    assert.equal(player.terkirim.length, 1);
});

test('baris yang berganti selagi dijeda membatalkan komit reveal yang tertahan', async () => {
    // Muat save dilakukan dari panel, jadi baris memang bisa berganti tepat saat
    // komitnya sedang ditahan. Pilihan untuk baris yang sudah tidak ada di layar
    // tidak boleh menyusul saat panelnya ditutup.
    const { player, panel, display } = playerDenganPanelAsli();
    sampaiFaseReveal(player, display);

    await panel.openBacklog();
    player.lifecycle.beginEntry();
    panel.closeBacklog();

    assert.equal(player.adaTimer(420), false);
    assert.deepEqual(player.terkirim, []);
});

test('tanpa satu pun jeda, komit QTE tetap terkirim seperti biasa', () => {
    const { player, display } = playerDenganPanelAsli();
    sampaiFaseReveal(player, display);

    player.jalankanTimer(420);

    assert.equal(player.terkirim.length, 1);
    assert.equal(player.terkirim[0][0], 'vn-engine:choice-made');
});

// ============================================================================
// 6. KEADAAN AWAL VISIBILITAS
// Kejadian visibilitas cuma datang saat keadaannya BERUBAH. Dokumen yang sudah
// tersembunyi sejak awal tak akan pernah dikoreksi siapa pun.
// ============================================================================

test('dokumen yang sudah tersembunyi saat init langsung menahan waktu otomatis', () => {
    const player = buatPlayerInit({ tersembunyi: true });

    assert.deepEqual(alasanJeda(player), ['tersembunyi']);
    player.lifecycle.afterAwake(() => {}, 2000, 'auto');
    assert.equal(player.adaTimer(2000), false, 'belum boleh berdetak di layar yang tak dilihat siapa pun');
});

test('dokumen yang terlihat saat init tidak dijeda sama sekali', () => {
    const player = buatPlayerInit({ tersembunyi: false });

    assert.deepEqual(alasanJeda(player), []);
    player.lifecycle.afterAwake(() => {}, 2000, 'auto');
    assert.ok(player.adaTimer(2000));
});

test('dokumen yang terlihat lagi tidak melepas alasan panel yang masih menahan', () => {
    const player = buatPlayerInit({ tersembunyi: true });

    player.lifecycle.pause('panel');
    player.sandbox.document.hidden = false;
    player.picuDokumen('visibilitychange');

    assert.deepEqual(alasanJeda(player), ['panel'],
        'jendela yang dibuka kembali tidak menutup panel yang sedang dibaca');
    assert.equal(player.lifecycle.isPaused(), true);
});
