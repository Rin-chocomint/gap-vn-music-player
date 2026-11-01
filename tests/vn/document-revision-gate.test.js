// VN-05 B tahap 2B putaran 2: gerbang revisi pada tiga writer dokumen chapter.
//
// Naskah sumber sudah lama punya gerbang revisi. Dua writer terjemahan tidak,
// dan itu jadi lubang yang bentuknya persis sama dengan yang ditutup di sumber:
// jendela editor yang memegang isi lama menimpa isi baru tanpa satu pun
// peringatan. Yang berubah pada putaran ini bukan cuma "terjemahan ikut punya
// gerbang", melainkan tiga hal yang gampang dianggap detail:
//
//   1. Isi dan revisi berasal dari SATU pembacaan. Membaca dua kali membuat
//      editor pulang membawa isi versi lama beserta revisi versi baru, dan
//      gerbangnya lalu meloloskan payload yang lahir dari isi yang sudah hilang.
//   2. Payload terjemahan lahir dari DUA berkas. Memeriksa berkas bahasanya saja
//      meloloskan naskah yang dirakit dari sumber yang sudah berubah, dan kalau
//      yang berubah cuma teks sumbernya, parity struktur masih lolos mulus.
//   3. Field hilang, `null`, dan sidik jari adalah tiga keadaan berbeda. Gerbang
//      yang cuma menggigit saat field-nya kebetulan berupa teks akan meloloskan
//      justru kiriman yang paling tidak bisa dipercaya.
//
// Filesystemnya sungguhan, di direktori sementara. Pertanyaannya selalu "apakah
// byte yang lama benar-benar utuh", dan mengintersepsi IO membuang pertanyaan itu.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { buatWorkspaceNovel } = require('./helpers/novel-crud-sandbox');

const NOVEL = 'Novel Uji';
const BAB = 'Chapter 1';

const NASKAH = [
    { type: 'phase', name: 'pembuka' },
    { type: 'dialogue', speaker: 'Rin', text: 'Selamat datang.' },
    { type: 'dialogue', speaker: 'Rin', text: 'Duduklah dulu.' }
];

function terjemahanDari(dasar, penanda) {
    return JSON.parse(JSON.stringify(dasar)).map((entri) => {
        if (typeof entri.text === 'string') entri.text = penanda + ' ' + entri.text;
        return entri;
    });
}

const sha = (isi) => crypto.createHash('sha256')
    .update(Buffer.isBuffer(isi) ? isi : Buffer.from(isi, 'utf8')).digest('hex');

const kodeMasalah = (hasil) => (hasil.issues || []).map(masalah => masalah.code);

function jalur(ws, nama) {
    return path.join(ws.akar, NOVEL, BAB, nama);
}

/** Chapter dengan naskah sumber dan satu berkas bahasa yang sudah sejajar. */
function siapkan(t, opsi = {}) {
    const ws = buatWorkspaceNovel();
    t.after(() => ws.bersihkan());
    ws.siapkanChapter(NOVEL, BAB, NASKAH);
    if (opsi.bahasa !== false) {
        ws.siapkanTerjemahan(NOVEL, BAB, 'en', terjemahanDari(NASKAH, '[EN]'));
    }
    return ws;
}

// ============================================================================
// Membaca: satu pembacaan, satu jawaban
// ============================================================================

test('revisi naskah adalah sidik jari byte berkasnya apa adanya', async (t) => {
    const ws = siapkan(t);
    const dibaca = await ws.baca(NOVEL, BAB);

    assert.equal(dibaca.success, true);
    assert.equal(dibaca.revision, sha(fs.readFileSync(jalur(ws, 'script.json'))));
});

test('isi dan revisi naskah berasal dari satu pembacaan, bukan dua', async (t) => {
    const ws = siapkan(t);
    const berkas = path.resolve(jalur(ws, 'script.json'));

    // Yang dihitung bukan gaya penulisan, melainkan jumlah pembacaannya. Dua
    // pembacaan berarti ada jendela di antaranya, dan jendela itu yang membuat
    // isi dan revisi bisa mewakili dua versi berkas yang berbeda.
    const asli = fs.readFileSync;
    let jumlah = 0;
    fs.readFileSync = function (target, ...sisa) {
        if (path.resolve(String(target)) === berkas) jumlah++;
        return asli.call(fs, target, ...sisa);
    };
    let dibaca;
    try {
        dibaca = await ws.baca(NOVEL, BAB);
    } finally {
        fs.readFileSync = asli;
    }

    assert.equal(dibaca.success, true);
    assert.equal(jumlah, 1, 'script.json dibaca ' + jumlah + ' kali untuk satu permintaan.');
});

test('terjemahan mengembalikan revisi sumber dan revisi bahasanya sekaligus', async (t) => {
    const ws = siapkan(t);
    const dibaca = await ws.bacaTerjemahan(NOVEL, BAB, 'en');

    assert.equal(dibaca.success, true);
    assert.equal(dibaca.sourceRevision, sha(fs.readFileSync(jalur(ws, 'script.json'))));
    assert.equal(dibaca.revision, sha(fs.readFileSync(jalur(ws, 'script.en.json'))));
});

test('bahasa yang belum ada punya revisi null, bukan revisi kosong', async (t) => {
    const ws = siapkan(t);
    const dibaca = await ws.bacaTerjemahan(NOVEL, BAB, 'ja');

    assert.equal(dibaca.success, true);
    assert.equal(dibaca.translation, null);
    assert.equal(dibaca.revision, null);
    assert.equal(typeof dibaca.sourceRevision, 'string');
});

test('berkas bahasa yang gagal dibaca bukan "belum ada"', async (t) => {
    const ws = siapkan(t);
    // Direktori pada nama berkas bahasa: ada, tetapi tidak dapat dibaca sebagai
    // berkas. Kalau kegagalan itu dijawab `revision: null`, editor membacanya
    // sebagai izin membuat bahasa baru di tempat yang sudah terisi.
    fs.mkdirSync(jalur(ws, 'script.ja.json'), { recursive: true });

    const dibaca = await ws.bacaTerjemahan(NOVEL, BAB, 'ja');
    assert.equal(dibaca.success, false, JSON.stringify(dibaca));
    assert.equal(dibaca.revision, undefined);
});

// ============================================================================
// Menyimpan: dua kali berturut-turut, dan yang basi
// ============================================================================

test('naskah dan terjemahan bisa disimpan dua kali dengan revisi respons sebelumnya', async (t) => {
    const ws = siapkan(t);

    const naskahPertama = await ws.simpan(NOVEL, BAB, NASKAH);
    assert.equal(naskahPertama.success, true, naskahPertama.message);
    const naskahKedua = await ws.simpan(NOVEL, BAB,
        NASKAH.concat([{ type: 'dialogue', speaker: 'Rin', text: 'Lagi.' }]),
        { baseRevision: naskahPertama.revision });
    assert.equal(naskahKedua.success, true, naskahKedua.message);
    assert.equal(naskahKedua.revision, sha(fs.readFileSync(jalur(ws, 'script.json'))));

    // Naskah sumber barusan berubah, jadi terjemahan harus dirakit ulang dari
    // sumber yang sekarang. Itu memang kontraknya, bukan halangan yang dilewati.
    const dasarBaru = (await ws.baca(NOVEL, BAB)).data;
    const satu = await ws.simpanTerjemahan(NOVEL, BAB, 'en', terjemahanDari(dasarBaru, '[EN]'));
    assert.equal(satu.success, true, satu.message);
    const dua = await ws.simpanTerjemahan(NOVEL, BAB, 'en', terjemahanDari(dasarBaru, '[EN2]'),
        { baseRevision: satu.revision, sourceRevision: satu.sourceRevision });
    assert.equal(dua.success, true, dua.message);
    assert.equal(dua.revision, sha(fs.readFileSync(jalur(ws, 'script.en.json'))));
});

test('penulis kedua membuat save naskah yang basi ditolak, byte versi baru utuh', async (t) => {
    const ws = siapkan(t);
    const dibaca = await ws.baca(NOVEL, BAB);

    ws.siapkanChapter(NOVEL, BAB, NASKAH.concat([
        { type: 'dialogue', speaker: 'Rin', text: 'Ditulis penulis kedua.' }
    ]));
    const byteBaru = fs.readFileSync(jalur(ws, 'script.json'));

    const hasil = await ws.simpan(NOVEL, BAB, dibaca.data, { baseRevision: dibaca.revision });
    assert.equal(hasil.success, false);
    assert.ok(kodeMasalah(hasil).includes('REVISI_BERUBAH'), JSON.stringify(kodeMasalah(hasil)));
    assert.deepEqual(fs.readFileSync(jalur(ws, 'script.json')), byteBaru);
});

test('indentasi yang berubah di luar editor sudah cukup untuk menolak save terjemahan', async (t) => {
    const ws = siapkan(t);
    const dibaca = await ws.bacaTerjemahan(NOVEL, BAB, 'en');

    // Maknanya sama persis, byte-nya tidak. Revisi dokumen memang sidik jari
    // byte: kalau ia mengabaikan format, penyunting luar yang merapikan berkas
    // menjadi tidak terlihat, padahal ia baru saja menulis di sana.
    fs.writeFileSync(jalur(ws, 'script.en.json'),
        JSON.stringify(terjemahanDari(NASKAH, '[EN]'), null, 4), 'utf8');
    const byteBaru = fs.readFileSync(jalur(ws, 'script.en.json'));

    const hasil = await ws.simpanTerjemahan(NOVEL, BAB, 'en', terjemahanDari(NASKAH, '[EN3]'),
        { baseRevision: dibaca.revision, sourceRevision: dibaca.sourceRevision });
    assert.equal(hasil.success, false);
    assert.ok(kodeMasalah(hasil).includes('REVISI_BERUBAH'), JSON.stringify(kodeMasalah(hasil)));
    assert.deepEqual(fs.readFileSync(jalur(ws, 'script.en.json')), byteBaru);
});

test('sumber yang berubah menolak save terjemahan meski parity masih lolos', async (t) => {
    const ws = siapkan(t);
    const dibaca = await ws.bacaTerjemahan(NOVEL, BAB, 'en');
    const payload = terjemahanDari(dibaca.base, '[EN]');

    // Yang berubah CUMA teks satu entri. Jumlah entri, tipe, dan opsi tetap sama,
    // jadi parity struktur tidak punya apa pun untuk dikeluhkan. Tanpa gerbang
    // revisi sumber, terjemahan lama mendarat di baris yang isinya sudah lain.
    const sumberBaru = JSON.parse(JSON.stringify(NASKAH));
    sumberBaru[1].text = 'Selamat datang, versi baru.';
    ws.siapkanChapter(NOVEL, BAB, sumberBaru);
    const byteBahasa = fs.readFileSync(jalur(ws, 'script.en.json'));

    const hasil = await ws.simpanTerjemahan(NOVEL, BAB, 'en', payload, {
        baseRevision: dibaca.revision, sourceRevision: dibaca.sourceRevision
    });
    assert.equal(hasil.success, false, JSON.stringify(hasil));
    assert.ok(kodeMasalah(hasil).includes('REVISI_SUMBER_BERUBAH'), JSON.stringify(kodeMasalah(hasil)));
    assert.deepEqual(fs.readFileSync(jalur(ws, 'script.en.json')), byteBahasa,
        'Penolakan harus terjadi sebelum satu byte pun ditulis.');

    // Kontrol: sesudah tabelnya dimuat ulang, penyimpanan yang sama boleh jalan.
    const dimuatUlang = await ws.bacaTerjemahan(NOVEL, BAB, 'en');
    const lagi = await ws.simpanTerjemahan(NOVEL, BAB, 'en',
        terjemahanDari(dimuatUlang.base, '[EN]'), {
            baseRevision: dimuatUlang.revision, sourceRevision: dimuatUlang.sourceRevision
        });
    assert.equal(lagi.success, true, lagi.message);
});

test('dua pembuat bahasa baru: hanya yang revisinya masih sesuai yang boleh membuat', async (t) => {
    const ws = siapkan(t);

    // Keduanya membuka tabel "ja" yang berkasnya memang belum ada, jadi keduanya
    // memegang revisi `null`.
    const penerjemahA = await ws.bacaTerjemahan(NOVEL, BAB, 'ja');
    const penerjemahB = await ws.bacaTerjemahan(NOVEL, BAB, 'ja');
    assert.equal(penerjemahA.revision, null);
    assert.equal(penerjemahB.revision, null);

    const hasilA = await ws.simpanTerjemahan(NOVEL, BAB, 'ja', terjemahanDari(NASKAH, '[JA-A]'), {
        baseRevision: penerjemahA.revision, sourceRevision: penerjemahA.sourceRevision
    });
    assert.equal(hasilA.success, true, hasilA.message);
    const byteA = fs.readFileSync(jalur(ws, 'script.ja.json'));

    const hasilB = await ws.simpanTerjemahan(NOVEL, BAB, 'ja', terjemahanDari(NASKAH, '[JA-B]'), {
        baseRevision: penerjemahB.revision, sourceRevision: penerjemahB.sourceRevision
    });
    assert.equal(hasilB.success, false, 'Bahasa yang sudah dibuat penulis lain tidak boleh ditimpa.');
    assert.ok(kodeMasalah(hasilB).includes('DOKUMEN_SUDAH_ADA'), JSON.stringify(kodeMasalah(hasilB)));
    assert.deepEqual(fs.readFileSync(jalur(ws, 'script.ja.json')), byteA);
});

// ============================================================================
// Bentuk field revisi: syarat, bukan "kalau kebetulan berupa teks"
// ============================================================================

for (const bentuk of [
    { nama: 'hilang', nilai: undefined, kode: 'REVISI_TIDAK_DISERTAKAN' },
    { nama: 'angka', nilai: 7, kode: 'REVISI_TIDAK_SAH' },
    { nama: 'objek', nilai: { sha: 'x' }, kode: 'REVISI_TIDAK_SAH' },
    { nama: 'teks kosong', nilai: '', kode: 'REVISI_TIDAK_SAH' },
    { nama: 'true', nilai: true, kode: 'REVISI_TIDAK_SAH' }
]) {
    test('revisi berbentuk ' + bentuk.nama + ' tidak melewati gerbangnya sendiri', async (t) => {
        const ws = siapkan(t);
        const byteNaskah = fs.readFileSync(jalur(ws, 'script.json'));
        const byteBahasa = fs.readFileSync(jalur(ws, 'script.en.json'));
        const dibaca = await ws.bacaTerjemahan(NOVEL, BAB, 'en');

        const naskah = await ws.simpan(NOVEL, BAB, NASKAH, { baseRevision: bentuk.nilai });
        assert.equal(naskah.success, false, 'Naskah: ' + JSON.stringify(naskah));
        assert.ok(kodeMasalah(naskah).includes(bentuk.kode), JSON.stringify(kodeMasalah(naskah)));

        const simpanBahasa = await ws.simpanTerjemahan(NOVEL, BAB, 'en', terjemahanDari(NASKAH, '[X]'), {
            baseRevision: bentuk.nilai, sourceRevision: dibaca.sourceRevision
        });
        assert.equal(simpanBahasa.success, false, 'Terjemahan: ' + JSON.stringify(simpanBahasa));
        assert.ok(kodeMasalah(simpanBahasa).includes(bentuk.kode),
            JSON.stringify(kodeMasalah(simpanBahasa)));

        const sumberBasi = await ws.simpanTerjemahan(NOVEL, BAB, 'en', terjemahanDari(NASKAH, '[X]'), {
            baseRevision: dibaca.revision, sourceRevision: bentuk.nilai
        });
        assert.equal(sumberBasi.success, false, 'Revisi sumber: ' + JSON.stringify(sumberBasi));
        assert.ok(kodeMasalah(sumberBasi).includes(bentuk.kode),
            JSON.stringify(kodeMasalah(sumberBasi)));

        const hapus = await ws.hapusTerjemahan(NOVEL, BAB, 'en', { baseRevision: bentuk.nilai });
        assert.equal(hapus.success, false, 'Hapus: ' + JSON.stringify(hapus));
        assert.ok(kodeMasalah(hapus).includes(bentuk.kode), JSON.stringify(kodeMasalah(hapus)));

        assert.deepEqual(fs.readFileSync(jalur(ws, 'script.json')), byteNaskah);
        assert.deepEqual(fs.readFileSync(jalur(ws, 'script.en.json')), byteBahasa);
    });
}

test('revisi null pada berkas yang ada ditolak, bukan diperlakukan sebagai pembuatan', async (t) => {
    const ws = siapkan(t);
    const dibaca = await ws.bacaTerjemahan(NOVEL, BAB, 'en');
    const byteBahasa = fs.readFileSync(jalur(ws, 'script.en.json'));

    const hasil = await ws.simpanTerjemahan(NOVEL, BAB, 'en', terjemahanDari(NASKAH, '[X]'), {
        baseRevision: null, sourceRevision: dibaca.sourceRevision
    });
    assert.equal(hasil.success, false);
    assert.ok(kodeMasalah(hasil).includes('DOKUMEN_SUDAH_ADA'));
    assert.deepEqual(fs.readFileSync(jalur(ws, 'script.en.json')), byteBahasa);
});

// ============================================================================
// Menghapus bahasa
// ============================================================================

test('delete menolak berkas bahasa yang sudah berubah di luar editor', async (t) => {
    const ws = siapkan(t);
    const dibaca = await ws.bacaTerjemahan(NOVEL, BAB, 'en');

    ws.siapkanTerjemahan(NOVEL, BAB, 'en', terjemahanDari(NASKAH, '[EN-BARU]'));
    const byteBaru = fs.readFileSync(jalur(ws, 'script.en.json'));

    const hasil = await ws.hapusTerjemahan(NOVEL, BAB, 'en', { baseRevision: dibaca.revision });
    assert.equal(hasil.success, false);
    assert.ok(kodeMasalah(hasil).includes('REVISI_BERUBAH'));
    assert.equal(fs.existsSync(jalur(ws, 'script.en.json')), true);
    assert.deepEqual(fs.readFileSync(jalur(ws, 'script.en.json')), byteBaru);
});

test('delete yang diulang saat berkasnya memang sudah hilang bukan kegagalan', async (t) => {
    const ws = siapkan(t);
    const dibaca = await ws.bacaTerjemahan(NOVEL, BAB, 'en');

    const pertama = await ws.hapusTerjemahan(NOVEL, BAB, 'en', { baseRevision: dibaca.revision });
    assert.equal(pertama.success, true, pertama.message);
    assert.equal(pertama.deleted, true);
    assert.equal(pertama.alreadyAbsent, false);

    // Permintaan yang sama datang lagi, misalnya dari jendela kedua yang belum
    // tahu. Yang diminta hilang memang sudah hilang, jadi ini bukan kegagalan,
    // tetapi ia juga bukan penghapusan: bedanya harus terbaca di responsnya.
    const kedua = await ws.hapusTerjemahan(NOVEL, BAB, 'en', { baseRevision: dibaca.revision });
    assert.equal(kedua.success, true, kedua.message);
    assert.equal(kedua.deleted, false);
    assert.equal(kedua.alreadyAbsent, true);
});

test('berkas baru di path yang sama tidak ikut terhapus permintaan lama', async (t) => {
    const ws = siapkan(t);
    const dibaca = await ws.bacaTerjemahan(NOVEL, BAB, 'en');

    await ws.hapusTerjemahan(NOVEL, BAB, 'en', { baseRevision: dibaca.revision });
    // Bahasa yang sama dibuat lagi, isinya berbeda. Ia kebetulan menempati path
    // yang sama, dan itu satu-satunya kesamaannya dengan berkas yang tadi
    // disetujui untuk dihapus.
    ws.siapkanTerjemahan(NOVEL, BAB, 'en', terjemahanDari(NASKAH, '[EN-LAHIR-LAGI]'));
    const byteBaru = fs.readFileSync(jalur(ws, 'script.en.json'));

    const hasil = await ws.hapusTerjemahan(NOVEL, BAB, 'en', { baseRevision: dibaca.revision });
    assert.equal(hasil.success, false, JSON.stringify(hasil));
    assert.ok(kodeMasalah(hasil).includes('REVISI_BERUBAH'));
    assert.deepEqual(fs.readFileSync(jalur(ws, 'script.en.json')), byteBaru);
});

test('revisi hapus yang salah bentuk tidak lolos sebagai "memang sudah tidak ada"', async (t) => {
    const ws = siapkan(t);

    // Berkasnya memang belum pernah ada. Godaannya menjawab "ya sudah, hilang
    // juga", padahal permintaan dengan revisi yang tidak dapat dibaca tidak
    // pernah bisa dibuktikan menunjuk berkas yang mana. Bentuknya diperiksa
    // SEBELUM keberadaannya, kalau tidak jawaban sukses itu menutupi permintaan
    // yang sebenarnya tidak sah.
    for (const nilai of [7, { sha: 'x' }, '', true]) {
        const hasil = await ws.hapusTerjemahan(NOVEL, BAB, 'ja', { baseRevision: nilai });
        assert.equal(hasil.success, false, JSON.stringify({ nilai, hasil }));
        assert.ok(kodeMasalah(hasil).includes('REVISI_TIDAK_SAH'), JSON.stringify(hasil));
    }

    // Bentuk yang sah pada berkas yang memang tidak ada tetap dijawab selesai.
    for (const nilai of [undefined, null]) {
        const hasil = await ws.hapusTerjemahan(NOVEL, BAB, 'ja', { baseRevision: nilai });
        assert.equal(hasil.success, true, JSON.stringify({ nilai, hasil }));
        assert.equal(hasil.alreadyAbsent, true);
        assert.equal(hasil.deleted, false);
    }
});

test('delete tidak menuntut revisi sumber, dan itu memang kebijakannya', async (t) => {
    const ws = siapkan(t);
    const dibaca = await ws.bacaTerjemahan(NOVEL, BAB, 'en');

    // Sumbernya berubah sesudah tabel dibuka. Delete tidak merakit apa pun dari
    // sumber, jadi perubahan itu tidak membuat permintaannya salah sasaran.
    const sumberBaru = JSON.parse(JSON.stringify(NASKAH));
    sumberBaru[1].text = 'Sumber berubah.';
    ws.siapkanChapter(NOVEL, BAB, sumberBaru);

    const hasil = await ws.hapusTerjemahan(NOVEL, BAB, 'en', { baseRevision: dibaca.revision });
    assert.equal(hasil.success, true, hasil.message);
    assert.equal(fs.existsSync(jalur(ws, 'script.en.json')), false);
});

// ============================================================================
// Penjaga lama tetap berdiri
// ============================================================================

test('penjaga struktur, parity, dan field asing tetap bekerja di bawah gerbang baru', async (t) => {
    const ws = siapkan(t);
    const dibaca = await ws.bacaTerjemahan(NOVEL, BAB, 'en');
    const byteBahasa = fs.readFileSync(jalur(ws, 'script.en.json'));
    const revisi = { baseRevision: dibaca.revision, sourceRevision: dibaca.sourceRevision };

    const strukturRusak = await ws.simpanTerjemahan(NOVEL, BAB, 'en',
        [{ type: 'dialogue', text: 'a' }, null, { type: 'dialogue', text: 'c' }], revisi);
    assert.equal(strukturRusak.success, false);

    const jumlahBeda = await ws.simpanTerjemahan(NOVEL, BAB, 'en',
        terjemahanDari(NASKAH, '[EN]').slice(0, 2), revisi);
    assert.equal(jumlahBeda.success, false);

    const fieldAsing = terjemahanDari(NASKAH, '[EN]');
    fieldAsing[1].background = 'diam-diam-diganti.png';
    const asing = await ws.simpanTerjemahan(NOVEL, BAB, 'en', fieldAsing, revisi);
    assert.equal(asing.success, false);

    assert.deepEqual(fs.readFileSync(jalur(ws, 'script.en.json')), byteBahasa,
        'Tidak satu pun penolakan boleh menyentuh byte berkasnya.');

    // Kontrol: data yang sah tetap round-trip lengkap.
    const sah = await ws.simpanTerjemahan(NOVEL, BAB, 'en', terjemahanDari(NASKAH, '[EN-SAH]'), revisi);
    assert.equal(sah.success, true, sah.message);
    const kembali = await ws.bacaTerjemahan(NOVEL, BAB, 'en');
    assert.equal(kembali.translation[1].text, '[EN-SAH] Selamat datang.');
    assert.deepEqual(kembali.parityErrors, []);
    assert.equal(kembali.revision, sah.revision);
});

test('naskah yang masih memuat syarat tak terbaca tetap menahan save sumber', async (t) => {
    const ws = buatWorkspaceNovel();
    t.after(() => ws.bersihkan());
    ws.siapkanChapter(NOVEL, BAB, [
        { type: 'dialogue', text: 'Baik.' },
        { type: 'jump', target: 'rahasia', condition: 'tidak terbaca' }
    ]);
    const dibaca = await ws.baca(NOVEL, BAB);
    const sebelum = fs.readFileSync(jalur(ws, 'script.json'));

    const hasil = await ws.simpan(NOVEL, BAB, dibaca.data, { baseRevision: dibaca.revision });
    assert.equal(hasil.success, false);
    assert.ok(kodeMasalah(hasil).includes('KONDISI_TIDAK_TERBACA'), JSON.stringify(kodeMasalah(hasil)));
    assert.deepEqual(fs.readFileSync(jalur(ws, 'script.json')), sebelum);
});
