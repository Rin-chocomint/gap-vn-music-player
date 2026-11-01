// VN-05 B tahap 2B putaran 1, koreksi R1-R4: batas snapshot, bukti terminal,
// discovery, dan kepemilikan artefak.
//
// Empat penjaga yang bentuknya berbeda tetapi kegagalannya satu jenis: sesuatu
// yang datang dari luar layanan diperlakukan sebagai kebenaran. Snapshot dari
// pemanggil, hash yang kebetulan serupa dengan kandidat lama, daftar kosong yang
// sebenarnya berarti "tidak terbaca", dan id transaksi yang ternyata bukan satu
// komponen path.
//
// Berkas terpisah dari rename-executor.test.js karena yang diuji di sini bukan
// alur transaksinya, melainkan batas mana yang boleh dipercaya. Semua penulisan
// tetap di direktori sementara milik eksekusi test ini.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { buatChapterUji, fsYangGagal, sha } = require('./helpers/rename-fixture');

const isSamePath = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

function kodeIssue(hasil) {
    return (hasil.issues || []).map(issue => issue.code);
}

function jurnalDari(uji, id) {
    return JSON.parse(fs.readFileSync(path.join(uji.artifactsRoot, id, 'journal.json'), 'utf8'));
}

/** Transaksi yang seluruh kandidatnya tertulis tetapi receipt-nya gagal disimpan. */
function transaksiTanpaReceipt(uji) {
    const layanan = uji.buatLayanan({
        fsImpl: fsYangGagal('openSync', ([target]) => String(target).includes('.receipt.json.'))
    });
    const persiapan = uji.siapkan(layanan);
    const hasil = layanan.applyRenameTransaction(persiapan.transaction);
    assert.equal(hasil.ok, false);
    assert.equal(hasil.state, 'perlu-recovery');
    assert.equal(uji.bacaDokumen(null)[0].name, 'Baru',
        'Prasyarat: seluruh kandidat memang sempat tertulis.');
    return persiapan.transaction.transactionId;
}

/** Transaksi yang berhenti di tengah: dokumen pertama tertulis, kedua gagal. */
function transaksiSebagian(uji) {
    let dokumenKe = 0;
    const fsImpl = Object.assign({}, fs, {
        openSync(target, ...sisa) {
            const jalur = String(target);
            if (path.resolve(path.dirname(jalur)) === path.resolve(uji.chapterDir)
                && path.basename(jalur).startsWith('.script.en.json.')) {
                dokumenKe = 2;
            }
            if (dokumenKe === 2 && !jalur.includes('journal.json')) {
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
    assert.equal(hasil.state, 'perlu-recovery');
    return persiapan.transaction.transactionId;
}

/**
 * Junction adalah PRASYARAT, bukan cabang yang boleh dilewati diam-diam.
 *
 * Sebelumnya kegagalan membuatnya dijawab `assert.ok(true)` lalu `return`, dan
 * itu tidak muncul sebagai apa pun di ringkasan suite: test-nya terhitung lulus
 * padahal tidak menguji satu hal pun. Kalau lingkungannya memang tidak mendukung,
 * yang benar adalah berhenti dengan alasan yang terbaca, bukan hijau palsu.
 */
function buatJunction(tujuan, tautan) {
    try {
        fs.symlinkSync(tujuan, tautan, 'junction');
    } catch (error) {
        throw new Error('Prasyarat lingkungan tidak terpenuhi: junction tidak dapat dibuat di ' +
            tautan + ' (' + error.code + ': ' + error.message + '). Kasus batas symlink pada ' +
            'paket ini tidak dapat diuji tanpa dukungan itu.');
    }
    if (!fs.lstatSync(tautan).isSymbolicLink()) {
        throw new Error('Prasyarat lingkungan tidak terpenuhi: ' + tautan + ' dibuat tetapi ' +
            'bukan tautan.');
    }
}

// ============================================================================
// R1: snapshot pemanggil bukan sumber kebenaran
// ============================================================================

test('R1: target yang disisipkan ke snapshot tidak menjadi berkas yang ditulis', (t) => {
    const uji = buatChapterUji(t);
    const layanan = uji.buatLayanan();
    const snapshot = layanan.readChapterSnapshot({
        storyTitle: uji.storyTitle, chapter: uji.chapter }).snapshot;

    const diLuar = path.join(uji.akar, 'dokumen-lain.txt');
    fs.writeFileSync(diLuar, 'byte milik berkas lain');
    snapshot.documents[0].target = diLuar;
    snapshot.chapterDir = uji.akar;

    const persiapan = layanan.prepareRenameTransaction({
        snapshot, selection: { kind: 'label', index: 0, name: 'Lama' }, newName: 'Baru' });
    assert.equal(persiapan.ok, true, 'Snapshot-nya sendiri sah; yang diabaikan suntingannya.');
    assert.equal(layanan.applyRenameTransaction(persiapan.transaction).ok, true);

    assert.equal(fs.readFileSync(diLuar, 'utf8'), 'byte milik berkas lain',
        'Lokasi berkas diturunkan dari chapter yang sudah divalidasi, bukan dibaca dari snapshot.');
    assert.equal(uji.bacaDokumen(null)[0].name, 'Baru');
});

test('R1: isi yang disisipkan ke snapshot tidak ikut ditulis bersama rename', (t) => {
    // Paket ini berbasis DISK. Menerima `content` dari pemanggil membuat layanan
    // menjadi penulis draft yang tidak pernah dibacanya sendiri.
    const uji = buatChapterUji(t);
    const layanan = uji.buatLayanan();
    const snapshot = layanan.readChapterSnapshot({
        storyTitle: uji.storyTitle, chapter: uji.chapter }).snapshot;

    snapshot.documents.forEach((dokumen) => {
        dokumen.content[1].text = 'Perubahan di luar rename';
    });

    const persiapan = layanan.prepareRenameTransaction({
        snapshot, selection: { kind: 'label', index: 0, name: 'Lama' }, newName: 'Baru' });
    assert.equal(persiapan.ok, true);
    assert.equal(layanan.applyRenameTransaction(persiapan.transaction).ok, true);

    assert.equal(uji.bacaDokumen(null)[1].text, 'Di blok lama');
    assert.equal(uji.bacaDokumen('en')[1].text, '[EN] Di blok lama');
    assert.equal(uji.bacaDokumen(null)[0].name, 'Baru', 'Rename-nya sendiri tetap terjadi.');
});

test('R1: snapshot yang tidak dikenal layanan ditolak', (t) => {
    const uji = buatChapterUji(t);
    const layanan = uji.buatLayanan();
    const persiapan = layanan.prepareRenameTransaction({
        snapshot: {
            snapshotId: 'snap_karangan', chapterDir: uji.chapterDir, languages: [],
            documents: [{ role: 'source', lang: null, target: uji.jalurDokumen(null),
                byteRevision: 'x', content: [{ type: 'label', name: 'Lama' }] }]
        },
        selection: { kind: 'label', index: 0, name: 'Lama' }, newName: 'Baru'
    });
    assert.equal(persiapan.ok, false);
    assert.deepEqual(kodeIssue(persiapan), ['SNAPSHOT_TIDAK_DIKENAL']);
});

// ============================================================================
// R2: bukti terminal, bukan hash, yang mengakhiri hak menulis
// ============================================================================

test('R2: tiga rename berurutan tidak tertahan arsip yang sudah committed', (t) => {
    const uji = buatChapterUji(t);
    const layanan = uji.buatLayanan();

    [['Lama', 'Satu'], ['Satu', 'Dua'], ['Dua', 'Tiga']].forEach(([dari, ke]) => {
        const persiapan = uji.siapkan(layanan, {
            selection: { kind: 'label', index: 0, name: dari }, newName: ke });
        const hasil = layanan.applyRenameTransaction(persiapan.transaction);
        assert.equal(hasil.ok, true, dari + ' ke ' + ke + ': ' + JSON.stringify(hasil.issues));
    });

    assert.equal(uji.bacaDokumen(null)[0].name, 'Tiga');
    assert.equal(uji.bacaDokumen('ja')[2].name, 'Tiga.Anak');
    assert.deepEqual(uji.buatLayanan().findPendingTransactions().transactions, [],
        'Arsip transaksi yang sudah selesai adalah riwayat, bukan penahan pekerjaan baru.');
});

test('R2: recovery lama yang sudah tuntas tidak membatalkan commit sah berikutnya', (t) => {
    // Byte hasil rename baru bisa sama persis dengan kandidat transaksi lama.
    // Kalau hak rollback ditentukan hash, arsip lama akan membatalkan commit yang
    // sudah benar.
    const uji = buatChapterUji(t);
    const id = transaksiTanpaReceipt(uji);

    const layanan = uji.buatLayanan();
    assert.equal(layanan.recoverTransaction(id).ok, true);
    assert.equal(uji.bacaDokumen(null)[0].name, 'Lama');

    const persiapan = uji.siapkan(layanan);
    assert.equal(layanan.applyRenameTransaction(persiapan.transaction).ok, true);
    assert.equal(uji.bacaDokumen(null)[0].name, 'Baru');
    const sesudahCommit = uji.inventarisChapter();

    const ulang = uji.buatLayanan().recoverTransaction(id);
    assert.equal(ulang.ok, true,
        'Transaksi yang sudah selesai dijawab "tidak ada yang perlu dipulihkan", bukan ' +
        '"tidak dapat dipulihkan".');
    assert.equal(ulang.state, 'sudah-dipulihkan');
    assert.deepEqual(ulang.restored, []);
    assert.deepEqual(uji.inventarisChapter(), sesudahCommit,
        'Transaksi yang sudah selesai tidak punya hak menulis lagi.');
});

for (const kasus of [
    { nama: 'receipt berisi JSON rusak', berkas: 'receipt.json', isi: () => '{rusak' },
    {
        nama: 'receipt menyebut transaksi lain',
        berkas: 'receipt.json',
        isi: (uji, id) => {
            const jurnal = jurnalDari(uji, id);
            return JSON.stringify({
                receiptFormatVersion: 1, kind: 'commit',
                transactionId: 'rn_bukan_transaksi_ini',
                planFingerprint: jurnal.planFingerprint,
                recordedAt: new Date().toISOString(),
                chapter: jurnal.chapter,
                documents: jurnal.documents.map(d => ({ role: d.role, lang: d.lang,
                    target: d.target, byteRevision: d.candidateByteRevision }))
            });
        }
    },
    {
        nama: 'receipt menyebut daftar dokumen yang lain',
        berkas: 'receipt.json',
        isi: (uji, id) => {
            const jurnal = jurnalDari(uji, id);
            return JSON.stringify({
                receiptFormatVersion: 1, kind: 'commit', transactionId: id,
                planFingerprint: jurnal.planFingerprint,
                recordedAt: new Date().toISOString(), chapter: jurnal.chapter,
                documents: [jurnal.documents[0]].map(d => ({ role: d.role, lang: d.lang,
                    target: d.target, byteRevision: d.candidateByteRevision }))
            });
        }
    },
    {
        nama: 'receipt memakai format versi asing',
        berkas: 'receipt.json',
        isi: (uji, id) => {
            const jurnal = jurnalDari(uji, id);
            return JSON.stringify({
                receiptFormatVersion: 99, kind: 'commit', transactionId: id,
                planFingerprint: jurnal.planFingerprint,
                recordedAt: new Date().toISOString(), chapter: jurnal.chapter,
                documents: jurnal.documents.map(d => ({ role: d.role, lang: d.lang,
                    target: d.target, byteRevision: d.candidateByteRevision }))
            });
        }
    },
    { nama: 'catatan pemulihan berisi JSON rusak', berkas: 'recovery.json', isi: () => '{rusak' }
]) {
    test('R2: ' + kasus.nama + ' bukan bukti selesai', (t) => {
        const uji = buatChapterUji(t);
        const id = transaksiTanpaReceipt(uji);
        fs.writeFileSync(path.join(uji.artifactsRoot, id, kasus.berkas), kasus.isi(uji, id));

        const layanan = uji.buatLayanan();
        const pemeriksaan = layanan.inspectTransaction(id);
        assert.notEqual(pemeriksaan.state, 'sudah-committed',
            'Keberadaan berkasnya saja tidak membuktikan isi atau pemiliknya.');
        assert.notEqual(pemeriksaan.state, 'sudah-dipulihkan');

        const tertunda = layanan.findPendingTransactions();
        assert.ok(tertunda.transactions.some(item => item.transactionId === id)
            || tertunda.issues.some(issue => issue.severity === 'error'),
            'Transaksi tanpa bukti terminal yang sah tetap harus terlihat.');
    });
}

test('R2: commit tetap sah walau penanda jurnal gagal diperbarui', (t) => {
    // Titik commit-nya SATU, yaitu receipt. Penanda jurnal sesudahnya keterangan,
    // dan apply, discovery, inspect, serta recover harus sepakat soal itu.
    const uji = buatChapterUji(t);
    let receiptSudahDitulis = false;
    const layanan = uji.buatLayanan({
        fsImpl: Object.assign({}, fs, {
            openSync(target, ...sisa) {
                const nama = String(target);
                if (receiptSudahDitulis && nama.includes('journal.json')) {
                    const error = new Error('penanda jurnal sengaja gagal');
                    error.code = 'EIO';
                    throw error;
                }
                const hasil = fs.openSync(target, ...sisa);
                if (nama.includes('.receipt.json.')) receiptSudahDitulis = true;
                return hasil;
            }
        })
    });

    const persiapan = uji.siapkan(layanan);
    const hasil = layanan.applyRenameTransaction(persiapan.transaction);
    assert.equal(hasil.ok, true, JSON.stringify(hasil.issues));
    assert.ok(kodeIssue(hasil).includes('JURNAL_COMMIT_TIDAK_DIPERBARUI'));

    const id = hasil.receipt.transactionId;
    const layananBaru = uji.buatLayanan();
    assert.equal(layananBaru.inspectTransaction(id).state, 'sudah-committed');
    assert.deepEqual(layananBaru.findPendingTransactions().transactions, []);
    assert.deepEqual(layananBaru.recoverTransaction(id).restored, [],
        'Recovery tidak boleh membatalkan commit yang sudah tercatat pada receipt.');
    assert.equal(uji.bacaDokumen(null)[0].name, 'Baru');
});

test('R2: kegagalan mencatat selesainya pemulihan tidak dilaporkan sebagai tuntas', (t) => {
    const uji = buatChapterUji(t);
    const byteAwal = uji.byteDokumen(null);
    const id = transaksiSebagian(uji);

    const layananGagal = uji.buatLayanan({
        fsImpl: fsYangGagal('openSync', ([target]) => String(target).includes('.recovery.json.'))
    });
    const gagal = layananGagal.recoverTransaction(id);
    assert.equal(gagal.ok, false);
    assert.ok(kodeIssue(gagal).includes('PEMULIHAN_TIDAK_TERCATAT'));
    assert.deepEqual(uji.byteDokumen(null), byteAwal, 'Isinya sudah kembali.');

    const layananBaru = uji.buatLayanan();
    assert.equal(layananBaru.findPendingTransactions().transactions.length, 1,
        'Tanpa catatan selesainya, instance berikutnya memang harus menganggapnya tertunda.');
    const berhasil = layananBaru.recoverTransaction(id);
    assert.equal(berhasil.ok, true, JSON.stringify(berhasil.issues));
    assert.deepEqual(layananBaru.findPendingTransactions().transactions, []);
});

test('R2: pemulihan sebagian hanya menulis dokumen yang memang sudah berubah', (t) => {
    // Transaksi yang berhenti di tengah punya campuran: sebagian target sudah
    // berisi kandidat, sebagian masih berisi sumber. Menulis ulang yang sudah
    // benar bukan cuma pekerjaan sia-sia, ia juga mengubah waktu berkas dan
    // memperlebar jendela tempat penulis lain bisa tertimpa.
    const uji = buatChapterUji(t);
    const id = transaksiSebagian(uji);

    const layanan = uji.buatLayanan();
    const pemeriksaan = layanan.inspectTransaction(id);
    assert.equal(pemeriksaan.state, 'sebagian-menerapkan');
    assert.deepEqual(pemeriksaan.documents.map(d => (d.lang || 'dasar') + ':' + d.state),
        ['dasar:sudah-diganti', 'en:belum-diganti', 'ja:belum-diganti'],
        'Prasyarat: tepat satu dokumen yang sempat berubah.');

    const pemulihan = layanan.recoverTransaction(id);
    assert.equal(pemulihan.ok, true, JSON.stringify(pemulihan.issues));
    assert.deepEqual(pemulihan.restored.map(item => item.lang), [null],
        'Cuma dokumen yang berubah yang dikembalikan; dua lainnya tidak disentuh.');
});

// ============================================================================
// R3: "tidak ada" dan "tidak terbaca" adalah dua jawaban
// ============================================================================

test('R3: jurnal yang tidak terbaca menahan apply pada chapter mana pun', (t) => {
    const uji = buatChapterUji(t);
    const layananSehat = uji.buatLayanan();
    const tiket = uji.siapkan(layananSehat, { newName: 'BaruLagi' }).transaction;

    const id = transaksiTanpaReceipt(uji);
    fs.writeFileSync(path.join(uji.artifactsRoot, id, 'journal.json'), '{rusak');

    const sebelum = uji.inventarisChapter();
    const layanan = uji.buatLayanan();
    const penemuan = layanan.findPendingTransactions();

    // Dua hal sekaligus, dan keduanya perlu. Transaksinya tetap terlihat, DAN
    // pemiliknya dicatat `null` alih-alih ditebak: "belum diketahui" tidak boleh
    // berubah menjadi "pasti milik chapter lain".
    assert.ok(penemuan.transactions
        .some(item => item.transactionId === id && item.chapterKey === null));
    assert.equal(penemuan.ok, false,
        'Jurnal yang tidak terbaca membuat keadaan transaksi tidak dapat dipastikan.');

    const ditolak = layananSehat.applyRenameTransaction(tiket);
    assert.equal(ditolak.ok, false,
        'Pemilik yang belum diketahui bukan berarti pasti milik chapter lain.');
    // Yang menyala lebih dulu penjaga yang lebih kuat: keadaannya tidak dapat
    // diperiksa sama sekali. Penjaga pemilik-null di bawahnya lapis kedua.
    assert.ok(kodeIssue(ditolak).includes('ARTEFAK_TIDAK_DAPAT_DIPERIKSA'),
        JSON.stringify(kodeIssue(ditolak)));
    assert.deepEqual(uji.inventarisChapter(), sebelum);
});

test('R3: kegagalan membaca akar artefak bukan bukti tidak ada transaksi tertunda', (t) => {
    const uji = buatChapterUji(t);
    const layanan = uji.buatLayanan({
        fsImpl: fsYangGagal('readdirSync', ([target]) =>
            path.resolve(String(target)) === path.resolve(uji.artifactsRoot), 'EACCES')
    });
    const persiapan = uji.siapkan(layanan);
    const sebelum = uji.inventarisChapter();

    const penemuan = layanan.findPendingTransactions();
    assert.equal(penemuan.ok, false, 'Daftar kosong dan "tidak terbaca" harus dibedakan.');
    assert.ok(kodeIssue(penemuan).includes('ARTEFAK_TIDAK_TERBACA'));

    const ditolak = layanan.applyRenameTransaction(persiapan.transaction);
    assert.equal(ditolak.ok, false);
    assert.ok(kodeIssue(ditolak).includes('ARTEFAK_TIDAK_DAPAT_DIPERIKSA'));
    assert.deepEqual(uji.inventarisChapter(), sebelum);
});

test('R3: folder asing di akar artefak menahan apply, dan tidak dihapus', (t) => {
    const uji = buatChapterUji(t);
    const layanan = uji.buatLayanan();
    const persiapan = uji.siapkan(layanan);
    const asing = path.join(uji.artifactsRoot, 'bukan transaksi.');
    fs.mkdirSync(asing);
    fs.writeFileSync(path.join(asing, 'journal.json'), '{}');

    const ditolak = layanan.applyRenameTransaction(persiapan.transaction);
    assert.equal(ditolak.ok, false);
    assert.ok(kodeIssue(ditolak).includes('ARTEFAK_TIDAK_DAPAT_DIPERIKSA'));
    assert.equal(fs.existsSync(path.join(asing, 'journal.json')), true,
        'Artefak yang tidak dikenal tidak dihapus untuk meloloskan operasi.');
    assert.equal(uji.bacaDokumen(null)[0].name, 'Lama');
});

// ============================================================================
// R4: kepemilikan artefak dan target
// ============================================================================

test('R4: transactionId yang bukan satu komponen path ditolak sebelum artefak dibaca', (t) => {
    const uji = buatChapterUji(t);
    const id = transaksiTanpaReceipt(uji);

    const asing = path.join(uji.akar, 'artefak-asing');
    fs.mkdirSync(asing);
    const jurnal = jurnalDari(uji, id);
    jurnal.transactionId = '../artefak-asing';
    jurnal.documents.forEach((dokumen) => {
        const tujuan = path.join(asing, path.basename(dokumen.backup));
        fs.copyFileSync(dokumen.backup, tujuan);
        dokumen.backup = tujuan;
    });
    fs.writeFileSync(path.join(asing, 'journal.json'), JSON.stringify(jurnal));

    const sebelumChapter = uji.inventarisChapter();
    const sebelumAsing = fs.readdirSync(asing).sort();

    const layanan = uji.buatLayanan();
    ['../artefak-asing', '..', '.', 'a/b', '', null].forEach((buruk) => {
        const hasil = layanan.recoverTransaction(buruk);
        assert.equal(hasil.ok, false, JSON.stringify(buruk) + ' harus ditolak');
        assert.ok(kodeIssue(hasil).includes('ID_TRANSAKSI_TIDAK_SAH'),
            JSON.stringify(buruk) + ': ' + JSON.stringify(kodeIssue(hasil)));
    });

    assert.deepEqual(uji.inventarisChapter(), sebelumChapter);
    assert.deepEqual(fs.readdirSync(asing).sort(), sebelumAsing,
        'Jurnal di luar root layanan tidak dibaca dan tidak ditulisi.');
});

test('R4: folder artefak yang dialihkan keluar root lewat junction ditolak', (t) => {
    const uji = buatChapterUji(t);
    const id = transaksiTanpaReceipt(uji);
    const luar = path.join(uji.akar, 'artefak-di-luar');
    fs.renameSync(path.join(uji.artifactsRoot, id), luar);

    buatJunction(luar, path.join(uji.artifactsRoot, id));

    const sebelum = uji.inventarisChapter();
    const layanan = uji.buatLayanan();
    const pemeriksaan = layanan.inspectTransaction(id);
    assert.equal(pemeriksaan.ok, false);
    assert.ok(kodeIssue(pemeriksaan).includes('ARTEFAK_DI_LUAR_ROOT'),
        'Pemeriksaan leksikal saja tidak melihat junction: ' +
        JSON.stringify(kodeIssue(pemeriksaan)));

    const pemulihan = layanan.recoverTransaction(id);
    assert.equal(pemulihan.ok, false);
    assert.deepEqual(pemulihan.restored, []);
    assert.deepEqual(uji.inventarisChapter(), sebelum);
});

test('R4: folder chapter yang dialihkan keluar akar novel ditolak', (t) => {
    const uji = buatChapterUji(t);
    const luar = path.join(uji.akar, 'chapter-di-luar');
    fs.mkdirSync(luar);
    buatJunction(luar, path.join(uji.novelsRoot, 'Novel Uji', 'Bab Tautan'));
    fs.writeFileSync(path.join(luar, 'script.json'),
        JSON.stringify([{ type: 'label', name: 'Lama' }], null, 2));

    const layanan = uji.buatLayanan();
    const snapshot = layanan.readChapterSnapshot({
        storyTitle: 'Novel Uji', chapter: 'Bab Tautan' });
    assert.equal(snapshot.ok, false);
    assert.deepEqual(kodeIssue(snapshot), ['CHAPTER_DI_LUAR_ROOT']);
});

test('R4: sidik jari rencana ikut mengikat lokasi chapter', (t) => {
    // Bukan sekadar kerapian: keputusan kreator atas tujuan yang tidak dapat
    // dipastikan terikat ke sidik jari ini, dan keputusan untuk chapter lain
    // bukan keputusan untuk chapter ini.
    const satu = buatChapterUji(t);
    const dua = buatChapterUji(t);
    const tiketSatu = satu.siapkan(satu.buatLayanan()).transaction;
    const tiketDua = dua.siapkan(dua.buatLayanan()).transaction;

    assert.notEqual(tiketSatu.planFingerprint, tiketDua.planFingerprint,
        'Dua chapter dengan isi yang sama persis tetap harus punya sidik jari berbeda.');
});

// ============================================================================
// R5: keadaan target yang tidak diketahui bukan izin menulis
//
// Kegagalan membaca satu target membuat keadaan transaksi tidak dapat
// dipastikan. Sebelum koreksi ini, keadaan itu dicatat sebagai diagnosis lalu
// dilewati: pemulihan tetap berjalan, menimpa ketiga berkas dari backup, dan
// melaporkan sukses. Ini bukan perlombaan dengan penulis lain. Tidak ada penulis
// bersamaan sama sekali; kegagalannya ada di dalam keputusan kelayakan layanan.
// ============================================================================

/** fs asli yang menggagalkan pembacaan satu berkas TEPAT SEKALI. */
function fsGagalMembacaSekali(target, jejakTulis) {
    let sudahGagal = false;
    return Object.assign({}, fs, {
        readFileSync(berkas, ...sisa) {
            if (!sudahGagal && isSamePath(String(berkas), target)) {
                sudahGagal = true;
                const error = new Error('pembacaan target sengaja gagal sekali');
                error.code = 'EACCES';
                throw error;
            }
            return fs.readFileSync(berkas, ...sisa);
        },
        renameSync(dari, ke) {
            if (isSamePath(path.dirname(String(ke)), path.dirname(target))) {
                jejakTulis.push(path.basename(String(ke)));
            }
            return fs.renameSync(dari, ke);
        }
    });
}

for (const adaSuntinganLuar of [false, true]) {
    test('R5: target yang gagal dibaca menolak pemulihan, suntingan luar=' + adaSuntinganLuar,
        (t) => {
            const uji = buatChapterUji(t);
            const id = transaksiTanpaReceipt(uji);

            if (adaSuntinganLuar) {
                // Versi ketiga yang HARUS tetap utuh. Tanpa ini, test cuma
                // mengunci kode status dan tidak membuktikan data siapa pun
                // terselamatkan.
                const isi = uji.bacaDokumen(null);
                isi[1].text = 'Suntingan eksternal yang harus tetap utuh';
                fs.writeFileSync(uji.jalurDokumen(null), JSON.stringify(isi, null, 2));
            }

            const sebelum = uji.inventarisChapter();
            const jejakTulis = [];
            const layanan = uji.buatLayanan({
                fsImpl: fsGagalMembacaSekali(uji.jalurDokumen(null), jejakTulis)
            });

            // Instance sendiri, karena suntikannya sekali pakai: memakai layanan
            // di atas akan menghabiskan kegagalannya di sini dan membuat
            // pemulihan di bawah berjalan dengan fs yang sudah sehat.
            const layananInspeksi = uji.buatLayanan({
                fsImpl: fsGagalMembacaSekali(uji.jalurDokumen(null), [])
            });
            assert.equal(layananInspeksi.inspectTransaction(id).ok, false,
                'Target yang gagal dibaca membuat keadaan transaksi tidak diketahui, dan ' +
                'inspeksi harus mengatakannya lewat nilai ok, bukan cuma lewat daftar issue.');

            const pemulihan = layanan.recoverTransaction(id);
            assert.ok(kodeIssue(pemulihan).includes('TARGET_TIDAK_TERBACA'),
                'Kegagalannya harus terlihat di diagnosis: ' + JSON.stringify(kodeIssue(pemulihan)));
            assert.equal(pemulihan.ok, false,
                'Keadaan yang tidak diketahui tidak boleh dipulihkan dengan tebakan.');
            assert.deepEqual(pemulihan.restored, []);
            assert.deepEqual(jejakTulis, [],
                'Kelayakan seluruh target harus terbukti sebelum penulisan pertama.');
            assert.deepEqual(uji.inventarisChapter(), sebelum);

            if (adaSuntinganLuar) {
                assert.equal(uji.bacaDokumen(null)[1].text,
                    'Suntingan eksternal yang harus tetap utuh');
            }

            // Artefaknya dipertahankan supaya percobaan berikutnya masih mungkin.
            assert.equal(fs.existsSync(path.join(uji.artifactsRoot, id, 'journal.json')), true);
            assert.equal(fs.existsSync(path.join(uji.artifactsRoot, id, 'backup.script.json')), true);
        });
}

test('R5: target yang gagal dibaca juga menahan apply baru', (t) => {
    // Arti `ok` harus sama di inspeksi, discovery, dan recovery. Kalau cuma
    // recovery yang menolak, apply berikutnya tetap menulis di atas keadaan yang
    // tidak diketahui.
    const uji = buatChapterUji(t);
    const layananSehat = uji.buatLayanan();
    const tiket = uji.siapkan(layananSehat, { newName: 'BaruLagi' }).transaction;
    const id = transaksiTanpaReceipt(uji);

    const jejakTulis = [];
    const layanan = uji.buatLayanan({
        fsImpl: fsGagalMembacaSekali(uji.jalurDokumen(null), jejakTulis)
    });
    const penemuan = layanan.findPendingTransactions();
    assert.equal(penemuan.ok, false);
    assert.ok(penemuan.transactions.some(item => item.transactionId === id));

    const sebelum = uji.inventarisChapter();
    const ditolak = layananSehat.applyRenameTransaction(tiket);
    assert.equal(ditolak.ok, false);
    assert.deepEqual(uji.inventarisChapter(), sebelum);
});

// ============================================================================
// R3 sisa: artefak yang belum dapat dijelaskan
// ============================================================================

test('R3: jurnal yang hilang tidak membuat transaksinya lenyap dari discovery', (t) => {
    // Backup yang tertinggal tanpa jurnal bisa berarti dua hal yang sangat
    // berbeda: persiapan yang belum pernah menyentuh target, atau transaksi yang
    // jurnalnya hilang SESUDAH target diganti. Menebak yang pertama berarti
    // membuka chapter yang mungkin sedang setengah tertulis.
    const uji = buatChapterUji(t);
    const id = transaksiTanpaReceipt(uji);
    fs.unlinkSync(path.join(uji.artifactsRoot, id, 'journal.json'));

    const sebelum = uji.inventarisChapter();
    const layanan = uji.buatLayanan();
    const penemuan = layanan.findPendingTransactions();
    assert.equal(penemuan.ok, false);
    assert.ok(kodeIssue(penemuan).includes('ARTEFAK_TANPA_JURNAL'));
    assert.ok(penemuan.transactions.some(item => item.transactionId === id));

    const persiapan = uji.siapkan(layanan, {
        selection: { kind: 'label', index: 0, name: 'Baru' }, newName: 'BaruLagi' });
    const ditolak = layanan.applyRenameTransaction(persiapan.transaction);
    assert.equal(ditolak.ok, false);
    assert.ok(kodeIssue(ditolak).includes('ARTEFAK_TIDAK_DAPAT_DIPERIKSA'));
    assert.deepEqual(uji.inventarisChapter(), sebelum);
    assert.equal(fs.existsSync(path.join(uji.artifactsRoot, id, 'backup.script.json')), true,
        'Artefak yang belum dijelaskan tidak dihapus otomatis.');
});

test('R3: folder bernama sah berisi backup tanpa jurnal juga menahan', (t) => {
    const uji = buatChapterUji(t);
    const asing = path.join(uji.artifactsRoot, 'transaksi-tak-dikenal');
    fs.mkdirSync(asing);
    fs.writeFileSync(path.join(asing, 'backup.script.json'), 'artefak yang belum dikenali');

    const layanan = uji.buatLayanan();
    const persiapan = uji.siapkan(layanan);
    const sebelum = uji.inventarisChapter();

    const penemuan = layanan.findPendingTransactions();
    assert.equal(penemuan.ok, false,
        'Nama folder yang lolos validator path belum membuktikan isinya aman.');
    assert.ok(kodeIssue(penemuan).includes('ARTEFAK_TANPA_JURNAL'));

    const ditolak = layanan.applyRenameTransaction(persiapan.transaction);
    assert.equal(ditolak.ok, false);
    assert.deepEqual(uji.inventarisChapter(), sebelum);
    assert.equal(fs.readFileSync(path.join(asing, 'backup.script.json'), 'utf8'),
        'artefak yang belum dikenali');
});

test('R3: folder artefak kosong dapat dijelaskan dan tidak menahan', (t) => {
    // Kontrol yang membedakan kebijakan baru dari "tolak apa saja". Folder kosong
    // lahir dari mkdir yang berhasil lalu jurnal yang gagal, dan urutan
    // penulisannya menjamin belum ada backup maupun target yang disentuh.
    const uji = buatChapterUji(t);
    fs.mkdirSync(path.join(uji.artifactsRoot, 'sisa-folder-kosong'));

    const layanan = uji.buatLayanan();
    const penemuan = layanan.findPendingTransactions();
    assert.equal(penemuan.ok, true);
    assert.deepEqual(penemuan.transactions, []);

    const persiapan = uji.siapkan(layanan);
    assert.equal(layanan.applyRenameTransaction(persiapan.transaction).ok, true);
    assert.equal(uji.bacaDokumen(null)[0].name, 'Baru');
});

test('R3: jurnal ditulis sebelum backup, jadi kegagalan backup tetap dapat diselesaikan', (t) => {
    // Kalau backup ditulis lebih dulu, kegagalan di tengahnya meninggalkan folder
    // berisi backup tanpa jurnal, dan kebijakan baru akan menahan chapter itu
    // selamanya. Urutan jurnal-dulu membuat keadaannya selalu dapat dijelaskan
    // dan diselesaikan.
    const uji = buatChapterUji(t);
    const sebelum = uji.inventarisChapter();
    const layananGagal = uji.buatLayanan({
        fsImpl: fsYangGagal('openSync', ([target]) => String(target).includes('.backup.script.'))
    });
    const persiapan = uji.siapkan(layananGagal);
    const gagal = layananGagal.applyRenameTransaction(persiapan.transaction);
    assert.equal(gagal.ok, false);
    assert.deepEqual(kodeIssue(gagal), ['PERSIAPAN_GAGAL']);
    assert.deepEqual(uji.inventarisChapter(), sebelum, 'Tidak ada target yang disentuh.');

    const id = persiapan.transaction.transactionId;
    assert.equal(fs.existsSync(path.join(uji.artifactsRoot, id, 'journal.json')), true,
        'Jurnalnya sudah ada, jadi keadaannya dapat dijelaskan.');

    const layanan = uji.buatLayanan();
    assert.equal(layanan.inspectTransaction(id).state, 'belum-menerapkan');

    // Dan ia benar-benar dapat diselesaikan: tidak ada yang perlu dikembalikan,
    // jadi ketiadaan backup pun tidak menguncinya.
    const pemulihan = layanan.recoverTransaction(id);
    assert.equal(pemulihan.ok, true, JSON.stringify(pemulihan.issues));
    assert.deepEqual(pemulihan.restored, []);
    assert.deepEqual(layanan.findPendingTransactions().transactions, []);

    const persiapanBaru = uji.siapkan(layanan);
    assert.equal(layanan.applyRenameTransaction(persiapanBaru.transaction).ok, true);
    assert.equal(uji.bacaDokumen(null)[0].name, 'Baru');
});

// ============================================================================
// R4 sisa: dua ejaan path, satu chapter fisik
// ============================================================================

test('R4: alias chapter di dalam root tidak melewati transaksi yang masih tertunda', (t) => {
    const uji = buatChapterUji(t);
    const id = transaksiTanpaReceipt(uji);
    const alias = path.join(uji.novelsRoot, 'Novel Uji', 'Bab Alias');
    buatJunction(uji.chapterDir, alias);
    try {
        assert.equal(fs.realpathSync(alias), fs.realpathSync(uji.chapterDir),
            'Prasyarat: aliasnya memang menunjuk chapter yang sama.');

        const sebelum = uji.inventarisChapter();
        const layanan = uji.buatLayanan();
        const snapshot = layanan.readChapterSnapshot({
            storyTitle: 'Novel Uji', chapter: 'Bab Alias' });
        assert.equal(snapshot.ok, true, 'Alias di dalam root memang terbaca.');

        const persiapan = layanan.prepareRenameTransaction({
            snapshot: snapshot.snapshot,
            selection: { kind: 'label', index: 0, name: 'Baru' }, newName: 'Ketiga' });
        assert.equal(persiapan.ok, true);

        const ditolak = layanan.applyRenameTransaction(persiapan.transaction);
        assert.equal(ditolak.ok, false,
            'Dua ejaan path dengan realpath sama adalah chapter yang sama, jadi transaksi ' +
            'yang tertunda di satu ejaan menahan yang lain.');
        assert.ok(kodeIssue(ditolak).includes('CHAPTER_MENUNGGU_RECOVERY'));
        assert.deepEqual(uji.inventarisChapter(), sebelum);
        assert.equal(layanan.inspectTransaction(id).state, 'seluruhnya-menerapkan',
            'Transaksi tertunda tidak ikut berubah keadaannya.');
    } finally {
        fs.unlinkSync(alias);
    }
});

test('R4: sidik jari rencana sama untuk dua ejaan chapter yang sama', (t) => {
    const uji = buatChapterUji(t);
    const alias = path.join(uji.novelsRoot, 'Novel Uji', 'Bab Alias');
    buatJunction(uji.chapterDir, alias);
    try {
        const layanan = uji.buatLayanan();
        const lewatNama = uji.siapkan(layanan).transaction;
        const snapshotAlias = layanan.readChapterSnapshot({
            storyTitle: 'Novel Uji', chapter: 'Bab Alias' }).snapshot;
        const lewatAlias = layanan.prepareRenameTransaction({
            snapshot: snapshotAlias,
            selection: { kind: 'label', index: 0, name: 'Lama' }, newName: 'Baru' }).transaction;

        assert.equal(lewatAlias.planFingerprint, lewatNama.planFingerprint,
            'Identitas rencana harus mengikuti chapter fisiknya, bukan ejaan path-nya.');
    } finally {
        fs.unlinkSync(alias);
    }
});

test('R4: chapter yang benar-benar berbeda tetap berjalan independen', (t) => {
    const uji = buatChapterUji(t);
    transaksiTanpaReceipt(uji);

    const lain = path.join(uji.novelsRoot, 'Novel Uji', 'Bab Lain');
    fs.mkdirSync(lain);
    ['script.json', 'script.en.json', 'script.ja.json'].forEach((nama) => {
        fs.writeFileSync(path.join(lain, nama), JSON.stringify([
            { type: 'label', name: 'Lama' },
            { type: 'dialogue', text: 'x' },
            { type: 'jump', target: 'Lama' }
        ], null, 2));
    });

    const sebelumAsli = uji.inventarisChapter();
    const layanan = uji.buatLayanan();
    const snapshot = layanan.readChapterSnapshot({
        storyTitle: 'Novel Uji', chapter: 'Bab Lain' });
    assert.equal(snapshot.ok, true);
    const persiapan = layanan.prepareRenameTransaction({
        snapshot: snapshot.snapshot,
        selection: { kind: 'label', index: 0, name: 'Lama' }, newName: 'Baru' });
    assert.equal(persiapan.ok, true);

    const hasil = layanan.applyRenameTransaction(persiapan.transaction);
    assert.equal(hasil.ok, true, JSON.stringify(hasil.issues));
    assert.equal(JSON.parse(fs.readFileSync(path.join(lain, 'script.json'), 'utf8'))[0].name,
        'Baru');
    assert.deepEqual(uji.inventarisChapter(), sebelumAsli,
        'Chapter yang tertunda tidak ikut tersentuh.');
});


/** Transaksi tanpa receipt yang dibuat lewat ejaan alias. */
function transaksiTanpaReceiptLewatAlias(uji) {
    const layanan = uji.buatLayanan({
        fsImpl: fsYangGagal('openSync', ([target]) => String(target).includes('.receipt.json.'))
    });
    const snapshot = layanan.readChapterSnapshot({
        storyTitle: 'Novel Uji', chapter: 'Bab Alias' });
    const persiapan = layanan.prepareRenameTransaction({
        snapshot: snapshot.snapshot,
        selection: { kind: 'label', index: 0, name: 'Lama' }, newName: 'Baru' });
    assert.equal(persiapan.ok, true, JSON.stringify(persiapan.issues));
    const hasil = layanan.applyRenameTransaction(persiapan.transaction);
    assert.equal(hasil.state, 'perlu-recovery');
    assert.equal(uji.bacaDokumen(null)[0].name, 'Baru');
    return persiapan.transaction.transactionId;
}
// ============================================================================
// R4 lanjutan: owner terikat sejak snapshot dibaca
//
// Kunci canonical saja belum cukup selama ia DIHITUNG ULANG di tiap langkah.
// Menghitungnya lagi berarti bertanya "chapter mana yang ditunjuk ejaan ini
// sekarang", dan jawabannya bisa sudah berbeda: sebuah junction dapat dialihkan
// di antara dua pemanggilan API. Kalau chapter tujuannya kebetulan punya naskah
// identik, seluruh pemeriksaan revisi byte tetap lolos dan rename mendarat di
// chapter yang salah tanpa satu diagnosis pun.
//
// Pengalihannya terjadi di antara pemanggilan, bukan di sela hash dan rename,
// jadi ini memang dalam jangkauan layanan dan bukan batas CAS filesystem.
// ============================================================================

/**
 * Chapter kedua dengan naskah IDENTIK, plus alias yang dapat dialihkan.
 *
 * Keidentikan byte-nya disengaja: itulah yang membuat penjaga revisi terlihat
 * aman sementara operasinya pindah chapter.
 */
function siapkanAlias(uji) {
    const salinan = path.join(uji.novelsRoot, 'Novel Uji', 'Bab Salinan');
    fs.mkdirSync(salinan);
    ['script.json', 'script.en.json', 'script.ja.json'].forEach((nama) => {
        fs.copyFileSync(path.join(uji.chapterDir, nama), path.join(salinan, nama));
    });
    fs.writeFileSync(path.join(salinan, 'catatan-tetangga.txt'), 'milik chapter kedua');

    const alias = path.join(uji.novelsRoot, 'Novel Uji', 'Bab Alias');
    buatJunction(uji.chapterDir, alias);
    let tujuan = uji.chapterDir;
    return {
        alias, salinan,
        alihkan() {
            fs.unlinkSync(alias);
            buatJunction(salinan, alias);
            tujuan = salinan;
            assert.equal(fs.realpathSync(alias), fs.realpathSync(salinan));
        },
        lepas() {
            assert.equal(fs.lstatSync(alias).isSymbolicLink(), true);
            assert.equal(fs.realpathSync(alias), fs.realpathSync(tujuan));
            fs.unlinkSync(alias);
        },
        isiSalinan() { return inventarisFolder(salinan); }
    };
}

function inventarisFolder(dir) {
    const hasil = {};
    fs.readdirSync(dir).forEach((nama) => {
        hasil[nama] = sha(fs.readFileSync(path.join(dir, nama))).slice(0, 16);
    });
    return hasil;
}

for (const tahap of ['sebelum prepare', 'sebelum apply']) {
    test('R4: alias yang dialihkan ' + tahap + ' tidak memindahkan rename ke chapter lain',
        (t) => {
            const uji = buatChapterUji(t);
            const a = siapkanAlias(uji);
            try {
                const layanan = uji.buatLayanan();
                const snapshot = layanan.readChapterSnapshot({
                    storyTitle: 'Novel Uji', chapter: 'Bab Alias' });
                assert.equal(snapshot.ok, true, JSON.stringify(snapshot.issues));

                const sebelumAsli = uji.inventarisChapter();
                const sebelumSalinan = a.isiSalinan();
                const susun = () => layanan.prepareRenameTransaction({
                    snapshot: snapshot.snapshot,
                    selection: { kind: 'label', index: 0, name: 'Lama' }, newName: 'Baru' });

                let persiapan;
                if (tahap === 'sebelum prepare') {
                    a.alihkan();
                    persiapan = susun();
                } else {
                    persiapan = susun();
                    assert.equal(persiapan.ok, true, JSON.stringify(persiapan.issues));
                    a.alihkan();
                }

                const hasil = persiapan.ok && persiapan.transaction
                    ? layanan.applyRenameTransaction(persiapan.transaction) : persiapan;

                assert.equal(hasil.ok, false,
                    'Pengalihan terjadi di antara pemanggilan API, jadi layanan masih bisa ' +
                    'dan harus menolaknya.');
                assert.ok(kodeIssue(hasil).includes('OWNER_CHAPTER_BERPINDAH'),
                    JSON.stringify(kodeIssue(hasil)));
                assert.deepEqual(a.isiSalinan(), sebelumSalinan,
                    'Chapter salinan bukan pemilik snapshot, walaupun semua byte naskahnya sama.');
                assert.deepEqual(uji.inventarisChapter(), sebelumAsli,
                    'Chapter pemilik pun tidak boleh ikut berubah saat rencananya ditolak.');
            } finally {
                a.lepas();
            }
        });
}

test('R4: alias yang tetap menunjuk chapter semula tetap dapat menyelesaikan rename', (t) => {
    // Kontrol yang membedakan koreksi ini dari "matikan alias seluruhnya".
    const uji = buatChapterUji(t);
    const a = siapkanAlias(uji);
    try {
        const sebelumSalinan = a.isiSalinan();
        const layanan = uji.buatLayanan();
        const snapshot = layanan.readChapterSnapshot({
            storyTitle: 'Novel Uji', chapter: 'Bab Alias' });
        const persiapan = layanan.prepareRenameTransaction({
            snapshot: snapshot.snapshot,
            selection: { kind: 'label', index: 0, name: 'Lama' }, newName: 'Baru' });
        assert.equal(persiapan.ok, true, JSON.stringify(persiapan.issues));

        const hasil = layanan.applyRenameTransaction(persiapan.transaction);
        assert.equal(hasil.ok, true, JSON.stringify(hasil.issues));
        assert.equal(uji.bacaDokumen(null)[0].name, 'Baru');
        assert.equal(uji.bacaDokumen('ja')[0].name, 'Baru');
        assert.deepEqual(a.isiSalinan(), sebelumSalinan);
    } finally {
        a.lepas();
    }
});

test('R4: pengalihan alias sesudah jurnal terbentuk ditolak recovery', (t) => {
    const uji = buatChapterUji(t);
    const a = siapkanAlias(uji);
    try {
        const layanan = uji.buatLayanan({
            fsImpl: fsYangGagal('openSync', ([target]) => String(target).includes('.receipt.json.'))
        });
        const snapshot = layanan.readChapterSnapshot({
            storyTitle: 'Novel Uji', chapter: 'Bab Alias' });
        const persiapan = layanan.prepareRenameTransaction({
            snapshot: snapshot.snapshot,
            selection: { kind: 'label', index: 0, name: 'Lama' }, newName: 'Baru' });
        assert.equal(persiapan.ok, true, JSON.stringify(persiapan.issues));
        const gagal = layanan.applyRenameTransaction(persiapan.transaction);
        assert.equal(gagal.state, 'perlu-recovery');

        // Kandidatnya disamakan supaya penolakan tidak bergantung pada beda hash:
        // yang harus menolak adalah pemeriksaan owner, bukan kebetulan isi.
        ['script.json', 'script.en.json', 'script.ja.json'].forEach((nama) => {
            fs.copyFileSync(path.join(uji.chapterDir, nama), path.join(a.salinan, nama));
        });
        a.alihkan();
        const sebelumSalinan = a.isiSalinan();

        const pemulihan = uji.buatLayanan().recoverTransaction(persiapan.transaction.transactionId);
        assert.equal(pemulihan.ok, false);
        assert.ok(kodeIssue(pemulihan).includes('JURNAL_CHAPTER_BERPINDAH'),
            JSON.stringify(kodeIssue(pemulihan)));
        assert.deepEqual(a.isiSalinan(), sebelumSalinan);
    } finally {
        a.lepas();
    }
});

// ============================================================================
// R4 lanjutan: bentuk owner pada jurnal
//
// Menambahkan field owner ke penulis jurnal tidak membuat jurnal yang DIBACA
// recovery otomatis berbentuk benar. Pemeriksaan yang berbunyi "periksa kalau
// kebetulan berupa string" menolak owner yang salah, tetapi menerima owner yang
// hilang, null, angka, atau objek. Field yang tidak dapat dibaca karena itu
// justru mematikan penjaganya sendiri.
//
// Polanya sama persis dengan daftar larangan pada kelayakan pemulihan: yang
// belum terpikir lolos. Yang benar adalah menjadikannya SYARAT.
// ============================================================================

for (const bentuk of [
    { nama: 'hilang', pasang: (jurnal) => { delete jurnal.chapter.canonicalKey; } },
    { nama: 'null', pasang: (jurnal) => { jurnal.chapter.canonicalKey = null; } },
    { nama: 'angka', pasang: (jurnal) => { jurnal.chapter.canonicalKey = 7; } },
    { nama: 'objek', pasang: (jurnal) => { jurnal.chapter.canonicalKey = { a: 1 }; } },
    { nama: 'teks kosong', pasang: (jurnal) => { jurnal.chapter.canonicalKey = ''; } }
]) {
    test('R4: owner jurnal berbentuk ' + bentuk.nama + ' tidak memberi hak menulis chapter lain',
        (t) => {
            const uji = buatChapterUji(t);
            const a = siapkanAlias(uji);
            try {
                const id = transaksiTanpaReceiptLewatAlias(uji);

                const jurnal = jurnalDari(uji, id);
                bentuk.pasang(jurnal);
                fs.writeFileSync(path.join(uji.artifactsRoot, id, 'journal.json'),
                    JSON.stringify(jurnal, null, 2));

                // Byte chapter salinan disamakan dengan kandidat, supaya yang
                // menolak benar-benar pemeriksaan identitas dan bukan kebetulan
                // beda hash.
                ['script.json', 'script.en.json', 'script.ja.json'].forEach((nama) => {
                    fs.copyFileSync(path.join(uji.chapterDir, nama), path.join(a.salinan, nama));
                });
                a.alihkan();
                const sebelumSalinan = a.isiSalinan();

                const layanan = uji.buatLayanan();
                const pemeriksaan = layanan.inspectTransaction(id);
                assert.equal(pemeriksaan.ok, false);
                assert.ok(kodeIssue(pemeriksaan).includes('JURNAL_OWNER_TIDAK_SAH'),
                    JSON.stringify(kodeIssue(pemeriksaan)));
                assert.equal(pemeriksaan.chapterKey, null,
                    'Owner yang tidak dapat dibaca tidak boleh diganti hasil resolusi path terkini.');

                const pemulihan = layanan.recoverTransaction(id);
                assert.equal(pemulihan.ok, false);
                assert.deepEqual(pemulihan.restored, []);
                assert.deepEqual(a.isiSalinan(), sebelumSalinan,
                    'Chapter salinan tidak pernah menjadi pemilik transaksi ini.');

                // Artefaknya dipertahankan: keputusannya milik kreator, bukan
                // sesuatu yang dibereskan diam-diam oleh layanan.
                assert.equal(fs.existsSync(path.join(uji.artifactsRoot, id, 'backup.script.json')),
                    true);
            } finally {
                a.lepas();
            }
        });
}

test('R4: owner jurnal yang tidak sah juga menahan apply baru', (t) => {
    // inspect, discovery, dan recover harus sepakat. Kalau cuma recovery yang
    // menolak, apply berikutnya tetap menulis di atas keadaan yang pemiliknya
    // belum dapat dibuktikan.
    const uji = buatChapterUji(t);
    const layananSehat = uji.buatLayanan();
    const tiket = uji.siapkan(layananSehat, { newName: 'BaruLagi' }).transaction;
    const id = transaksiTanpaReceipt(uji);

    const jurnal = jurnalDari(uji, id);
    delete jurnal.chapter.canonicalKey;
    fs.writeFileSync(path.join(uji.artifactsRoot, id, 'journal.json'),
        JSON.stringify(jurnal, null, 2));

    const sebelum = uji.inventarisChapter();
    const penemuan = uji.buatLayanan().findPendingTransactions();
    assert.equal(penemuan.ok, false);
    assert.ok(penemuan.transactions.some(item => item.transactionId === id
        && item.chapterKey === null));

    const ditolak = layananSehat.applyRenameTransaction(tiket);
    assert.equal(ditolak.ok, false);
    assert.deepEqual(uji.inventarisChapter(), sebelum);
});

test('R4: owner jurnal yang sah tetap dapat dipulihkan seperti biasa', (t) => {
    // Kontrol yang membedakan koreksi ini dari "tolak semua jurnal".
    const uji = buatChapterUji(t);
    const byteAwal = uji.byteDokumen(null);
    const id = transaksiTanpaReceipt(uji);

    const jurnal = jurnalDari(uji, id);
    assert.equal(typeof jurnal.chapter.canonicalKey, 'string',
        'Prasyarat: penulis jurnal memang mencatat owner-nya.');

    const layanan = uji.buatLayanan();
    assert.equal(layanan.inspectTransaction(id).ok, true);
    const pemulihan = layanan.recoverTransaction(id);
    assert.equal(pemulihan.ok, true, JSON.stringify(pemulihan.issues));
    assert.deepEqual(uji.byteDokumen(null), byteAwal);
});
