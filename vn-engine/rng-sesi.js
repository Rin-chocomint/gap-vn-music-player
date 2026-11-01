// =============================================
// Rin.js: RNG MILIK SESI CERITA, MURNI tanpa Electron
// =============================================
// Satu pertanyaan lagi: **dari mana angka undian sebuah playthrough datang, dan
// bagaimana ia bisa diulang persis?**
//
// KENAPA FILE INI ADA. Operator random dulu memanggil Math.random langsung dari
// applySetVar. Konsekuensinya tidak kelihatan sampai pemain mundur satu baris:
// snapshot rollback memulihkan variabel dengan benar, tapi undian berikutnya
// datang dari urutan global yang sudah terlanjur maju, jadi jalur yang sama
// menghasilkan cerita yang berbeda. Save punya penyakit yang sama satu tingkat
// lebih parah: berkasnya menyimpan HASIL undian, bukan POSISI urutannya, jadi
// memuat save lalu maju lagi tidak pernah bisa mengulang apa pun.
//
// Yang disimpan di sini karena itu posisi, bukan hasil. Sebuah state RNG adalah
// dua angka: dari mana urutan dimulai (`semai`) dan sudah berapa kali diambil
// (`langkah`). Keduanya uint32, jadi JSON.parse(JSON.stringify(state)) memulihkan
// keduanya utuh sampai bit terakhir. Itu syarat yang tidak bisa ditawar: seluruh
// jalur pemulihan proyek ini (snapshot rollback, potret save, backup preview)
// lewat JSON.
//
// KONTRAK: fungsi di sini murni terhadap modul (tak menyentuh state global, tak
// mengirim IPC) dan menerima state sebagai parameter. Math.random global tidak
// pernah diganti, dan tidak ada urutan tunggal yang dipakai bersama semua novel,
// preview, dan extension: yang memegang urutan adalah objek state yang dioper.

'use strict';

// Identitas ALGORITMA, bukan identitas berkas save dan bukan versi aplikasi.
// Dinaikkan hanya kalau urutan angka untuk semai yang sama berubah, karena saat
// itulah save lama tidak lagi bisa melanjutkan urutannya sendiri. Reader yang
// menemukan versi yang tak dikenalnya harus menolak, bukan menebak.
const VERSI = 1;

const BATAS32 = 4294967296;

// Golden ratio 32 bit. Dipakai sebagai jarak antar-langkah karena kelipatannya
// menyebar rata di seluruh 2^32 sebelum berulang, jadi langkah ke-n bisa dihitung
// langsung tanpa memutar ulang n-1 undian sebelumnya.
const EMAS = 0x9E3779B9;

function _uint32(n) {
    return n >>> 0;
}

function _uint32Sah(n) {
    return Number.isInteger(n) && n >= 0 && n < BATAS32;
}

/**
 * Kata urutan pada posisi ke-`langkah`.
 *
 * Math.imul yang membuat ini bekerja: ia mengalikan tepat 32 bit lalu membuang
 * sisanya, sama seperti aritmetika mod 2^32 yang dimaksud. Perkalian biasa akan
 * kehilangan presisi di atas 2^53 dan menghasilkan urutan berbeda pada langkah
 * besar, artinya save lama berhenti cocok dengan dirinya sendiri.
 */
function _kata(semai, langkah) {
    return _uint32(semai + Math.imul(langkah, EMAS));
}

/** Finalisasi splitmix32: sebar bit kata urutan supaya keluarannya tidak berpola. */
function _sebar(kata) {
    let t = kata ^ (kata >>> 16);
    t = Math.imul(t, 0x21f0aaad);
    t = t ^ (t >>> 15);
    t = Math.imul(t, 0x735a2d97);
    return _uint32(t ^ (t >>> 15));
}

/**
 * Semai dari entropi sistem. HANYA dipanggil saat sesi baru lahir; memanggilnya
 * di tempat lain persis sama dengan membuang determinisme yang dibangun modul ini.
 */
function semaiAcak() {
    try {
        return require('crypto').randomBytes(4).readUInt32LE(0);
    } catch (e) {
        // Tidak pernah terjadi di Electron, tapi jatuhnya tetap harus uint32 sah.
        return _uint32(Date.now() ^ Math.floor(Math.random() * BATAS32));
    }
}

/**
 * Semai dari sepotong teks (FNV-1a 32 bit).
 *
 * Gunanya satu: sumber yang sama harus menghasilkan semai yang sama. Save lama
 * tanpa state RNG memakai ini supaya membuka berkas yang sama berulang kali tidak
 * memilih undian baru tiap kali, yang justru akan menjadikan "muat ulang save"
 * cara termurah mengocok hasil.
 */
function semaiDariTeks(teks) {
    let h = 0x811c9dc5;
    const s = String(teks == null ? '' : teks);
    for (let i = 0; i < s.length; i++) {
        h = _uint32(h ^ s.charCodeAt(i));
        h = Math.imul(h, 0x01000193);
    }
    return _uint32(h);
}

/** State baru pada posisi awal. `semai` boleh 0; nol bukan kasus istimewa di sini. */
function buatState(semai) {
    return {
        versi: VERSI,
        semai: _uint32Sah(semai) ? semai : semaiAcak(),
        langkah: 0
    };
}

/**
 * Nilai satu state yang datang dari luar (berkas save, payload, state lama).
 *
 * Dipisahkan dari pemakaiannya karena pemeriksaannya harus bisa jalan SEBELUM
 * sesi yang sedang sehat disentuh. Yang rusak dan yang versinya asing dibedakan
 * supaya diagnosisnya bisa menyebut mana berkas cacat dan mana berkas dari
 * aplikasi yang lebih baru.
 *
 * @returns {{ ok: boolean, alasan?: 'bukan-objek'|'rusak'|'versi-asing', versi?: number }}
 */
function periksaState(rng) {
    if (!rng || typeof rng !== 'object' || Array.isArray(rng)) {
        return { ok: false, alasan: 'bukan-objek' };
    }
    if (!Number.isInteger(rng.versi) || rng.versi < 1) {
        return { ok: false, alasan: 'rusak' };
    }
    if (rng.versi !== VERSI) {
        return { ok: false, alasan: 'versi-asing', versi: rng.versi };
    }
    if (!_uint32Sah(rng.semai) || !_uint32Sah(rng.langkah)) {
        return { ok: false, alasan: 'rusak' };
    }
    return { ok: true };
}

/** Salinan lepas. Dipakai di batas mana pun yang tidak boleh berbagi objek hidup. */
function salinState(rng) {
    return { versi: rng.versi, semai: rng.semai, langkah: rng.langkah };
}

/**
 * Maju satu langkah, kembalikan uint32-nya. Ini SATU-SATUNYA titik yang menggeser
 * posisi; kalau ada undian yang terasa hilang atau dobel, yang dihitung adalah
 * berapa kali fungsi ini terpanggil, bukan berapa kali angkanya dipakai.
 *
 * `langkah` melingkar di 2^32. Sesudah empat miliar undian dalam satu playthrough
 * urutannya berulang, dan itu batas yang disengaja: pencacah yang tumbuh melewati
 * 2^32 tidak lagi muat sebagai uint32 di berkas save.
 */
function ambilUint32(state) {
    state.langkah = _uint32(state.langkah + 1);
    return _sebar(_kata(state.semai, state.langkah));
}

/**
 * Pecahan [0,1). Bentuknya sengaja sama dengan Math.random supaya pemetaan rentang
 * di pemanggil tidak berubah artinya saat sumber angkanya diganti.
 */
function ambilPecahan(state) {
    return ambilUint32(state) / BATAS32;
}

/**
 * Apakah sepasang batas masih bisa diundi ambilRentang tanpa kehilangan artinya.
 *
 * Berhingga saja ternyata bukan syarat yang cukup, dan di situ jebakannya. -1e308
 * dan 1e308 dua-duanya lolos Number.isFinite, tapi lebarnya (`b - a + 1`) meledak
 * jadi Infinity dan hasil undiannya ikut Infinity. Nilai itu hidup di variabel
 * cerita tanpa satu pun keluhan sampai save-nya di-JSON-kan, dan di sana ia jadi
 * null. Lebar yang sekadar berhingga pun belum aman: di sekitar 1e308 jarak antar
 * double sudah jauh lebih besar dari 1, jadi keluarannya bukan integer dan
 * sebagian besar angka di dalam rentang tidak akan pernah bisa keluar.
 *
 * Domain yang didukung karena itu integer aman di kedua ujung, dengan lebar yang
 * juga masih integer aman. Batas pecahan tidak dibulatkan diam-diam: fungsi ini
 * menjanjikan integer, dan menerima 1.5 berarti menjanjikan sesuatu yang lain.
 * Yang terjadi pada rentang di luar domain adalah keputusan pemanggil, bukan di
 * sini, supaya kebijakannya cuma ada di satu tempat (applySetVar di core.js).
 */
function isRangeSupported(lo, hi) {
    if (!Number.isSafeInteger(lo) || !Number.isSafeInteger(hi)) return false;
    return Number.isSafeInteger(Math.max(lo, hi) - Math.min(lo, hi) + 1);
}

/**
 * Integer uniform dalam [min(lo,hi), max(lo,hi)], inklusif di kedua ujung.
 * Batas terbalik ditukar, bukan ditolak: naskah yang menulis [10, 1] jelas
 * memaksudkan sepuluh sampai satu.
 *
 * Pemanggil yang memastikan batasnya lolos isRangeSupported() lebih dulu. Di luar
 * domain itu fungsi ini tetap mengembalikan sesuatu, tapi yang dikembalikannya
 * tidak dijamin integer maupun berhingga, dan langkah RNG-nya sudah terlanjur
 * termakan. Kebijakan untuk rentang yang tidak sah ada di applySetVar (core.js).
 */
function ambilRentang(state, lo, hi) {
    const a = Math.min(lo, hi);
    const b = Math.max(lo, hi);
    return Math.floor(ambilPecahan(state) * (b - a + 1)) + a;
}

module.exports = {
    VERSI,
    buatState,
    periksaState,
    salinState,
    semaiAcak,
    semaiDariTeks,
    ambilUint32,
    ambilPecahan,
    ambilRentang,
    isRangeSupported
};
