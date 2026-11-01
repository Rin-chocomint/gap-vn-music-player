// Idempotensi perintah audio (roadmap VN-03 D, audit F08).
//
// Duduk perkaranya satu kalimat: `core.js` MENGULANG seluruh daftar channel di
// setiap entri lewat `lastChannelState`, justru supaya save/load dan rollback ikut
// benar. Renderer karena itu menerima perintah yang persis sama di tiap baris
// dialog, dan harus bisa membedakan "perintah baru" dari "payload yang sama datang
// lagi". Dulu tidak bisa, jadi playlist tak pernah sampai ke track kedua.
//
// Tiap kasus di sini berpasangan: satu membuktikan yang sama tidak mengulang, satu
// lagi membuktikan yang berubah tetap diterapkan. Pasangan kedua yang menahan
// gerbang ini dari jadi terlalu ketat, dan arah rusak itu diam total: perintah
// audio baru yang tidak pernah terdengar.
const test = require('node:test');
const assert = require('node:assert/strict');
const { buatPlayer } = require('./helpers/player-sandbox');

function playerAudio() {
    const player = buatPlayer();
    const audio = player.muat('audio-manager.js', 'VNAudio');
    return { player, audio };
}

/** Elemen <audio> yang dibuat engine untuk satu channel bernama. */
function elemenChannel(player, nama) {
    return player.elemenDibuat.find((el) => el.dataset.vnChannel === nama);
}

/** Nama berkas yang sedang dipegang elemen, tanpa path absolutnya. */
function berkas(el) {
    return String(el.src || '').split('/').pop();
}

/**
 * Jalankan semua tick fade sampai tidak ada lagi yang menunggu.
 *
 * Satu perintah bisa merantai dua fade: turun sampai nol dulu, baru naik ke track
 * berikutnya. Karena itu ini looping, bukan sekali jalan.
 */
function tuntaskanFade(player) {
    let batas = 200;
    while (player.adaTimer(40) && batas-- > 0) player.jalankanTimer(40);
    assert.ok(batas > 0, 'fade harus selesai dalam batas uji');
}

/**
 * Payload carry satu entri.
 *
 * Sengaja membangun array dan objek BARU tiap dipanggil, persis seperti
 * story-carry.js. Kalau perbandingannya memakai referensi, semua test di bawah
 * lulus palsu.
 */
function carry(audio, opts) {
    audio.applyAudioChannels([Object.assign({ channel: 'music2' }, opts)]);
}

// ============================================================================
// 1. PAYLOAD YANG SAMA BUKAN PERINTAH BARU
// ============================================================================

test('payload playlist yang sama tidak memulai ulang track pertama', () => {
    const { player, audio } = playerAudio();

    carry(audio, { queue: ['satu.ogg', 'dua.ogg'] });
    const el = elemenChannel(player, 'music2');
    assert.equal(berkas(el), 'satu.ogg');

    el.onended();
    assert.equal(berkas(el), 'dua.ogg', 'prasyarat: playlist memang sudah pindah track');

    carry(audio, { queue: ['satu.ogg', 'dua.ogg'] });

    assert.equal(berkas(el), 'dua.ogg');
});

test('payload yang sama berkali-kali tetap tidak mengulang', () => {
    // Satu baris dialog satu payload. Naskah pendek pun memanggilnya belasan kali.
    const { player, audio } = playerAudio();

    carry(audio, { queue: ['satu.ogg', 'dua.ogg'] });
    const el = elemenChannel(player, 'music2');
    el.onended();
    for (let i = 0; i < 10; i++) carry(audio, { queue: ['satu.ogg', 'dua.ogg'] });

    assert.equal(berkas(el), 'dua.ogg');
});

test('track tunggal yang sudah habis tidak dimulai lagi oleh payload carry', () => {
    // Kelas yang sama, bentuk berbeda: track tanpa loop yang sudah selesai memang
    // sedang diam, dan payload carry berikutnya tidak boleh membangunkannya.
    const { player, audio } = playerAudio();

    carry(audio, { src: 'sekali.ogg', loop: false });
    const el = elemenChannel(player, 'music2');
    el.pause();                       // tracknya habis sendiri
    carry(audio, { src: 'sekali.ogg', loop: false });

    assert.equal(el.paused, true);
});

test('payload yang sama tidak memotong fade yang sedang berjalan', () => {
    // Menyetel ulang volume tanpa syarat akan membatalkan fade yang sedang jalan,
    // dan yang terdengar bukan fade melainkan lompatan volume.
    const { player, audio } = playerAudio();

    carry(audio, { queue: ['satu.ogg'], volume: 0.5, fade: 2 });
    assert.ok(player.adaTimer(40), 'prasyarat: fade memang sedang berjalan');

    carry(audio, { queue: ['satu.ogg'], volume: 0.5, fade: 2 });

    assert.ok(player.adaTimer(40));
});

// ============================================================================
// 2. PERINTAH YANG BERUBAH TETAP DITERAPKAN
// ============================================================================

test('mengganti daftar track memulai daftar barunya dari awal', () => {
    const { player, audio } = playerAudio();

    carry(audio, { queue: ['satu.ogg', 'dua.ogg'] });
    const el = elemenChannel(player, 'music2');
    el.onended();

    carry(audio, { queue: ['tiga.ogg', 'empat.ogg'] });

    assert.equal(berkas(el), 'tiga.ogg');
});

test('mengganti daftar dengan isi yang sama panjang tapi beda tetap terbaca berubah', () => {
    // Perbandingannya isi, bukan panjang atau referensi.
    const { player, audio } = playerAudio();

    carry(audio, { queue: ['satu.ogg', 'dua.ogg'] });
    const el = elemenChannel(player, 'music2');
    el.onended();

    carry(audio, { queue: ['satu.ogg', 'lain.ogg'] });

    assert.equal(berkas(el), 'satu.ogg');
});

test('mengganti aturan pengulangan adalah perintah baru', () => {
    const { player, audio } = playerAudio();

    carry(audio, { queue: ['satu.ogg', 'dua.ogg'] });
    const el = elemenChannel(player, 'music2');
    el.onended();

    carry(audio, { queue: ['satu.ogg', 'dua.ogg'], loop: false });

    assert.equal(berkas(el), 'satu.ogg');
});

test('mengganti track tunggal tetap bekerja', () => {
    const { player, audio } = playerAudio();

    carry(audio, { src: 'satu.ogg' });
    const el = elemenChannel(player, 'music2');
    carry(audio, { src: 'dua.ogg' });

    assert.equal(berkas(el), 'dua.ogg');
});

test('mengubah volume diterapkan tanpa memulai ulang tracknya', () => {
    const { player, audio } = playerAudio();

    carry(audio, { queue: ['satu.ogg', 'dua.ogg'], volume: 0.5 });
    const el = elemenChannel(player, 'music2');
    el.onended();

    carry(audio, { queue: ['satu.ogg', 'dua.ogg'], volume: 0.2 });

    assert.equal(el.volume, 0.2, 'volumenya ikut turun');
    assert.equal(berkas(el), 'dua.ogg', 'tapi tracknya tidak diulang');
});

test('channel yang dihentikan lalu diperintah lagi memulai dari awal', () => {
    // Berhenti melepas identitas perintahnya, jadi daftar yang sama sesudah itu
    // memang perintah BARU. Ini juga satu-satunya cara kreator memutar ulang daftar
    // yang sudah habis.
    const { player, audio } = playerAudio();

    carry(audio, { queue: ['satu.ogg', 'dua.ogg'] });
    const el = elemenChannel(player, 'music2');
    el.onended();
    audio.applyAudioChannels([]);          // channel tak lagi disebut payload
    assert.equal(berkas(el), '', 'prasyarat: channelnya benar-benar berhenti');

    carry(audio, { queue: ['satu.ogg', 'dua.ogg'] });

    assert.equal(berkas(el), 'satu.ogg');
});

// ============================================================================
// 3. AKHIR DAFTAR DAN TRACK YANG GAGAL
// ============================================================================

test('daftar yang berulang kembali ke track pertama sesudah yang terakhir', () => {
    const { player, audio } = playerAudio();

    carry(audio, { queue: ['satu.ogg', 'dua.ogg'] });
    const el = elemenChannel(player, 'music2');
    el.onended();
    el.onended();

    assert.equal(berkas(el), 'satu.ogg');
});

test('daftar tanpa pengulangan berhenti di akhir dan tidak dibangunkan payload carry', () => {
    const { player, audio } = playerAudio();

    carry(audio, { queue: ['satu.ogg', 'dua.ogg'], loop: false });
    const el = elemenChannel(player, 'music2');
    el.onended();
    el.onended();                          // daftar habis
    assert.equal(el.onended, null, 'tidak ada lagi yang ditunggu');

    const terakhir = berkas(el);
    carry(audio, { queue: ['satu.ogg', 'dua.ogg'], loop: false });

    assert.equal(berkas(el), terakhir);
});

test('track yang gagal dimuat dilewati, daftarnya lanjut ke berikutnya', () => {
    // Track gagal TIDAK pernah memicu 'ended', jadi tanpa penjaga ini satu berkas
    // yang salah nama membuat playlist berhenti diam-diam di tengah.
    const { player, audio } = playerAudio();

    carry(audio, { queue: ['rusak.ogg', 'baik.ogg'] });
    const el = elemenChannel(player, 'music2');
    el.onerror();

    assert.equal(berkas(el), 'baik.ogg');
});

test('daftar yang seluruh tracknya gagal berhenti, bukan berputar tanpa akhir', () => {
    const { player, audio } = playerAudio();

    carry(audio, { queue: ['a.ogg', 'b.ogg'] });
    const el = elemenChannel(player, 'music2');
    el.onerror();
    el.onerror();

    assert.equal(el.onerror, null);
    assert.equal(el.onended, null);
});

test('satu track yang berhasil menyetel ulang hitungan gagal beruntun', () => {
    // Kalau tidak, daftar panjang dengan beberapa berkas rusak yang tersebar akan
    // dianggap rusak seluruhnya dan berhenti di tengah.
    const { player, audio } = playerAudio();

    carry(audio, { queue: ['a.ogg', 'b.ogg', 'c.ogg'] });
    const el = elemenChannel(player, 'music2');
    el.onerror();                          // a gagal, pindah ke b
    el.onended();                          // b habis normal, pindah ke c
    el.onerror();                          // c gagal, hitungannya mulai dari nol lagi

    assert.equal(berkas(el), 'a.ogg', 'daftarnya berputar, bukan dihentikan');
    assert.notEqual(el.onerror, null);
});

// ============================================================================
// 4. STOP BERFADE DAN PERINTAH YANG MENYUSULNYA
// Selama fade turun berjalan, channel masih berbunyi tapi sudah tidak memegang
// perintah siapa pun. Bagian ini menahan dua arah rusaknya sekaligus: perintah
// putar yang ditelan gerbang idempotensi lalu dimatikan callback stop lama, dan
// stop yang tidak pernah benar-benar berhenti.
// ============================================================================

test('putar ulang di tengah fade stop tidak ditelan sebagai payload yang sama', () => {
    // Naskah menghentikan channel lalu memintanya lagi beberapa baris kemudian,
    // masih di dalam durasi fade. Dulu permintaan kedua dibaca "sama saja" lalu
    // callback stop yang lama mencabut src-nya, dan musiknya diam tanpa satu pun
    // pesan sampai ada payload lain yang membangunkannya.
    const { player, audio } = playerAudio();

    carry(audio, { queue: ['satu.ogg', 'dua.ogg'], fade: 1 });
    const el = elemenChannel(player, 'music2');
    tuntaskanFade(player);

    audio.applyAudioChannels([]);
    assert.ok(player.adaTimer(40), 'prasyarat: fade stop memang sedang berjalan');
    player.jalankanTimer(40);
    carry(audio, { queue: ['satu.ogg', 'dua.ogg'], fade: 1 });
    tuntaskanFade(player);

    assert.equal(el.paused, false, 'perintah terbarunya yang harus berbunyi');
    assert.equal(berkas(el), 'satu.ogg');
});

test('daftar berbeda di tengah fade stop tetap diterapkan', () => {
    // Pasangan test di atas: kalau pembatalannya cuma bekerja karena src-nya
    // kebetulan sama, yang ini yang menangkapnya.
    const { player, audio } = playerAudio();

    carry(audio, { queue: ['satu.ogg', 'dua.ogg'], fade: 1 });
    const el = elemenChannel(player, 'music2');
    tuntaskanFade(player);

    audio.applyAudioChannels([]);
    player.jalankanTimer(40);
    carry(audio, { queue: ['tiga.ogg', 'empat.ogg'], fade: 1 });
    tuntaskanFade(player);

    assert.equal(el.paused, false);
    assert.equal(berkas(el), 'tiga.ogg');
});

test('volume berbeda di tengah fade stop tetap berbunyi dengan volume barunya', () => {
    const { player, audio } = playerAudio();

    carry(audio, { queue: ['satu.ogg'], volume: 0.5, fade: 1 });
    const el = elemenChannel(player, 'music2');
    tuntaskanFade(player);

    audio.applyAudioChannels([]);
    player.jalankanTimer(40);
    carry(audio, { queue: ['satu.ogg'], volume: 0.2, fade: 1 });
    tuntaskanFade(player);

    assert.equal(el.paused, false);
    assert.equal(el.volume, 0.2);
});

test('stop tanpa pengganti tetap selesai dan diam', () => {
    // Arah rusak yang berlawanan: melepas identitas perintah lebih awal tidak boleh
    // membuat channel lolos dari penghentiannya sendiri.
    const { player, audio } = playerAudio();

    carry(audio, { queue: ['satu.ogg', 'dua.ogg'], fade: 1 });
    const el = elemenChannel(player, 'music2');
    tuntaskanFade(player);

    audio.applyAudioChannels([]);
    tuntaskanFade(player);

    assert.equal(el.paused, true);
    assert.equal(berkas(el), '');
});

test('track yang habis di tengah fade stop tidak memajukan daftar', () => {
    // Kalau 'ended' masih dilayani saat channel sedang dimatikan, track berikutnya
    // mulai TANPA fade, fade stop-nya ikut dibatalkan, dan channel yang seharusnya
    // berhenti malah lanjut ke lagu berikutnya.
    const { player, audio } = playerAudio();

    carry(audio, { queue: ['satu.ogg', 'dua.ogg'], fade: 1 });
    const el = elemenChannel(player, 'music2');
    tuntaskanFade(player);

    audio.applyAudioChannels([]);
    assert.equal(el.onended, null, 'tidak ada lagi yang menunggu track ini habis');
    tuntaskanFade(player);

    assert.equal(el.paused, true);
    assert.equal(berkas(el), '');
});

// ============================================================================
// 5. ANTREAN KOSONG TETAP PUNYA IDENTITAS
// Pemutar memilih jalur playlist hanya kalau antreannya berisi; kalau kosong ia
// jatuh ke `src`. Identitas perintahnya harus mengikuti keputusan yang sama,
// kalau tidak dua perintah dengan src berbeda terbaca kembar.
// ============================================================================

test('antrean kosong memakai src sebagai identitasnya', () => {
    const { player, audio } = playerAudio();

    carry(audio, { queue: [], src: 'satu.ogg' });
    const el = elemenChannel(player, 'music2');
    assert.equal(berkas(el), 'satu.ogg', 'prasyarat: fallback ke src memang dijalankan');

    carry(audio, { queue: [], src: 'dua.ogg' });

    assert.equal(berkas(el), 'dua.ogg');
});

test('antrean yang kosong sesudah penyaringan mengikuti aturan yang sama', () => {
    // Entri kosong dan null disaring dulu. Sesudahnya daftarnya kosong, jadi
    // perintahnya jatuh ke src persis seperti antrean kosong biasa.
    const { player, audio } = playerAudio();

    carry(audio, { queue: [null, ''], src: 'satu.ogg' });
    const el = elemenChannel(player, 'music2');
    carry(audio, { queue: ['', null], src: 'dua.ogg' });

    assert.equal(berkas(el), 'dua.ogg');
});

test('src yang sama dengan antrean kosong tetap idempotent', () => {
    const { player, audio } = playerAudio();

    carry(audio, { queue: [], src: 'satu.ogg', loop: false });
    const el = elemenChannel(player, 'music2');
    el.pause();                            // tracknya habis sendiri
    carry(audio, { queue: [], src: 'satu.ogg', loop: false });

    assert.equal(el.paused, true);
});

test('antrean berisi tetap mengalahkan src yang ikut terkirim', () => {
    const { player, audio } = playerAudio();

    carry(audio, { queue: ['satu.ogg', 'dua.ogg'], src: 'lain.ogg' });
    const el = elemenChannel(player, 'music2');
    assert.equal(berkas(el), 'satu.ogg');

    el.onended();
    carry(audio, { queue: ['satu.ogg', 'dua.ogg'], src: 'lain.ogg' });

    assert.equal(berkas(el), 'dua.ogg', 'carry-nya tidak mengulang dari awal');
});
