// VN-05 B tahap 2B putaran 2: satu koordinator untuk executor rename dan ketiga
// writer dokumen.
//
// Sebelum ini penahannya privat di dalam `createRenameExecutor()`. Selama ia
// privat, "satu koordinator" cuma berlaku bagi peserta yang kebetulan memakai
// instance executor yang sama, sementara `save-script-content`,
// `i18n:save-translation`, dan `i18n:delete-translation` menulis berkas fisik
// yang sama tanpa pernah bertemu penahannya sekali pun.
//
// Yang diuji di sini bukan "ada lock". Yang diuji: apakah penahannya benar-benar
// yang SAMA, apakah keadaan yang belum jelas ikut menahan, apakah alias folder
// berbagi penahan yang sama, dan apakah chapter lain tetap bebas. Suite ini juga
// memakai transaksi yang benar-benar tertunda lalu dipulihkan lewat executor
// produk, bukan stub yang menjawab "pending" untuk semua pertanyaan.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { buatWorkspaceNovel } = require('./helpers/novel-crud-sandbox');
const { naskahDasar, terjemahanDari, inventaris, fsYangGagal } =
    require('./helpers/rename-fixture');
const { engineDir } = require('./helpers/paths');

const { createChapterCoordinator } = require(path.join(engineDir, 'chapter-coordinator.js'));
const novelCrud = require(path.join(engineDir, 'novel-crud.js'));

const NOVEL = 'Novel Uji';
const BAB = 'Chapter 1';
const BAB_LAIN = 'Chapter 2';

function jalur(ws, bab, nama) {
    return path.join(ws.akar, NOVEL, bab, nama);
}

function isiChapter(ws, bab) {
    return inventaris(path.join(ws.akar, NOVEL, bab));
}

function kodeMasalah(hasil) {
    return (hasil.issues || []).map(masalah => masalah.code);
}

/**
 * Workspace dengan satu chapter siap-rename, dan (opsional) transaksi yang
 * berhenti tepat sebelum bukti terminalnya tersimpan.
 *
 * Kegagalan disuntik HANYA pada penulisan receipt milik executor. Ketiga writer
 * dokumen tetap memakai fs asli, jadi yang dibuktikan suite ini penahannya,
 * bukan kegagalan IO yang dipalsukan pada jalur tulis dokumen.
 */
function siapkanWorkspace(t, opsi = {}) {
    const ws = buatWorkspaceNovel({
        fsImpl: opsi.transaksiGagalCommit
            ? fsYangGagal('openSync', ([target]) => String(target).includes('.receipt.json.'))
            : undefined
    });
    t.after(() => ws.bersihkan());

    const dasar = naskahDasar();
    [BAB, BAB_LAIN].forEach((bab) => {
        ws.siapkanChapter(NOVEL, bab, dasar);
        ws.siapkanTerjemahan(NOVEL, bab, 'en', terjemahanDari(dasar, '[EN]'));
    });
    return ws;
}

/** Rename yang berhenti sebelum receipt-nya tersimpan: transaksi tertunda betulan. */
function transaksiTertunda(ws, bab = BAB) {
    const snapshot = ws.renameExecutor.readChapterSnapshot({ storyTitle: NOVEL, chapter: bab });
    assert.equal(snapshot.ok, true, JSON.stringify(snapshot.issues));
    const persiapan = ws.renameExecutor.prepareRenameTransaction({
        snapshot: snapshot.snapshot,
        selection: { kind: 'label', index: 0, name: 'Lama' },
        newName: 'Baru'
    });
    assert.equal(persiapan.ok, true, JSON.stringify(persiapan.issues));
    const hasil = ws.renameExecutor.applyRenameTransaction(persiapan.transaction);
    assert.equal(hasil.state, 'perlu-recovery', JSON.stringify(hasil.issues));
    return persiapan.transaction.transactionId;
}

/**
 * Ketiga writer, dipanggil lewat handler produk dengan revisi yang masih sah.
 *
 * Revisinya dibaca ulang tepat sebelum tiap permintaan, bukan sekali di awal.
 * Kalau tidak, permintaan kedua akan ditolak gerbang revisi gara-gara permintaan
 * pertama yang barusan berhasil, dan penolakan itu tidak ada hubungannya dengan
 * penahan chapter yang sedang diuji di sini.
 */
async function cobaKetigaWriter(ws, bab = BAB) {
    const naskah = await ws.baca(NOVEL, bab);
    const hasilNaskah = await ws.handlers['save-script-content'](null, {
        storyTitle: NOVEL, chapterName: bab,
        scriptContent: naskah.success ? naskah.data : naskahDasar(),
        baseRevision: naskah.success ? naskah.revision : undefined
    });

    const sebelumSimpan = await ws.bacaTerjemahan(NOVEL, bab, 'en');
    const hasilSimpanBahasa = await ws.handlers['i18n:save-translation'](null, {
        storyTitle: NOVEL, chapterName: bab, lang: 'en',
        scriptContent: terjemahanDari(
            sebelumSimpan.success ? sebelumSimpan.base : naskahDasar(), '[EN2]'),
        baseRevision: sebelumSimpan.success ? sebelumSimpan.revision : undefined,
        sourceRevision: sebelumSimpan.success ? sebelumSimpan.sourceRevision : undefined
    });

    const sebelumHapus = await ws.bacaTerjemahan(NOVEL, bab, 'en');
    const hasilHapusBahasa = await ws.handlers['i18n:delete-translation'](null, {
        storyTitle: NOVEL, chapterName: bab, lang: 'en',
        baseRevision: sebelumHapus.success ? sebelumHapus.revision : undefined
    });

    return { naskah: hasilNaskah, simpanBahasa: hasilSimpanBahasa, hapusBahasa: hasilHapusBahasa };
}

// ============================================================================
// Transaksi tertunda menahan ketiga writer
// ============================================================================

test('transaksi yang belum terminal menahan ketiganya, dan tidak ada yang berubah', async (t) => {
    const ws = siapkanWorkspace(t, { transaksiGagalCommit: true });
    const id = transaksiTertunda(ws);

    const isiSebelum = isiChapter(ws, BAB);
    const artefakSebelum = inventaris(ws.akarArtefak);

    const hasil = await cobaKetigaWriter(ws);
    ['naskah', 'simpanBahasa', 'hapusBahasa'].forEach((nama) => {
        assert.equal(hasil[nama].success, false, nama + ': ' + JSON.stringify(hasil[nama]));
        assert.ok(kodeMasalah(hasil[nama]).includes('CHAPTER_MENUNGGU_RECOVERY'),
            nama + ': ' + JSON.stringify(kodeMasalah(hasil[nama])));
        assert.match(hasil[nama].message, new RegExp(id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
            nama + ': pesannya harus menyebut transaksi mana yang menahan.');
    });

    assert.deepEqual(isiChapter(ws, BAB), isiSebelum, 'Dokumen chapter tidak boleh berubah.');
    assert.deepEqual(inventaris(ws.akarArtefak), artefakSebelum,
        'Artefak transaksi juga tidak boleh disentuh writer.');
});

test('chapter lain tidak ikut membeku karena transaksi tetangganya', async (t) => {
    const ws = siapkanWorkspace(t, { transaksiGagalCommit: true });
    transaksiTertunda(ws, BAB);

    const hasil = await cobaKetigaWriter(ws, BAB_LAIN);
    assert.equal(hasil.naskah.success, true, JSON.stringify(hasil.naskah));
    assert.equal(hasil.simpanBahasa.success, true, JSON.stringify(hasil.simpanBahasa));
    assert.equal(hasil.hapusBahasa.success, true, JSON.stringify(hasil.hapusBahasa));
});

test('pemulihan yang gagal tetap menahan writer, yang berhasil melepasnya', async (t) => {
    const ws = siapkanWorkspace(t, { transaksiGagalCommit: true });
    const id = transaksiTertunda(ws);
    const backup = path.join(ws.akarArtefak, id, 'backup.script.json');
    const disingkirkan = backup + '.disingkirkan';

    // Pemulihan pertama gagal karena backup-nya tidak dapat dipakai. Itu keadaan
    // yang benar-benar mungkin (artefak dipindahkan orang), dan yang penting
    // bukan pesan kegagalannya, melainkan bahwa writer TETAP ditahan sesudahnya.
    fs.renameSync(backup, disingkirkan);
    const gagal = ws.renameExecutor.recoverTransaction(id);
    assert.equal(gagal.ok, false, JSON.stringify(gagal.issues));
    assert.deepEqual(gagal.restored, []);

    const saatGagal = await cobaKetigaWriter(ws);
    assert.equal(saatGagal.naskah.success, false);
    assert.ok(kodeMasalah(saatGagal.naskah).includes('CHAPTER_MENUNGGU_RECOVERY'));

    fs.renameSync(disingkirkan, backup);
    const berhasil = ws.renameExecutor.recoverTransaction(id);
    assert.equal(berhasil.ok, true, JSON.stringify(berhasil.issues));

    const sesudah = await cobaKetigaWriter(ws);
    assert.equal(sesudah.naskah.success, true, JSON.stringify(sesudah.naskah));
    assert.equal(sesudah.simpanBahasa.success, true, JSON.stringify(sesudah.simpanBahasa));
    assert.equal(sesudah.hapusBahasa.success, true, JSON.stringify(sesudah.hapusBahasa));
});

test('rename yang sudah commit melepas penahan, tetapi writer basi tetap ditolak revisi', async (t) => {
    const ws = siapkanWorkspace(t);

    // Revisi dibaca editor SEBELUM rename berjalan. Sesudah transaksinya selesai,
    // penahan chapter memang dilepas, dan yang tersisa untuk menolak payload lama
    // cuma gerbang revisi. Kalau ia tidak ada, hasil rename tertimpa isi lama.
    const naskahLama = await ws.baca(NOVEL, BAB);
    const bahasaLama = await ws.bacaTerjemahan(NOVEL, BAB, 'en');

    const snapshot = ws.renameExecutor.readChapterSnapshot({ storyTitle: NOVEL, chapter: BAB });
    const persiapan = ws.renameExecutor.prepareRenameTransaction({
        snapshot: snapshot.snapshot,
        selection: { kind: 'label', index: 0, name: 'Lama' }, newName: 'Baru'
    });
    const terapkan = ws.renameExecutor.applyRenameTransaction(persiapan.transaction);
    assert.equal(terapkan.ok, true, JSON.stringify(terapkan.issues));

    const isiSesudahRename = isiChapter(ws, BAB);

    const naskahBasi = await ws.handlers['save-script-content'](null, {
        storyTitle: NOVEL, chapterName: BAB, scriptContent: naskahLama.data,
        baseRevision: naskahLama.revision
    });
    assert.equal(naskahBasi.success, false, JSON.stringify(naskahBasi));
    assert.ok(kodeMasalah(naskahBasi).includes('REVISI_BERUBAH'));

    const bahasaBasi = await ws.handlers['i18n:save-translation'](null, {
        storyTitle: NOVEL, chapterName: BAB, lang: 'en',
        scriptContent: terjemahanDari(bahasaLama.base, '[EN]'),
        baseRevision: bahasaLama.revision, sourceRevision: bahasaLama.sourceRevision
    });
    assert.equal(bahasaBasi.success, false, JSON.stringify(bahasaBasi));
    assert.ok(kodeMasalah(bahasaBasi).includes('REVISI_BERUBAH'));

    const hapusBasi = await ws.handlers['i18n:delete-translation'](null, {
        storyTitle: NOVEL, chapterName: BAB, lang: 'en', baseRevision: bahasaLama.revision
    });
    assert.equal(hapusBasi.success, false, JSON.stringify(hapusBasi));
    assert.ok(kodeMasalah(hapusBasi).includes('REVISI_BERUBAH'));

    assert.deepEqual(isiChapter(ws, BAB), isiSesudahRename, 'Hasil rename harus utuh.');

    // Kontrol: sesudah dimuat ulang, penyuntingan biasa jalan lagi seperti semula.
    const dimuatUlang = await ws.baca(NOVEL, BAB);
    const lagi = await ws.simpan(NOVEL, BAB, dimuatUlang.data, { baseRevision: dimuatUlang.revision });
    assert.equal(lagi.success, true, lagi.message);
});

// ============================================================================
// Kepemilikan operasi: satu penahan, dua arah
// ============================================================================

test('writer ditolak selagi chapter dipegang operasi lain, dan jalan lagi sesudah dilepas', async (t) => {
    const ws = siapkanWorkspace(t);
    const kunci = ws.koordinator.chapterKey(path.join(ws.akar, NOVEL, BAB));
    const izin = ws.koordinator.acquire(kunci);

    const ditahan = await cobaKetigaWriter(ws);
    ['naskah', 'simpanBahasa', 'hapusBahasa'].forEach((nama) => {
        assert.equal(ditahan[nama].success, false, nama);
        assert.ok(kodeMasalah(ditahan[nama]).includes('CHAPTER_SEDANG_DIPAKAI'),
            nama + ': ' + JSON.stringify(kodeMasalah(ditahan[nama])));
    });

    izin.release();
    const sesudah = await cobaKetigaWriter(ws);
    assert.equal(sesudah.naskah.success, true, JSON.stringify(sesudah.naskah));
});

test('apply rename ditolak selagi chapter dipegang writer, lewat penahan yang sama', async (t) => {
    const ws = siapkanWorkspace(t);
    const snapshot = ws.renameExecutor.readChapterSnapshot({ storyTitle: NOVEL, chapter: BAB });
    const persiapan = ws.renameExecutor.prepareRenameTransaction({
        snapshot: snapshot.snapshot,
        selection: { kind: 'label', index: 0, name: 'Lama' }, newName: 'Baru'
    });

    const kunci = ws.koordinator.chapterKey(path.join(ws.akar, NOVEL, BAB));
    const izin = ws.koordinator.acquire(kunci);
    const isiSebelum = isiChapter(ws, BAB);

    // Kalau writer dan executor memakai penahan yang berbeda, baris ini lulus
    // dengan `ok: true` dan seluruh suite tetap hijau. Itu justru bentuk
    // kegagalan yang mau ditangkap di sini.
    const ditolak = ws.renameExecutor.applyRenameTransaction(persiapan.transaction);
    assert.equal(ditolak.ok, false, JSON.stringify(ditolak.issues));
    assert.ok(ditolak.issues.some(masalah => masalah.code === 'CHAPTER_SEDANG_DIPAKAI'),
        JSON.stringify(ditolak.issues.map(m => m.code)));
    assert.deepEqual(isiChapter(ws, BAB), isiSebelum);

    izin.release();
    const berhasil = ws.renameExecutor.applyRenameTransaction(persiapan.transaction);
    assert.equal(berhasil.ok, true, JSON.stringify(berhasil.issues));
});

test('dua ejaan chapter yang sama berbagi penahan yang sama', async (t) => {
    const ws = siapkanWorkspace(t);
    const asli = path.join(ws.akar, NOVEL, BAB);
    const alias = path.join(ws.akar, NOVEL, 'Chapter 1 (alias)');
    try {
        fs.symlinkSync(asli, alias, 'junction');
    } catch (error) {
        throw new Error('Prasyarat lingkungan tidak terpenuhi: junction tidak dapat dibuat (' +
            error.code + '). Kasus alias pada paket ini tidak dapat diuji tanpa dukungan itu.');
    }

    const izin = ws.koordinator.acquire(ws.koordinator.chapterKey(asli));
    try {
        // Ejaan yang berbeda, direktori fisik yang sama. Selama kuncinya masih
        // tekstual, permintaan lewat alias melenggang melewati penahan ini lalu
        // menulis berkas yang sama persis.
        const lewatAlias = await ws.handlers['save-script-content'](null, {
            storyTitle: NOVEL, chapterName: 'Chapter 1 (alias)',
            scriptContent: naskahDasar(), baseRevision: undefined
        });
        assert.equal(lewatAlias.success, false, JSON.stringify(lewatAlias));
        assert.ok(kodeMasalah(lewatAlias).includes('CHAPTER_SEDANG_DIPAKAI'),
            JSON.stringify(kodeMasalah(lewatAlias)));
    } finally {
        izin.release();
        fs.rmSync(alias, { recursive: true, force: true });
    }
});

test('transaksi tertunda pada satu ejaan ikut menahan writer yang datang lewat ejaan lain', async (t) => {
    const ws = siapkanWorkspace(t, { transaksiGagalCommit: true });
    transaksiTertunda(ws, BAB);

    const alias = path.join(ws.akar, NOVEL, 'Chapter 1 (alias)');
    try {
        fs.symlinkSync(path.join(ws.akar, NOVEL, BAB), alias, 'junction');
    } catch (error) {
        throw new Error('Prasyarat lingkungan tidak terpenuhi: junction tidak dapat dibuat (' +
            error.code + ').');
    }
    try {
        const hasil = await ws.handlers['i18n:delete-translation'](null, {
            storyTitle: NOVEL, chapterName: 'Chapter 1 (alias)', lang: 'en', baseRevision: null
        });
        assert.equal(hasil.success, false, JSON.stringify(hasil));
        assert.ok(kodeMasalah(hasil).includes('CHAPTER_MENUNGGU_RECOVERY'),
            JSON.stringify(kodeMasalah(hasil)));
        assert.equal(fs.existsSync(jalur(ws, BAB, 'script.en.json')), true);
    } finally {
        fs.rmSync(alias, { recursive: true, force: true });
    }
});

// ============================================================================
// Cakupan kegagalan discovery
//
// "Keadaannya tidak diketahui" dan "tidak diketahui untuk SIAPA" adalah dua
// pertanyaan, dan dulu keduanya dijawab satu boolean. Akibatnya sebuah target
// yang tidak terbaca di satu chapter membekukan seluruh novel, padahal jurnal
// transaksinya menyebut pemiliknya dengan jelas dan pemiliknya sudah lolos
// validasi. Yang diuji di sini kedua sisinya sekaligus: ketidaktahuan yang punya
// alamat berhenti di alamatnya, dan yang tidak punya alamat tetap menahan semua.
// ============================================================================

/**
 * Workspace yang layanan transaksinya dapat dijatuhkan pada berkas tertentu.
 *
 * `fsYangGagal()` hanya bisa menjatuhkan satu operasi, sedangkan di sini butuh
 * dua sekaligus: receipt yang gagal ditulis supaya transaksinya benar-benar
 * tertunda, lalu sebuah pembacaan yang gagal SESUDAH artefaknya terbentuk utuh.
 * Urutan itu yang penting. Menyalakan saklarnya dari awal cuma menghasilkan
 * transaksi yang jurnalnya pun tidak pernah lahir, dan itu kasus yang lain.
 */
function siapkanWorkspaceGagalTerarah(t) {
    const bacaanPutus = new Set();
    const daftarPutus = new Set();
    const fsImpl = Object.assign({}, fs, {
        openSync(sasaran, ...sisa) {
            if (String(sasaran).includes('.receipt.json.')) {
                const error = new Error('Receipt sengaja gagal ditulis.');
                error.code = 'EIO';
                throw error;
            }
            return fs.openSync(sasaran, ...sisa);
        },
        readFileSync(sasaran, ...sisa) {
            if (bacaanPutus.has(path.resolve(String(sasaran)))) {
                const error = new Error('Berkas sengaja tidak dapat dibaca.');
                error.code = 'EACCES';
                throw error;
            }
            return fs.readFileSync(sasaran, ...sisa);
        },
        readdirSync(sasaran, ...sisa) {
            if (daftarPutus.has(path.resolve(String(sasaran)))) {
                const error = new Error('Folder sengaja tidak dapat dibaca.');
                error.code = 'EACCES';
                throw error;
            }
            return fs.readdirSync(sasaran, ...sisa);
        }
    });

    const ws = buatWorkspaceNovel({ fsImpl });
    t.after(() => ws.bersihkan());
    const dasar = naskahDasar();
    [BAB, BAB_LAIN].forEach((bab) => {
        ws.siapkanChapter(NOVEL, bab, dasar);
        ws.siapkanTerjemahan(NOVEL, bab, 'en', terjemahanDari(dasar, '[EN]'));
    });

    return {
        ws,
        id: transaksiTertunda(ws, BAB),
        putusBacaan(sasaran) { bacaanPutus.add(path.resolve(sasaran)); },
        putusDaftar(sasaran) { daftarPutus.add(path.resolve(sasaran)); }
    };
}

function kunciChapter(ws, bab) {
    return ws.koordinator.chapterKey(path.join(ws.akar, NOVEL, bab));
}

test('target yang tidak terbaca menahan chapternya sendiri, bukan tetangganya', async (t) => {
    const fixture = siapkanWorkspaceGagalTerarah(t);
    fixture.putusBacaan(jalur(fixture.ws, BAB, 'script.json'));

    // Prasyarat yang memisahkan kasus ini dari "pemiliknya tidak diketahui":
    // jurnalnya tetap terbaca, dan owner-nya tetap terbukti sama dengan chapter
    // fisik yang ditunjuk resolver. Tanpa memeriksanya, test ini bisa lulus
    // gara-gara transaksinya kebetulan tidak dikenali sama sekali.
    const inspeksi = fixture.ws.renameExecutor.inspectTransaction(fixture.id);
    assert.equal(inspeksi.ok, false);
    assert.equal(inspeksi.chapterKey, kunciChapter(fixture.ws, BAB));

    const isiSebelum = isiChapter(fixture.ws, BAB);
    const hasil = await cobaKetigaWriter(fixture.ws, BAB_LAIN);
    ['naskah', 'simpanBahasa', 'hapusBahasa'].forEach((nama) => {
        assert.equal(hasil[nama].success, true, nama + ': ' + JSON.stringify(hasil[nama]));
    });
    assert.deepEqual(isiChapter(fixture.ws, BAB), isiSebelum,
        'Chapter yang memang ditahan tidak boleh ikut tersentuh writer tetangganya.');
});

test('target yang tidak terbaca tetap menahan writer chapternya sendiri', async (t) => {
    const fixture = siapkanWorkspaceGagalTerarah(t);
    fixture.putusBacaan(jalur(fixture.ws, BAB, 'script.json'));

    const isiSebelum = isiChapter(fixture.ws, BAB);
    const hasil = await cobaKetigaWriter(fixture.ws, BAB);
    ['naskah', 'simpanBahasa', 'hapusBahasa'].forEach((nama) => {
        assert.equal(hasil[nama].success, false, nama + ': ' + JSON.stringify(hasil[nama]));
        assert.ok(kodeMasalah(hasil[nama]).includes('ARTEFAK_TIDAK_DAPAT_DIPERIKSA'),
            nama + ': ' + JSON.stringify(kodeMasalah(hasil[nama])));
        assert.ok(kodeMasalah(hasil[nama]).includes('TARGET_TIDAK_TERBACA'),
            nama + ': diagnosisnya harus sampai ke chapter yang benar-benar ditahan.');
    });
    assert.deepEqual(isiChapter(fixture.ws, BAB), isiSebelum);
});

test('jurnal tanpa owner menahan chapter mana pun, termasuk tetangganya', async (t) => {
    const fixture = siapkanWorkspaceGagalTerarah(t);
    const jurnal = path.join(fixture.ws.akarArtefak, fixture.id, 'journal.json');
    const isi = JSON.parse(fs.readFileSync(jurnal, 'utf8'));
    delete isi.chapter.canonicalKey;
    fs.writeFileSync(jurnal, JSON.stringify(isi));

    // Daftar blocking yang kosong bukan bukti apa-apa di sini: yang hilang justru
    // keterangan siapa pemiliknya, jadi transaksinya bisa menyangkut chapter mana pun.
    const sebelum = inventaris(fixture.ws.akar);
    const hasil = await cobaKetigaWriter(fixture.ws, BAB_LAIN);
    ['naskah', 'simpanBahasa', 'hapusBahasa'].forEach((nama) => {
        assert.equal(hasil[nama].success, false, nama + ': ' + JSON.stringify(hasil[nama]));
        assert.ok(kodeMasalah(hasil[nama]).includes('ARTEFAK_TIDAK_DAPAT_DIPERIKSA'),
            nama + ': ' + JSON.stringify(kodeMasalah(hasil[nama])));
    });
    assert.deepEqual(inventaris(fixture.ws.akar), sebelum);
});

test('akar artefak yang tidak dapat dibaca menahan chapter mana pun', async (t) => {
    const fixture = siapkanWorkspaceGagalTerarah(t);
    fixture.putusDaftar(fixture.ws.akarArtefak);

    const sebelum = inventaris(fixture.ws.akar);
    const hasil = await cobaKetigaWriter(fixture.ws, BAB_LAIN);
    ['naskah', 'simpanBahasa', 'hapusBahasa'].forEach((nama) => {
        assert.equal(hasil[nama].success, false, nama + ': ' + JSON.stringify(hasil[nama]));
        assert.ok(kodeMasalah(hasil[nama]).includes('ARTEFAK_TIDAK_DAPAT_DIPERIKSA'),
            nama + ': ' + JSON.stringify(kodeMasalah(hasil[nama])));
    });
    assert.deepEqual(inventaris(fixture.ws.akar), sebelum);
});

test('folder artefak yang tidak dapat dibaca menahan chapter mana pun', async (t) => {
    const fixture = siapkanWorkspaceGagalTerarah(t);
    fixture.putusDaftar(path.join(fixture.ws.akarArtefak, fixture.id));

    const sebelum = inventaris(fixture.ws.akar);
    const hasil = await cobaKetigaWriter(fixture.ws, BAB_LAIN);
    ['naskah', 'simpanBahasa', 'hapusBahasa'].forEach((nama) => {
        assert.equal(hasil[nama].success, false, nama + ': ' + JSON.stringify(hasil[nama]));
        assert.ok(kodeMasalah(hasil[nama]).includes('ARTEFAK_TIDAK_DAPAT_DIPERIKSA'),
            nama + ': ' + JSON.stringify(kodeMasalah(hasil[nama])));
    });
    assert.deepEqual(inventaris(fixture.ws.akar), sebelum);
});

test('folder artefak berisi tanpa jurnal menahan chapter mana pun', async (t) => {
    const ws = siapkanWorkspace(t);
    const asing = path.join(ws.akarArtefak, 'transaksi-tanpa-jurnal');
    fs.mkdirSync(asing, { recursive: true });
    fs.writeFileSync(path.join(asing, 'backup.script.json'), '[]');

    const sebelum = inventaris(ws.akar);
    const hasil = await cobaKetigaWriter(ws, BAB);
    ['naskah', 'simpanBahasa', 'hapusBahasa'].forEach((nama) => {
        assert.equal(hasil[nama].success, false, nama + ': ' + JSON.stringify(hasil[nama]));
        assert.ok(kodeMasalah(hasil[nama]).includes('ARTEFAK_TANPA_JURNAL'),
            nama + ': ' + JSON.stringify(kodeMasalah(hasil[nama])));
    });
    assert.deepEqual(inventaris(ws.akar), sebelum);
});

// ============================================================================
// Dependency yang belum terpasang
// ============================================================================

test('koordinator tanpa layanan transaksi menahan writer, bukan meloloskannya', async (t) => {
    // Perakitan yang gagal memasang layanan transaksi tidak boleh berubah menjadi
    // "berarti tidak ada transaksi". Yang hilang adalah jawabannya, dan jawaban
    // yang hilang punya bobot yang sama dengan artefak yang tidak terbaca.
    const ws = buatWorkspaceNovel({ chapterCoordinator: createChapterCoordinator({}) });
    t.after(() => ws.bersihkan());
    ws.siapkanChapter(NOVEL, BAB, naskahDasar());
    const sebelum = isiChapter(ws, BAB);

    const hasil = await ws.simpan(NOVEL, BAB, naskahDasar());
    assert.equal(hasil.success, false, JSON.stringify(hasil));
    assert.ok(kodeMasalah(hasil).includes('LAYANAN_TRANSAKSI_TIDAK_TERPASANG'),
        JSON.stringify(kodeMasalah(hasil)));
    assert.deepEqual(isiChapter(ws, BAB), sebelum);
});

test('perakitan tanpa koordinator ditolak saat handler didaftarkan', () => {
    assert.throws(() => novelCrud.registerHandlers({
        ipcMain: { handle() {}, on() {} },
        visualNovelsDirectory: path.join(__dirname, 'tidak-dipakai'),
        appDir: __dirname,
        getMainWindow: () => null
    }), /chapterCoordinator/);
});
