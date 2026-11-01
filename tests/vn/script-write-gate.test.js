// VN-01 (B): payload yang tidak dimengerti tidak boleh mengubah berkas lama.
//
// `normalizeScript()` tugasnya merapikan, dan karena itu ia diam terhadap apa pun
// yang tidak dimengertinya: root yang bukan array jadi `[]`, syarat yang tak terbaca
// jadi hilang. Itu wajar untuk sebuah normalizer, dan berbahaya persis ketika
// hasilnya langsung ditulis ke disk, karena "tidak dimengerti" berubah jadi
// "dihapus" tanpa satu pun pesan.
//
// Test ini memakai filesystem sungguhan di direktori sementara. Pertanyaan yang
// mau dijawab adalah "apakah berkas lamanya benar-benar utuh", dan itu tidak bisa
// dijawab kalau IO-nya diintersepsi.
const test = require('node:test');
const assert = require('node:assert/strict');
const { buatWorkspaceNovel } = require('./helpers/novel-crud-sandbox');

const NASKAH_SAH = [
    { type: 'phase', name: 'pembuka' },
    { type: 'dialogue', speaker: 'Rin', text: 'Halo.' }
];

function kodeMasalah(hasil) {
    return (hasil.issues || []).map(masalah => masalah.code);
}

test('naskah yang sah tetap tersimpan seperti biasa', async (t) => {
    const ws = buatWorkspaceNovel();
    t.after(() => ws.bersihkan());
    ws.siapkanChapter('Novel Uji', 'Chapter 1', NASKAH_SAH);

    const hasil = await ws.simpan('Novel Uji', 'Chapter 1', [
        { type: 'phase', name: 'pembuka' },
        { type: 'dialogue', speaker: 'Rin', text: 'Halo lagi.' }
    ]);

    assert.equal(hasil.success, true);
    assert.deepEqual(kodeMasalah(hasil), []);
    assert.match(ws.bacaMentah('Novel Uji', 'Chapter 1'), /Halo lagi\./);
});

test('payload yang bukan array tidak mengubah satu byte pun berkas lama', async (t) => {
    const ws = buatWorkspaceNovel();
    t.after(() => ws.bersihkan());
    ws.siapkanChapter('Novel Uji', 'Chapter 1', NASKAH_SAH);
    const sebelum = ws.bacaMentah('Novel Uji', 'Chapter 1');

    for (const payload of [{ oops: 'rusak' }, null, undefined, 'bukan array', 42]) {
        const hasil = await ws.simpan('Novel Uji', 'Chapter 1', payload);
        assert.equal(hasil.success, false, 'Payload ' + JSON.stringify(payload) + ' harus ditolak.');
        assert.ok(kodeMasalah(hasil).includes('ROOT_BUKAN_ARRAY'));
    }

    assert.equal(ws.bacaMentah('Novel Uji', 'Chapter 1'), sebelum);
});

test('syarat yang tidak terbaca ditolak, bukan diam-diam dibuang', async (t) => {
    const ws = buatWorkspaceNovel();
    t.after(() => ws.bersihkan());
    ws.siapkanChapter('Novel Uji', 'Chapter 1', NASKAH_SAH);
    const sebelum = ws.bacaMentah('Novel Uji', 'Chapter 1');

    const hasil = await ws.simpan('Novel Uji', 'Chapter 1', [
        { type: 'jump', target: 'rahasia', condition: 'not valid' }
    ]);

    assert.equal(hasil.success, false);
    assert.ok(kodeMasalah(hasil).includes('KONDISI_TIDAK_TERBACA'));
    assert.equal(ws.bacaMentah('Novel Uji', 'Chapter 1'), sebelum,
        'Kalau ini gagal, jump rahasianya tersimpan tanpa syarat sama sekali.');
});

test('entri rusak dan operator asing ditolak dengan lokasinya', async (t) => {
    const ws = buatWorkspaceNovel();
    t.after(() => ws.bersihkan());
    ws.siapkanChapter('Novel Uji', 'Chapter 1', NASKAH_SAH);
    const sebelum = ws.bacaMentah('Novel Uji', 'Chapter 1');

    const hasil = await ws.simpan('Novel Uji', 'Chapter 1', [
        { type: 'dialogue', text: 'Baik.' },
        null,
        { tanpaTipe: true },
        { type: 'set_var', name: 'skor', op: 'kalikan_saja', value: 1 },
        { type: 'choice', text: 'Pilih', choices: 'bukan array' }
    ]);

    assert.equal(hasil.success, false);
    assert.deepEqual(kodeMasalah(hasil), [
        'ENTRI_BUKAN_OBJEK', 'TIPE_HILANG', 'OPERATOR_SET_VAR_TIDAK_DIKENAL', 'CHOICE_TANPA_DAFTAR'
    ]);
    const posisi = hasil.issues.map(masalah => masalah.index);
    assert.deepEqual(posisi, [1, 2, 3, 4], 'Kreator harus tahu entri nomor berapa yang bermasalah.');
    assert.equal(ws.bacaMentah('Novel Uji', 'Chapter 1'), sebelum);
});

test('tipe entri yang belum dikenal tetap boleh disimpan dan isinya utuh', async (t) => {
    const ws = buatWorkspaceNovel();
    t.after(() => ws.bersihkan());
    ws.siapkanChapter('Novel Uji', 'Chapter 1', NASKAH_SAH);

    const hasil = await ws.simpan('Novel Uji', 'Chapter 1', [
        { type: 'dialogue', text: 'Sebelum extension.' },
        { type: 'teleport_dari_versi_depan', muatan: { versi: 2, data: [1, 2, 3] } }
    ]);

    assert.equal(hasil.success, true, 'Naskah dari versi lebih baru tidak boleh mengunci kreator.');
    assert.deepEqual(kodeMasalah(hasil), ['TIPE_TIDAK_DIKENAL']);

    const tersimpan = JSON.parse(ws.bacaMentah('Novel Uji', 'Chapter 1'));
    assert.deepEqual(tersimpan[1], { type: 'teleport_dari_versi_depan', muatan: { versi: 2, data: [1, 2, 3] } });
});

test('kotak isian teks tanpa variabel hanya diperingatkan, bukan ditolak', async (t) => {
    const ws = buatWorkspaceNovel();
    t.after(() => ws.bersihkan());
    ws.siapkanChapter('Novel Uji', 'Chapter 1', NASKAH_SAH);

    const hasil = await ws.simpan('Novel Uji', 'Chapter 1', [
        { type: 'choice', inputType: 'text', text: 'Siapa namamu?' }
    ]);

    assert.equal(hasil.success, true);
    assert.deepEqual(kodeMasalah(hasil), ['ISIAN_TANPA_VARIABEL']);
});

test('chapter dengan root rusak menolak dibuka, bukan tampil sebagai chapter kosong', async (t) => {
    const ws = buatWorkspaceNovel();
    t.after(() => ws.bersihkan());
    ws.siapkanChapter('Novel Uji', 'Chapter 1', '{"oops":"rusak"}');
    const sebelum = ws.bacaMentah('Novel Uji', 'Chapter 1');

    const hasil = await ws.baca('Novel Uji', 'Chapter 1');

    assert.equal(hasil.success, false,
        'Data [] akan tampil sebagai "chapter memang kosong", dan satu klik Simpan sesudahnya menimpa berkasnya.');
    assert.ok(kodeMasalah(hasil).includes('ROOT_BUKAN_ARRAY'));
    assert.equal(ws.bacaMentah('Novel Uji', 'Chapter 1'), sebelum);
});

test('chapter dengan satu entri bermasalah tetap bisa dibuka, tapi masalahnya ikut dilaporkan', async (t) => {
    const ws = buatWorkspaceNovel();
    t.after(() => ws.bersihkan());
    ws.siapkanChapter('Novel Uji', 'Chapter 1', [
        { type: 'dialogue', text: 'Baik.' },
        { type: 'jump', target: 'rahasia', condition: 'not valid' }
    ]);

    const hasil = await ws.baca('Novel Uji', 'Chapter 1');

    assert.equal(hasil.success, true, 'Kreator justru perlu membukanya untuk memperbaiki.');
    assert.ok(kodeMasalah(hasil).includes('KONDISI_TIDAK_TERBACA'));
});

// Kasus paling licin dari seluruh gerbang ini, dan yang paling gampang dikira
// sudah beres: peringatan saat membuka TIDAK menjaga naskah.
//
// Normalisasi membuang syarat yang tidak terbaca sebelum editor melihatnya, jadi
// payload yang kembali dari editor tidak lagi membawa buktinya. Gerbang tulis
// memeriksa payload, tidak menemukan apa-apa yang salah, dan menyimpan. Hasilnya:
// membuka lalu menyimpan chapter sama dengan perintah menghapus syarat itu,
// padahal kreator tidak pernah memutuskannya.
test('buka lalu simpan tanpa perbaikan tidak boleh menghapus syarat dari disk', async (t) => {
    const ws = buatWorkspaceNovel();
    t.after(() => ws.bersihkan());
    ws.siapkanChapter('Novel Uji', 'Chapter 1', [
        { type: 'dialogue', text: 'Baik.' },
        { type: 'dialogue', text: 'Rahasia', condition: 'syarat rusak' }
    ]);
    const sebelum = ws.bacaMentah('Novel Uji', 'Chapter 1');

    const dibuka = await ws.baca('Novel Uji', 'Chapter 1');
    assert.equal(dibuka.success, true, 'Chapter tetap harus bisa dibuka untuk diperiksa.');
    assert.equal(dibuka.data[1].condition, undefined,
        'Editor memang menerima bentuk yang sudah dinormalisasi; itulah sumber masalahnya.');

    // Persis yang dilakukan editor: kirim balik apa yang tadi diterimanya.
    const hasil = await ws.simpan('Novel Uji', 'Chapter 1', dibuka.data);

    assert.equal(hasil.success, false, 'Menyimpan tanpa memperbaiki tidak boleh dianggap persetujuan.');
    assert.ok(kodeMasalah(hasil).includes('KONDISI_TIDAK_TERBACA'));
    assert.match(hasil.message, /script\.json/,
        'Pesannya harus menyebut di mana syaratnya bisa diperbaiki.');
    assert.equal(ws.bacaMentah('Novel Uji', 'Chapter 1'), sebelum);
});

test('sesudah syaratnya diperbaiki di berkas, chapter bisa disimpan lagi', async (t) => {
    const ws = buatWorkspaceNovel();
    t.after(() => ws.bersihkan());
    ws.siapkanChapter('Novel Uji', 'Chapter 1', [
        { type: 'dialogue', text: 'Baik.' },
        { type: 'dialogue', text: 'Rahasia', condition: 'syarat rusak' }
    ]);
    assert.equal((await ws.simpan('Novel Uji', 'Chapter 1', NASKAH_SAH)).success, false);

    // Kreator memperbaiki syaratnya langsung di berkas, seperti yang diminta pesan.
    ws.siapkanChapter('Novel Uji', 'Chapter 1', [
        { type: 'dialogue', text: 'Baik.' },
        { type: 'dialogue', text: 'Rahasia', condition: { var: 'kunci', op: '==', value: 1 } }
    ]);

    const hasil = await ws.simpan('Novel Uji', 'Chapter 1', NASKAH_SAH);
    assert.equal(hasil.success, true, hasil.message);
});

// Menahan save selama berkasnya masih rusak cuma menutup separuh jalur pemulihan.
// Separuh sisanya: sesudah kreator memperbaiki script.json, jendela editor yang
// masih memegang isi LAMA belum tahu apa-apa. Satu klik Simpan dari sana menimpa
// hasil perbaikan yang baru saja dibuat, dan gerbang disk mempersilakannya karena
// berkasnya memang sudah bersih.
//
// Ini bukan cuma soal syarat rusak. Setiap perubahan dari luar editor, entah dari
// jendela lain, editor teks, atau git, punya lubang yang sama.
test('payload dari versi disk yang sudah basi ditolak, bukan menimpa perbaikan', async (t) => {
    const ws = buatWorkspaceNovel();
    t.after(() => ws.bersihkan());
    ws.siapkanChapter('Novel Uji', 'Chapter 1', [
        { type: 'dialogue', text: 'Baik.' },
        { type: 'dialogue', text: 'Rahasia', condition: 'syarat rusak' }
    ]);

    // 1. Editor membuka chapternya. Payloadnya sudah kehilangan syarat itu.
    const dibuka = await ws.baca('Novel Uji', 'Chapter 1');
    const revisiSaatDibuka = dibuka.revision;
    assert.ok(revisiSaatDibuka, 'Handler baca harus memberi tahu versi apa yang dibacanya.');

    // 2. Simpan pertama ditolak gerbang disk.
    const ditolak = await ws.simpan('Novel Uji', 'Chapter 1', dibuka.data, { baseRevision: revisiSaatDibuka });
    assert.equal(ditolak.success, false);

    // 3. Kreator memperbaiki syaratnya langsung di berkas, seperti diminta pesannya.
    ws.siapkanChapter('Novel Uji', 'Chapter 1', [
        { type: 'dialogue', text: 'Baik.' },
        { type: 'dialogue', text: 'Rahasia', condition: { var: 'kunci', op: '==', value: 1 } }
    ]);
    const setelahDiperbaiki = ws.bacaMentah('Novel Uji', 'Chapter 1');

    // 4. Jendela editor yang belum dimuat ulang menekan Simpan.
    const basi = await ws.simpan('Novel Uji', 'Chapter 1', dibuka.data, { baseRevision: revisiSaatDibuka });

    assert.equal(basi.success, false, 'Payload yang lahir dari versi lama tidak boleh menimpa yang baru.');
    assert.ok(kodeMasalah(basi).includes('REVISI_BERUBAH'));
    assert.match(basi.message, /muat ulang/i, 'Pesannya harus menyebut apa yang harus dilakukan.');
    assert.equal(ws.bacaMentah('Novel Uji', 'Chapter 1'), setelahDiperbaiki,
        'Hasil perbaikan kreator harus utuh.');
});

test('sesudah dimuat ulang, chapter yang sudah diperbaiki bisa disimpan', async (t) => {
    const ws = buatWorkspaceNovel();
    t.after(() => ws.bersihkan());
    ws.siapkanChapter('Novel Uji', 'Chapter 1', [
        { type: 'dialogue', text: 'Rahasia', condition: { var: 'kunci', op: '==', value: 1 } }
    ]);

    const dimuatUlang = await ws.baca('Novel Uji', 'Chapter 1');
    const disunting = dimuatUlang.data.concat([{ type: 'dialogue', text: 'Baris baru.' }]);
    const hasil = await ws.simpan('Novel Uji', 'Chapter 1', disunting, {
        baseRevision: dimuatUlang.revision
    });

    assert.equal(hasil.success, true, hasil.message);
    assert.notEqual(hasil.revision, dimuatUlang.revision, 'Isinya berubah, jadi revisinya juga.');
    assert.equal(hasil.revision, await ws.revisiDisk('Novel Uji', 'Chapter 1'),
        'Revisi yang dikembalikan harus revisi berkas SESUDAH penulisan.');

    // Simpan kedua memakai revisi dari respons pertama, tanpa memuat ulang.
    const lagi = await ws.simpan('Novel Uji', 'Chapter 1', disunting.concat([{ type: 'dialogue', text: 'Lagi.' }]), {
        baseRevision: hasil.revision
    });
    assert.equal(lagi.success, true, lagi.message);
});

test('simpan tanpa menyebut revisi ditolak bila berkasnya sudah ada', async (t) => {
    const ws = buatWorkspaceNovel();
    t.after(() => ws.bersihkan());
    ws.siapkanChapter('Novel Uji', 'Chapter 1', NASKAH_SAH);
    const sebelum = ws.bacaMentah('Novel Uji', 'Chapter 1');

    const hasil = await ws.simpan('Novel Uji', 'Chapter 1', NASKAH_SAH, { baseRevision: undefined });

    assert.equal(hasil.success, false);
    assert.ok(kodeMasalah(hasil).includes('REVISI_TIDAK_DISERTAKAN'));
    assert.equal(ws.bacaMentah('Novel Uji', 'Chapter 1'), sebelum);
});

test('chapter baru yang belum punya berkas boleh disimpan tanpa revisi', async (t) => {
    const ws = buatWorkspaceNovel();
    t.after(() => ws.bersihkan());
    ws.siapkanChapterKosong('Novel Uji', 'Chapter Baru');

    const hasil = await ws.simpan('Novel Uji', 'Chapter Baru', NASKAH_SAH, { baseRevision: undefined });

    assert.equal(hasil.success, true, hasil.message);
    assert.ok(hasil.revision);
});

test('berkas yang lenyap di luar editor tidak dibuat ulang diam-diam', async (t) => {
    const ws = buatWorkspaceNovel();
    t.after(() => ws.bersihkan());
    ws.siapkanChapter('Novel Uji', 'Chapter 1', NASKAH_SAH);
    const revisiLama = await ws.revisiDisk('Novel Uji', 'Chapter 1');

    ws.hapusChapter('Novel Uji', 'Chapter 1');

    const hasil = await ws.simpan('Novel Uji', 'Chapter 1', NASKAH_SAH, { baseRevision: revisiLama });
    assert.equal(hasil.success, false, 'Berkas yang dibaca editor sudah tidak ada lagi.');
    assert.ok(kodeMasalah(hasil).includes('REVISI_BERUBAH'));
});

test('chapter yang belum punya script.json tetap dibaca sebagai kosong', async (t) => {
    const ws = buatWorkspaceNovel();
    t.after(() => ws.bersihkan());

    const hasil = await ws.baca('Novel Uji', 'Chapter Baru');

    assert.equal(hasil.success, true);
    assert.deepEqual(hasil.data, []);
});
