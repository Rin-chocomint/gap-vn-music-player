// VN-01 (C): terjemahan tidak boleh mengubah jalan cerita.
//
// Runtime memuat `script.<kode>.json` sebagai naskah UTUH, bukan sebagai lapisan
// teks di atas dasarnya. Artinya apa pun yang berbeda di berkas itu benar-benar
// dijalankan: satu `jump` yang diubah mengirim pemain bahasa tersebut ke cabang
// yang lain, satu `set_var` yang diubah memberinya nilai variabel yang lain.
//
// Tidak ada satu pun tampilan di editor yang memperlihatkan perbedaan itu, dan
// pemeriksaan lama cuma menghitung jumlah entri dan jumlah opsi. Jadi perubahan
// sebesar apa pun bisa lewat asal jumlahnya cocok.
const test = require('node:test');
const assert = require('node:assert/strict');
const { buatWorkspaceNovel } = require('./helpers/novel-crud-sandbox');

const NASKAH_DASAR = [
    { type: 'choice', text: 'Menyapa duluan?', choices: [{ text: 'Sapa', jump: 'akrab' }, { text: 'Diam', jump: 'kaku' }] },
    { type: 'set_var', name: 'kepercayaan', op: '=', value: 1 },
    { type: 'dialogue', speaker: 'Rin', text: 'Selamat datang.', background: 'aman.png' }
];

function terjemahanSah() {
    const salinan = JSON.parse(JSON.stringify(NASKAH_DASAR));
    salinan[0].text = 'Say hello first?';
    salinan[0].choices[0].text = 'Say hello';
    salinan[0].choices[1].text = 'Stay quiet';
    salinan[2].speaker = 'Rin';
    salinan[2].text = 'Welcome.';
    return salinan;
}

function siapkan(t) {
    const ws = buatWorkspaceNovel();
    t.after(() => ws.bersihkan());
    ws.siapkanChapter('Novel Uji', 'Chapter 1', NASKAH_DASAR);
    return ws;
}

test('terjemahan yang hanya mengubah teks tersimpan seperti biasa', async (t) => {
    const ws = siapkan(t);

    const hasil = await ws.simpanTerjemahan('Novel Uji', 'Chapter 1', 'en', terjemahanSah());

    assert.equal(hasil.success, true);
    const tersimpan = JSON.parse(ws.bacaTerjemahanMentah('Novel Uji', 'Chapter 1', 'en'));
    assert.equal(tersimpan[2].text, 'Welcome.');
    assert.equal(tersimpan[0].choices[0].jump, 'akrab', 'Alurnya tetap milik naskah dasar.');
});

test('terjemahan yang mengubah tujuan pilihan ditolak', async (t) => {
    const ws = siapkan(t);
    const nakal = terjemahanSah();
    nakal[0].choices[0].jump = 'kaku';

    const hasil = await ws.simpanTerjemahan('Novel Uji', 'Chapter 1', 'en', nakal);

    assert.equal(hasil.success, false);
    assert.ok(hasil.parityErrors.some(pesan => /opsi #0.*"jump"/.test(pesan)), hasil.message);
    assert.equal(ws.adaTerjemahan('Novel Uji', 'Chapter 1', 'en'), false,
        'Berkas terjemahannya tidak boleh sempat tertulis.');
});

test('terjemahan yang mengubah nilai variabel ditolak', async (t) => {
    const ws = siapkan(t);
    const nakal = terjemahanSah();
    nakal[1].value = 999;

    const hasil = await ws.simpanTerjemahan('Novel Uji', 'Chapter 1', 'en', nakal);

    assert.equal(hasil.success, false);
    assert.ok(hasil.parityErrors.some(pesan => /Entri #1.*"value"/.test(pesan)), hasil.message);
});

test('terjemahan yang mengubah aset ditolak', async (t) => {
    const ws = siapkan(t);
    const nakal = terjemahanSah();
    nakal[2].background = 'salah.png';

    const hasil = await ws.simpanTerjemahan('Novel Uji', 'Chapter 1', 'en', nakal);

    assert.equal(hasil.success, false);
    assert.ok(hasil.parityErrors.some(pesan => /Entri #2.*"background"/.test(pesan)), hasil.message);
});

test('field dasar yang dihilangkan dari terjemahan juga ditolak', async (t) => {
    const ws = siapkan(t);
    const nakal = terjemahanSah();
    delete nakal[2].background;

    const hasil = await ws.simpanTerjemahan('Novel Uji', 'Chapter 1', 'en', nakal);

    assert.equal(hasil.success, false);
    assert.ok(hasil.parityErrors.some(pesan => /Entri #2.*"background"/.test(pesan)), hasil.message);
});

test('terjemahan yang ditolak tidak menimpa berkas terjemahan yang sudah ada', async (t) => {
    const ws = siapkan(t);
    await ws.simpanTerjemahan('Novel Uji', 'Chapter 1', 'en', terjemahanSah());
    const sebelum = ws.bacaTerjemahanMentah('Novel Uji', 'Chapter 1', 'en');

    const nakal = terjemahanSah();
    nakal[0].choices[1].jump = 'akrab';
    const hasil = await ws.simpanTerjemahan('Novel Uji', 'Chapter 1', 'en', nakal);

    assert.equal(hasil.success, false);
    assert.equal(ws.bacaTerjemahanMentah('Novel Uji', 'Chapter 1', 'en'), sebelum);
});

test('urutan kunci yang berbeda bukan perubahan makna', async (t) => {
    const ws = siapkan(t);
    const ditulisTangan = terjemahanSah();
    // Penerjemah yang menyunting berkasnya sendiri sering menuliskan ulang urutan
    // kuncinya. Itu bukan alasan untuk menolak.
    ditulisTangan[2] = { background: 'aman.png', text: 'Welcome.', speaker: 'Rin', type: 'dialogue' };

    const hasil = await ws.simpanTerjemahan('Novel Uji', 'Chapter 1', 'en', ditulisTangan);

    assert.equal(hasil.success, true, hasil.message);
});

test('membuka terjemahan yang sudah terlanjur menyimpang ikut melaporkannya', async (t) => {
    const ws = siapkan(t);
    const nakal = terjemahanSah();
    nakal[0].choices[0].jump = 'kaku';
    nakal[1].value = 999;
    // Ditulis langsung ke disk, melewati handler: begini rupanya berkas hasil
    // suntingan tangan atau impor dari luar.
    ws.siapkanTerjemahan('Novel Uji', 'Chapter 1', 'en', nakal);

    const hasil = await ws.bacaTerjemahan('Novel Uji', 'Chapter 1', 'en');

    assert.equal(hasil.success, true, 'Tetap bisa dibuka supaya bisa diperbaiki.');
    assert.equal(hasil.parityErrors.length, 2);
    assert.ok(hasil.parityErrors.some(pesan => /"jump"/.test(pesan)));
    assert.ok(hasil.parityErrors.some(pesan => /"value"/.test(pesan)));
});

// Parity menghitung jumlah opsi, allowlist membandingkan field antar-objek. Dua
// pemeriksaan yang sama-sama menelusuri opsi SEBAGAI OBJEK, jadi keduanya melewati
// begitu saja opsi yang bukan objek. `choices: [null]` punya jumlah yang sama persis
// dan tidak punya field untuk dibandingkan, jadi ia lolos keduanya.
//
// Akibatnya baru terasa jauh dari sini: `normalizeScript()` yang dipakai loader
// runtime melempar TypeError saat membaca `choice.condition`, dan novelnya gagal
// dimuat dalam bahasa itu.
test('opsi yang bukan objek ditolak, bukan dilewati', async (t) => {
    const ws = siapkan(t);

    const hasil = await ws.simpanTerjemahan('Novel Uji', 'Chapter 1', 'en', [
        { type: 'choice', text: 'Menyapa duluan?', choices: [null, { text: 'Stay quiet', jump: 'kaku' }] },
        { type: 'set_var', name: 'kepercayaan', op: '=', value: 1 },
        { type: 'dialogue', speaker: 'Rin', text: 'Welcome.', background: 'aman.png' }
    ]);

    assert.equal(hasil.success, false);
    assert.equal(ws.adaTerjemahan('Novel Uji', 'Chapter 1', 'en'), false);
});

test('terjemahan yang tersimpan selalu bisa dinormalisasi loader runtime', async (t) => {
    const ws = siapkan(t);
    const { normalizeScript } = require(require('node:path').join(
        require('./helpers/paths').engineDir, 'schema-validator.js'));

    const payloadNakal = [
        [{ type: 'choice', text: 'x', choices: [null] }, { type: 'set_var', name: 'kepercayaan', op: '=', value: 1 }, { type: 'dialogue', speaker: 'Rin', text: 'y', background: 'aman.png' }],
        ['bukan entri', { type: 'set_var', name: 'kepercayaan', op: '=', value: 1 }, { type: 'dialogue', speaker: 'Rin', text: 'y', background: 'aman.png' }],
        [null, null, null]
    ];

    for (const payload of payloadNakal) {
        const hasil = await ws.simpanTerjemahan('Novel Uji', 'Chapter 1', 'en', payload);
        assert.equal(hasil.success, false, 'Payload ' + JSON.stringify(payload).slice(0, 40) + ' harus ditolak.');
    }

    // Yang sah tetap lewat, dan hasilnya benar-benar dapat dimuat.
    const sah = await ws.simpanTerjemahan('Novel Uji', 'Chapter 1', 'en', terjemahanSah());
    assert.equal(sah.success, true, sah.message);
    const dariDisk = JSON.parse(ws.bacaTerjemahanMentah('Novel Uji', 'Chapter 1', 'en'));
    assert.doesNotThrow(() => normalizeScript(dariDisk));
});

test('jumlah entri yang tidak sejajar tetap ditolak seperti sebelumnya', async (t) => {
    const ws = siapkan(t);

    const hasil = await ws.simpanTerjemahan('Novel Uji', 'Chapter 1', 'en', terjemahanSah().slice(0, 2));

    assert.equal(hasil.success, false);
    assert.ok(hasil.parityErrors.some(pesan => /Jumlah entri beda/.test(pesan)), hasil.message);
});
