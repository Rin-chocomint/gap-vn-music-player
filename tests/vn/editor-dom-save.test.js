// VN-00/VN-01: jalur editor lewat DOM sungguhan.
//
// Test lain memakai dokumen sintetis supaya kontraknya jelas. Yang ini sebaliknya:
// kartu entri benar-benar ditumbuhkan `renderGroupedScriptEditor()` dan dibaca lagi
// oleh `collectScriptDataFromEditor()`, jadi jalur yang paling gampang diam-diam
// menjatuhkan field ikut terjaga.
//
// Satu hal yang perlu diketahui sebelum menambah asersi di sini: buka lalu kumpulkan
// TIDAK menghasilkan byte yang identik, dan itu memang disengaja. Pipeline ekstraksi
// menormalkan angka yang dulu tersimpan sebagai string (`bgmVolume: "1"` jadi `1`),
// dan kartu fase menuliskan kembali nilai default kontrol audionya. Yang dijaga di
// sini karena itu bukan kesamaan byte, melainkan tiga hal yang benar-benar penting:
// tidak ada field yang hilang, tidak ada nilai yang berubah makna, dan putaran kedua
// sudah stabil sehingga naskah tidak terus bergeser tiap kali disimpan.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { buatEditorDom } = require('./helpers/editor-dom');
const { novelsDir, fixturesDir, productRoot } = require('./helpers/paths');

function cariNaskah(direktori) {
    const hasil = [];
    if (!fs.existsSync(direktori)) return hasil;
    for (const entri of fs.readdirSync(direktori, { withFileTypes: true })) {
        const kandidat = path.join(direktori, entri.name);
        if (entri.isDirectory()) hasil.push(...cariNaskah(kandidat));
        else if (entri.name === 'script.json') hasil.push(kandidat);
    }
    return hasil.sort();
}

// Yang diperiksa adalah relasi subset: setiap kunci yang ada di naskah asal harus
// masih ada dengan nilai yang sama sesudah dikumpulkan lagi dari DOM. Kunci TAMBAHAN
// dibiarkan, karena widget memang menuliskan kembali nilai default yang tadinya
// implisit (kontrol audio pada kartu fase, intensitas pada specialEvent, dan
// sejenisnya). Yang tidak boleh adalah kebalikannya: sesuatu yang tadinya ada lalu
// tidak tertulis kembali.
function periksaSubset(asli, hasil, jalur) {
    if (Array.isArray(asli)) {
        assert.ok(Array.isArray(hasil), jalur + ": bukan lagi array");
        assert.equal(hasil.length, asli.length, jalur + ": jumlah elemen berubah");
        asli.forEach((elemen, i) => periksaSubset(elemen, hasil[i], jalur + "[" + i + "]"));
        return;
    }
    if (asli !== null && typeof asli === "object") {
        assert.ok(hasil !== null && typeof hasil === "object", jalur + ": bukan lagi objek");
        for (const kunci of Object.keys(asli)) {
            assert.ok(kunci in hasil, jalur + "." + kunci + " hilang saat dikumpulkan");
            periksaSubset(asli[kunci], hasil[kunci], jalur + "." + kunci);
        }
        return;
    }
    // "1" dan 1 dianggap sama: normalisasi angka memang bagian dari pipeline
    // ekstraksi, dan baseline dirty memakai pipeline yang sama.
    assert.equal(String(hasil), String(asli), jalur + " berubah nilainya");
}

// Satu-satunya entri yang BOLEH hilang saat naskah dibuka lalu dikumpulkan lagi.
//
// `##EXIT_SUB_LABEL##` adalah nilai default dropdown akhir sub-label, dan artinya
// "lanjut natural ke entri berikutnya". Itu persis yang terjadi kalau jump-nya tidak
// ada sama sekali: `core.js` menanganinya dengan melompat ke akhir blok sub-label,
// yang sama dengan jatuh ke bawah. Editor karena itu sengaja tidak menuliskannya
// kembali. Demo legacy "Test mini Kompleksitas Label" masih menyimpannya secara
// eksplisit, jadi selisih ini muncul di sana dan memang bukan kehilangan data.
function tanpaExitSubLabelImplisit(naskah) {
    return naskah.filter(entri =>
        !(entri && entri.type === 'jump' && entri.target === '##EXIT_SUB_LABEL##'));
}

function periksaTanpaKehilangan(asliMentah, hasil, jalur) {
    const asli = tanpaExitSubLabelImplisit(asliMentah);
    assert.equal(hasil.length, asli.length, jalur + ": jumlah entri berubah");
    asli.forEach((entri, i) => {
        assert.equal(hasil[i].type, entri.type, jalur + "[" + i + "]: type berubah");
        periksaSubset(entri, hasil[i], jalur + "[" + i + "]");
    });
}

test('buka lalu kumpulkan tidak menjatuhkan satu field pun', (t) => {
    const editor = buatEditorDom();
    t.after(() => editor.tutup());

    const berkas = [
        path.join(fixturesDir, 'naskah-bercabang.json'),
        path.join(fixturesDir, 'naskah-field-asing.json'),
        ...cariNaskah(novelsDir)
    ];

    for (const jalur of berkas) {
        const asli = JSON.parse(fs.readFileSync(jalur, 'utf8'));
        editor.buka(asli);
        periksaTanpaKehilangan(asli, editor.kumpulkan(), path.relative(productRoot, jalur));
    }
    t.diagnostic(berkas.length + ' naskah lewat render dan ekstraksi DOM tanpa kehilangan field.');
});

test('putaran kedua sudah stabil, naskah tidak terus bergeser tiap disimpan', (t) => {
    const editor = buatEditorDom();
    t.after(() => editor.tutup());

    const berkas = [
        path.join(fixturesDir, 'naskah-bercabang.json'),
        path.join(fixturesDir, 'naskah-field-asing.json'),
        ...cariNaskah(novelsDir)
    ];

    for (const jalur of berkas) {
        const asli = JSON.parse(fs.readFileSync(jalur, 'utf8'));
        editor.buka(asli);
        const putaranSatu = editor.kumpulkan();
        editor.buka(putaranSatu);
        const putaranDua = editor.kumpulkan();
        assert.equal(
            JSON.stringify(putaranDua),
            JSON.stringify(putaranSatu),
            path.relative(productRoot, jalur) + ': isi masih bergeser di putaran kedua'
        );
    }
});

test('naskah yang baru dibuka belum kotor', () => {
    const editor = buatEditorDom();
    try {
        editor.buka(JSON.parse(fs.readFileSync(path.join(fixturesDir, 'naskah-bercabang.json'), 'utf8')));
        assert.equal(editor.dirty(), false,
            'Membuka chapter tanpa menyentuh apa pun tidak boleh memunculkan konfirmasi belum disimpan.');
    } finally {
        editor.tutup();
    }
});

test('editor yang tidak sedang memegang chapter tidak mengaku punya perubahan', () => {
    const editor = buatEditorDom();
    try {
        editor.buka(JSON.parse(fs.readFileSync(path.join(fixturesDir, 'naskah-bercabang.json'), 'utf8')));
        editor.ketikDi('Aula kembali sepi.', 'Aula kembali senyap.');
        assert.equal(editor.dirty(), true);

        // Beginilah rupa editor sesudah masuk mode preview, sesudah pemuatan gagal,
        // atau sesudah pemuatan dibatalkan: latch chapter dilepas dan area naskah
        // dikosongkan. Ekstraksi dari area kosong menghasilkan [], dan membandingkan
        // itu dengan baseline lama membaca seperti "seluruh naskah dihapus".
        editor.lepaskanChapter();

        assert.equal(editor.dirty(), false,
            'Tidak ada dokumen untuk dibandingkan, dan Simpan pun akan menolak, jadi jangan menawarkan simpan.');
    } finally {
        editor.tutup();
    }
});

test('ketikan di kolom dialog sungguhan selama save berjalan tetap kotor sesudahnya', async () => {
    const editor = buatEditorDom();
    try {
        editor.buka(JSON.parse(fs.readFileSync(path.join(fixturesDir, 'naskah-bercabang.json'), 'utf8')));

        editor.ketikDi('Lampu aula menyala satu per satu.', 'Lampu aula menyala perlahan.');
        assert.equal(editor.dirty(), true);

        const simpan = editor.mulaiSimpan();
        const terkirim = editor.payloadTerkirim().scriptContent;
        assert.ok(terkirim.some(e => e.text === 'Lampu aula menyala perlahan.'),
            'Payload berisi isi kolom saat tombol ditekan.');

        // Kreator masih mengetik selagi IPC menggantung.
        editor.ketikDi('Lampu aula menyala perlahan.', 'Lampu aula menyala satu-satu.');
        editor.selesaikanSave();
        assert.equal(await simpan, true);

        assert.equal(editor.dirty(), true,
            'Disk berisi versi yang dikirim, editor berisi ketikan sesudahnya, jadi masih kotor.');

        // Kembalikan ke isi yang tersimpan: sekarang memang tidak ada beda lagi.
        editor.ketikDi('Lampu aula menyala satu-satu.', 'Lampu aula menyala perlahan.');
        assert.equal(editor.dirty(), false);
    } finally {
        editor.tutup();
    }
});

test('masalah yang dilaporkan backend saat membuka chapter tampil di panel lint', () => {
    const editor = buatEditorDom();
    try {
        editor.buka(JSON.parse(fs.readFileSync(path.join(fixturesDir, 'naskah-bercabang.json'), 'utf8')));

        // Bentuk ini yang dikembalikan get-script-content sejak gerbang validasi ada.
        // Yang penting bukan cuma tampil, tapi bahwa masalah seperti KONDISI_TIDAK_TERBACA
        // tidak punya kartu di editor sama sekali: kalau tidak muncul di sini, kreator
        // tidak akan pernah tahu syaratnya ada sebelum ia hilang.
        editor.win.showBackendScriptIssues([
            {
                severity: 'error', code: 'KONDISI_TIDAK_TERBACA', index: 6, field: 'condition',
                message: 'Syarat pada entri nomor 6 tidak dapat dibaca.'
            },
            {
                severity: 'warning', code: 'TIPE_TIDAK_DIKENAL', index: 9, field: 'type',
                message: 'Entri nomor 9 bertipe "teleport" yang belum dikenal versi ini.'
            }
        ]);

        // Bentuknya mengikuti lint yang sudah ada: toast ringkas lebih dulu, detailnya
        // di balik satu aksi. Memberi diagnostik ini gaya sendiri justru membuat kreator
        // belajar dua pola untuk informasi yang sama.
        assert.equal(editor.toast.length, 1);
        assert.equal(editor.toast[0].opsi.type, 'error', 'Ada error, jadi nadanya error.');
        assert.match(editor.toast[0].ringkasan, /1 error/);
        assert.match(editor.toast[0].ringkasan, /1 peringatan/);

        editor.tekanAksiToast('Lihat Detail');
        const panel = editor.win.document.getElementById('lint-results-panel');
        assert.ok(panel, 'Panel detail harus muncul setelah aksinya ditekan.');
        const isi = panel.textContent.replace(/\s+/g, ' ');
        assert.match(isi, /Syarat pada entri nomor 6 tidak dapat dibaca\./);
        assert.match(isi, /Entri nomor 9 bertipe/);
    } finally {
        editor.tutup();
    }
});

test('chapter tanpa masalah tidak memunculkan panel lint kosong', () => {
    const editor = buatEditorDom();
    try {
        editor.buka(JSON.parse(fs.readFileSync(path.join(fixturesDir, 'naskah-bercabang.json'), 'utf8')));

        editor.win.showBackendScriptIssues([]);
        editor.win.showBackendScriptIssues(undefined);

        assert.deepEqual(editor.toast, [], 'Tidak ada masalah, jadi tidak ada yang perlu diganggu.');
        assert.equal(editor.win.document.getElementById('lint-results-panel'), null);
    } finally {
        editor.tutup();
    }
});

test('simpan semua yang berhenti karena naskah masih kotor mengatakan alasannya', async () => {
    const editor = buatEditorDom();
    try {
        editor.buka(JSON.parse(fs.readFileSync(path.join(fixturesDir, 'naskah-bercabang.json'), 'utf8')));

        // Bentuk hasil ini yang benar-benar dikembalikan VN.Documents.saveAll() saat
        // sebuah dokumen lolos disimpan tapi baselinenya masih kotor sesudahnya, yaitu
        // ketika kreator sempat mengetik lagi selagi penyimpanan berjalan.
        editor.win.VN.Documents = {
            saveAll: async () => ({
                success: false,
                results: [{ id: 'script', success: false, reason: 'masih-dirty-setelah-save' }]
            })
        };

        assert.equal(await editor.win.saveAllNovelChanges(), false);

        const pesan = editor.notifikasi.filter(n => n.jenis === 'error');
        assert.equal(pesan.length, 1, 'Kegagalannya harus terdengar, bukan berhenti diam-diam.');
        assert.match(pesan[0].pesan, /^Naskah belum tersimpan karena /);
    } finally {
        editor.tutup();
    }
});

test('kegagalan yang errornya sudah dilaporkan adapter tidak dikeluhkan dua kali', async () => {
    const editor = buatEditorDom();
    try {
        editor.buka(JSON.parse(fs.readFileSync(path.join(fixturesDir, 'naskah-bercabang.json'), 'utf8')));

        // Tanpa `reason`: adapternya gagal menyimpan dan sudah menampilkan errornya
        // sendiri lewat jalur save masing-masing.
        editor.win.VN.Documents = {
            saveAll: async () => ({ success: false, results: [{ id: 'script', success: false }] })
        };

        assert.equal(await editor.win.saveAllNovelChanges(), false);
        assert.deepEqual(editor.notifikasi, []);
    } finally {
        editor.tutup();
    }
});

// Handler simpan menuntut payload menyebut versi berkas yang dibacanya. Kalau
// editor tidak ikut menyertakannya, setiap penyimpanan ditolak dengan
// REVISI_TIDAK_DISERTAKAN, dan itu justru mematikan tombol Simpan sepenuhnya.
test('payload simpan menyertakan revisi dokumen yang dibaca', async () => {
    const editor = buatEditorDom();
    try {
        editor.buka(JSON.parse(fs.readFileSync(path.join(fixturesDir, 'naskah-bercabang.json'), 'utf8')),
            'revisi-A');
        editor.ketikDi('Aula kembali sepi.', 'Aula kembali senyap.');

        const simpan = editor.mulaiSimpan();
        assert.equal(editor.payloadTerkirim().baseRevision, 'revisi-A');

        editor.selesaikanSave({ success: true, message: 'ok', revision: 'revisi-B' });
        await simpan;
    } finally {
        editor.tutup();
    }
});

test('revisi diperbarui dari respons simpan, jadi simpan berikutnya tidak menuntut muat ulang', async () => {
    const editor = buatEditorDom();
    try {
        editor.buka(JSON.parse(fs.readFileSync(path.join(fixturesDir, 'naskah-bercabang.json'), 'utf8')),
            'revisi-A');

        editor.ketikDi('Aula kembali sepi.', 'Sekali.');
        const pertama = editor.mulaiSimpan();
        editor.selesaikanSave({ success: true, message: 'ok', revision: 'revisi-B' });
        await pertama;
        assert.equal(editor.revisiDipegang(), 'revisi-B');

        editor.ketikDi('Sekali.', 'Dua kali.');
        const kedua = editor.mulaiSimpan();
        assert.equal(editor.payloadTerkirim().baseRevision, 'revisi-B',
            'Tanpa ini, menyimpan dua kali berturut-turut selalu ditolak sesudah yang pertama.');
        editor.selesaikanSave({ success: true, message: 'ok', revision: 'revisi-C' });
        await kedua;
    } finally {
        editor.tutup();
    }
});

test('revisi tidak diperbarui kalau dokumennya sudah berganti selama save', async () => {
    const editor = buatEditorDom();
    try {
        editor.buka(JSON.parse(fs.readFileSync(path.join(fixturesDir, 'naskah-bercabang.json'), 'utf8')),
            'revisi-A');
        editor.ketikDi('Aula kembali sepi.', 'Sekali.');

        const simpan = editor.mulaiSimpan();
        // Chapter lain dimuat selagi IPC menggantung; revisinya milik chapter itu.
        editor.lepaskanChapter();
        editor.win._scriptDiskRevision = 'revisi-chapter-lain';

        editor.selesaikanSave({ success: true, message: 'ok', revision: 'revisi-B' });
        await simpan;

        assert.equal(editor.revisiDipegang(), 'revisi-chapter-lain',
            'Revisi milik payload lama tidak boleh menempel pada dokumen yang sekarang terbuka.');
    } finally {
        editor.tutup();
    }
});

test('save yang gagal di DOM sungguhan tetap meninggalkan naskah kotor', async () => {
    const editor = buatEditorDom();
    try {
        editor.buka(JSON.parse(fs.readFileSync(path.join(fixturesDir, 'naskah-bercabang.json'), 'utf8')));
        editor.ketikDi('Aula kembali sepi.', 'Aula kembali senyap.');

        const simpan = editor.mulaiSimpan();
        editor.gagalkanSave('Disk penuh.');

        assert.equal(await simpan, false);
        assert.equal(editor.dirty(), true);
        assert.ok(editor.notifikasi.some(n => n.jenis === 'error'));
    } finally {
        editor.tutup();
    }
});
