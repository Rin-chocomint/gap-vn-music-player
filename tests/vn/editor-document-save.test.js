// VN-01 (A): acknowledgement save naskah kreator.
//
// Inti kontraknya satu kalimat: yang boleh dicap "bersih" adalah dokumen yang
// BENAR-BENAR dikirim ke disk, bukan apa pun yang kebetulan ada di editor ketika
// IPC selesai. Jendela antara keduanya nyata: save chapter besar lewat IPC bisa
// makan waktu, dan selama itu kreator masih bisa mengetik, pindah chapter, atau
// memuat ulang chapter yang sama.
//
// Kalau acknowledgement-nya meleset, kerusakannya diam: tidak ada error, tidak ada
// notifikasi, cuma konfirmasi "ada perubahan belum disimpan" yang berhenti muncul
// padahal perubahannya memang belum tersimpan.
const test = require('node:test');
const assert = require('node:assert/strict');
const { buatEditorNaskah } = require('./helpers/editor-sandbox');

const NASKAH_AWAL = [{ type: 'dialogue', speaker: 'Rin', text: 'Sebelum save.' }];
const NASKAH_DIKIRIM = [{ type: 'dialogue', speaker: 'Rin', text: 'Isi yang dikirim.' }];
const NASKAH_DIKETIK = [{ type: 'dialogue', speaker: 'Rin', text: 'Diketik saat save berjalan.' }];

function editorSiap(opsi) {
    const editor = buatEditorNaskah(Object.assign({ isiAwal: NASKAH_AWAL }, opsi));
    editor.tandaiTersimpan();
    return editor;
}

test('payload yang dikirim adalah isi editor saat tombol ditekan', async () => {
    const editor = editorSiap();
    editor.ketik(NASKAH_DIKIRIM);

    const simpan = editor.mulaiSimpan();
    editor.ketik(NASKAH_DIKETIK);

    assert.equal(editor.permintaanIpc[0].channel, 'save-script-content');
    assert.deepEqual(editor.payloadTerkirim().scriptContent, NASKAH_DIKIRIM);

    editor.selesaikanSave();
    assert.equal(await simpan, true);
});

test('ketikan selama save berjalan tetap kotor sesudah save sukses', async () => {
    const editor = editorSiap();
    editor.ketik(NASKAH_DIKIRIM);

    const simpan = editor.mulaiSimpan();
    editor.ketik(NASKAH_DIKETIK);
    editor.selesaikanSave();
    await simpan;

    assert.equal(editor.dirty(), true,
        'Disk berisi NASKAH_DIKIRIM sementara editor berisi NASKAH_DIKETIK, jadi masih kotor.');
});

test('baseline bersih persis sama dengan isi yang tersimpan di disk', async () => {
    const editor = editorSiap();
    editor.ketik(NASKAH_DIKIRIM);

    const simpan = editor.mulaiSimpan();
    editor.ketik(NASKAH_DIKETIK);
    editor.selesaikanSave();
    await simpan;

    // Undo sampai kembali ke isi yang tadi tersimpan: menurut disk tidak ada
    // perubahan lagi, jadi konfirmasi "belum disimpan" tidak boleh muncul.
    editor.ketik(NASKAH_DIKIRIM);
    assert.equal(editor.dirty(), false);
});

test('save yang gagal tidak menandai naskah bersih', async () => {
    const editor = editorSiap();
    editor.ketik(NASKAH_DIKIRIM);

    const simpan = editor.mulaiSimpan();
    editor.gagalkanSave('Disk penuh.');

    assert.equal(await simpan, false);
    assert.equal(editor.dirty(), true);
    assert.ok(editor.notifikasi.some(n => n.jenis === 'error'));
});

test('save chapter lain tidak menandai chapter yang sedang dibuka bersih', async () => {
    const editor = editorSiap({ chapter: 'Chapter 1' });
    editor.ketik(NASKAH_DIKIRIM);

    const simpan = editor.mulaiSimpan();

    // Kreator pindah ke chapter lain selagi save chapter pertama menggantung,
    // lalu menyunting chapter baru itu.
    const naskahChapterDua = [{ type: 'dialogue', text: 'Chapter dua, isi asli.' }];
    editor.bukaChapterLain('Chapter 2', naskahChapterDua);
    editor.ketik([{ type: 'dialogue', text: 'Chapter dua, baru disunting.' }]);
    assert.equal(editor.dirty(), true);

    editor.selesaikanSave();
    await simpan;

    assert.equal(editor.dirty(), true,
        'Yang tersimpan adalah Chapter 1; suntingan Chapter 2 tidak ikut jadi bersih.');
});

test('muat ulang chapter yang sama saat save menggantung tidak mewarisi baseline lama', async () => {
    const editor = editorSiap({ chapter: 'Chapter 1' });
    editor.ketik(NASKAH_DIKIRIM);

    const simpan = editor.mulaiSimpan();

    // Identitas chapter-nya sama persis, tapi dokumen di editor sudah diganti
    // pemuatan baru. Baseline milik payload lama tidak berlaku untuk isi ini.
    editor.muatUlangChapter([{ type: 'dialogue', text: 'Hasil muat ulang.' }]);
    editor.ketik([{ type: 'dialogue', text: 'Disunting sesudah muat ulang.' }]);

    editor.selesaikanSave();
    await simpan;

    assert.equal(editor.dirty(), true);
});

test('menyimpan saat editor belum memegang chapter ini ditolak tanpa IPC', async () => {
    const editor = editorSiap();
    editor.sandbox._scriptLoadedChapter = null;

    const hasil = await editor.mulaiSimpan();

    assert.equal(hasil, undefined);
    assert.equal(editor.permintaanIpc.length, 0, 'Naskah di disk tidak boleh tersentuh.');
    assert.ok(editor.notifikasi.some(n => n.jenis === 'error'));
});
