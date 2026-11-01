// VN-04 (A): urutan undian milik sesi cerita, bukan urutan global.
//
// Cacat aslinya (F05) cuma kelihatan kalau pemain mundur satu baris: snapshot
// rollback memulihkan variabel dengan benar, tapi undian berikutnya diambil dari
// Math.random yang sudah terlanjur maju, jadi jalur yang sama persis menghasilkan
// cerita yang berbeda. Save punya bentuk yang sama dan lebih parah: berkasnya
// menyimpan HASIL undian, bukan posisi urutannya.
//
// Yang diuji di sini interpreter dan handler save/load ASLI, bukan fungsi PRNG-nya
// sendirian. PRNG yang benar di dalam engine yang tidak memulihkan posisinya sama
// tidak berharganya dengan yang dulu. Karena itu hampir semua test di berkas ini
// menggerakkan processAndSendVNUpdate() dan bukan memanggil rng-sesi langsung.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {
    muatCoreTerisolasi, muatSaveSystem, muatPreviewManager, webContentsTiruan
} = require('./helpers/engine-sandbox');
const { engineDir } = require('./helpers/paths');

const storyCarry = require(path.join(engineDir, 'story-carry.js'));
const rngSesi = require(path.join(engineDir, 'rng-sesi.js'));

// Vektor acuan untuk semai 12345, rentang [1,10], diambil dari algoritma versi 1.
// Kalau daftar ini berubah, yang berubah adalah ALGORITMA, bukan test-nya: setiap
// save yang sudah ada di disk pemain berhenti bisa melanjutkan urutannya sendiri,
// dan rngSesi.VERSI wajib ikut naik beserta jalur penolakannya.
const ACUAN_12345 = [8, 2, 7, 2, 8, 6, 5, 9];

/** Naskah: dialog, undian, dialog, undian, ... variabelnya u1..uN. */
function naskahUndian(jumlah, rentang) {
    const baris = [{ type: 'dialogue', text: 'Mulai' }];
    for (let i = 1; i <= jumlah; i++) {
        baris.push({ type: 'set_var', name: 'u' + i, op: 'random', value: rentang || [1, 10] });
        baris.push({ type: 'dialogue', text: 'Undian ' + i + ': {u' + i + '}' });
    }
    return baris;
}

function sesiCerita(core, naskah, opsi = {}) {
    const state = Object.assign({}, storyCarry.stateAwal(), { variables: opsi.variables || {} });
    if (opsi.semai !== undefined) state.rng = rngSesi.buatState(opsi.semai);
    core.setState({
        currentStoryTitle: opsi.storyTitle || 'Novel Uji',
        currentChapter: opsi.chapter || 'Chapter 1',
        currentVNIndex: 0,
        vnDialogueHistory: [],
        currentVNState: state,
        currentVNScript: naskah
    });
}

/**
 * Maju `jumlah` baris TAMPIL lewat engine loop asli.
 *
 * Pola process-lalu-increment ini yang dipakai runtime: processAndSendVNUpdate()
 * berhenti di baris tampil pertama tanpa melewatinya, dan pemanggil yang memajukan
 * indeks. Menukar urutannya membuat entri pertama terlewat, bukan error.
 */
function mainkan(core, jumlah) {
    for (let i = 0; i < jumlah; i++) {
        core.processAndSendVNUpdate();
        core.incrementIndex();
    }
}

function undian(core, jumlah) {
    const vars = core.getState().currentVNState.variables;
    const hasil = [];
    for (let i = 1; i <= jumlah; i++) hasil.push(vars['u' + i]);
    return hasil;
}

function posisiRng(core) {
    return core.getState().currentVNState.rng;
}

/** Potret sesi yang tidak boleh berubah ketika sebuah load ditolak. */
function potretSesi(core) {
    const s = core.getState();
    return {
        chapter: s.currentChapter,
        index: s.currentVNIndex,
        variables: JSON.parse(JSON.stringify(s.currentVNState.variables)),
        rng: JSON.parse(JSON.stringify(s.currentVNState.rng))
    };
}

function tungguAntrean() {
    return new Promise(lanjut => setImmediate(lanjut));
}

const pengirim = { sender: { send() {} } };

// =============================================
// Urutan dasar dan konsumsi
// =============================================

test('semai tetap menghasilkan urutan yang sama dengan vektor acuan', () => {
    const { core } = muatCoreTerisolasi();
    sesiCerita(core, naskahUndian(8), { semai: 12345 });
    mainkan(core, 9);

    assert.deepEqual(undian(core, 8), ACUAN_12345);
    assert.equal(posisiRng(core).langkah, 8,
        'Delapan set_var random harus memakan tepat delapan langkah.');
    assert.equal(posisiRng(core).semai, 12345, 'Semai tidak boleh bergeser sendiri.');
});

test('sesi yang sama dijalankan dua kali dari semai yang sama identik', () => {
    const jalankan = () => {
        const { core } = muatCoreTerisolasi();
        sesiCerita(core, naskahUndian(5), { semai: 2024 });
        mainkan(core, 6);
        return undian(core, 5);
    };
    assert.deepEqual(jalankan(), jalankan());
});

test('maju di dialog biasa dan menggambar ulang tidak memakan undian', () => {
    const { core } = muatCoreTerisolasi();
    sesiCerita(core, [
        { type: 'dialogue', text: 'A' },
        { type: 'set_var', name: 'u1', op: 'random', value: [1, 10] },
        { type: 'dialogue', text: 'B' },
        { type: 'dialogue', text: 'C' },
        { type: 'dialogue', text: 'D' }
    ], { semai: 5 });

    mainkan(core, 3);
    const sesudahUndian = posisiRng(core).langkah;
    assert.equal(sesudahUndian, 1);

    // Render ulang baris yang sama, berkali-kali. Ini yang terjadi saat renderer
    // meminta gambar ulang: payload dikirim lagi, cerita tidak maju.
    core.processAndSendVNUpdate();
    core.processAndSendVNUpdate();
    core.processAndSendVNUpdate();

    assert.equal(posisiRng(core).langkah, sesudahUndian,
        'Menggambar ulang payload tidak boleh menggeser posisi undian.');
});

test('sesi tanpa satu pun set_var random tidak pernah bergerak dari langkah nol', () => {
    const { core } = muatCoreTerisolasi();
    sesiCerita(core, [
        { type: 'dialogue', text: 'A' },
        { type: 'set_var', name: 'skor', op: 'add', value: 3 },
        { type: 'dialogue', text: 'B' }
    ], { semai: 99 });
    mainkan(core, 3);

    assert.equal(core.getState().currentVNState.variables.skor, 3);
    assert.equal(posisiRng(core).langkah, 0);
});

// =============================================
// Rollback
// =============================================

test('rollback lalu maju lagi mengulang undian yang sama dan tetap sejajar', () => {
    const { core } = muatCoreTerisolasi();
    sesiCerita(core, naskahUndian(4), { semai: 777 });
    mainkan(core, 5);

    const sebelum = undian(core, 4);
    assert.equal(posisiRng(core).langkah, 4);

    // Mundur dua baris tampil: kembali ke titik sebelum undian ketiga diambil.
    assert.equal(core.requestPrevLine(), true);
    assert.equal(core.requestPrevLine(), true);
    assert.equal(posisiRng(core).langkah, 2,
        'Posisi undian harus ikut mundur bersama variabelnya, bukan tertinggal di depan.');

    // Tiga langkah, bukan dua: rollback berhenti PADA baris tampil yang dituju,
    // jadi langkah pertama menggambar baris itu lagi tanpa memajukan cerita.
    mainkan(core, 3);

    assert.deepEqual(undian(core, 4), sebelum,
        'Jalur yang sama harus mengulang undian yang sama.');
    assert.equal(posisiRng(core).langkah, 4,
        'Undian sesudah titik rollback tidak boleh dobel atau terlewat.');
});

test('rollback melewati undian pertama tetap mengulang angka yang sama', () => {
    // Kasus yang paling gampang lolos dari perhatian: sebelum undian pertama,
    // sesi belum "butuh" urutan sama sekali. Kalau urutannya baru dibuat saat
    // undian pertama diminta, snapshot baris sebelumnya tidak membawa posisi apa
    // pun dan mundur ke sana akan menyemai urutan yang benar-benar baru.
    const { core } = muatCoreTerisolasi();
    sesiCerita(core, naskahUndian(2), { semai: 31337 });
    mainkan(core, 3);
    const sebelum = undian(core, 2);

    assert.equal(core.requestPrevLine(), true);
    assert.equal(core.requestPrevLine(), true);
    assert.equal(posisiRng(core).langkah, 0);

    mainkan(core, 3);
    assert.deepEqual(undian(core, 2), sebelum);
    assert.equal(posisiRng(core).langkah, 2);
});

// =============================================
// Rentang
// =============================================

test('rentang terbalik, batas negatif, batas sama, dan operand variabel', () => {
    const { core } = muatCoreTerisolasi();
    sesiCerita(core, [
        { type: 'dialogue', text: 'A' },
        { type: 'set_var', name: 'balik', op: 'random', value: [10, 1] },
        { type: 'set_var', name: 'negatif', op: 'random', value: [-5, -1] },
        { type: 'set_var', name: 'sama', op: 'random', value: [7, 7] },
        { type: 'set_var', name: 'lo', op: '=', value: 3 },
        { type: 'set_var', name: 'hi', op: '=', value: 4 },
        { type: 'set_var', name: 'dariVar', op: 'random', value: [{ var: 'lo' }, { var: 'hi' }] },
        { type: 'set_var', name: 'dariDollar', op: 'random', value: ['$lo', '$hi'] },
        { type: 'dialogue', text: 'B' }
    ], { semai: 4242 });
    mainkan(core, 2);

    const v = core.getState().currentVNState.variables;
    assert.ok(v.balik >= 1 && v.balik <= 10, 'Batas terbalik ditukar, bukan ditolak.');
    assert.ok(v.negatif >= -5 && v.negatif <= -1);
    assert.equal(v.sama, 7);
    assert.ok(v.dariVar === 3 || v.dariVar === 4);
    assert.ok(v.dariDollar === 3 || v.dariDollar === 4);
    assert.equal(posisiRng(core).langkah, 5,
        'Lima undian, termasuk yang batasnya sama. Batas sama tetap memakan satu langkah ' +
        'supaya naskah yang batasnya datang dari variabel tidak menggeser urutan sesudahnya.');
});

test('semai nol bekerja seperti semai lain, bukan kasus istimewa', () => {
    const { core } = muatCoreTerisolasi();
    sesiCerita(core, naskahUndian(4, [1, 6]), { semai: 0 });
    mainkan(core, 5);

    const hasil = undian(core, 4);
    assert.equal(posisiRng(core).semai, 0);
    assert.equal(posisiRng(core).langkah, 4);
    hasil.forEach((n, i) => {
        assert.ok(Number.isInteger(n) && n >= 1 && n <= 6, 'Undian ke-' + (i + 1) + ' = ' + n);
    });

    // Diulang dari semai nol harus sama persis, bukan sekadar "masuk rentang".
    const { core: kedua } = muatCoreTerisolasi();
    sesiCerita(kedua, naskahUndian(4, [1, 6]), { semai: 0 });
    mainkan(kedua, 5);
    assert.deepEqual(undian(kedua, 4), hasil);
});

test('rentang yang bukan angka tidak menyelundupkan NaN dan tidak menggeser urutan', () => {
    const { core } = muatCoreTerisolasi();
    sesiCerita(core, [
        { type: 'dialogue', text: 'A' },
        { type: 'set_var', name: 'rusak', op: 'random', value: ['abc', 10] },
        { type: 'set_var', name: 'tetap', op: 'random', value: [1, 10] },
        { type: 'dialogue', text: 'B' }
    ], { semai: 12345 });
    mainkan(core, 2);

    const v = core.getState().currentVNState.variables;
    assert.equal(v.rusak, 0, 'Rentang tak terbaca diisi 0, bukan NaN.');
    assert.equal(JSON.parse(JSON.stringify(v)).rusak, 0,
        'Nilainya harus selamat melewati JSON; NaN akan berubah jadi null di berkas save.');
    assert.equal(posisiRng(core).langkah, 1,
        'Rentang yang tidak sah tidak mengambil undian, jadi undian sesudahnya tidak bergeser.');
    assert.equal(v.tetap, ACUAN_12345[0],
        'Undian pertama yang sah tetap undian pertama urutan ini.');
});

test('rentang berhingga yang di luar domain integer diisi 0 tanpa menggeser urutan', () => {
    // Ketiganya lolos Number.isFinite di kedua ujung, dan dulu itulah satu-satunya
    // syaratnya. Yang membuat mereka tetap tidak bisa diundi: lebar yang meledak
    // jadi Infinity, batas pecahan yang tidak pernah bisa menghasilkan integer, dan
    // batas yang sudah lewat presisi integer aman sehingga sebagian besar angka di
    // dalam rentangnya tidak akan pernah bisa keluar.
    const kasus = [
        ['lebar meledak jadi Infinity', [-1e308, 1e308]],
        ['batas pecahan', [1.5, 3.7]],
        ['batas lewat presisi integer aman', [0, Number.MAX_SAFE_INTEGER + 1]]
    ];

    for (const [nama, rentang] of kasus) {
        const { core } = muatCoreTerisolasi();
        sesiCerita(core, [
            { type: 'dialogue', text: 'A' },
            { type: 'set_var', name: 'rusak', op: 'random', value: rentang },
            { type: 'set_var', name: 'tetap', op: 'random', value: [1, 10] },
            { type: 'dialogue', text: 'B' }
        ], { semai: 12345 });
        mainkan(core, 2);

        const v = core.getState().currentVNState.variables;
        assert.equal(v.rusak, 0, nama + ': diisi 0, bukan Infinity maupun pecahan.');
        assert.equal(JSON.parse(JSON.stringify(v)).rusak, 0,
            nama + ': nilainya harus selamat melewati JSON. Infinity dan NaN sama-sama ' +
            'ditulis sebagai null, jadi kebocorannya baru terlihat sesudah save dibuka lagi.');
        assert.equal(posisiRng(core).langkah, 1,
            nama + ': rentang yang ditolak tidak boleh memakan langkah undian.');
        assert.equal(v.tetap, ACUAN_12345[0],
            nama + ': undian sah pertama tetap undian pertama urutan ini.');
    }
});

test('rentang lebar yang masih terwakili integer aman tetap diundi seperti biasa', () => {
    // Penjaga arah sebaliknya. Domainnya dipersempit untuk menutup overflow, dan
    // penyempitan itu gampang kebablasan sampai ikut menolak rentang yang
    // sebenarnya bisa dihitung dengan benar.
    const batasAtas = Number.MAX_SAFE_INTEGER - 1;
    const { core } = muatCoreTerisolasi();
    sesiCerita(core, naskahUndian(1, [0, batasAtas]), { semai: 12345 });
    mainkan(core, 2);

    const nilai = undian(core, 1)[0];
    assert.ok(Number.isSafeInteger(nilai), 'Hasilnya harus integer aman, aktual ' + nilai);
    assert.ok(nilai >= 0 && nilai <= batasAtas, 'Hasilnya harus di dalam rentang.');
    assert.equal(posisiRng(core).langkah, 1);
});

test('rentang yang ditolak tidak pernah mendarat sebagai null di berkas save', async () => {
    const naskah = [
        { type: 'dialogue', text: 'A' },
        { type: 'set_var', name: 'rusak', op: 'random', value: [-1e308, 1e308] },
        { type: 'dialogue', text: 'B' }
    ];
    const { core } = muatCoreTerisolasi();
    const { tulisan, handlers } = muatSaveSystem({ core, naskahJson: JSON.stringify(naskah) });
    sesiCerita(core, naskah, { semai: 12345 });
    mainkan(core, 2);

    handlers['vn-engine:save-game'](pengirim, { slotId: 1 });
    await tungguAntrean();

    assert.equal(tulisan.length, 1, 'Handler simpan asli harus benar-benar berjalan.');
    assert.equal(tulisan[0].state.variables.rusak, 0,
        'Ini titik yang dulu diam: nilainya hidup sebagai Infinity, dan JSON.stringify ' +
        'yang mengubahnya jadi null tanpa satu pun pesan sampai ke pemain.');
});

// =============================================
// Save dan load
// =============================================

test('load save melanjutkan urutan yang sama persis di sesi baru', async () => {
    const naskah = naskahUndian(6);

    const { core: sesiA } = muatCoreTerisolasi();
    const { tulisan, handlers } = muatSaveSystem({ core: sesiA, naskahJson: JSON.stringify(naskah) });
    sesiCerita(sesiA, naskah, { semai: 606 });
    mainkan(sesiA, 3);                       // dua undian keluar

    handlers['vn-engine:save-game'](pengirim, { slotId: 1 });
    await tungguAntrean();
    assert.equal(tulisan.length, 1);

    mainkan(sesiA, 3);                       // tiga undian lagi sesudah titik simpan
    const lanjutanA = undian(sesiA, 5).slice(2);

    // Sesi B benar-benar terpisah: modul core sendiri, tanpa satu pun state yang
    // dibawa dari sesi A selain isi berkas save-nya.
    const { core: sesiB } = muatCoreTerisolasi();
    const { save } = muatSaveSystem({ core: sesiB, naskahJson: JSON.stringify(naskah) });
    save.restoreEngineStateFromSave(JSON.parse(JSON.stringify(tulisan[0])));

    mainkan(sesiB, 3);
    assert.deepEqual(undian(sesiB, 5).slice(2), lanjutanA,
        'Undian sesudah titik simpan harus terulang persis di sesi yang memuatnya.');
});

test('undian sesudah permintaan simpan tidak mengubah potret yang menunggu ditulis', async () => {
    const naskah = naskahUndian(6);
    const { core } = muatCoreTerisolasi();
    const { tulisan, handlers } = muatSaveSystem({ core, naskahJson: JSON.stringify(naskah) });
    sesiCerita(core, naskah, { semai: 808 });
    mainkan(core, 3);

    const posisiSaatDiminta = posisiRng(core).langkah;
    handlers['vn-engine:save-game'](pengirim, { slotId: 2 });
    mainkan(core, 3);                        // cerita jalan terus selagi antrean menunggu
    await tungguAntrean();

    assert.equal(tulisan[0].state.rng.langkah, posisiSaatDiminta,
        'Potret RNG milik waktu permintaan, bukan waktu antrean sampai giliran.');
    assert.ok(posisiRng(core).langkah > posisiSaatDiminta, 'Sesi hidup memang harus sudah maju.');
});

test('potret save tidak berbagi objek RNG dengan sesi yang masih dimainkan', async () => {
    const naskah = naskahUndian(4);
    const { core } = muatCoreTerisolasi();
    const { tulisan, handlers } = muatSaveSystem({ core, naskahJson: JSON.stringify(naskah) });
    sesiCerita(core, naskah, { semai: 1234 });
    mainkan(core, 3);

    handlers['vn-engine:save-game'](pengirim, { slotId: 3 });
    await tungguAntrean();

    assert.notEqual(tulisan[0].state.rng, posisiRng(core));
    const tersimpan = tulisan[0].state.rng.langkah;
    mainkan(core, 2);
    assert.equal(tulisan[0].state.rng.langkah, tersimpan);
});

test('hasil load tidak berbagi objek RNG dengan berkas save yang dipegang pemanggil', () => {
    const naskah = naskahUndian(4);
    const { core } = muatCoreTerisolasi();
    const { save } = muatSaveSystem({ core, naskahJson: JSON.stringify(naskah) });

    const berkas = {
        storyTitle: 'Novel Uji', chapter: 'Chapter 1', index: 1, history: [],
        state: { variables: {}, rng: { versi: rngSesi.VERSI, semai: 55, langkah: 2 } }
    };
    save.restoreEngineStateFromSave(berkas);
    mainkan(core, 3);

    assert.equal(berkas.state.rng.langkah, 2,
        'Cerita yang berjalan sesudah load tidak boleh ikut menggerakkan isi berkas save.');
    assert.ok(posisiRng(core).langkah > 2);
});

// =============================================
// Save legacy dan state RNG yang tidak dapat dipakai
// =============================================

function saveLegacy(tambahan) {
    return Object.assign({
        storyTitle: 'Novel Uji',
        chapter: 'Chapter 1',
        index: 1,
        history: [],
        state: { variables: { skor: 4 } },
        timestamp: '2026-01-02T03:04:05.000Z'
    }, tambahan);
}

test('save lama tanpa posisi undian memakai semai turunan yang selalu sama', () => {
    const naskah = naskahUndian(4);
    const bukaBerkas = () => {
        const { core } = muatCoreTerisolasi();
        const { save } = muatSaveSystem({ core, naskahJson: JSON.stringify(naskah) });
        save.restoreEngineStateFromSave(saveLegacy());
        return posisiRng(core);
    };

    const pertama = bukaBerkas();
    const kedua = bukaBerkas();
    assert.equal(pertama.langkah, 0);
    assert.equal(pertama.semai, kedua.semai,
        'Membuka berkas legacy yang sama berulang kali tidak boleh memilih undian baru tiap kali.');
    assert.equal(pertama.versi, rngSesi.VERSI);
});

test('save legacy dari berkas berbeda tidak berbagi urutan', () => {
    const naskah = naskahUndian(4);
    const semaiUntuk = (tambahan) => {
        const { core } = muatCoreTerisolasi();
        const { save } = muatSaveSystem({ core, naskahJson: JSON.stringify(naskah) });
        save.restoreEngineStateFromSave(saveLegacy(tambahan));
        return posisiRng(core).semai;
    };

    const dasar = semaiUntuk();
    assert.notEqual(dasar, semaiUntuk({ index: 2 }));
    assert.notEqual(dasar, semaiUntuk({ timestamp: '2026-01-02T03:04:06.000Z' }));
});

test('load save legacy tidak menyunting berkas sumbernya', () => {
    const naskah = naskahUndian(4);
    const { core } = muatCoreTerisolasi();
    const { save } = muatSaveSystem({ core, naskahJson: JSON.stringify(naskah) });

    const berkas = saveLegacy();
    const salinan = JSON.parse(JSON.stringify(berkas));
    save.restoreEngineStateFromSave(berkas);

    assert.deepEqual(berkas, salinan,
        'Migrasi mendarat saat penyimpanan berikutnya, bukan dengan menulis ulang input saat load.');
    assert.equal(berkas.state.rng, undefined);
});

test('state RNG yang rusak atau versinya asing ditolak tanpa menyentuh sesi sehat', () => {
    const naskah = naskahUndian(4);
    const { core } = muatCoreTerisolasi();
    const { save } = muatSaveSystem({ core, naskahJson: JSON.stringify(naskah) });

    const rusak = [
        { versi: 2, semai: 1, langkah: 0 },              // algoritma dari aplikasi lebih baru
        { versi: 1, semai: -1, langkah: 0 },
        { versi: 1, semai: 1.5, langkah: 0 },
        { versi: 1, semai: 1, langkah: 4294967296 },
        { versi: 1, semai: 1 },                          // posisi hilang
        { semai: 1, langkah: 0 },                        // identitas algoritma hilang
        'bukan objek',
        [1, 2, 3]
    ];

    for (const rng of rusak) {
        sesiCerita(core, naskah, { semai: 4321, variables: { skor: 9 } });
        mainkan(core, 3);
        const sebelum = potretSesi(core);

        assert.throws(
            () => save.restoreEngineStateFromSave(saveLegacy({ state: { variables: {}, rng } })),
            (e) => e.code === save.SAVE_DITOLAK.RNG,
            'Harus ditolak dengan kode RNG: ' + JSON.stringify(rng));

        assert.deepEqual(potretSesi(core), sebelum,
            'Posisi, variabel, dan urutan undian sesi sehat harus utuh sesudah penolakan.');
    }
});

test('rng null ditolak, sementara field yang benar-benar tidak ada tetap dapat fallback', () => {
    const naskah = naskahUndian(4);
    const { core } = muatCoreTerisolasi();
    const { save } = muatSaveSystem({ core, naskahJson: JSON.stringify(naskah) });

    // Dua berkas ini beda satu field, dan justru itu yang harus membedakan nasibnya.
    // Berkas tanpa `rng` memang lahir sebelum posisi undian ikut disimpan. Berkas
    // dengan `rng: null` ditulis sesuatu yang TAHU field itu ada lalu gagal
    // mengisinya, jadi menyamakan keduanya berarti menukar diagnosis "posisi undian
    // hilang" dengan semai baru yang kelihatan sehat. Yang menyamakan dulu bukan
    // satu baris, tapi dua yang tidak sepakat: validator memakai `!== null`,
    // restore memakai `!state.rng`.
    sesiCerita(core, naskah, { semai: 4321, variables: { skor: 9 } });
    mainkan(core, 3);
    const sebelum = potretSesi(core);

    assert.throws(
        () => save.restoreEngineStateFromSave(
            saveLegacy({ saveSchemaVersion: 1, state: { variables: {}, rng: null } })),
        (e) => e.code === save.SAVE_DITOLAK.RNG,
        'null adalah nilai yang disertakan penulisnya, jadi tempatnya di kelompok rusak.');
    assert.deepEqual(potretSesi(core), sebelum,
        'Penolakan harus terjadi sebelum satu pun field sesi hidup diganti.');

    save.restoreEngineStateFromSave(saveLegacy({ state: { variables: {} } }));
    assert.equal(rngSesi.periksaState(posisiRng(core)).ok, true);
    assert.equal(posisiRng(core).langkah, 0,
        'Save lama yang memang tidak membawa posisi undian tetap mulai dari langkah nol.');
});

// =============================================
// New game, ganti chapter, dan dua sesi
// =============================================

test('mulai chapter dari hub memulai urutan baru, chapter berikutnya meneruskan', () => {
    const naskah = naskahUndian(4);
    const { core } = muatCoreTerisolasi({ naskah });

    core.proceedToPlayChapter('Novel Uji', 'Chapter 1');
    const awal = Object.assign({}, posisiRng(core));
    assert.equal(awal.langkah, 0);

    mainkan(core, 3);
    const langkahAkhirBab1 = posisiRng(core).langkah;
    assert.equal(langkahAkhirBab1, 2);

    // Tombol ending: playthrough yang sama, jadi urutannya diteruskan.
    core.proceedToPlayChapter('Novel Uji', 'Chapter 2', true, { lanjutkanUrutan: true });
    assert.equal(posisiRng(core).semai, awal.semai);
    assert.equal(posisiRng(core).langkah, langkahAkhirBab1,
        'Ganti chapter dalam playthrough yang sama tidak boleh mengulang undian dari awal.');

    // Pintu masuk hub: sesi baru.
    core.proceedToPlayChapter('Novel Uji', 'Chapter 1');
    assert.equal(posisiRng(core).langkah, 0);
});

test('new game benar-benar memakai entropi, bukan semai tetap', () => {
    const { core } = muatCoreTerisolasi({ naskah: naskahUndian(2) });
    const semai = new Set();
    for (let i = 0; i < 6; i++) {
        core.proceedToPlayChapter('Novel Uji', 'Chapter 1');
        semai.add(posisiRng(core).semai);
    }
    // Sengaja tidak menuntut semua berbeda: dua semai yang kebetulan sama itu sah,
    // dan menuntutnya membuat test gagal sesekali tanpa ada yang rusak. Yang dituntut
    // cuma bukti bahwa semainya memang tidak dipatok.
    assert.ok(semai.size > 1, 'Beberapa new game harus menghasilkan lebih dari satu semai.');
});

test('mengulang chapter memulai urutan baru, bukan melanjutkan yang tadi', () => {
    const { core } = muatCoreTerisolasi();
    sesiCerita(core, naskahUndian(4), { semai: 1010 });
    mainkan(core, 3);
    assert.equal(posisiRng(core).langkah, 2);

    core.resetState();
    assert.equal(posisiRng(core).langkah, 0);
});

test('dua sesi yang diselingi tidak saling menggeser urutan', () => {
    const naskah = naskahUndian(4);

    const jalanUtuh = (semai) => {
        const { core } = muatCoreTerisolasi();
        sesiCerita(core, naskah, { semai });
        mainkan(core, 5);
        return undian(core, 4);
    };
    const kontrolA = jalanUtuh(111);
    const kontrolB = jalanUtuh(222);

    const { core: a } = muatCoreTerisolasi();
    const { core: b } = muatCoreTerisolasi();
    sesiCerita(a, naskah, { semai: 111 });
    sesiCerita(b, naskah, { semai: 222 });

    // Selang-seling, bukan berurutan: kalau urutannya global, A akan memakan jatah B.
    for (let i = 0; i < 5; i++) {
        mainkan(a, 1);
        mainkan(b, 1);
    }

    assert.deepEqual(undian(a, 4), kontrolA);
    assert.deepEqual(undian(b, 4), kontrolB);
});

// =============================================
// Preview
// =============================================

test('undian di dalam preview playthrough tidak menggeser undian gameplay', () => {
    const naskahGame = naskahUndian(4);
    const naskahPreview = naskahUndian(3, [1, 100]);

    // Kontrol: playthrough yang sama tanpa pernah membuka preview.
    const { core: kontrol } = muatCoreTerisolasi();
    sesiCerita(kontrol, naskahGame, { semai: 90210 });
    mainkan(kontrol, 5);
    const diharapkan = undian(kontrol, 4);

    const { core } = muatCoreTerisolasi();
    const preview = muatPreviewManager({ core, naskah: naskahPreview });
    sesiCerita(core, naskahGame, { semai: 90210 });
    mainkan(core, 3);
    const posisiGameplay = Object.assign({}, posisiRng(core));

    // Jalur preview Live yang sungguhan: engine loop asli diarahkan ke webview
    // editor lewat setTargetWindow, jadi set_var-nya benar-benar dieksekusi.
    const wc = webContentsTiruan();
    assert.deepEqual(preview.startEmbeddedPlaythrough(wc, 'Novel Uji', 'Chapter 1'),
        { success: true, chapter: 'Chapter 1', entries: naskahPreview.length });
    mainkan(core, 4);

    const rngPreview = posisiRng(core);
    assert.equal(rngPreview.langkah, 3, 'Preview mengambil undiannya sendiri.');
    assert.notEqual(rngPreview.semai, posisiGameplay.semai,
        'Preview punya urutan sendiri, bukan lanjutan jatah pemain.');
    assert.ok(core.getState().currentVNState.variables.u1 <= 100);

    preview.stopEmbeddedPlaythrough();
    assert.deepEqual(Object.assign({}, posisiRng(core)), posisiGameplay,
        'Menutup preview harus mengembalikan posisi undian gameplay apa adanya.');

    mainkan(core, 2);
    assert.deepEqual(undian(core, 4), diharapkan,
        'Undian gameplay sesudah preview harus sama dengan yang tidak pernah membuka preview.');
});

test('preview yang dibuka dua kali tidak mewarisi posisi undian preview sebelumnya', () => {
    const { core } = muatCoreTerisolasi();
    const preview = muatPreviewManager({ core, naskah: naskahUndian(2, [1, 100]) });
    sesiCerita(core, naskahUndian(2), { semai: 60606 });
    mainkan(core, 2);

    const sekali = () => {
        preview.startEmbeddedPlaythrough(webContentsTiruan(), 'Novel Uji', 'Chapter 1');
        mainkan(core, 3);
        const langkah = posisiRng(core).langkah;
        preview.stopEmbeddedPlaythrough();
        return langkah;
    };

    assert.equal(sekali(), 2);
    assert.equal(sekali(), 2, 'Preview kedua mulai dari nol lagi, bukan dari empat.');
});
