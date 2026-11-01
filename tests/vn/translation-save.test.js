// VN-01 (A): acknowledgement save terjemahan.
//
// Kontraknya sama dengan jalur simpan naskah, dan cacatnya juga sama: baseline
// bersihnya dulu dibaca dari kolom SESUDAH IPC selesai, jadi ketikan yang masuk
// selagi save berjalan ikut tercap bersih. Bedanya cuma taruhannya lebih halus:
// penerjemah biasanya mengetik terus-menerus, jadi jendela itu justru sering kena.
const test = require('node:test');
const assert = require('node:assert/strict');
const { buatEditorTerjemahan } = require('./helpers/translation-dom');

const NASKAH_DASAR = [
    { type: 'phase', name: 'pembuka' },
    { type: 'dialogue', speaker: 'Rin', text: 'Selamat datang.' },
    { type: 'dialogue', speaker: 'Rin', text: 'Duduklah dulu.' }
];

async function editorSiap(opsi) {
    const editor = buatEditorTerjemahan(Object.assign({
        naskahDasar: NASKAH_DASAR,
        bahasa: ['en']
    }, opsi));
    await editor.buka();
    return editor;
}

test('view terjemahan terisi dari naskah dasar', async () => {
    const editor = await editorSiap();
    try {
        // speaker + text untuk dua dialogue: empat baris yang bisa diterjemahkan.
        assert.equal(editor.kolom(0).placeholder, 'Rin');
        assert.equal(editor.kolom(1).placeholder, 'Selamat datang.');
        assert.equal(editor.dirty(), false);
    } finally {
        editor.tutup();
    }
});

test('payload berisi isi kolom saat tombol Simpan ditekan', async () => {
    const editor = await editorSiap();
    try {
        editor.ketikDi(1, 'Welcome.');
        const simpan = editor.mulaiSimpan();

        const payload = editor.payloadTerkirim();
        assert.equal(payload.lang, 'en');
        assert.equal(payload.chapterName, 'Chapter 1');
        assert.equal(payload.scriptContent[1].text, 'Welcome.');

        editor.selesaikanSave();
        assert.equal(await simpan, true);
    } finally {
        editor.tutup();
    }
});

test('ketikan selama save berjalan tetap kotor sesudah save sukses', async () => {
    const editor = await editorSiap();
    try {
        editor.ketikDi(1, 'Welcome.');

        const simpan = editor.mulaiSimpan();
        editor.ketikDi(3, 'Have a seat.');
        editor.selesaikanSave();
        await simpan;

        assert.equal(editor.dirty(), true,
            'Baris kedua diketik sesudah payload dikirim, jadi belum ada di disk.');
    } finally {
        editor.tutup();
    }
});

test('baseline bersih persis isi yang tersimpan', async () => {
    const editor = await editorSiap();
    try {
        editor.ketikDi(1, 'Welcome.');

        const simpan = editor.mulaiSimpan();
        editor.ketikDi(3, 'Have a seat.');
        editor.selesaikanSave();
        await simpan;

        // Urungkan ketikan yang belum sempat tersimpan: menurut disk tidak ada beda lagi.
        editor.ketikDi(3, '');
        assert.equal(editor.dirty(), false);
    } finally {
        editor.tutup();
    }
});

test('save yang gagal tidak menandai terjemahan bersih', async () => {
    const editor = await editorSiap();
    try {
        editor.ketikDi(1, 'Welcome.');

        const simpan = editor.mulaiSimpan();
        editor.gagalkanSave('Disk penuh.');

        assert.equal(await simpan, false);
        assert.equal(editor.dirty(), true);
        assert.ok(editor.notifikasi.some(n => n.jenis === 'error'));
    } finally {
        editor.tutup();
    }
});

test('bahasa yang baru ditulis ke disk tetap muncul di tab', async () => {
    const editor = await editorSiap({ bahasa: [] });
    try {
        // Tanpa bahasa apa pun, tabelnya belum ada. Tambah lewat UI seperti kreator.
        editor.win.document.getElementById('trans-add-lang').click();
        const isian = editor.win.document.getElementById('trans-new-lang');
        isian.value = 'ja';
        editor.win.document.getElementById('trans-add-confirm').click();
        await new Promise(lanjut => setImmediate(lanjut));

        editor.ketikDi(1, 'Youkoso.');
        const simpan = editor.mulaiSimpan();
        editor.selesaikanSave();
        await simpan;

        assert.deepEqual(editor.tabBahasa(), ['ja']);
    } finally {
        editor.tutup();
    }
});

// Guard identitas pertama cuma memagari `_inputBaseline`. Pembaruan daftar bahasa
// dan `renderTabs()` sesudahnya tidak ikut dipagari, jadi save milik chapter lama
// masih bisa menyuntikkan tab bahasa ke chapter yang sekarang terbuka.
//
// Akibatnya bukan sekadar tab nyasar: tab itu mengaku ada terjemahan yang di chapter
// ini tidak pernah dibuat, dan mengkliknya membuka tabel kosong yang terasa seperti
// terjemahan yang hilang.
test('save chapter lama tidak menambah tab bahasa ke chapter yang sedang dibuka', async () => {
    const editor = await editorSiap({
        bahasa: ['en'],
        bahasaPerChapter: { 'Chapter 1': ['en'], 'Chapter 2': ['ja'] }
    });
    try {
        editor.ketikDi(1, 'Welcome.');
        const simpan = editor.mulaiSimpan();

        await editor.pindahChapter('Chapter 2');
        assert.deepEqual(editor.tabBahasa(), ['ja']);

        editor.selesaikanSave();
        await simpan;

        assert.deepEqual(editor.tabBahasa(), ['ja'],
            'Yang tersimpan adalah bahasa en milik Chapter 1, bukan milik chapter ini.');
    } finally {
        editor.tutup();
    }
});

test('bahasa baru pada chapter yang sama tetap muncul walau tab bahasanya sudah berpindah', async () => {
    const editor = await editorSiap({ bahasa: ['en', 'ja'] });
    try {
        editor.ketikDi(1, 'Welcome.');
        const simpan = editor.mulaiSimpan();

        // Masih chapter yang sama, cuma pindah tab bahasa. Yang barusan ditulis ke
        // disk tetap milik chapter ini, jadi daftarnya boleh diperbarui.
        editor.win.document.querySelector('.trans-lang-tab[data-lang="ja"]').click();
        await new Promise(lanjut => setImmediate(lanjut));

        editor.selesaikanSave();
        await simpan;

        assert.deepEqual(editor.tabBahasa(), ['en', 'ja']);
    } finally {
        editor.tutup();
    }
});

test('pindah chapter selagi save menggantung tidak menandai chapter baru bersih', async () => {
    const editor = await editorSiap();
    try {
        editor.ketikDi(1, 'Welcome.');
        const simpan = editor.mulaiSimpan();

        await editor.pindahChapter('Chapter 2');
        editor.ketikDi(1, 'Chapter dua, belum disimpan.');
        assert.equal(editor.dirty(), true);

        editor.selesaikanSave();
        await simpan;

        assert.equal(editor.dirty(), true,
            'Yang tersimpan Chapter 1; suntingan Chapter 2 tidak ikut jadi bersih.');
        assert.equal(editor.payloadTerkirim().chapterName, 'Chapter 1');
    } finally {
        editor.tutup();
    }
});
