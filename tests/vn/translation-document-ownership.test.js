// VN-05 B tahap 2B putaran 2: revisi terjemahan milik DOKUMEN, bukan variabel
// global tanpa pemilik.
//
// Gerbang revisi di backend cuma sekuat revisi yang dikirim editor. Kalau editor
// memasang revisi milik pemuatan yang sudah dibatalkan, payload basi justru lewat
// dengan mulus: gerbangnya melihat sidik jari yang cocok dan tidak punya alasan
// menolak. Karena itu kepemilikannya diuji di sisi editor juga, dan yang dipakai
// modul produknya sendiri di atas DOM sungguhan.
//
// Tiga jendela yang diuji di sini, ketiganya jendela yang benar-benar terbuka
// dalam pemakaian biasa:
//
//   1. Pemuatan tabel yang lambat, sementara penerjemah pindah chapter atau
//      membuka ulang chapter yang sama.
//   2. Penyimpanan yang belum kembali, sementara penerjemah terus mengetik.
//   3. Konfirmasi hapus yang terbuka, sementara dokumen yang aktif berganti.
const test = require('node:test');
const assert = require('node:assert/strict');
const { buatEditorTerjemahan } = require('./helpers/translation-dom');

const NASKAH_DASAR = [
    { type: 'phase', name: 'pembuka' },
    { type: 'dialogue', speaker: 'Rin', text: 'Selamat datang.' },
    { type: 'dialogue', speaker: 'Rin', text: 'Duduklah dulu.' }
];

// Berkas bahasa yang MEMANG ada punya revisi; yang belum ada punya null. Bedanya
// dua keadaan itu yang dipakai backend untuk memisahkan "menimpa" dari "membuat".
const TERJEMAHAN_EN = NASKAH_DASAR.map((entri) => {
    const salinan = JSON.parse(JSON.stringify(entri));
    if (typeof salinan.text === 'string') salinan.text = '[EN] ' + salinan.text;
    return salinan;
});

async function editorSiap(opsi) {
    const editor = buatEditorTerjemahan(Object.assign({
        naskahDasar: NASKAH_DASAR,
        bahasa: ['en'],
        terjemahan: { en: TERJEMAHAN_EN }
    }, opsi));
    await editor.buka();
    return editor;
}

/** Tunggu sampai sebuah keadaan benar-benar terjadi, bukan sampai sekian tick. */
async function tunggu(kondisi, label) {
    for (let i = 0; i < 200; i++) {
        if (kondisi()) return;
        await new Promise(r => setTimeout(r, 0));
    }
    throw new Error('Tidak pernah terjadi: ' + label);
}

// ============================================================================
// Pemuatan yang lambat
// ============================================================================

test('payload simpan membawa revisi bahasa dan revisi sumber sekaligus', async () => {
    const editor = await editorSiap();
    try {
        editor.ketikDi(1, 'Welcome.');
        const simpan = editor.mulaiSimpan();

        const payload = editor.payloadTerkirim();
        assert.equal(payload.baseRevision, 'rev-en-1');
        assert.equal(payload.sourceRevision, 'rev-sumber-1');

        editor.selesaikanSave();
        assert.equal(await simpan, true);
    } finally {
        editor.tutup();
    }
});

test('bahasa yang belum ada dikirim dengan revisi null, bukan tanpa revisi', async () => {
    const editor = await editorSiap({ bahasa: ['ja'], terjemahan: {} });
    try {
        editor.ketikDi(1, 'Yookoso.');
        const simpan = editor.mulaiSimpan();

        const payload = editor.payloadTerkirim();
        assert.equal(payload.baseRevision, null,
            'null berarti "berkasnya belum ada", dan itu yang membuat dua pembuat ' +
            'bahasa baru tidak bisa berdua-duanya berhasil.');
        assert.equal(payload.sourceRevision, 'rev-sumber-1');

        editor.selesaikanSave();
        await simpan;
    } finally {
        editor.tutup();
    }
});

test('respons pemuatan lama tidak mengisi tabel chapter yang sudah berganti', async () => {
    const editor = await editorSiap({
        bahasaPerChapter: { 'Chapter 1': ['en'], 'Chapter 2': ['en'] }
    });
    try {
        editor.setRevisiSumber('Chapter 2', 'rev-sumber-bab2');
        editor.setRevisiBahasa('Chapter 2', 'en', 'rev-en-bab2');

        editor.tundaPemuatanBerikutnya();
        const pemuatanLambat = editor.buka();
        await tunggu(() => editor.pemuatanTergantung(), 'pemuatan tabel tergantung');

        await editor.pindahChapter('Chapter 2');
        assert.equal(editor.pemilikDokumen().chapter, 'Chapter 2');

        // Respons milik Chapter 1 baru tiba SEKARANG, sesudah penerjemah pindah.
        editor.selesaikanPemuatan();
        await pemuatanLambat;

        assert.equal(editor.pemilikDokumen().chapter, 'Chapter 2',
            'Respons lama tidak boleh mengambil alih kepemilikan dokumen.');

        editor.ketikDi(1, 'Welcome.');
        const simpan = editor.mulaiSimpan();
        const payload = editor.payloadTerkirim();
        assert.equal(payload.chapterName, 'Chapter 2');
        assert.equal(payload.baseRevision, 'rev-en-bab2');
        assert.equal(payload.sourceRevision, 'rev-sumber-bab2');
        editor.selesaikanSave();
        await simpan;
    } finally {
        editor.tutup();
    }
});

test('membuka ulang chapter yang sama pun tidak menerima revisi pemuatan lama', async () => {
    const editor = await editorSiap();
    try {
        editor.tundaPemuatanBerikutnya();
        const pemuatanLambat = editor.buka();
        await tunggu(() => editor.pemuatanTergantung(), 'pemuatan tabel tergantung');

        // Penulis lain menyimpan berkas bahasa itu; pemuatan berikutnya membawa
        // revisi yang baru. Nama chapter dan bahasanya sama persis, jadi yang
        // membedakan kedua pemuatan cuma generasinya.
        editor.setRevisiBahasa('Chapter 1', 'en', 'rev-en-2');
        await editor.buka();

        editor.selesaikanPemuatan();
        await pemuatanLambat;

        editor.ketikDi(1, 'Welcome.');
        const simpan = editor.mulaiSimpan();
        assert.equal(editor.payloadTerkirim().baseRevision, 'rev-en-2');
        editor.selesaikanSave();
        await simpan;
    } finally {
        editor.tutup();
    }
});

// ============================================================================
// Penyimpanan yang belum kembali
// ============================================================================

test('save berikutnya memakai revisi dari respons save sebelumnya', async () => {
    const editor = await editorSiap();
    try {
        editor.ketikDi(1, 'Welcome.');
        const pertama = editor.mulaiSimpan();
        editor.selesaikanSave({ success: true, message: 'Tersimpan.',
            revision: 'rev-en-9', sourceRevision: 'rev-sumber-1' });
        await pertama;

        editor.ketikDi(1, 'Welcome again.');
        const kedua = editor.mulaiSimpan();
        assert.equal(editor.payloadTerkirim().baseRevision, 'rev-en-9',
            'Tanpa ini, menyimpan dua kali berturut-turut menuntut muat ulang di antaranya.');
        editor.selesaikanSave();
        await kedua;
    } finally {
        editor.tutup();
    }
});

test('respons save yang tidak menyebut revisi tidak menghapus revisi yang sah', async () => {
    const editor = await editorSiap();
    try {
        editor.ketikDi(1, 'Welcome.');
        const pertama = editor.mulaiSimpan();
        editor.selesaikanSave({ success: true, message: 'Tersimpan.' });
        await pertama;

        editor.ketikDi(1, 'Lagi.');
        const kedua = editor.mulaiSimpan();
        assert.equal(editor.payloadTerkirim().baseRevision, 'rev-en-1',
            'Revisi yang hilang dari respons akan terbaca gerbang sebagai "permintaan ' +
            'tanpa revisi", dan itu menolak simpan berikutnya tanpa sebab.');
        editor.selesaikanSave();
        await kedua;
    } finally {
        editor.tutup();
    }
});

test('pindah chapter selagi save menggantung tidak memasang revisi ke chapter baru', async () => {
    const editor = await editorSiap({
        bahasaPerChapter: { 'Chapter 1': ['en'], 'Chapter 2': ['en'] }
    });
    try {
        editor.setRevisiBahasa('Chapter 2', 'en', 'rev-en-bab2');
        editor.ketikDi(1, 'Welcome.');
        const simpan = editor.mulaiSimpan();

        await editor.pindahChapter('Chapter 2');
        editor.selesaikanSave({ success: true, message: 'Tersimpan.', revision: 'rev-en-99' });
        await simpan;

        editor.ketikDi(1, 'Halo bab dua.');
        const berikutnya = editor.mulaiSimpan();
        assert.equal(editor.payloadTerkirim().chapterName, 'Chapter 2');
        assert.equal(editor.payloadTerkirim().baseRevision, 'rev-en-bab2',
            'Revisi hasil save chapter lama tidak boleh menempel di chapter yang sekarang.');
        editor.selesaikanSave();
        await berikutnya;
    } finally {
        editor.tutup();
    }
});

test('save yang ditolak mempertahankan draft, revisi, dan tab bahasanya', async () => {
    const editor = await editorSiap();
    try {
        editor.ketikDi(1, 'Welcome.');
        const simpan = editor.mulaiSimpan();
        editor.gagalkanSave('Terjemahan tidak disimpan karena berkasnya sudah berubah.');
        assert.equal(await simpan, false);

        assert.equal(editor.dirty(), true, 'Draft yang ditolak tetap kotor.');
        assert.equal(editor.kolom(1).value, 'Welcome.', 'Ketikannya tidak boleh dibuang.');
        assert.deepEqual(editor.tabBahasa(), ['en']);
        assert.equal(editor.pesanTerakhir().jenis, 'error');

        // Revisinya masih revisi yang dimuat: penolakan tidak mengubah apa pun di
        // disk, jadi tidak ada versi baru yang boleh diklaim editor.
        const lagi = editor.mulaiSimpan();
        assert.equal(editor.payloadTerkirim().baseRevision, 'rev-en-1');
        editor.selesaikanSave();
        await lagi;
    } finally {
        editor.tutup();
    }
});

// ============================================================================
// Pergantian bahasa yang memakai save sebagai jalan lewat
//
// Tempat draft paling gampang hilang bukan di tombol Simpan, melainkan di
// gerbang navigasi yang memanggilnya. Save mengirim isi kolom yang terbaca
// sebelum await; ketikan yang masuk sesudah itu memang belum tersimpan dan memang
// masih dirty. Yang berbahaya adalah pemanggilnya membaca `true` dari save
// sebagai "boleh ganti dokumen", lalu memuat tabel bahasa berikutnya di atas
// ketikan tadi. Tidak ada error, tidak ada toast, dan ketikannya tidak ada di
// disk maupun di layar.
// ============================================================================

/** Dialog draft dijawab tetap, supaya yang diuji kelanjutannya, bukan dialognya. */
function answerDraftDecision(editor, decision) {
    editor.win.VN.Utils.showDirtyDecision = async () => decision;
}

async function tungguKeputusanSelesai(editor) {
    await tunggu(() => !editor.draftDecisionPending(), 'keputusan draft selesai');
    // Satu putaran timer lagi: gerbangnya melepas penanda di `finally`, sedangkan
    // pemanggil tab baru melanjutkan sesudahnya.
    await editor.tenang(2);
}

test('ketikan yang masuk selama save dari pergantian tab menahan pergantiannya', async () => {
    const editor = await editorSiap({ bahasa: ['en', 'ja'],
        terjemahan: { en: TERJEMAHAN_EN, ja: TERJEMAHAN_EN } });
    try {
        editor.ketikDi(1, 'Dikirim untuk disimpan.');
        answerDraftDecision(editor, 'save');
        editor.pressLangTab('ja');
        await tunggu(() => editor.permintaanSimpan.length === 1, 'save dari dialog draft');

        // Jendelanya: payload sudah berangkat, penerjemah masih mengetik.
        editor.ketikDi(1, 'Ketikan sesudah permintaan simpan.');
        editor.selesaikanSave({ success: true, message: 'Tersimpan.', revision: 'rev-en-2' });
        await tungguKeputusanSelesai(editor);

        assert.equal(editor.pemilikDokumen().lang, 'en',
            'Pergantian bahasa harus ditahan selama masih ada ketikan yang belum tersimpan.');
        assert.equal(editor.kolom(1).value, 'Ketikan sesudah permintaan simpan.');
        assert.equal(editor.dirty(), true);
        assert.equal(editor.pesanTerakhir().jenis, 'error',
            'Pergantian yang ditahan harus dikatakan, bukan diam-diam tidak terjadi.');
        assert.equal(editor.permintaanSimpan.length, 1,
            'Tidak boleh ada save kedua yang dikirim sendiri di belakang penerjemah.');

        // Revisi hasil save yang SAH tetap dipakai. Kalau penahanan ini sampai
        // membuang revisinya juga, simpan berikutnya ditolak gerbang tanpa sebab
        // dan draftnya benar-benar tidak punya jalan keluar.
        const lagi = editor.mulaiSimpan();
        assert.equal(editor.payloadTerkirim().baseRevision, 'rev-en-2');
        assert.equal(editor.payloadTerkirim().scriptContent[1].text,
            'Ketikan sesudah permintaan simpan.');
        editor.selesaikanSave();
        await lagi;
    } finally {
        editor.tutup();
    }
});

test('ketikan yang masuk selama save dari tambah bahasa juga menahan pergantiannya', async () => {
    const editor = await editorSiap();
    try {
        editor.ketikDi(1, 'Dikirim untuk disimpan.');
        answerDraftDecision(editor, 'save');
        editor.pressAddLanguage('ja');
        await tunggu(() => editor.permintaanSimpan.length === 1, 'save dari dialog draft');

        editor.ketikDi(1, 'Ketikan sesudah permintaan simpan.');
        editor.selesaikanSave({ success: true, message: 'Tersimpan.', revision: 'rev-en-2' });
        await tungguKeputusanSelesai(editor);

        assert.equal(editor.pemilikDokumen().lang, 'en');
        assert.equal(editor.kolom(1).value, 'Ketikan sesudah permintaan simpan.');
        assert.equal(editor.dirty(), true);
        assert.deepEqual(editor.tabBahasa(), ['en'],
            'Bahasa baru belum boleh muncul: penambahannya sendiri yang ditahan.');
    } finally {
        editor.tutup();
    }
});

test('dokumen yang berganti selama save juga menahan pergantian bahasanya', async () => {
    const editor = await editorSiap({
        bahasa: ['en', 'ja'],
        terjemahan: { en: TERJEMAHAN_EN, ja: TERJEMAHAN_EN },
        bahasaPerChapter: { 'Chapter 1': ['en', 'ja'], 'Chapter 2': ['en'] }
    });
    try {
        editor.ketikDi(1, 'Dikirim untuk disimpan.');
        answerDraftDecision(editor, 'save');
        editor.pressLangTab('ja');
        await tunggu(() => editor.permintaanSimpan.length === 1, 'save dari dialog draft');

        await editor.pindahChapter('Chapter 2');
        editor.selesaikanSave({ success: true, message: 'Tersimpan.', revision: 'rev-en-2' });
        await tungguKeputusanSelesai(editor);

        // Keputusan itu milik Chapter 1. Melanjutkannya di Chapter 2 berarti
        // membuka bahasa atas dasar dialog yang menyebut chapter lain.
        assert.equal(editor.pemilikDokumen().chapter, 'Chapter 2');
        assert.equal(editor.pemilikDokumen().lang, 'en');
        assert.deepEqual(editor.tabBahasa(), ['en']);
        assert.equal(editor.pesanTerakhir().jenis, 'error');
    } finally {
        editor.tutup();
    }
});

test('save tanpa ketikan tambahan tetap melanjutkan pergantian bahasanya', async () => {
    const editor = await editorSiap({ bahasa: ['en', 'ja'],
        terjemahan: { en: TERJEMAHAN_EN, ja: TERJEMAHAN_EN } });
    try {
        editor.ketikDi(1, 'Dikirim untuk disimpan.');
        answerDraftDecision(editor, 'save');
        editor.pressLangTab('ja');
        await tunggu(() => editor.permintaanSimpan.length === 1, 'save dari dialog draft');
        editor.selesaikanSave({ success: true, message: 'Tersimpan.', revision: 'rev-en-2' });

        await tunggu(() => {
            const pemilik = editor.pemilikDokumen();
            return !!pemilik && pemilik.lang === 'ja';
        }, 'tab Jepang terbuka');
        assert.equal(editor.dirty(), false);
    } finally {
        editor.tutup();
    }
});

test('keputusan Buang tetap membuang draftnya dan tidak mengirim save', async () => {
    const editor = await editorSiap({ bahasa: ['en', 'ja'],
        terjemahan: { en: TERJEMAHAN_EN, ja: TERJEMAHAN_EN } });
    try {
        editor.ketikDi(1, 'Yang memang mau dibuang.');
        answerDraftDecision(editor, 'discard');
        editor.pressLangTab('ja');

        await tunggu(() => {
            const pemilik = editor.pemilikDokumen();
            return !!pemilik && pemilik.lang === 'ja';
        }, 'tab Jepang terbuka');
        assert.equal(editor.permintaanSimpan.length, 0,
            'Buang berarti tidak menulis apa pun ke disk.');
        assert.equal(editor.dirty(), false);
    } finally {
        editor.tutup();
    }
});

test('save yang ditolak menahan pergantian bahasa dan mempertahankan draftnya', async () => {
    const editor = await editorSiap({ bahasa: ['en', 'ja'],
        terjemahan: { en: TERJEMAHAN_EN, ja: TERJEMAHAN_EN } });
    try {
        editor.ketikDi(1, 'Draft yang ditolak.');
        answerDraftDecision(editor, 'save');
        editor.pressLangTab('ja');
        await tunggu(() => editor.permintaanSimpan.length === 1, 'save dari dialog draft');
        editor.gagalkanSave('Terjemahan tidak disimpan karena berkasnya sudah berubah.');
        await tungguKeputusanSelesai(editor);

        assert.equal(editor.pemilikDokumen().lang, 'en');
        assert.equal(editor.kolom(1).value, 'Draft yang ditolak.');
        assert.equal(editor.dirty(), true);
        assert.equal(editor.pesanTerakhir().jenis, 'error');
    } finally {
        editor.tutup();
    }
});

// ============================================================================
// Dialog keputusan yang masih menunggu jawaban
//
// Dialognya menggantung selama pengguna belum menjawab, dan selama itu chapter
// yang terbuka masih boleh berganti. Yang dibaca pengguna satu kalimat yang
// menyebut dokumen dengan nama dan bahasanya, jadi izin yang diberikannya cuma
// berlaku untuk dokumen itu. Kalau owner-nya baru dibaca sesudah jawaban tiba,
// Simpan menulis isi dokumen lain ke disk dan Buang membuang draft dokumen lain.
// Keduanya tidak bisa dibatalkan sesudah terjadi.
//
// Dialog di bawah dialog produk, dijawab lewat tombolnya sendiri. Perpindahan
// chapternya dilakukan helper, jadi ini batas callback, bukan klaim bahwa seluruh
// urutan navigasinya sudah dimainkan pada aplikasi utuh.
// ============================================================================

async function dialogTerbukaUntukChapterSatu(editor) {
    editor.ketikDi(1, 'Draft milik Chapter 1.');
    editor.pressLangTab('ja');
    await tunggu(() => editor.draftDialogVisible(), 'dialog keputusan draft terbuka');
    assert.match(editor.draftDialogMessage(), /Chapter 1/,
        'Kalimat yang dibaca pengguna harus menyebut dokumen yang keputusannya diminta.');
}

const DUA_CHAPTER = {
    bahasa: ['en', 'ja'],
    terjemahan: { en: TERJEMAHAN_EN, ja: TERJEMAHAN_EN },
    bahasaPerChapter: { 'Chapter 1': ['en', 'ja'], 'Chapter 2': ['en', 'ja'] }
};

test('keputusan Simpan untuk chapter lain tidak menulis dokumen yang sekarang terbuka', async () => {
    const editor = await editorSiap(DUA_CHAPTER);
    try {
        await dialogTerbukaUntukChapterSatu(editor);

        await editor.pindahChapter('Chapter 2');
        editor.ketikDi(1, 'Draft milik Chapter 2.');

        editor.answerDraftDialog('save');
        await tungguKeputusanSelesai(editor);

        assert.equal(editor.permintaanSimpan.length, 0,
            'Dialog yang menyebut Chapter 1 tidak memberi izin mengirim isi Chapter 2.');
        assert.equal(editor.pemilikDokumen().chapter, 'Chapter 2');
        assert.equal(editor.pemilikDokumen().lang, 'en');
        assert.equal(editor.kolom(1).value, 'Draft milik Chapter 2.');
        assert.equal(editor.dirty(), true);
        assert.equal(editor.pesanTerakhir().jenis, 'error');
    } finally {
        editor.tutup();
    }
});

test('keputusan Buang untuk chapter lain tidak membuang draft yang sekarang terbuka', async () => {
    const editor = await editorSiap(DUA_CHAPTER);
    try {
        await dialogTerbukaUntukChapterSatu(editor);

        await editor.pindahChapter('Chapter 2');
        editor.ketikDi(1, 'Draft milik Chapter 2.');

        editor.answerDraftDialog('discard');
        await tungguKeputusanSelesai(editor);

        // Buang yang basi paling gampang lolos diam-diam: tidak ada yang ditulis ke
        // disk, jadi satu-satunya jejaknya draft yang hilang dari layar.
        assert.equal(editor.pemilikDokumen().lang, 'en',
            'Keputusan untuk Chapter 1 tidak boleh mengganti tabel Chapter 2.');
        assert.equal(editor.kolom(1).value, 'Draft milik Chapter 2.');
        assert.equal(editor.dirty(), true);
        assert.equal(editor.pesanTerakhir().jenis, 'error');
    } finally {
        editor.tutup();
    }
});

test('membuka ulang chapter dan bahasa yang sama tidak menerima keputusan generasi lama', async () => {
    const editor = await editorSiap(DUA_CHAPTER);
    try {
        await dialogTerbukaUntukChapterSatu(editor);

        // Keluar lalu masuk lagi ke dokumen yang namanya sama persis. Novel,
        // chapter, dan bahasanya semua cocok; yang berbeda cuma generasi
        // pemuatannya, dan itu memang satu-satunya yang membedakannya.
        await editor.pindahChapter('Chapter 2');
        await editor.pindahChapter('Chapter 1');
        editor.ketikDi(1, 'Draft sesudah dokumen dibuka ulang.');

        editor.answerDraftDialog('save');
        await tungguKeputusanSelesai(editor);

        assert.equal(editor.permintaanSimpan.length, 0);
        assert.equal(editor.pemilikDokumen().lang, 'en');
        assert.equal(editor.kolom(1).value, 'Draft sesudah dokumen dibuka ulang.');
        assert.equal(editor.dirty(), true);
    } finally {
        editor.tutup();
    }
});

test('Batal pada dialog menahan pergantian dan tidak menyentuh draftnya', async () => {
    const editor = await editorSiap(DUA_CHAPTER);
    try {
        await dialogTerbukaUntukChapterSatu(editor);
        editor.answerDraftDialog('cancel');
        await tungguKeputusanSelesai(editor);

        assert.equal(editor.permintaanSimpan.length, 0);
        assert.equal(editor.pemilikDokumen().lang, 'en');
        assert.equal(editor.kolom(1).value, 'Draft milik Chapter 1.');
        assert.equal(editor.dirty(), true);
    } finally {
        editor.tutup();
    }
});

test('dialog yang dokumennya tidak berganti tetap menyimpan dan melanjutkan', async () => {
    const editor = await editorSiap(DUA_CHAPTER);
    try {
        await dialogTerbukaUntukChapterSatu(editor);
        editor.answerDraftDialog('save');
        await tunggu(() => editor.permintaanSimpan.length === 1, 'save dari dialog produk');
        assert.equal(editor.payloadTerkirim().chapterName, 'Chapter 1');
        editor.selesaikanSave({ success: true, message: 'Tersimpan.', revision: 'rev-en-2' });

        await tunggu(() => {
            const pemilik = editor.pemilikDokumen();
            return !!pemilik && pemilik.lang === 'ja';
        }, 'tab Jepang terbuka');
        assert.equal(editor.dirty(), false);
    } finally {
        editor.tutup();
    }
});

test('dialog Buang yang dokumennya tidak berganti tetap membuang dan melanjutkan', async () => {
    const editor = await editorSiap(DUA_CHAPTER);
    try {
        await dialogTerbukaUntukChapterSatu(editor);
        editor.answerDraftDialog('discard');

        await tunggu(() => {
            const pemilik = editor.pemilikDokumen();
            return !!pemilik && pemilik.lang === 'ja';
        }, 'tab Jepang terbuka');
        assert.equal(editor.permintaanSimpan.length, 0);
        assert.equal(editor.dirty(), false);
    } finally {
        editor.tutup();
    }
});

// ============================================================================
// Konfirmasi hapus yang masih terbuka
// ============================================================================

test('konfirmasi hapus menyebut chapter dan bahasa yang akan dihapus', async () => {
    const editor = await editorSiap();
    try {
        editor.tundaKonfirmasi();
        const hapus = editor.mulaiHapus();
        const pesan = editor.pesanKonfirmasi();
        assert.match(pesan, /Chapter 1/);
        assert.match(pesan, /"en"/);
        editor.jawabKonfirmasi(false);
        await hapus;
        assert.equal(editor.permintaanHapus.length, 0);
    } finally {
        editor.tutup();
    }
});

test('hapus membawa revisi berkas bahasa yang benar-benar dibaca tabelnya', async () => {
    const editor = await editorSiap();
    try {
        const hapus = editor.mulaiHapus();
        // Konfirmasi dijawab langsung; permintaan hapusnya yang digantung.
        await tunggu(() => editor.penghapusanTergantung(), 'permintaan hapus terkirim');
        const payload = editor.payloadHapus();
        assert.equal(payload.chapterName, 'Chapter 1');
        assert.equal(payload.lang, 'en');
        assert.equal(payload.baseRevision, 'rev-en-1');
        editor.selesaikanHapus();
        await hapus;
        assert.deepEqual(editor.tabBahasa(), []);
    } finally {
        editor.tutup();
    }
});

test('pindah chapter selagi konfirmasi terbuka membatalkan penghapusan', async () => {
    const editor = await editorSiap({
        bahasaPerChapter: { 'Chapter 1': ['en'], 'Chapter 2': ['en'] }
    });
    try {
        editor.tundaKonfirmasi();
        const hapus = editor.mulaiHapus();

        await editor.pindahChapter('Chapter 2');
        editor.jawabKonfirmasi(true);
        // Permintaannya dilepas dulu kalau ternyata memang terkirim. Kalau tidak,
        // regresi pada penjaga ini menggantungkan test selamanya alih-alih
        // menggagalkannya, dan test yang menggantung tidak melaporkan apa pun.
        await editor.tenang();
        const dikirim = editor.permintaanHapus.length;
        if (editor.penghapusanTergantung()) editor.selesaikanHapus();
        await hapus;

        assert.equal(dikirim, 0,
            'Tidak ada berkas yang boleh dihapus atas dasar konfirmasi yang menyebut dokumen lain.');
        assert.equal(editor.pesanTerakhir().jenis, 'error');
        assert.deepEqual(editor.tabBahasa(), ['en'], 'Tab chapter baru tidak boleh ikut hilang.');
    } finally {
        editor.tutup();
    }
});

test('pindah bahasa selagi konfirmasi terbuka juga membatalkan penghapusan', async () => {
    const editor = await editorSiap({ bahasa: ['en', 'ja'] });
    try {
        editor.tundaKonfirmasi();
        const hapus = editor.mulaiHapus();

        await editor.klikTabBahasa('ja');
        editor.jawabKonfirmasi(true);
        await editor.tenang();
        const dikirim = editor.permintaanHapus.length;
        if (editor.penghapusanTergantung()) editor.selesaikanHapus();
        await hapus;

        assert.equal(dikirim, 0);
        assert.deepEqual(editor.tabBahasa(), ['en', 'ja'],
            'Bahasa yang sekarang aktif jelas bukan yang tadi dikonfirmasi.');
    } finally {
        editor.tutup();
    }
});

test('penghapusan yang gagal tidak menghapus tab dan tidak mengaku sukses', async () => {
    const editor = await editorSiap({ bahasa: ['en', 'ja'] });
    try {
        const hapus = editor.mulaiHapus();
        await tunggu(() => editor.penghapusanTergantung(), 'permintaan hapus terkirim');
        editor.selesaikanHapus({ success: false,
            message: 'Bahasa tidak dihapus karena berkasnya sudah berubah.' });
        await hapus;

        assert.equal(editor.pesanTerakhir().jenis, 'error');
        assert.deepEqual(editor.tabBahasa(), ['en', 'ja']);
        assert.equal(editor.pemilikDokumen().lang, 'en');
    } finally {
        editor.tutup();
    }
});

test('bahasa yang memang sudah tidak ada tetap dilaporkan sebagai selesai', async () => {
    const editor = await editorSiap({ bahasa: ['en', 'ja'] });
    try {
        const hapus = editor.mulaiHapus();
        await tunggu(() => editor.penghapusanTergantung(), 'permintaan hapus terkirim');
        editor.selesaikanHapus({ success: true, deleted: false, alreadyAbsent: true,
            message: 'Terjemahan "en" memang sudah tidak ada.' });
        await hapus;

        assert.equal(editor.pesanTerakhir().jenis, 'success');
        assert.deepEqual(editor.tabBahasa(), ['ja']);
    } finally {
        editor.tutup();
    }
});
