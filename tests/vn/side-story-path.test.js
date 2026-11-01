// VN-01 (F14): satu resolver identitas chapter untuk baca, simpan, dan terjemahan.
//
// UI memakai `SideStories/<nama>` sebagai identitas canonical side story, dan
// `path-utils.js` sudah lama punya resolver yang mengerti bentuk itu. Endpoint
// naskah dan terjemahan justru memvalidasinya sebagai satu nama folder, jadi
// setiap slash dipantulkan sebagai "nama chapter tidak valid".
//
// Yang dijaga di sini ada dua sekaligus, dan yang kedua justru lebih penting:
// side story yang sah berhasil, dan pelonggaran itu TIDAK membuka traversal.
// Memperbaiki yang pertama dengan menerima path bebas adalah cara paling gampang
// merusak yang kedua.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buatWorkspaceNovel } = require('./helpers/novel-crud-sandbox');

const NASKAH = [
    { type: 'phase', name: 'pembuka' },
    { type: 'dialogue', speaker: 'Rin', text: 'Cerita sampingan.' }
];

function siapkan(t) {
    const ws = buatWorkspaceNovel();
    t.after(() => ws.bersihkan());
    ws.siapkanChapter('Novel Uji', path.join('SideStories', 'Malam Terakhir'), NASKAH);
    return ws;
}

test('naskah side story bisa dibaca dengan identitas canonical-nya', async (t) => {
    const ws = siapkan(t);

    const hasil = await ws.baca('Novel Uji', 'SideStories/Malam Terakhir');

    assert.equal(hasil.success, true, hasil.message);
    assert.equal(hasil.data.length, 2);
    assert.equal(hasil.data[1].text, 'Cerita sampingan.');
});

test('naskah side story bisa disimpan ke berkasnya sendiri', async (t) => {
    const ws = siapkan(t);

    const hasil = await ws.simpan('Novel Uji', 'SideStories/Malam Terakhir', [
        { type: 'phase', name: 'pembuka' },
        { type: 'dialogue', speaker: 'Rin', text: 'Sudah disunting.' }
    ]);

    assert.equal(hasil.success, true, hasil.message);
    const berkas = path.join(ws.akar, 'Novel Uji', 'SideStories', 'Malam Terakhir', 'script.json');
    assert.match(fs.readFileSync(berkas, 'utf8'), /Sudah disunting\./);
});

test('terjemahan side story ikut memakai resolver yang sama', async (t) => {
    const ws = siapkan(t);
    const terjemahan = JSON.parse(JSON.stringify(NASKAH));
    terjemahan[1].text = 'A side story.';

    const simpan = await ws.simpanTerjemahan('Novel Uji', 'SideStories/Malam Terakhir', 'en', terjemahan);
    assert.equal(simpan.success, true, simpan.message);

    const baca = await ws.bacaTerjemahan('Novel Uji', 'SideStories/Malam Terakhir', 'en');
    assert.equal(baca.success, true, baca.message);
    assert.equal(baca.translation[1].text, 'A side story.');

    const berkas = path.join(ws.akar, 'Novel Uji', 'SideStories', 'Malam Terakhir', 'script.en.json');
    assert.equal(fs.existsSync(berkas), true);
});

test('backslash juga diterima sebagai pemisah side story', async (t) => {
    const ws = siapkan(t);

    const hasil = await ws.baca('Novel Uji', 'SideStories\\Malam Terakhir');

    assert.equal(hasil.success, true, hasil.message);
    assert.equal(hasil.data.length, 2);
});

test('judul dengan spasi dan huruf non-ASCII tetap bekerja', async (t) => {
    const ws = buatWorkspaceNovel();
    t.after(() => ws.bersihkan());
    ws.siapkanChapter('Novel Uji', path.join('SideStories', 'Bab Sisipan 夜明け'), NASKAH);

    const hasil = await ws.baca('Novel Uji', 'SideStories/Bab Sisipan 夜明け');

    assert.equal(hasil.success, true, hasil.message);
    assert.equal(hasil.data.length, 2);
});

test('traversal tetap ditolak, dan tidak ada berkas yang lahir di luar root', async (t) => {
    const ws = buatWorkspaceNovel();
    t.after(() => ws.bersihkan());
    ws.siapkanChapter('Novel Uji', 'Chapter 1', NASKAH);

    const identitasJahat = [
        '../../keluar',
        'SideStories/../../keluar',
        'SideStories/..',
        'Sub/Folder/Lagi',
        '/absolut',
        'C:/Windows/System32'
    ];

    for (const chapter of identitasJahat) {
        const baca = await ws.baca('Novel Uji', chapter);
        assert.equal(baca.success, false, 'Baca "' + chapter + '" harus ditolak.');

        const simpan = await ws.simpan('Novel Uji', chapter, NASKAH);
        assert.equal(simpan.success, false, 'Simpan "' + chapter + '" harus ditolak.');

        const terjemahan = await ws.simpanTerjemahan('Novel Uji', chapter, 'en', NASKAH);
        assert.equal(terjemahan.success, false, 'Terjemahan "' + chapter + '" harus ditolak.');
    }

    // Tidak boleh ada apa pun yang tercipta di luar akar workspace uji. Yang paling
    // gampang terlewat bukan errornya, melainkan berkas yang terlanjur tertulis
    // sebelum errornya muncul.
    const induk = path.dirname(ws.akar);
    const nyasar = fs.readdirSync(induk).filter(nama => /^keluar|^absolut/.test(nama));
    assert.deepEqual(nyasar, [], 'Ada berkas yang lolos ke luar root: ' + nyasar.join(', '));
    assert.ok(induk.startsWith(path.resolve(os.tmpdir())));
});

test('nama chapter biasa tetap tidak boleh mengandung slash', async (t) => {
    const ws = siapkan(t);

    const hasil = await ws.baca('Novel Uji', 'Bukan Side/Story');

    assert.equal(hasil.success, false,
        'Hanya SideStories/<nama> yang sah bertingkat; sisanya tetap satu komponen.');
});
