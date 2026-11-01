// VN-05 B tahap 2B putaran 1: executor rename lintas dokumen dan recovery-nya.
//
// Semua yang di bawah menulis ke DISK SUNGGUHAN, di direktori sementara milik
// eksekusi test ini. Mock filesystem tidak menjawab pertanyaan yang justru
// menentukan di sini: apakah rename benar-benar mengganti berkas, apakah backup
// benar-benar ada saat dibutuhkan, dan apakah proses berikutnya bisa membaca
// keadaan yang ditinggalkan proses sebelumnya.
//
// Yang dijaga ketat: tidak satu pun test menyentuh novel sungguhan, save pemain,
// atau folder proyek. Fixture-nya di bawah os.tmpdir(), dibuat dan dihapus per
// test, dan penghapusannya dijaga asersi path.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { engineDir } = require('./helpers/paths');
const { buatChapterUji, fsYangGagal, sha } = require('./helpers/rename-fixture');

const { createRenameExecutor, JOURNAL_FORMAT_VERSION } =
    require(path.join(engineDir, 'rename-executor.js'));

function kodeIssue(hasil) {
    return (hasil.issues || []).map(issue => issue.code);
}

/**
 * Temp milik satu target DI DALAM folder chapter.
 *
 * Pembandingan substring saja tidak cukup, dan ini sempat membuat seluruh test
 * kegagalan menguji tahap yang salah: backup untuk `script.en.json` bernama
 * `backup.script.en.json`, jadi temp-nya juga memuat potongan `.script.en.json.`
 * dan suntikan kegagalannya menyala saat backup, bukan saat target diganti.
 */
function tempTargetDi(chapterDir, namaBerkas) {
    return (target) => {
        const jalur = String(target);
        return path.resolve(path.dirname(jalur)) === path.resolve(chapterDir)
            && path.basename(jalur).startsWith('.' + namaBerkas + '.')
            && jalur.endsWith('.tmp');
    };
}

// ============================================================================
// 1. Penerapan sehat
// ============================================================================

test('rename sehat mengubah sumber dan seluruh bahasa, tetangga tidak tersentuh', (t) => {
    const uji = buatChapterUji(t);
    const sebelum = uji.inventarisChapter();
    const layanan = uji.buatLayanan();

    const persiapan = uji.siapkan(layanan);
    assert.equal(persiapan.ok, true, JSON.stringify(persiapan.issues));
    assert.equal(persiapan.transaction.requiresDecision, false);
    assert.equal(persiapan.transaction.documents.length, 3);

    const hasil = layanan.applyRenameTransaction(persiapan.transaction);
    assert.equal(hasil.ok, true, JSON.stringify(hasil.issues));
    assert.equal(hasil.state, 'committed');

    // --- Isi tiap dokumen ---
    ['', 'en', 'ja'].forEach((kode) => {
        const isi = uji.bacaDokumen(kode || null);
        assert.equal(isi[0].name, 'Baru', kode || 'dasar');
        assert.equal(isi[2].name, 'Baru.Anak', 'Keturunan ikut satu unit.');
        assert.equal(isi[4].target, 'Baru.Anak');
        assert.equal(isi[5].choices[0].jump, 'Baru');
        assert.equal(isi[5].choices[1].jump, 'LamaSekali',
            'Label berawalan mirip bukan keturunan, jadi ia tidak ikut.');
        assert.equal(isi[6].name, 'LamaSekali');
        assert.equal(isi[1].entryId, 'e_0000000000000001', 'ID yang ada dipertahankan.');
        assert.deepEqual(isi[3].muatanExtension, { versi: 3, data: [1, 2] });
    });
    assert.equal(uji.bacaDokumen('en')[1].text, '[EN] Di blok lama',
        'Teks terjemahan tidak boleh ikut tergeser.');
    assert.equal(uji.bacaDokumen('ja')[3].text, '[JA] Di anak');

    // --- Receipt cocok dengan disk ---
    assert.equal(hasil.receipt.documents.length, 3);
    hasil.receipt.documents.forEach((dokumen) => {
        assert.equal(dokumen.byteRevision, sha(fs.readFileSync(dokumen.target)),
            'Revisi byte pada receipt harus revisi yang benar-benar ada di disk.');
    });

    // --- Tidak ada berkas yang bertambah atau hilang ---
    const sesudah = uji.inventarisChapter();
    assert.deepEqual(Object.keys(sesudah).sort(), Object.keys(sebelum).sort(),
        'Tidak boleh ada temp yang tertinggal atau berkas yang lenyap.');
    assert.equal(sesudah['catatan-tetangga.txt'], sebelum['catatan-tetangga.txt'],
        'Berkas tetangga di folder yang sama tidak boleh tersentuh.');
    ['script.json', 'script.en.json', 'script.ja.json'].forEach((nama) => {
        assert.notEqual(sesudah[nama], sebelum[nama], nama + ' seharusnya memang berubah.');
    });

    // --- Artefak yang sengaja dipertahankan ---
    const artefak = fs.readdirSync(path.join(uji.artifactsRoot, hasil.receipt.transactionId)).sort();
    assert.deepEqual(artefak, ['backup.script.en.json', 'backup.script.ja.json',
        'backup.script.json', 'journal.json', 'receipt.json']);
    assert.deepEqual(layanan.findPendingTransactions().transactions, [],
        'Transaksi yang sudah committed tidak menahan apa pun.');
    assert.equal(layanan.inspectTransaction(hasil.receipt.transactionId).state, 'sudah-committed');
});

test('side story memakai aturan path produk yang sama', (t) => {
    const uji = buatChapterUji(t, { chapter: 'SideStories/Cerita Sampingan', languages: ['en'] });
    const layanan = uji.buatLayanan();
    const persiapan = uji.siapkan(layanan);
    assert.equal(persiapan.ok, true, JSON.stringify(persiapan.issues));

    const hasil = layanan.applyRenameTransaction(persiapan.transaction);
    assert.equal(hasil.ok, true, JSON.stringify(hasil.issues));
    assert.equal(uji.bacaDokumen(null)[0].name, 'Baru');
    assert.equal(uji.bacaDokumen('en')[0].name, 'Baru');
});

test('daftar bahasa ditemukan dari chapter, bukan dari yang sedang terbuka', (t) => {
    const uji = buatChapterUji(t, { languages: ['en', 'ja', 'fr'] });
    const layanan = uji.buatLayanan();
    const snapshot = layanan.readChapterSnapshot({
        storyTitle: uji.storyTitle, chapter: uji.chapter });

    assert.deepEqual(snapshot.snapshot.languages, ['en', 'fr', 'ja']);
    const hasil = layanan.applyRenameTransaction(uji.siapkan(layanan).transaction);
    assert.equal(hasil.ok, true);
    ['en', 'fr', 'ja'].forEach((kode) => {
        assert.equal(uji.bacaDokumen(kode)[0].name, 'Baru',
            'Bahasa yang tidak sedang dibuka tetap harus ikut, kalau tidak ia menyebut nama ' +
            'yang sudah tidak ada.');
    });
});

// ============================================================================
// 2. Rencana yang tidak boleh menulis apa pun
// ============================================================================

test('no-op tidak membuat transaksi tulis dan tidak menyentuh artefak', (t) => {
    const uji = buatChapterUji(t);
    const sebelum = uji.inventarisChapter();
    const layanan = uji.buatLayanan();

    const persiapan = uji.siapkan(layanan, { newName: 'Lama' });
    assert.equal(persiapan.ok, true);
    assert.equal(persiapan.noop, true);
    assert.equal(persiapan.transaction, null,
        'Nol perubahan tidak boleh menghasilkan transaksi yang bisa diterapkan.');

    assert.deepEqual(uji.inventarisChapter(), sebelum);
    assert.deepEqual(uji.inventarisArtefak(), {},
        'Backup dan jurnal untuk nol perubahan cuma meninggalkan keadaan tertunda.');
});

test('rencana yang ditolak planner tidak menghasilkan transaksi', (t) => {
    const uji = buatChapterUji(t);
    const sebelum = uji.inventarisChapter();
    const layanan = uji.buatLayanan();

    // `LamaSekali` sudah ada, jadi rename ini membuat duplikat.
    const persiapan = uji.siapkan(layanan, { newName: 'LamaSekali' });
    assert.equal(persiapan.ok, false);
    assert.equal(persiapan.transaction, null);
    assert.ok(kodeIssue(persiapan).includes('RENCANA_DITOLAK'));

    assert.deepEqual(uji.inventarisChapter(), sebelum);
    assert.deepEqual(uji.inventarisArtefak(), {});
});

// ============================================================================
// 3. Tujuan dinamis dan keputusan pemanggil
// ============================================================================

function siapkanDinamis(t) {
    const uji = buatChapterUji(t, { languages: ['en'] });
    const naskah = [
        { type: 'label', name: 'Lama' },
        { type: 'dialogue', text: 'Di sini' },
        { type: 'jump', target: 'Lama' },
        { type: 'jump', targetConcat: ['Lama', 'Sekali'] },
        { type: 'label', name: 'LamaSekali' },
        { type: 'dialogue', text: 'Tetangga' }
    ];
    const terjemahan = naskah.map(e => Object.assign({}, e,
        typeof e.text === 'string' ? { text: '[EN] ' + e.text } : {}));
    fs.writeFileSync(uji.jalurDokumen(null), JSON.stringify(naskah, null, 2));
    fs.writeFileSync(uji.jalurDokumen('en'), JSON.stringify(terjemahan, null, 2));
    return uji;
}

test('tujuan dinamis ditolak tanpa keputusan eksplisit', (t) => {
    const uji = siapkanDinamis(t);
    const sebelum = uji.inventarisChapter();
    const layanan = uji.buatLayanan();

    const persiapan = uji.siapkan(layanan);
    assert.equal(persiapan.ok, true, JSON.stringify(persiapan.issues));
    assert.equal(persiapan.transaction.requiresDecision, true);
    assert.equal(persiapan.transaction.verification, 'ada-yang-tidak-dapat-dipastikan');

    const ditolak = layanan.applyRenameTransaction(persiapan.transaction);
    assert.equal(ditolak.ok, false);
    assert.deepEqual(kodeIssue(ditolak), ['KEPUTUSAN_BELUM_ADA']);
    assert.deepEqual(uji.inventarisChapter(), sebelum, 'Tidak ada target yang berubah.');
    assert.deepEqual(uji.inventarisArtefak(), {});
});

test('keputusan wajib terikat ke rencana yang sama', (t) => {
    const uji = siapkanDinamis(t);
    const layanan = uji.buatLayanan();
    const persiapan = uji.siapkan(layanan);

    const salah = layanan.applyRenameTransaction(persiapan.transaction, {
        decision: { acknowledgedUnverifiable: true, planFingerprint: 'sha256-rencana-lain' }
    });
    assert.equal(salah.ok, false);
    assert.deepEqual(kodeIssue(salah), ['KEPUTUSAN_UNTUK_RENCANA_LAIN'],
        'Keputusan untuk rencana lain, chapter lain, atau revisi lain bukan keputusan untuk ini.');
    assert.equal(uji.bacaDokumen(null)[0].name, 'Lama');
});

test('keputusan yang sah mengizinkan kandidat tepat tanpa menulis literal concat', (t) => {
    const uji = siapkanDinamis(t);
    const layanan = uji.buatLayanan();
    const persiapan = uji.siapkan(layanan);

    const hasil = layanan.applyRenameTransaction(persiapan.transaction, {
        decision: {
            acknowledgedUnverifiable: true,
            planFingerprint: persiapan.transaction.planFingerprint
        }
    });
    assert.equal(hasil.ok, true, JSON.stringify(hasil.issues));

    const isi = uji.bacaDokumen(null);
    assert.equal(isi[0].name, 'Baru');
    assert.equal(isi[2].target, 'Baru');
    assert.deepEqual(isi[3].targetConcat, ['Lama', 'Sekali'],
        'Potongan concat tidak boleh diubah lewat pencarian teks, walaupun bunyinya persis ' +
        'nama lama. Rangkaian akhirnya ditentukan variabel saat dimainkan.');
    assert.equal(isi[4].name, 'LamaSekali');
});

// ============================================================================
// 4. Tiket pemanggil bukan sumber kebenaran
// ============================================================================

test('menyunting tiket tidak dapat mengubah byte atau path yang disetujui layanan', (t) => {
    const uji = buatChapterUji(t);
    const layanan = uji.buatLayanan();
    const persiapan = uji.siapkan(layanan);
    const tiket = persiapan.transaction;

    const luar = path.join(uji.akar, 'DIBAJAK.json');
    tiket.documents[0].target = luar;
    tiket.documents[0].candidateByteRevision = 'palsu';
    tiket.documents.push({ role: 'translation', lang: 'zz',
        target: path.join(uji.chapterDir, 'script.zz.json') });
    tiket.chapterDir = uji.akar;
    tiket.plan.safeToApply = true;
    tiket.requiresDecision = false;

    const hasil = layanan.applyRenameTransaction(tiket);
    assert.equal(hasil.ok, true, 'Rencana aslinya memang sah; yang diabaikan suntingannya.');
    assert.equal(fs.existsSync(luar), false, 'Path dari tiket tidak pernah dipakai menulis.');
    assert.equal(fs.existsSync(path.join(uji.chapterDir, 'script.zz.json')), false,
        'Dokumen yang disisipkan pemanggil tidak menjadi berkas baru.');
    assert.equal(uji.bacaDokumen(null)[0].name, 'Baru');
    assert.equal(hasil.receipt.documents.length, 3, 'Daftar dokumennya tetap milik layanan.');
});

test('tiket dengan sidik jari yang tidak cocok ditolak', (t) => {
    const uji = buatChapterUji(t);
    const layanan = uji.buatLayanan();
    const persiapan = uji.siapkan(layanan);
    const tiket = persiapan.transaction;
    tiket.planFingerprint = 'sha256-bukan-rencana-ini';

    const hasil = layanan.applyRenameTransaction(tiket);
    assert.equal(hasil.ok, false);
    assert.deepEqual(kodeIssue(hasil), ['TIKET_TIDAK_COCOK']);
    assert.equal(uji.bacaDokumen(null)[0].name, 'Lama');
});

test('transaksi yang disiapkan instance lain tidak dapat diterapkan', (t) => {
    const uji = buatChapterUji(t);
    const persiapan = uji.siapkan(uji.buatLayanan());
    const layananBaru = uji.buatLayanan();

    const hasil = layananBaru.applyRenameTransaction(persiapan.transaction);
    assert.equal(hasil.ok, false);
    assert.deepEqual(kodeIssue(hasil), ['TRANSAKSI_TIDAK_DIKENAL']);
    assert.equal(uji.bacaDokumen(null)[0].name, 'Lama');
});

// ============================================================================
// 5. Dokumen yang bergeser sebelum penerapan
// ============================================================================

for (const kasus of [
    { nama: 'sumber', kode: null },
    { nama: 'terjemahan', kode: 'ja' }
]) {
    test('perubahan isi pada ' + kasus.nama + ' membatalkan seluruh apply', (t) => {
        const uji = buatChapterUji(t);
        const layanan = uji.buatLayanan();
        const persiapan = uji.siapkan(layanan);

        const isi = uji.bacaDokumen(kasus.kode);
        isi[1].text = 'Disunting orang lain';
        fs.writeFileSync(uji.jalurDokumen(kasus.kode), JSON.stringify(isi, null, 2));
        const versiLuar = uji.byteDokumen(kasus.kode);

        const hasil = layanan.applyRenameTransaction(persiapan.transaction);
        assert.equal(hasil.ok, false);
        assert.equal(hasil.state, 'ditolak');
        assert.ok(kodeIssue(hasil).includes('DOKUMEN_BERUBAH'));

        assert.deepEqual(uji.byteDokumen(kasus.kode), versiLuar,
            'Versi orang lain harus utuh.');
        assert.equal(uji.bacaDokumen(null)[0].name, 'Lama',
            'Tidak boleh ada satu pun target yang sempat diganti.');
        assert.deepEqual(uji.inventarisArtefak(), {},
            'Penolakan terjadi sebelum backup dan jurnal dibuat.');
    });
}

test('indentasi saja yang berubah tetap membatalkan apply', (t) => {
    // Revisi konten planner sengaja mengabaikan format, dan justru karena itu ia
    // tidak boleh menjadi izin menimpa: berkas yang sudah dirapikan orang lain
    // akan kehilangan perapiannya tanpa jejak.
    const uji = buatChapterUji(t);
    const layanan = uji.buatLayanan();
    const persiapan = uji.siapkan(layanan);

    const isi = uji.bacaDokumen('en');
    fs.writeFileSync(uji.jalurDokumen('en'), JSON.stringify(isi, null, 4));
    const versiLuar = uji.byteDokumen('en');

    const hasil = layanan.applyRenameTransaction(persiapan.transaction);
    assert.equal(hasil.ok, false);
    assert.ok(kodeIssue(hasil).includes('DOKUMEN_BERUBAH'));
    assert.deepEqual(uji.byteDokumen('en'), versiLuar);
    assert.equal(uji.bacaDokumen(null)[0].name, 'Lama');
});

test('bahasa yang lahir atau hilang membatalkan seluruh apply', (t) => {
    const uji = buatChapterUji(t);
    const layanan = uji.buatLayanan();

    const lahir = uji.siapkan(layanan);
    fs.writeFileSync(uji.jalurDokumen('de'),
        fs.readFileSync(uji.jalurDokumen('en')));
    const hasilLahir = layanan.applyRenameTransaction(lahir.transaction);
    assert.equal(hasilLahir.ok, false);
    assert.ok(kodeIssue(hasilLahir).includes('DAFTAR_BAHASA_BERUBAH'));
    assert.equal(uji.bacaDokumen(null)[0].name, 'Lama');

    fs.unlinkSync(uji.jalurDokumen('de'));
    const hilang = uji.siapkan(layanan);
    fs.unlinkSync(uji.jalurDokumen('ja'));
    const hasilHilang = layanan.applyRenameTransaction(hilang.transaction);
    assert.equal(hasilHilang.ok, false);
    assert.ok(kodeIssue(hasilHilang).includes('DAFTAR_BAHASA_BERUBAH'));
    assert.equal(uji.bacaDokumen(null)[0].name, 'Lama');
});

test('satu berkas bahasa yang rusak menolak snapshot, bukan dikeluarkan dari daftar', (t) => {
    // Mengeluarkannya dari daftar membuat operasinya TERLIHAT lengkap, lalu
    // meninggalkan satu bahasa memakai nama lama tanpa ada yang mengeluh.
    const uji = buatChapterUji(t);
    fs.writeFileSync(uji.jalurDokumen('ja'), '{ ini bukan json }');
    const layanan = uji.buatLayanan();

    const snapshot = layanan.readChapterSnapshot({
        storyTitle: uji.storyTitle, chapter: uji.chapter });
    assert.equal(snapshot.ok, false);
    assert.deepEqual(kodeIssue(snapshot), ['TERJEMAHAN_TIDAK_TERBACA']);
    assert.equal(snapshot.snapshot, null);
    assert.equal(uji.bacaDokumen(null)[0].name, 'Lama');
});

// ============================================================================
// 6. Dua apply pada chapter yang sama
// ============================================================================

test('rencana lama tidak menimpa hasil apply yang sudah lebih dulu commit', (t) => {
    const uji = buatChapterUji(t);
    const layanan = uji.buatLayanan();
    const pertama = uji.siapkan(layanan);
    const kedua = uji.siapkan(layanan, { newName: 'BaruSekali' });

    assert.equal(layanan.applyRenameTransaction(pertama.transaction).ok, true);
    const setelahPertama = uji.byteDokumen(null);

    const hasilKedua = layanan.applyRenameTransaction(kedua.transaction);
    assert.equal(hasilKedua.ok, false, 'Rencana kedua disusun di atas isi yang sudah usang.');
    assert.ok(kodeIssue(hasilKedua).includes('DOKUMEN_BERUBAH'));
    assert.deepEqual(uji.byteDokumen(null), setelahPertama,
        'Hasil apply pertama tidak boleh tertimpa rencana lama.');
});

test('apply yang masuk ulang saat apply lain berjalan ditolak koordinator', (t) => {
    const uji = buatChapterUji(t);
    let masukUlang = null;
    let sudahMencoba = false;

    const fsPemicu = Object.assign({}, fs, {
        renameSync(dari, ke) {
            const hasil = fs.renameSync(dari, ke);
            if (!sudahMencoba && path.resolve(path.dirname(ke)) === path.resolve(uji.chapterDir)) {
                sudahMencoba = true;
                masukUlang = layanan.applyRenameTransaction(kedua.transaction);
            }
            return hasil;
        }
    });

    const layanan = uji.buatLayanan({ fsImpl: fsPemicu });
    const pertama = uji.siapkan(layanan);
    const kedua = uji.siapkan(layanan, { newName: 'BaruSekali' });

    const hasil = layanan.applyRenameTransaction(pertama.transaction);
    assert.equal(hasil.ok, true, JSON.stringify(hasil.issues));
    assert.ok(masukUlang, 'Prasyarat: apply kedua memang sempat dipanggil dari dalam yang pertama.');
    assert.equal(masukUlang.ok, false);
    assert.deepEqual(kodeIssue(masukUlang), ['CHAPTER_SEDANG_DIPAKAI']);
    assert.equal(uji.bacaDokumen(null)[0].name, 'Baru');
});

// ============================================================================
// 7. Kegagalan I/O pada tiap tahap
// ============================================================================

test('kegagalan backup berarti tidak ada satu pun target yang berubah', (t) => {
    const uji = buatChapterUji(t);
    const sebelum = uji.inventarisChapter();
    const layanan = uji.buatLayanan({
        fsImpl: fsYangGagal('openSync', ([target]) =>
            String(target).includes('backup.script.'))
    });
    const persiapan = uji.siapkan(layanan);

    const hasil = layanan.applyRenameTransaction(persiapan.transaction);
    assert.equal(hasil.ok, false);
    assert.equal(hasil.state, 'ditolak');
    assert.deepEqual(kodeIssue(hasil), ['PERSIAPAN_GAGAL']);
    assert.deepEqual(uji.inventarisChapter(), sebelum);
});

test('kegagalan jurnal persiapan berarti tidak ada satu pun target yang berubah', (t) => {
    const uji = buatChapterUji(t);
    const sebelum = uji.inventarisChapter();
    const layanan = uji.buatLayanan({
        fsImpl: fsYangGagal('openSync', ([target]) => String(target).includes('journal.json'))
    });
    const persiapan = uji.siapkan(layanan);

    const hasil = layanan.applyRenameTransaction(persiapan.transaction);
    assert.equal(hasil.ok, false);
    assert.deepEqual(kodeIssue(hasil), ['PERSIAPAN_GAGAL']);
    assert.deepEqual(uji.inventarisChapter(), sebelum,
        'Jurnal harus tersimpan sebelum target pertama disentuh, bukan sesudahnya.');
});

for (const operasi of ['writeFileSync', 'fsyncSync', 'renameSync']) {
    test('kegagalan ' + operasi + ' pada dokumen kedua memulihkan seluruh byte lama', (t) => {
        const uji = buatChapterUji(t);
        const byteAwal = {
            dasar: uji.byteDokumen(null),
            en: uji.byteDokumen('en'),
            ja: uji.byteDokumen('ja')
        };
        const jejakSaatGagal = {};

        // Gagal pada dokumen KEDUA, yaitu sesudah script.json benar-benar
        // tergantikan. Isi target pertama direkam tepat pada saat itu supaya
        // "sempat berubah" menjadi kontrol yang terbukti, bukan asumsi.
        let dokumenKe = 0;
        let sudahGagal = false;
        const tempDokumenKedua = tempTargetDi(uji.chapterDir, 'script.en.json');
        const fsImpl = Object.assign({}, fs, {
            openSync(target, ...sisa) {
                if (tempDokumenKedua(target)) dokumenKe = 2;
                return fs.openSync(target, ...sisa);
            },
            [operasi](...argumen) {
                // Sekali saja. Kegagalan yang menetap akan ikut menjatuhkan
                // pemulihannya, dan yang diuji berubah menjadi kasus lain
                // (pemulihan yang gagal, yang punya test-nya sendiri di bawah).
                if (dokumenKe === 2 && !sudahGagal) {
                    sudahGagal = true;
                    jejakSaatGagal.dasar = fs.readFileSync(uji.jalurDokumen(null));
                    const error = new Error('kegagalan disengaja pada ' + operasi);
                    error.code = 'EIO';
                    throw error;
                }
                return fs[operasi](...argumen);
            }
        });

        const layanan = uji.buatLayanan({ fsImpl });
        const persiapan = uji.siapkan(layanan);
        const hasil = layanan.applyRenameTransaction(persiapan.transaction);

        assert.equal(hasil.ok, false, 'Tidak boleh ada sukses palsu.');
        assert.ok(kodeIssue(hasil).includes('PENERAPAN_GAGAL'));
        assert.equal(hasil.state, 'dipulihkan');

        // Kontrol: target pertama memang sempat berubah sebelum dipulihkan.
        assert.ok(jejakSaatGagal.dasar, 'Prasyarat: kegagalannya memang terjadi di dokumen kedua.');
        assert.notDeepEqual(jejakSaatGagal.dasar, byteAwal.dasar,
            'Kalau script.json tidak pernah berubah, test ini tidak menguji pemulihan apa pun.');

        assert.deepEqual(uji.byteDokumen(null), byteAwal.dasar, 'script.json kembali utuh.');
        assert.deepEqual(uji.byteDokumen('en'), byteAwal.en);
        assert.deepEqual(uji.byteDokumen('ja'), byteAwal.ja);
        assert.deepEqual(layanan.findPendingTransactions().transactions, [],
            'Transaksi yang sudah dipulihkan tidak lagi menahan chapter.');
    });
}

test('commit yang gagal dicatat tidak dilaporkan berhasil', (t) => {
    const uji = buatChapterUji(t);
    const layanan = uji.buatLayanan({
        fsImpl: fsYangGagal('openSync', ([target]) => String(target).includes('receipt.json'))
    });
    const persiapan = uji.siapkan(layanan);

    const hasil = layanan.applyRenameTransaction(persiapan.transaction);
    assert.equal(hasil.ok, false,
        'Tanpa bukti commit yang tersimpan, tidak ada cara membedakannya dari transaksi ' +
        'yang mati tepat sebelum menulis buktinya.');
    assert.equal(hasil.state, 'perlu-recovery');
    assert.deepEqual(kodeIssue(hasil), ['COMMIT_TIDAK_TERCATAT']);

    const tertunda = layanan.findPendingTransactions().transactions;
    assert.equal(tertunda.length, 1);
    assert.equal(tertunda[0].state, 'seluruhnya-menerapkan');
});

// ============================================================================
// 8. Recovery
// ============================================================================

function transaksiTertunda(t, uji) {
    // Buat keadaan parsial nyata: dokumen kedua gagal ditulis, dan pemulihan
    // otomatisnya ikut dimatikan supaya transaksinya benar-benar tertinggal.
    let dokumenKe = 0;
    const tempDokumenKedua = tempTargetDi(uji.chapterDir, 'script.en.json');
    const fsImpl = Object.assign({}, fs, {
        openSync(target, ...sisa) {
            if (tempDokumenKedua(target)) dokumenKe = 2;
            // Jurnal tetap boleh ditulis: yang diuji transaksi yang tertinggal
            // dengan catatan lengkap, bukan transaksi tanpa jejak apa pun.
            if (dokumenKe === 2 && !String(target).includes('journal.json')) {
                const error = new Error('kegagalan disengaja');
                error.code = 'EIO';
                throw error;
            }
            return fs.openSync(target, ...sisa);
        }
    });
    const layanan = uji.buatLayanan({ fsImpl });
    const persiapan = uji.siapkan(layanan);
    const hasil = layanan.applyRenameTransaction(persiapan.transaction);
    assert.equal(hasil.ok, false);
    assert.equal(hasil.state, 'perlu-recovery',
        'Prasyarat: pemulihan otomatisnya memang ikut gagal.');
    return persiapan.transaction.transactionId;
}

test('keadaan tertunda tetap dapat diperiksa dan menahan apply baru', (t) => {
    const uji = buatChapterUji(t);
    // Tiketnya disiapkan MUMPUNG chapter masih sehat. Menyiapkannya sesudah
    // keadaan parsial terbentuk akan ditolak lebih dulu oleh planner (dokumennya
    // memang sudah tidak sejajar), dan yang diuji bukan lagi penjaga ini.
    const layananSehat = uji.buatLayanan();
    const tiketSehat = uji.siapkan(layananSehat, { newName: 'BaruLagi' }).transaction;

    const id = transaksiTertunda(t, uji);

    const layananBaru = uji.buatLayanan();
    const tertunda = layananBaru.findPendingTransactions().transactions;
    assert.equal(tertunda.length, 1);
    assert.equal(tertunda[0].transactionId, id);
    assert.equal(tertunda[0].state, 'sebagian-menerapkan');

    const ditolak = layananSehat.applyRenameTransaction(tiketSehat);
    assert.equal(ditolak.ok, false);
    assert.deepEqual(kodeIssue(ditolak), ['CHAPTER_MENUNGGU_RECOVERY'],
        'Menerapkan rencana baru di atas keadaan yang belum jelas membuat backup lama ' +
        'kehilangan artinya.');
});

test('recovery dari instance baru memulihkan seluruh dokumen', (t) => {
    const uji = buatChapterUji(t);
    const byteAwal = {
        dasar: uji.byteDokumen(null), en: uji.byteDokumen('en'), ja: uji.byteDokumen('ja')
    };
    const id = transaksiTertunda(t, uji);
    assert.notDeepEqual(uji.byteDokumen(null), byteAwal.dasar,
        'Prasyarat: target pertama memang sudah berubah.');

    const layananBaru = uji.buatLayanan();
    const pemulihan = layananBaru.recoverTransaction(id);
    assert.equal(pemulihan.ok, true, JSON.stringify(pemulihan.issues));
    assert.equal(pemulihan.state, 'sudah-dipulihkan');
    assert.equal(layananBaru.inspectTransaction(id).terminal, true,
        'Pemulihan yang tuntas mengakhiri hak menulis transaksi itu, bukan cuma ' +
        'mengembalikan isinya.');

    assert.deepEqual(uji.byteDokumen(null), byteAwal.dasar);
    assert.deepEqual(uji.byteDokumen('en'), byteAwal.en);
    assert.deepEqual(uji.byteDokumen('ja'), byteAwal.ja);
    assert.deepEqual(layananBaru.findPendingTransactions().transactions, []);
});

test('recovery yang diulang tidak merusak, dan rename berikutnya berhasil', (t) => {
    const uji = buatChapterUji(t);
    const byteAwal = uji.byteDokumen(null);
    const id = transaksiTertunda(t, uji);

    const layananBaru = uji.buatLayanan();
    assert.equal(layananBaru.recoverTransaction(id).ok, true);
    const setelahSekali = uji.inventarisChapter();

    const kedua = layananBaru.recoverTransaction(id);
    assert.equal(kedua.ok, true);
    assert.deepEqual(kedua.restored, [],
        'Dokumen yang sudah berisi byte sumber tidak ditulis ulang.');
    assert.deepEqual(uji.inventarisChapter(), setelahSekali);
    assert.deepEqual(uji.byteDokumen(null), byteAwal);

    const persiapan = uji.siapkan(layananBaru, { newName: 'BaruLagi' });
    const hasil = layananBaru.applyRenameTransaction(persiapan.transaction);
    assert.equal(hasil.ok, true, JSON.stringify(hasil.issues));
    assert.equal(uji.bacaDokumen(null)[0].name, 'BaruLagi');
    assert.equal(uji.bacaDokumen('ja')[0].name, 'BaruLagi');
});

test('versi ketiga sebelum recovery dipertahankan, tidak ditimpa tebakan', (t) => {
    const uji = buatChapterUji(t);
    const id = transaksiTertunda(t, uji);

    const isiOrangLain = JSON.stringify([{ type: 'dialogue', text: 'Disunting orang lain' }], null, 2);
    fs.writeFileSync(uji.jalurDokumen(null), isiOrangLain);

    const layananBaru = uji.buatLayanan();
    const pemeriksaan = layananBaru.inspectTransaction(id);
    assert.equal(pemeriksaan.state, 'konflik');
    assert.equal(pemeriksaan.documents.find(d => d.lang === null).state, 'versi-ketiga');

    const pemulihan = layananBaru.recoverTransaction(id);
    assert.equal(pemulihan.ok, false);
    assert.ok(kodeIssue(pemulihan).includes('TARGET_BUKAN_VERSI_YANG_DIKENAL'));
    assert.deepEqual(pemulihan.restored, [], 'Tidak satu pun target ditimpa.');
    assert.equal(fs.readFileSync(uji.jalurDokumen(null), 'utf8'), isiOrangLain,
        'Byte orang lain harus utuh.');

    const backup = path.join(uji.artifactsRoot, id, 'backup.script.json');
    assert.equal(fs.existsSync(backup), true, 'Bukti backup dipertahankan.');
});

test('backup yang rusak menolak pemulihan tanpa menyentuh target', (t) => {
    const uji = buatChapterUji(t);
    const id = transaksiTertunda(t, uji);
    const sebelum = uji.inventarisChapter();

    fs.writeFileSync(path.join(uji.artifactsRoot, id, 'backup.script.json'), 'rusak');

    const layananBaru = uji.buatLayanan();
    const pemulihan = layananBaru.recoverTransaction(id);
    assert.equal(pemulihan.ok, false);
    assert.ok(kodeIssue(pemulihan).includes('BACKUP_TIDAK_DAPAT_DIPAKAI'));
    assert.deepEqual(uji.inventarisChapter(), sebelum,
        'Kelayakan seluruh pemulihan diperiksa dulu, jadi tidak ada yang dikembalikan sebagian.');
});

test('pemulihan yang gagal di tengah tetap meninggalkan keadaan yang dapat diperiksa', (t) => {
    const uji = buatChapterUji(t);
    const id = transaksiTertunda(t, uji);

    const layananGagal = uji.buatLayanan({
        fsImpl: fsYangGagal('renameSync', ([, ke]) =>
            path.resolve(path.dirname(String(ke))) === path.resolve(uji.chapterDir))
    });
    const gagal = layananGagal.recoverTransaction(id);
    assert.equal(gagal.ok, false);
    assert.ok(kodeIssue(gagal).includes('PEMULIHAN_GAGAL'));

    // Tetap tertunda, tetap menahan, dan instance berikutnya tetap bisa bekerja.
    const layananBaru = uji.buatLayanan();
    assert.equal(layananBaru.findPendingTransactions().transactions.length, 1);
    const berhasil = layananBaru.recoverTransaction(id);
    assert.equal(berhasil.ok, true, JSON.stringify(berhasil.issues));
    assert.deepEqual(layananBaru.findPendingTransactions().transactions, []);
});

// ============================================================================
// 9. Kehilangan proses
// ============================================================================

test('proses yang mati sesudah target pertama dipulihkan proses berikutnya', (t) => {
    const uji = buatChapterUji(t);
    const byteAwal = {
        dasar: uji.byteDokumen(null), en: uji.byteDokumen('en'), ja: uji.byteDokumen('ja')
    };

    const anak = spawnSync(process.execPath, [
        path.join(__dirname, 'helpers', 'rename-kill-child.cjs'),
        uji.novelsRoot, uji.artifactsRoot, uji.chapterDir, uji.storyTitle, uji.chapter
    ], { encoding: 'utf8' });

    assert.notEqual(anak.status, 0,
        'Anak proses harus benar-benar berhenti, bukan menyelesaikan apply: ' +
        (anak.stderr || ''));
    assert.notEqual(anak.status, 4, 'Anak proses tidak sampai mati: ' + (anak.stderr || ''));

    // Bukti keadaan parsialnya ada di disk, bukan di memori proses yang sudah hilang.
    assert.notDeepEqual(uji.byteDokumen(null), byteAwal.dasar,
        'script.json seharusnya sudah tergantikan sebelum prosesnya mati.');
    assert.deepEqual(uji.byteDokumen('en'), byteAwal.en,
        'Dokumen kedua belum sempat disentuh.');

    const layananBaru = uji.buatLayanan();
    const tertunda = layananBaru.findPendingTransactions().transactions;
    assert.equal(tertunda.length, 1, 'Proses baru harus menemukan transaksinya sendiri.');
    assert.equal(tertunda[0].state, 'sebagian-menerapkan');

    const pemulihan = layananBaru.recoverTransaction(tertunda[0].transactionId);
    assert.equal(pemulihan.ok, true, JSON.stringify(pemulihan.issues));
    assert.deepEqual(uji.byteDokumen(null), byteAwal.dasar);
    assert.deepEqual(uji.byteDokumen('en'), byteAwal.en);
    assert.deepEqual(uji.byteDokumen('ja'), byteAwal.ja);

    const persiapan = uji.siapkan(layananBaru, { newName: 'BaruLagi' });
    assert.equal(layananBaru.applyRenameTransaction(persiapan.transaction).ok, true,
        'Sesudah dipulihkan, chapter ini harus dapat dipakai lagi.');
});

// ============================================================================
// 10. Jurnal yang tidak dapat dipercaya
// ============================================================================

function jurnalDari(uji, id) {
    return JSON.parse(fs.readFileSync(path.join(uji.artifactsRoot, id, 'journal.json'), 'utf8'));
}

function tulisJurnal(uji, id, jurnal) {
    fs.writeFileSync(path.join(uji.artifactsRoot, id, 'journal.json'),
        JSON.stringify(jurnal, null, 2));
}

test('jurnal versi asing ditolak tanpa dihapus atau dianggap sukses', (t) => {
    const uji = buatChapterUji(t);
    const id = transaksiTertunda(t, uji);
    const sebelum = uji.inventarisChapter();

    const jurnal = jurnalDari(uji, id);
    jurnal.journalFormatVersion = JOURNAL_FORMAT_VERSION + 7;
    tulisJurnal(uji, id, jurnal);

    const layanan = uji.buatLayanan();
    const pemeriksaan = layanan.inspectTransaction(id);
    assert.equal(pemeriksaan.ok, false);
    assert.equal(pemeriksaan.state, 'tidak-dapat-dipastikan');
    assert.ok(kodeIssue(pemeriksaan).includes('JURNAL_VERSI_ASING'));

    const pemulihan = layanan.recoverTransaction(id);
    assert.equal(pemulihan.ok, false);
    assert.deepEqual(pemulihan.restored, []);
    assert.deepEqual(uji.inventarisChapter(), sebelum);
    assert.equal(fs.existsSync(path.join(uji.artifactsRoot, id, 'journal.json')), true,
        'Artefaknya dipertahankan, bukan dibuang karena tidak dimengerti.');
    assert.equal(layanan.findPendingTransactions().transactions.length, 1,
        'Keadaan yang tidak diketahui bukan keadaan yang aman.');
});

test('jurnal rusak dan jurnal salah tempat ditolak', (t) => {
    const uji = buatChapterUji(t);
    const id = transaksiTertunda(t, uji);
    const layanan = uji.buatLayanan();

    const asli = jurnalDari(uji, id);

    tulisJurnal(uji, id, { journalFormatVersion: JOURNAL_FORMAT_VERSION });
    assert.ok(kodeIssue(layanan.inspectTransaction(id)).includes('JURNAL_SALAH_TEMPAT'),
        'Jurnal yang tidak menyebut transaksinya sendiri tidak boleh dipercaya.');

    // Dari jurnal ASLI, bukan dari yang barusan ditimpa.
    tulisJurnal(uji, id, Object.assign({}, asli, { documents: [] }));
    assert.ok(kodeIssue(layanan.inspectTransaction(id)).includes('JURNAL_RUSAK'));

    fs.writeFileSync(path.join(uji.artifactsRoot, id, 'journal.json'), 'bukan json');
    assert.ok(kodeIssue(layanan.inspectTransaction(id)).includes('JURNAL_TIDAK_TERBACA'));
});

for (const kasus of [
    {
        nama: 'target keluar dari folder chapter',
        ubah: (jurnal, uji) => {
            jurnal.documents[0].target = path.join(uji.akar, 'di-luar.json');
            return jurnal;
        },
        kode: 'TARGET_BUKAN_ANGGOTA_TRANSAKSI'
    },
    {
        nama: 'target menembus root lewat ..',
        ubah: (jurnal, uji) => {
            jurnal.documents[0].target = path.join(uji.chapterDir, '..', '..', '..', 'lolos.json');
            return jurnal;
        },
        kode: 'TARGET_BUKAN_ANGGOTA_TRANSAKSI'
    },
    {
        nama: 'backup keluar dari folder artefak',
        ubah: (jurnal, uji) => {
            jurnal.documents[0].backup = path.join(uji.akar, 'backup-liar.json');
            return jurnal;
        },
        kode: 'BACKUP_BUKAN_MILIK_TRANSAKSI'
    },
    {
        nama: 'backup menunjuk berkas sumbernya sendiri',
        ubah: (jurnal, uji) => {
            jurnal.documents[0].backup = uji.jalurDokumen(null);
            return jurnal;
        },
        kode: 'BACKUP_BUKAN_MILIK_TRANSAKSI'
    },
    {
        nama: 'dua dokumen menyasar target yang sama',
        ubah: (jurnal) => {
            jurnal.documents[1].target = jurnal.documents[0].target;
            return jurnal;
        },
        kode: 'TARGET_BUKAN_ANGGOTA_TRANSAKSI'
    },
    {
        nama: 'folder chapter keluar dari akar novel',
        ubah: (jurnal, uji) => {
            jurnal.chapter.chapterDir = uji.akar;
            return jurnal;
        },
        kode: 'JURNAL_CHAPTER_TIDAK_COCOK'
    },
    {
        // Berada di dalam folder chapter tidak membuktikan sebuah berkas anggota
        // transaksi rename. Berkas tetangga di folder yang sama memenuhi syarat itu
        // juga, dan sebelum koreksi ini ia lolos.
        nama: 'target tetangga di chapter yang sama',
        ubah: (jurnal, uji) => {
            jurnal.documents[0].target = path.join(uji.chapterDir, 'catatan-tetangga.txt');
            jurnal.documents[0].candidateByteRevision =
                sha(fs.readFileSync(path.join(uji.chapterDir, 'catatan-tetangga.txt')));
            return jurnal;
        },
        kode: 'TARGET_BUKAN_ANGGOTA_TRANSAKSI'
    },
    {
        nama: 'role sumber membawa kode bahasa',
        ubah: (jurnal) => { jurnal.documents[0].lang = 'en'; return jurnal; },
        kode: 'JURNAL_ROLE_TIDAK_SAH'
    },
    {
        nama: 'role yang tidak dikenal',
        ubah: (jurnal) => { jurnal.documents[0].role = 'lampiran'; return jurnal; },
        kode: 'JURNAL_ROLE_TIDAK_SAH'
    },
    {
        nama: 'kode bahasa di luar kontrak berkas',
        ubah: (jurnal) => { jurnal.documents[1].lang = '../en'; return jurnal; },
        kode: 'JURNAL_KODE_BAHASA_TIDAK_SAH'
    },
    {
        nama: 'dua dokumen sumber',
        ubah: (jurnal) => {
            jurnal.documents[1] = JSON.parse(JSON.stringify(jurnal.documents[0]));
            return jurnal;
        },
        kode: 'JURNAL_SUMBER_TIDAK_TUNGGAL'
    },
    {
        nama: 'dokumen bersarang yang bentuknya bukan catatan dokumen',
        ubah: (jurnal) => {
            jurnal.documents[1] = { role: 'translation', lang: 'en', target: { di: 'dalam' } };
            return jurnal;
        },
        kode: 'JURNAL_RUSAK'
    },
    {
        nama: 'rencana tidak disebut sama sekali',
        ubah: (jurnal) => { delete jurnal.planFingerprint; return jurnal; },
        kode: 'JURNAL_RUSAK'
    }
]) {
    test('jurnal ditolak: ' + kasus.nama, (t) => {
        const uji = buatChapterUji(t);
        const id = transaksiTertunda(t, uji);
        const sebelumChapter = uji.inventarisChapter();
        const sebelumAkar = fs.readdirSync(uji.akar).sort();

        tulisJurnal(uji, id, kasus.ubah(jurnalDari(uji, id), uji));

        const layanan = uji.buatLayanan();
        const pemeriksaan = layanan.inspectTransaction(id);
        assert.equal(pemeriksaan.ok, false);
        assert.ok(kodeIssue(pemeriksaan).includes(kasus.kode),
            'Diharapkan ' + kasus.kode + ', dapat ' + JSON.stringify(kodeIssue(pemeriksaan)));

        const pemulihan = layanan.recoverTransaction(id);
        assert.equal(pemulihan.ok, false);
        assert.deepEqual(pemulihan.restored, []);
        assert.deepEqual(uji.inventarisChapter(), sebelumChapter);
        assert.deepEqual(fs.readdirSync(uji.akar).sort(), sebelumAkar,
            'Tidak ada berkas baru di luar fixture, dan tidak ada yang dihapus.');
    });
}

// ============================================================================
// 11. Batas perakit
// ============================================================================

test('akar artefak tidak boleh berada di dalam pohon novel', (t) => {
    const uji = buatChapterUji(t);
    assert.throws(() => createRenameExecutor({
        visualNovelsRoot: uji.novelsRoot,
        artifactsRoot: path.join(uji.novelsRoot, 'artefak')
    }), /artifactsRoot tidak boleh berada di dalam/,
    'Artefak di dalam pohon novel akan ikut ter-hash ke manifest updater lalu ikut dirilis.');

    assert.throws(() => createRenameExecutor({ artifactsRoot: uji.artifactsRoot }),
        /visualNovelsRoot wajib/);
    assert.throws(() => createRenameExecutor({ visualNovelsRoot: uji.novelsRoot }),
        /artifactsRoot wajib/);
});

test('chapter di luar akar novel ditolak sebelum apa pun dibaca', (t) => {
    const uji = buatChapterUji(t);
    const layanan = uji.buatLayanan();

    ['../keluar', 'SideStories/../../keluar', ''].forEach((chapter) => {
        const hasil = layanan.readChapterSnapshot({ storyTitle: 'Novel Uji', chapter });
        assert.equal(hasil.ok, false, 'chapter "' + chapter + '" harus ditolak');
        assert.equal(hasil.snapshot, null);
    });

    const lintasNovel = layanan.readChapterSnapshot({
        storyTitle: '../..', chapter: 'Bab Satu' });
    assert.equal(lintasNovel.ok, false);
});
