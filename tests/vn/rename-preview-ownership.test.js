// VN-05 B tahap 2B putaran 3A: kepemilikan permintaan preview di sisi editor.
//
// Panel ini baca-saja, jadi kesalahannya tidak akan pernah berbentuk "berkas
// rusak". Bentuknya rencana yang SALAH ALAMAT: jawaban untuk chapter yang tadi
// digambar di atas chapter yang sekarang, atau usulan lama yang jawabannya tiba
// belakangan lalu menimpa usulan yang lebih baru. Keduanya tampil meyakinkan,
// tidak menimbulkan error, dan menuntun kreator ke keputusan atas naskah yang
// bukan naskah yang dilihatnya.
//
// Yang dijalankan di sini markup vnManager.html dan modul produknya sendiri.
// Yang dikendalikan test cuma waktu jawaban IPC-nya.
const test = require('node:test');
const assert = require('node:assert/strict');
const { buatPanelRename } = require('./helpers/rename-preview-dom');

async function tunggu(kondisi, label) {
    for (let i = 0; i < 200; i++) {
        if (kondisi()) return;
        await new Promise(r => setTimeout(r, 0));
    }
    throw new Error('Tidak pernah terjadi: ' + label);
}

async function panelSiap(opsi) {
    const panel = buatPanelRename(opsi);
    panel.klikBuka();
    await tunggu(() => !!panel.pemilikDokumen(), 'daftar deklarasi termuat');
    return panel;
}

async function mintaRencana(panel, posisi, nama) {
    panel.pilihSimbol(posisi);
    panel.ketikNamaBaru(nama);
    panel.klikLihatRencana();
}

// ============================================================================
// Kontrol positif
// ============================================================================

test('membuka panel memuat deklarasi versi tersimpan, dan rencananya dapat diminta berulang', async () => {
    const panel = await panelSiap();
    try {
        assert.equal(panel.drawerTampil(), true);
        assert.deepEqual(panel.pilihanTersedia(), [
            'Pembuka  (phase, entri #0)',
            'Kota  (label, entri #1)',
            'Kota.Pasar  (label, entri #3)'
        ], 'Nama saja tidak cukup: posisi entrinya ikut ditampilkan.');

        await mintaRencana(panel, 1, 'Ibukota');
        await tunggu(() => panel.adaHasil(), 'rencana tergambar');
        assert.match(panel.hasil(), /Kota/);
        assert.match(panel.hasil(), /Ibukota/);

        // Diulang dengan usulan lain: panelnya harus menggambar ulang, bukan
        // menumpuk hasil lama di bawah hasil baru.
        await mintaRencana(panel, 1, 'Metropolis');
        await tunggu(() => /Metropolis/.test(panel.hasil()), 'rencana kedua tergambar');
        assert.ok(!/Ibukota/.test(panel.hasil()), 'Hasil lama tidak boleh tertinggal di panel.');
        assert.equal(panel.permintaanRencana.length, 2);
    } finally {
        panel.tutup();
    }
});

test('pilihan yang dikirim menyebut posisi entri, bukan cuma namanya', async () => {
    const panel = await panelSiap();
    try {
        await mintaRencana(panel, 2, 'Pasar Baru');
        await tunggu(() => panel.permintaanRencana.length === 1, 'permintaan terkirim');
        // Objeknya menyeberang realm jsdom, jadi prototipenya memang bukan
        // Object.prototype milik proses ini. Yang dibandingkan isinya.
        const payload = JSON.parse(JSON.stringify(panel.permintaanRencana[0]));
        assert.deepEqual(payload.selection,
            { kind: 'label', index: 3, name: 'Kota.Pasar', entryId: null });
        assert.equal(payload.newName, 'Pasar Baru');
        // Ditunggu sampai jawabannya selesai digambar sebelum jendelanya ditutup:
        // kelanjutan async yang berjalan sesudah jsdom ditutup kehilangan document.
        await tunggu(() => panel.adaHasil(), 'rencana tergambar');
    } finally {
        panel.tutup();
    }
});

// ============================================================================
// Draft tidak disentuh
// ============================================================================

test('draft yang belum disimpan diperingatkan, bukan disimpan atau dibuang', async () => {
    const panel = await panelSiap({ naskahKotor: true, terjemahanKotor: true });
    try {
        assert.match(panel.sumber(), /belum disimpan/);
        assert.match(panel.sumber(), /naskah sumber dan tabel terjemahan/);
        assert.match(panel.sumber(), /versi tersimpan/);

        await mintaRencana(panel, 1, 'Ibukota');
        await tunggu(() => panel.adaHasil(), 'rencana tergambar');
        panel.klikTutup();
        await panel.tenang();

        // Gerbang draft milik aplikasi tidak pernah dijalankan, dan tidak satu pun
        // channel tulis disentuh. Preview yang meminta "simpan dulu" akan mengubah
        // melihat rencana menjadi keputusan yang tidak diminta siapa pun.
        assert.equal(panel.win.VN.Utils._dirtyDecisionPending, null);
        assert.equal(panel.win._scriptIsDirty(), true);
        assert.equal(panel.win._translationIsDirty(), true);
        assert.deepEqual([...new Set(panel.channelTerpakai)].sort(),
            ['rename:list-symbols', 'rename:preview-symbol']);
    } finally {
        panel.tutup();
    }
});

test('panel tidak menyentuh kanvas naskah sama sekali', async () => {
    const panel = await panelSiap();
    try {
        const area = panel.win.document.getElementById('script-editor-area');
        area.innerHTML = '<div id="penanda-draft">draft</div>';
        await mintaRencana(panel, 1, 'Ibukota');
        await tunggu(() => panel.adaHasil(), 'rencana tergambar');
        panel.klikTutup();
        await panel.tenang();
        assert.equal(panel.win.document.getElementById('penanda-draft').textContent, 'draft');
    } finally {
        panel.tutup();
    }
});

// ============================================================================
// Jawaban yang sudah kehilangan alamatnya
// ============================================================================

test('jawaban rencana untuk chapter lama tidak digambar di chapter yang sekarang', async () => {
    const panel = await panelSiap({
        simbolPerChapter: {
            'Chapter 1': [{ kind: 'label', index: 1, name: 'Kota', entryId: null }],
            'Chapter 2': [{ kind: 'label', index: 1, name: 'Desa', entryId: null }]
        },
        bahasaPerChapter: { 'Chapter 1': ['en'], 'Chapter 2': ['en'] }
    });
    try {
        panel.tundaRencanaBerikutnya();
        await mintaRencana(panel, 0, 'Ibukota');
        await tunggu(() => panel.rencanaTergantungBanyak() === 1, 'rencana menggantung');

        panel.gantiChapter('Chapter 2');
        await tunggu(() => {
            const pemilik = panel.pemilikDokumen();
            return !!pemilik && pemilik.chapter === 'Chapter 2';
        }, 'daftar chapter kedua termuat');

        panel.lepasRencana();
        await panel.tenang();
        assert.equal(panel.adaHasil(), false,
            'Rencana milik Chapter 1 tidak boleh muncul di panel Chapter 2.');
        assert.deepEqual(panel.pilihanTersedia(), ['Desa  (label, entri #1)']);
    } finally {
        panel.tutup();
    }
});

test('membuka ulang chapter yang namanya sama tidak menerima jawaban generasi lama', async () => {
    const panel = await panelSiap();
    try {
        panel.tundaRencanaBerikutnya();
        await mintaRencana(panel, 1, 'Ibukota');
        await tunggu(() => panel.rencanaTergantungBanyak() === 1, 'rencana menggantung');

        // Keluar lalu masuk lagi ke chapter yang namanya sama persis. Novel dan
        // chapternya cocok; yang berbeda cuma generasi pemuatannya.
        panel.gantiChapter('Chapter 2');
        await tunggu(() => {
            const pemilik = panel.pemilikDokumen();
            return !!pemilik && pemilik.chapter === 'Chapter 2';
        }, 'pindah chapter');
        panel.gantiChapter('Chapter 1');
        await tunggu(() => {
            const pemilik = panel.pemilikDokumen();
            return !!pemilik && pemilik.chapter === 'Chapter 1';
        }, 'kembali ke chapter semula');

        panel.lepasRencana();
        await panel.tenang();
        assert.equal(panel.adaHasil(), false);
    } finally {
        panel.tutup();
    }
});

test('chapter yang berganti tanpa pemuatan ulang tetap menggugurkan jawaban lama', async () => {
    const panel = await panelSiap();
    try {
        panel.tundaRencanaBerikutnya();
        await mintaRencana(panel, 1, 'Ibukota');
        await tunggu(() => panel.rencanaTergantungBanyak() === 1, 'rencana menggantung');

        // Chapter berpindah tanpa event 'editing:chapter'. Panel karena itu TIDAK
        // memuat ulang daftarnya, dan generasi permintaan tidak naik: satu-satunya
        // yang tersisa untuk menolak jawaban ini adalah kepemilikan dokumennya.
        // Modul lain yang menyetel currentlyEditing tanpa memancarkan event sudah
        // cukup untuk menghasilkan keadaan ini.
        panel.gantiChapterDiam('Chapter 2');

        panel.lepasRencana();
        await panel.tenang();
        assert.equal(panel.adaHasil(), false,
            'Rencana milik Chapter 1 tidak boleh digambar sesudah dokumennya berganti.');
    } finally {
        panel.tutup();
    }
});

test('menutup panel mencabut hak jawaban yang masih di jalan', async () => {
    const panel = await panelSiap();
    try {
        panel.tundaRencanaBerikutnya();
        await mintaRencana(panel, 1, 'Ibukota');
        await tunggu(() => panel.rencanaTergantungBanyak() === 1, 'rencana menggantung');

        panel.klikTutup();
        assert.equal(panel.terbuka(), false);
        assert.equal(panel.pemilikDokumen(), null);

        panel.lepasRencana();
        await panel.tenang();
        assert.equal(panel.adaHasil(), false,
            'Jawaban yang tiba sesudah panel ditutup tidak boleh mengisi panel yang ditinggalkan.');
        assert.equal(panel.drawerTampil(), false);
    } finally {
        panel.tutup();
    }
});

test('dua usulan yang jawabannya tiba terbalik: yang tampil hanya usulan terbaru', async () => {
    const panel = await panelSiap();
    try {
        panel.tundaRencanaBerikutnya();
        await mintaRencana(panel, 1, 'UsulanPertama');
        await tunggu(() => panel.rencanaTergantungBanyak() === 1, 'usulan pertama menggantung');

        panel.tundaRencanaBerikutnya();
        await mintaRencana(panel, 1, 'UsulanKedua');
        await tunggu(() => panel.rencanaTergantungBanyak() === 2, 'usulan kedua menggantung');

        // Yang kedua dijawab lebih dulu, yang pertama menyusul. Tanpa generasi
        // permintaan, yang terakhir menggambarlah yang menang, dan itu justru
        // jawaban yang paling basi.
        panel.lepasRencana(1);
        await tunggu(() => /UsulanKedua/.test(panel.hasil()), 'usulan kedua tergambar');
        panel.lepasRencana(0);
        await panel.tenang();

        assert.match(panel.hasil(), /UsulanKedua/);
        assert.ok(!/UsulanPertama/.test(panel.hasil()),
            'Jawaban usulan lama tidak boleh menimpa yang lebih baru.');
    } finally {
        panel.tutup();
    }
});

test('daftar deklarasi yang lambat tidak mengisi panel yang sudah ditutup', async () => {
    const panel = buatPanelRename();
    try {
        panel.tundaDaftarBerikutnya();
        panel.klikBuka();
        await tunggu(() => panel.permintaanDaftar.length === 1, 'daftar diminta');
        panel.klikTutup();
        panel.lepasDaftar();
        await panel.tenang();
        assert.equal(panel.pemilikDokumen(), null);
        assert.deepEqual(panel.pilihanTersedia(), ['Chapter ini belum punya label atau phase.']);
    } finally {
        panel.tutup();
    }
});

// ============================================================================
// Maksud yang berubah mencabut hak jawaban
//
// Jawaban yang tiba sesudah kreator mengubah nama usulan atau berpindah
// deklarasi adalah rencana untuk maksud yang SUDAH BUKAN maksudnya lagi. Ia
// tidak menimbulkan error, tidak terlihat basi, dan terbaca sebagai jawaban atas
// pertanyaan yang barusan diketik. Yang dihitung kejadiannya, bukan nilainya:
// nama yang diubah lalu dikembalikan sama persis tetap maksud yang lain, karena
// jawaban yang menunggu itu lahir dari pembacaan disk yang sudah tidak berlaku.
// ============================================================================

test('nama usulan yang berubah menggugurkan jawaban yang masih di jalan', async () => {
    const panel = await panelSiap();
    try {
        panel.tundaRencanaBerikutnya();
        await mintaRencana(panel, 1, 'Ibukota');
        await tunggu(() => panel.rencanaTergantungBanyak() === 1, 'rencana menggantung');

        panel.ketikNamaBaru('Metropolis');
        panel.lepasRencana();
        await panel.tenang();

        assert.equal(panel.adaHasil(), false,
            'Rencana untuk usulan lama tidak boleh dipasang sebagai hasil aktif.');
        assert.match(panel.status(), /Nama usulan berubah/);
    } finally {
        panel.tutup();
    }
});

test('deklarasi yang berubah menggugurkan jawaban yang masih di jalan', async () => {
    const panel = await panelSiap();
    try {
        panel.tundaRencanaBerikutnya();
        await mintaRencana(panel, 1, 'Ibukota');
        await tunggu(() => panel.rencanaTergantungBanyak() === 1, 'rencana menggantung');

        panel.pilihSimbol(2);
        panel.lepasRencana();
        await panel.tenang();

        assert.equal(panel.adaHasil(), false);
        assert.match(panel.status(), /Deklarasi terpilih berubah/);
    } finally {
        panel.tutup();
    }
});

test('nama yang diubah lalu dikembalikan sama persis tetap menggugurkan jawabannya', async () => {
    const panel = await panelSiap();
    try {
        panel.tundaRencanaBerikutnya();
        await mintaRencana(panel, 1, 'Ibukota');
        await tunggu(() => panel.rencanaTergantungBanyak() === 1, 'rencana menggantung');

        // Teksnya kembali sama, tetapi jawaban yang menunggu lahir dari pembacaan
        // disk sebelum kreator menyentuh apa pun. Membandingkan huruf akan
        // meloloskannya; yang benar menghitung kejadiannya.
        panel.ketikNamaBaru('Metropolis');
        panel.ketikNamaBaru('Ibukota');
        panel.lepasRencana();
        await panel.tenang();

        assert.equal(panel.adaHasil(), false);
    } finally {
        panel.tutup();
    }
});

test('hasil yang sudah tampil ikut dibuang begitu usulannya diubah', async () => {
    const panel = await panelSiap();
    try {
        await mintaRencana(panel, 1, 'Ibukota');
        await tunggu(() => panel.adaHasil(), 'rencana pertama tergambar');

        panel.ketikNamaBaru('Metropolis');
        await panel.tenang();
        assert.equal(panel.adaHasil(), false,
            'Rencana untuk "Ibukota" tidak menerangkan usulan yang sekarang tertulis.');
        assert.equal(panel.permintaanRencana.length, 1,
            'Panel tidak boleh mengirim preview sendiri tiap ketikan.');

        // Dan permintaan baru yang sah tetap bekerja sesudahnya.
        panel.klikLihatRencana();
        await tunggu(() => /Metropolis/.test(panel.hasil()), 'rencana baru tergambar');
    } finally {
        panel.tutup();
    }
});

// ============================================================================
// Baca Ulang mempertahankan deklarasi, bukan ordinal
// ============================================================================

const TIGA_SIMBOL = [
    { kind: 'phase', index: 0, name: 'Pembuka', entryId: null },
    { kind: 'label', index: 1, name: 'Kota', entryId: null },
    { kind: 'label', index: 3, name: 'Kota.Pasar', entryId: null }
];

test('Baca Ulang pada daftar yang tidak berubah tetap memakai deklarasi yang dipilih', async () => {
    const panel = await panelSiap();
    try {
        await mintaRencana(panel, 1, 'Ibukota');
        await tunggu(() => panel.adaHasil(), 'rencana pertama tergambar');
        assert.equal(panel.permintaanRencana[0].selection.name, 'Kota');

        panel.klikBacaUlang();
        await tunggu(() => panel.permintaanRencana.length === 2, 'rencana kedua terkirim');
        assert.equal(panel.permintaanRencana[1].selection.name, 'Kota',
            'Ordinal dropdown bukan identitas: daftar baru boleh punya urutan yang lain.');
        assert.equal(panel.permintaanRencana[1].selection.index, 1);
    } finally {
        panel.tutup();
    }
});

test('deklarasi yang posisinya bergeser tetap dikenali kalau pasangannya tunggal', async () => {
    const panel = await panelSiap();
    try {
        await mintaRencana(panel, 1, 'Ibukota');
        await tunggu(() => panel.adaHasil(), 'rencana pertama tergambar');

        // Satu entri disisipkan di atasnya: posisinya bergeser, deklarasinya tetap
        // deklarasi yang sama dan namanya tidak kembar.
        panel.ubahChapter('Chapter 1', {
            simbol: [
                { kind: 'phase', index: 0, name: 'Pembuka', entryId: null },
                { kind: 'label', index: 2, name: 'Kota', entryId: null },
                { kind: 'label', index: 4, name: 'Kota.Pasar', entryId: null }
            ]
        });
        panel.klikBacaUlang();
        await tunggu(() => panel.permintaanRencana.length === 2, 'rencana kedua terkirim');
        assert.equal(panel.permintaanRencana[1].selection.name, 'Kota');
        assert.equal(panel.permintaanRencana[1].selection.index, 2,
            'Posisi yang dikirim harus posisi pada daftar yang baru dibaca.');
    } finally {
        panel.tutup();
    }
});

test('deklarasi yang hilang membuat Baca Ulang meminta pilihan ulang, bukan menebak', async () => {
    const panel = await panelSiap();
    try {
        await mintaRencana(panel, 1, 'Ibukota');
        await tunggu(() => panel.adaHasil(), 'rencana pertama tergambar');

        panel.ubahChapter('Chapter 1', { simbol: [TIGA_SIMBOL[0], TIGA_SIMBOL[2]] });
        panel.klikBacaUlang();
        await panel.tenang();

        assert.equal(panel.permintaanRencana.length, 1,
            'Rencana untuk deklarasi pengganti tidak pernah diminta siapa pun.');
        assert.match(panel.status(), /Pilih ulang deklarasinya/);
        assert.equal(panel.adaHasil(), false);
    } finally {
        panel.tutup();
    }
});

test('pasangan yang ambigu karena nama kembar juga meminta pilihan ulang', async () => {
    const panel = await panelSiap({
        simbolPerChapter: {
            'Chapter 1': [
                { kind: 'phase', index: 0, name: 'Pembuka', entryId: null },
                { kind: 'label', index: 1, name: 'Kembar', entryId: null },
                { kind: 'label', index: 3, name: 'Lain', entryId: null }
            ]
        }
    });
    try {
        await mintaRencana(panel, 1, 'Ibukota');
        await tunggu(() => panel.adaHasil(), 'rencana pertama tergambar');

        // Posisinya bergeser DAN sekarang ada dua deklarasi bernama sama. Nama yang
        // muncul dua kali tidak membuktikan yang mana yang tadi dipilih kreator.
        panel.ubahChapter('Chapter 1', {
            simbol: [
                { kind: 'phase', index: 0, name: 'Pembuka', entryId: null },
                { kind: 'label', index: 2, name: 'Kembar', entryId: null },
                { kind: 'label', index: 4, name: 'Kembar', entryId: null }
            ]
        });
        panel.klikBacaUlang();
        await panel.tenang();

        assert.equal(panel.permintaanRencana.length, 1);
        assert.match(panel.status(), /Pilih ulang deklarasinya/);
    } finally {
        panel.tutup();
    }
});

// ============================================================================
// Baca Ulang adalah satu rangkaian, bukan dua langkah yang berdiri sendiri
//
// Ia membentang melewati sebuah pembacaan disk. Selama jeda itu kreator boleh
// berpindah chapter, menutup panel, atau mengganti maksudnya. Penolakan di dalam
// pembacaan daftar TIDAK otomatis membatalkan kelanjutannya: kalau kelanjutan itu
// cuma memeriksa "panel terbuka dan ada owner", keduanya tetap benar untuk dokumen
// yang sama sekali lain, dan rencananya disusun untuk chapter baru dengan maksud
// yang lama.
// ============================================================================

const DUA_CHAPTER_KEMBAR = {
    simbolPerChapter: {
        'Chapter 1': [
            { kind: 'phase', index: 0, name: 'Pembuka', entryId: null },
            { kind: 'label', index: 1, name: 'Kota', entryId: null }
        ],
        // Nama yang sama sengaja ada di kedua chapter: nama sama tidak
        // membuktikan pemilik sama, dan itu justru yang membuat kebocoran
        // kelanjutan refresh terlihat.
        'Chapter 2': [
            { kind: 'phase', index: 0, name: 'Pembuka', entryId: null },
            { kind: 'label', index: 1, name: 'Kota', entryId: null },
            { kind: 'label', index: 3, name: 'Desa', entryId: null }
        ]
    },
    bahasaPerChapter: { 'Chapter 1': ['en'], 'Chapter 2': ['en'] }
};

test('kelanjutan Baca Ulang milik chapter lama tidak menyusun rencana chapter baru', async () => {
    const panel = await panelSiap(DUA_CHAPTER_KEMBAR);
    try {
        panel.pilihSimbol(1);
        panel.ketikNamaBaru('Ibukota');
        panel.tundaDaftarBerikutnya();
        panel.klikBacaUlang();

        panel.gantiChapter('Chapter 2');
        await tunggu(() => {
            const pemilik = panel.pemilikDokumen();
            return !!pemilik && pemilik.chapter === 'Chapter 2';
        }, 'daftar chapter kedua termuat');

        panel.pilihSimbol(2);
        panel.ketikNamaBaru('Dusun');
        panel.klikLihatRencana();
        await tunggu(() => panel.adaHasil(), 'rencana chapter kedua tergambar');
        assert.equal(panel.permintaanRencana.length, 1);
        assert.equal(panel.permintaanRencana[0].selection.name, 'Desa');
        const hasilAktif = panel.hasil();

        // Jawaban daftar milik Chapter 1 baru mendarat sekarang.
        panel.lepasDaftar();
        await panel.tenang();

        assert.equal(panel.permintaanRencana.length, 1,
            'Kelanjutan refresh lama tidak boleh mengirim permintaan untuk dokumen baru.');
        assert.equal(panel.hasil(), hasilAktif);
    } finally {
        panel.tutup();
    }
});

test('ketikan selama pembacaan daftar membatalkan kelanjutan Baca Ulang', async () => {
    const panel = await panelSiap();
    try {
        panel.pilihSimbol(1);
        panel.ketikNamaBaru('Ibukota');
        panel.tundaDaftarBerikutnya();
        panel.klikBacaUlang();

        // Maksudnya berubah selagi daftarnya dibaca. Rangkaian yang dimulai untuk
        // "Ibukota" tidak boleh menyelesaikan dirinya dengan nama yang lain.
        panel.ketikNamaBaru('Metropolis');
        panel.lepasDaftar();
        await panel.tenang();

        assert.equal(panel.permintaanRencana.length, 0);
        assert.equal(panel.adaHasil(), false);
    } finally {
        panel.tutup();
    }
});

test('menutup panel selama pembacaan daftar juga membatalkan kelanjutannya', async () => {
    const panel = await panelSiap();
    try {
        panel.pilihSimbol(1);
        panel.ketikNamaBaru('Ibukota');
        panel.tundaDaftarBerikutnya();
        panel.klikBacaUlang();

        panel.klikTutup();
        panel.lepasDaftar();
        await panel.tenang();

        assert.equal(panel.permintaanRencana.length, 0);
        assert.equal(panel.terbuka(), false);
        assert.equal(panel.pemilikDokumen(), null);
    } finally {
        panel.tutup();
    }
});

test('membuka ulang chapter bernama sama selama Baca Ulang tidak melanjutkannya', async () => {
    const panel = await panelSiap(DUA_CHAPTER_KEMBAR);
    try {
        panel.pilihSimbol(1);
        panel.ketikNamaBaru('Ibukota');
        panel.tundaDaftarBerikutnya();
        panel.klikBacaUlang();

        // Keluar lalu masuk lagi ke chapter yang namanya sama persis. Owner-nya
        // objek baru, jadi kelanjutan yang memegang owner lama harus gugur.
        panel.gantiChapter('Chapter 2');
        await tunggu(() => {
            const pemilik = panel.pemilikDokumen();
            return !!pemilik && pemilik.chapter === 'Chapter 2';
        }, 'pindah chapter');
        panel.gantiChapter('Chapter 1');
        await tunggu(() => {
            const pemilik = panel.pemilikDokumen();
            return !!pemilik && pemilik.chapter === 'Chapter 1';
        }, 'kembali ke chapter semula');

        panel.lepasDaftar();
        await panel.tenang();
        assert.equal(panel.permintaanRencana.length, 0);
    } finally {
        panel.tutup();
    }
});

test('Baca Ulang yang tetap dimiliki dokumennya menyusun tepat satu rencana', async () => {
    const panel = await panelSiap();
    try {
        panel.pilihSimbol(1);
        panel.ketikNamaBaru('Ibukota');
        panel.tundaDaftarBerikutnya();
        panel.klikBacaUlang();
        panel.lepasDaftar();
        await tunggu(() => panel.adaHasil(), 'rencana tergambar');

        assert.equal(panel.permintaanRencana.length, 1);
        assert.equal(panel.permintaanRencana[0].selection.name, 'Kota');
        assert.equal(panel.permintaanRencana[0].newName, 'Ibukota');
    } finally {
        panel.tutup();
    }
});

test('pencocokan yang gagal mengosongkan pilihan, bukan cuma memberi keterangan', async () => {
    const panel = await panelSiap();
    try {
        panel.pilihSimbol(1);
        panel.ketikNamaBaru('Ibukota');
        panel.ubahChapter('Chapter 1', {
            simbol: [{ kind: 'phase', index: 0, name: 'Pembuka', entryId: null }]
        });
        panel.klikBacaUlang();
        await panel.tenang();

        assert.match(panel.status(), /Pilih ulang deklarasinya/);
        assert.equal(panel.permintaanRencana.length, 0);
        assert.equal(panel.posisiTerpilih(), '',
            'Pilihannya harus benar-benar kosong, bukan menyorot deklarasi pertama.');

        // Dan menekan Lihat Rencana tanpa memilih apa pun tidak mengirim apa pun.
        // `Number('')` adalah 0, jadi option kosong saja tidak cukup.
        panel.klikLihatRencana();
        await panel.tenang();
        assert.equal(panel.permintaanRencana.length, 0);
        assert.match(panel.status(), /Pilih dulu deklarasi/);

        // Sesudah kreator benar-benar memilih, rencananya tersusun lagi. Daftarnya
        // sekarang cuma memuat satu deklarasi, jadi posisinya 0.
        panel.pilihSimbol(0);
        panel.klikLihatRencana();
        await tunggu(() => panel.adaHasil(), 'rencana tergambar sesudah memilih ulang');
        assert.equal(panel.permintaanRencana[0].selection.name, 'Pembuka');
    } finally {
        panel.tutup();
    }
});

// ============================================================================
// Kepala panel menerangkan snapshot yang benar
//
// Backend membaca snapshot segar tiap permintaan. Kepala yang tetap memakai
// revisi dan daftar bahasa dari pembacaan daftar karena itu menyebutkan
// provenance yang bukan milik angka di bawahnya, dan itu salah dengan cara yang
// paling sulit dilihat: semuanya tampak konsisten.
// ============================================================================

test('kepala rencana memakai revisi dan bahasa milik jawaban yang diterima', async () => {
    const panel = await panelSiap();
    try {
        assert.match(panel.sumber(), /Daftar deklarasi dibaca/);
        // Revisi ditampilkan terpotong 12 karakter, jadi fixture memakai nilai pendek
        // supaya yang diuji kesesuaian snapshotnya, bukan panjang potongannya.
        assert.match(panel.sumber(), /rev-Chapter/);

        panel.ubahChapter('Chapter 1', { revisi: 'rev-B', bahasa: ['en', 'ja'] });
        await mintaRencana(panel, 1, 'Ibukota');
        await tunggu(() => panel.adaHasil(), 'rencana tergambar');

        assert.match(panel.sumber(), /Rencana di bawah dibaca/);
        assert.match(panel.sumber(), /rev-B/);
        assert.match(panel.sumber(), /en, ja/);
    } finally {
        panel.tutup();
    }
});

test('keadaan transaksi yang berubah sesudah daftar dibuka ikut terbaca di kepala', async () => {
    const panel = await panelSiap();
    try {
        assert.ok(!/menunggu pemulihan/.test(panel.sumber()));
        panel.ubahChapter('Chapter 1', { blocked: true });
        await mintaRencana(panel, 1, 'Ibukota');
        await tunggu(() => panel.adaHasil(), 'rencana tergambar');
        assert.match(panel.sumber(), /menunggu pemulihan/);
    } finally {
        panel.tutup();
    }
});

test('jawaban basi tidak mengganti provenance milik hasil yang lebih baru', async () => {
    const panel = await panelSiap();
    try {
        panel.tundaRencanaBerikutnya();
        await mintaRencana(panel, 1, 'UsulanPertama');
        await tunggu(() => panel.rencanaTergantungBanyak() === 1, 'usulan pertama menggantung');

        panel.ubahChapter('Chapter 1', { revisi: 'rev-kedua', bahasa: ['ja'] });
        panel.tundaRencanaBerikutnya();
        panel.ketikNamaBaru('UsulanKedua');
        panel.klikLihatRencana();
        await tunggu(() => panel.rencanaTergantungBanyak() === 2, 'usulan kedua menggantung');

        panel.lepasRencana(1);
        await tunggu(() => /UsulanKedua/.test(panel.hasil()), 'usulan kedua tergambar');
        panel.lepasRencana(0);
        await panel.tenang();

        assert.match(panel.hasil(), /UsulanKedua/);
        assert.match(panel.sumber(), /rev-kedua/,
            'Provenance harus tetap milik jawaban yang benar-benar tergambar.');
    } finally {
        panel.tutup();
    }
});

test('kepala kembali menerangkan daftar begitu hasilnya dibuang', async () => {
    const panel = await panelSiap();
    try {
        panel.ubahChapter('Chapter 1', { revisi: 'rev-hasil' });
        await mintaRencana(panel, 1, 'Ibukota');
        await tunggu(() => panel.adaHasil(), 'rencana tergambar');
        assert.match(panel.sumber(), /Rencana di bawah dibaca/);

        panel.ketikNamaBaru('Metropolis');
        await panel.tenang();
        assert.match(panel.sumber(), /Daftar deklarasi dibaca/,
            'Tanpa hasil, yang diterangkan kepala adalah daftar pilihannya.');
    } finally {
        panel.tutup();
    }
});

// ============================================================================
// Isi kreator adalah teks
// ============================================================================

test('nama yang berisi markup ditampilkan sebagai teks, bukan dijalankan', async () => {
    const panel = await panelSiap({
        simbolPerChapter: {
            'Chapter 1': [{
                kind: 'label', index: 1,
                name: '<img src=x onerror="window.__ditembus = true">', entryId: null
            }]
        }
    });
    try {
        assert.match(panel.pilihanTersedia()[0], /<img src=x/,
            'Nama milik kreator harus terbaca apa adanya di daftar pilihan.');

        await mintaRencana(panel, 0, '<b>Tebal</b>');
        await tunggu(() => panel.adaHasil(), 'rencana tergambar');

        assert.match(panel.hasil(), /<img src=x onerror=/);
        assert.match(panel.hasil(), /<b>Tebal<\/b>/);
        assert.equal(panel.win.__ditembus, undefined);
        // Yang lahir di area hasil cuma elemen milik panel. Satu `img` atau `b` di
        // sini berarti tulisan kreator sudah ditafsirkan sebagai markup.
        const tag = new Set(panel.tagHasil());
        assert.ok(!tag.has('img') && !tag.has('b') && !tag.has('script'),
            JSON.stringify([...tag]));
    } finally {
        panel.tutup();
    }
});

// ============================================================================
// Keadaan chapter
// ============================================================================

test('chapter yang menunggu pemulihan diperingatkan di panelnya', async () => {
    const panel = await panelSiap({ blocked: true });
    try {
        assert.match(panel.sumber(), /menunggu pemulihan/);
        assert.match(panel.sumber(), /tidak dapat dinyatakan siap/);
    } finally {
        panel.tutup();
    }
});

test('tanpa chapter terbuka, tombolnya mati dan panel menolak membuka', async () => {
    const panel = buatPanelRename();
    try {
        panel.gantiChapter(null);
        await panel.tenang();
        assert.equal(panel.win.document.getElementById('open-rename-preview-btn').disabled, true,
            'Tombol tanpa chapter terbuka tidak punya arti apa pun.');

        // Penjaga kedua, di dalam handler-nya sendiri: tombol yang kebetulan masih
        // hidup karena event pergantian belum sampai tetap tidak boleh membuka panel.
        panel.gantiChapterDiam('Chapter 1');
        panel.win.VN.Events.emit('editing:chapter', { chapter: 'Chapter 1' });
        await panel.tenang();
        panel.gantiChapterDiam(null);
        panel.klikBuka();
        await panel.tenang();
        assert.equal(panel.terbuka(), false);
        assert.equal(panel.pesanTerakhir().jenis, 'error');
    } finally {
        panel.tutup();
    }
});

test('Baca Ulang memuat daftar lalu menyusun rencananya lagi', async () => {
    const panel = await panelSiap();
    try {
        await mintaRencana(panel, 1, 'Ibukota');
        await tunggu(() => panel.adaHasil(), 'rencana pertama tergambar');
        const daftarSebelum = panel.permintaanDaftar.length;

        panel.klikBacaUlang();
        await tunggu(() => panel.permintaanRencana.length === 2, 'rencana disusun ulang');
        assert.equal(panel.permintaanDaftar.length, daftarSebelum + 1,
            'Daftar dibaca ulang dulu: posisi entri yang basi menghasilkan penolakan ' +
            'yang membingungkan.');
        assert.match(panel.hasil(), /Ibukota/);
    } finally {
        panel.tutup();
    }
});
