// VN-05 B tahap 2B putaran 3B: sesi peninjauan dan penerapan rename.
//
// Satu kalimat yang diuji suite ini: RENCANA YANG DISETUJUI KREATOR ADALAH
// RENCANA YANG DITERAPKAN. Memakai penyusun rencana yang sama tidak cukup untuk
// menjaminnya. Preview dan penerapan membaca snapshot masing-masing, dan di
// antara keduanya ada waktu berpikir kreator: berkasnya boleh berubah, bahasanya
// boleh bertambah, dan ejaan chapternya boleh menunjuk folder lain. Yang harus
// sama bukan penyusunnya, melainkan TRANSAKSInya.
//
// Karena itu tiap pembuktian di bawah berakhir pada byte. Revisi kandidat yang
// dibaca kreator pada diff dibandingkan dengan SHA-256 berkas sesudah penerapan,
// dan inventaris path memastikan berkas yang lahir, berubah, dan hilang ikut
// terhitung. Layanannya dirakit `createChapterServices()` yang sama dengan
// perakitan produk, di atas filesystem sungguhan di bawah os.tmpdir().
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { buatWorkspaceNovel } = require('./helpers/novel-crud-sandbox');
const { naskahDasar, terjemahanDari, inventaris, fsYangGagal } = require('./helpers/rename-fixture');

const NOVEL = 'Novel Uji';
const BAB = 'Chapter 1';
const BAB_LAIN = 'Chapter 2';
const BAHASA = ['en', 'ja'];

function pemilik(tambahan) {
    return Object.assign({ novel: NOVEL, chapter: BAB, generation: 1 }, tambahan);
}

const PILIHAN = { kind: 'label', index: 0, name: 'Lama' };

/** Naskah dengan tujuan dinamis, supaya rencananya menuntut keputusan eksplisit. */
function naskahDinamis() {
    return naskahDasar().concat([
        { type: 'jump', targetVar: 'tujuanDinamis', target: 'Lama' }
    ]);
}

function siapkan(t, opsi = {}) {
    const ws = buatWorkspaceNovel(opsi.sandbox || {});
    t.after(() => ws.bersihkan());
    const dasar = opsi.naskah || naskahDasar();
    ws.siapkanChapter(NOVEL, BAB, dasar);
    BAHASA.forEach(kode => ws.siapkanTerjemahan(NOVEL, BAB, kode, terjemahanDari(dasar, '[' + kode.toUpperCase() + ']')));
    // Tetangga yang tidak boleh disentuh apa pun: berkas lain di folder chapter,
    // dan chapter lain di novel yang sama.
    fs.writeFileSync(path.join(ws.akar, NOVEL, BAB, 'catatan-tetangga.txt'), 'jangan disentuh', 'utf8');
    ws.siapkanChapter(NOVEL, BAB_LAIN, dasar);
    return ws;
}

const sha = (berkas) => crypto.createHash('sha256').update(fs.readFileSync(berkas)).digest('hex');

function jalur(ws, nama, bab = BAB) {
    return path.join(ws.akar, NOVEL, bab, nama);
}

function jejak(ws) {
    return {
        novel: inventaris(ws.akar),
        chapter: inventaris(path.join(ws.akar, NOVEL, BAB)),
        chapterLain: inventaris(path.join(ws.akar, NOVEL, BAB_LAIN)),
        artefakAda: fs.existsSync(ws.akarArtefak),
        artefak: fs.existsSync(ws.akarArtefak) ? inventaris(ws.akarArtefak) : null
    };
}

function kode(hasil) {
    return (hasil.issues || []).map(masalah => masalah.code);
}

function tinjau(ws, opsi = {}) {
    return ws.renameOperations.beginReview({
        storyTitle: NOVEL,
        chapter: opsi.chapter || BAB,
        selection: opsi.selection || PILIHAN,
        newName: opsi.newName || 'Baru',
        owner: opsi.owner || pemilik()
    });
}

function terapkan(ws, review, opsi = {}) {
    return ws.renameOperations.approveAndApply(Object.assign({
        handle: review.handle,
        planFingerprint: review.planFingerprint,
        owner: pemilik()
    }, opsi));
}

// ============================================================================
// 1. Diff yang ditinjau adalah rencana yang diterapkan
// ============================================================================

test('byte sesudah penerapan sama persis dengan revisi kandidat pada diff', async (t) => {
    const ws = siapkan(t);
    const dibuka = tinjau(ws);
    assert.equal(dibuka.ok, true, JSON.stringify(dibuka.issues));

    const review = dibuka.review;
    assert.equal(review.status, 'siap');
    assert.deepEqual(review.languages, BAHASA);
    assert.deepEqual(review.documents.map(doc => doc.role), ['source', 'translation', 'translation']);
    assert.ok(review.documents.every(doc => doc.changeCount > 0), JSON.stringify(review.documents));
    assert.ok(review.declarationMap.length > 0);

    const tetanggaSebelum = sha(jalur(ws, 'catatan-tetangga.txt'));
    const babLainSebelum = inventaris(path.join(ws.akar, NOVEL, BAB_LAIN));

    const hasil = terapkan(ws, review);
    assert.equal(hasil.ok, true, JSON.stringify(hasil.issues));
    assert.equal(hasil.state, 'committed');
    assert.equal(hasil.result.committed, true);
    assert.ok(hasil.result.receipt, 'Keberhasilan ditentukan receipt, bukan dugaan pemanggil.');

    // Inilah pembuktiannya: angka yang dibaca kreator pada diff adalah sidik jari
    // byte yang sekarang benar-benar ada di disk.
    review.documents.forEach((doc) => {
        const berkas = doc.role === 'source' ? 'script.json' : 'script.' + doc.lang + '.json';
        assert.equal(sha(jalur(ws, berkas)), doc.candidateByteRevision,
            berkas + ': isi di disk harus sama dengan kandidat yang ditinjau.');
    });

    assert.equal(sha(jalur(ws, 'catatan-tetangga.txt')), tetanggaSebelum,
        'Berkas tetangga di folder chapter tidak pernah bagian dari transaksi ini.');
    assert.deepEqual(inventaris(path.join(ws.akar, NOVEL, BAB_LAIN)), babLainSebelum);
});

test('deklarasi keturunan dan referensinya ikut sesuai diff pada ketiga dokumen', async (t) => {
    const ws = siapkan(t);
    const review = tinjau(ws).review;
    assert.equal(terapkan(ws, review).state, 'committed');

    const sumber = JSON.parse(fs.readFileSync(jalur(ws, 'script.json'), 'utf8'));
    review.changes.filter(c => c.scope === 'script').forEach((c) => {
        if (c.field === 'name') assert.equal(sumber[c.index].name, c.to);
    });
    BAHASA.forEach((lang) => {
        const isi = JSON.parse(fs.readFileSync(jalur(ws, 'script.' + lang + '.json'), 'utf8'));
        review.changes.filter(c => c.scope === 'translation' && c.lang === lang).forEach((c) => {
            if (c.field === 'name') assert.equal(isi[c.index].name, c.to);
        });
        // Teks terjemahan tidak pernah ikut disentuh rename.
        assert.ok(isi.some(entri => typeof entri.text === 'string' && entri.text.startsWith('[' + lang.toUpperCase() + ']')),
            lang + ': penanda teks terjemahan harus tetap ada.');
    });
});

// ============================================================================
// 2. Yang ditolak tanpa menulis
// ============================================================================

test('menyunting salinan diff tidak mengubah rencana otoritatif', async (t) => {
    const ws = siapkan(t);
    const review = tinjau(ws).review;
    const kandidatAsli = review.documents.map(doc => doc.candidateByteRevision);

    // Salinan yang dipegang pemanggil disunting sejadi-jadinya.
    review.changes.forEach((c) => { c.to = 'Disusupi'; });
    review.declarationMap.forEach((d) => { d.to = 'Disusupi'; });
    review.documents.forEach((doc) => { doc.candidateByteRevision = 'palsu'; });

    const hasil = ws.renameOperations.approveAndApply({
        handle: review.handle, planFingerprint: review.planFingerprint, owner: pemilik()
    });
    assert.equal(hasil.state, 'committed', JSON.stringify(hasil.issues));

    const sumber = fs.readFileSync(jalur(ws, 'script.json'), 'utf8');
    assert.ok(!sumber.includes('Disusupi'),
        'Rencana otoritatif tinggal di layanan; salinan pemanggil cuma untuk dibaca.');
    assert.equal(sha(jalur(ws, 'script.json')), kandidatAsli[0]);
});

test('sidik jari yang salah, pemilik lain, generasi lama, dan handle asing ditolak tanpa menulis', async (t) => {
    const ws = siapkan(t);
    const review = tinjau(ws).review;
    const sebelum = jejak(ws);

    const salahSidikJari = terapkan(ws, review, { planFingerprint: 'sha256-palsu' });
    assert.equal(salahSidikJari.ok, false);
    assert.ok(kode(salahSidikJari).includes('SIDIK_JARI_TIDAK_COCOK'), JSON.stringify(kode(salahSidikJari)));

    const pemilikLain = terapkan(ws, review, { owner: pemilik({ chapter: BAB_LAIN }) });
    assert.equal(pemilikLain.ok, false);
    assert.ok(kode(pemilikLain).includes('SESI_MILIK_DOKUMEN_LAIN'), JSON.stringify(kode(pemilikLain)));

    // Chapter yang namanya sama, dibuka ulang: generasi pemuatannya berbeda, jadi
    // ia dokumen yang berbeda. Persetujuan yang lahir sebelum penutupan bukan
    // persetujuan atas isi yang sekarang.
    const generasiLama = terapkan(ws, review, { owner: pemilik({ generation: 2 }) });
    assert.equal(generasiLama.ok, false);
    assert.ok(kode(generasiLama).includes('SESI_MILIK_DOKUMEN_LAIN'));

    const handleAsing = terapkan(ws, review, { handle: 'rev_tidak_pernah_ada' });
    assert.equal(handleAsing.ok, false);
    assert.ok(kode(handleAsing).includes('SESI_TIDAK_DIKENAL'));

    const tanpaPemilik = ws.renameOperations.approveAndApply({
        handle: review.handle, planFingerprint: review.planFingerprint, owner: { novel: NOVEL }
    });
    assert.equal(tanpaPemilik.ok, false);
    assert.ok(kode(tanpaPemilik).includes('KONTEKS_PEMILIK_TIDAK_SAH'));

    assert.deepEqual(jejak(ws), sebelum, 'Tidak satu penolakan pun boleh menyentuh disk.');
});

test('sesi yang sudah dibatalkan tidak dapat disetujui lagi', async (t) => {
    const ws = siapkan(t);
    const review = tinjau(ws).review;
    const sebelum = jejak(ws);

    const batal = ws.renameOperations.cancelReview({ handle: review.handle, owner: pemilik() });
    assert.equal(batal.ok, true);
    assert.equal(batal.released, true);
    assert.equal(ws.renameOperations.activeReviewCount(), 0);

    const hasil = terapkan(ws, review);
    assert.equal(hasil.ok, false);
    assert.ok(kode(hasil).includes('SESI_TIDAK_DIKENAL'), JSON.stringify(kode(hasil)));
    assert.deepEqual(jejak(ws), sebelum);
});

test('pembatalan oleh pemilik lain ditolak, dan sesinya tetap dapat dipakai', async (t) => {
    const ws = siapkan(t);
    const review = tinjau(ws).review;

    const batal = ws.renameOperations.cancelReview({
        handle: review.handle, owner: pemilik({ generation: 9 })
    });
    assert.equal(batal.ok, false);
    assert.ok(kode(batal).includes('SESI_MILIK_DOKUMEN_LAIN'));
    assert.equal(terapkan(ws, review).state, 'committed');
});

// ============================================================================
// 3. Tujuan dinamis menuntut keputusan eksplisit
// ============================================================================

test('rencana dengan tujuan dinamis ditolak tanpa keputusan, dan diterima dengan keputusan yang benar', async (t) => {
    const ws = siapkan(t, { naskah: naskahDinamis() });
    const review = tinjau(ws).review;
    assert.equal(review.requiresDecision, true);
    assert.equal(review.verification, 'ada-yang-tidak-dapat-dipastikan');
    assert.ok(review.references.unverifiable.length > 0);

    const sebelum = jejak(ws);
    const tanpaKeputusan = terapkan(ws, review);
    assert.equal(tanpaKeputusan.ok, false);
    assert.equal(tanpaKeputusan.state, 'ditolak');
    assert.ok(kode(tanpaKeputusan).includes('KEPUTUSAN_BELUM_ADA'), JSON.stringify(kode(tanpaKeputusan)));
    assert.deepEqual(jejak(ws), sebelum, 'Rencana yang menunggu keputusan tidak menulis apa pun.');

    const denganKeputusan = terapkan(ws, review, {
        decision: { acknowledgedUnverifiable: true, planFingerprint: review.planFingerprint }
    });
    assert.equal(denganKeputusan.state, 'committed', JSON.stringify(denganKeputusan.issues));
});

test('keputusan milik rencana lain tidak berlaku bagi rencana yang sekarang', async (t) => {
    const ws = siapkan(t, { naskah: naskahDinamis() });
    const pertama = tinjau(ws).review;
    assert.equal(ws.renameOperations.cancelReview({ handle: pertama.handle, owner: pemilik() }).ok, true);

    const kedua = tinjau(ws, { newName: 'BaruSekali' }).review;
    assert.notEqual(kedua.planFingerprint, pertama.planFingerprint);

    const sebelum = jejak(ws);
    const hasil = terapkan(ws, kedua, {
        decision: { acknowledgedUnverifiable: true, planFingerprint: pertama.planFingerprint }
    });
    assert.equal(hasil.ok, false);
    assert.ok(kode(hasil).includes('KEPUTUSAN_UNTUK_RENCANA_LAIN'), JSON.stringify(kode(hasil)));
    assert.deepEqual(jejak(ws), sebelum);
});

// ============================================================================
// 4. Disk yang berubah sesudah peninjauan
// ============================================================================

test('sumber yang disunting di luar editor membatalkan penerapan, dan suntingannya utuh', async (t) => {
    const ws = siapkan(t);
    const review = tinjau(ws).review;

    const disunting = naskahDasar().concat([{ type: 'dialogue', text: 'Ditulis orang lain.' }]);
    ws.siapkanChapter(NOVEL, BAB, disunting);
    const sesudahSuntingan = jejak(ws);

    const hasil = terapkan(ws, review);
    assert.equal(hasil.ok, false);
    assert.equal(hasil.state, 'ditolak');
    assert.ok(kode(hasil).includes('DOKUMEN_BERUBAH'), JSON.stringify(kode(hasil)));
    assert.deepEqual(jejak(ws), sesudahSuntingan,
        'Suntingan orang lain tidak boleh tertimpa rencana yang lahir sebelum suntingan itu.');
    assert.ok(fs.readFileSync(jalur(ws, 'script.json'), 'utf8').includes('Ditulis orang lain.'));
});

test('terjemahan yang disunting di luar editor juga membatalkan penerapan', async (t) => {
    const ws = siapkan(t);
    const review = tinjau(ws).review;

    const dasar = naskahDasar();
    ws.siapkanTerjemahan(NOVEL, BAB, 'ja', terjemahanDari(dasar, '[JA-BARU]'));
    const sesudahSuntingan = jejak(ws);

    const hasil = terapkan(ws, review);
    assert.equal(hasil.ok, false);
    assert.ok(kode(hasil).includes('DOKUMEN_BERUBAH'), JSON.stringify(kode(hasil)));
    assert.deepEqual(jejak(ws), sesudahSuntingan);
});

test('bahasa yang lahir sesudah peninjauan membatalkan penerapan', async (t) => {
    const ws = siapkan(t);
    const review = tinjau(ws).review;

    ws.siapkanTerjemahan(NOVEL, BAB, 'ko', terjemahanDari(naskahDasar(), '[KO]'));
    const sesudahBahasaBaru = jejak(ws);

    const hasil = terapkan(ws, review);
    assert.equal(hasil.ok, false);
    assert.ok(kode(hasil).includes('DAFTAR_BAHASA_BERUBAH'), JSON.stringify(kode(hasil)));
    assert.deepEqual(jejak(ws), sesudahBahasaBaru,
        'Satu bahasa yang tertinggal memakai nama lama adalah kegagalan yang paling sunyi.');
});

test('alias chapter yang dialihkan sesudah peninjauan membatalkan penerapan', async (t) => {
    const ws = siapkan(t);
    const asli = path.join(ws.akar, NOVEL, BAB);
    const tujuanLain = path.join(ws.akar, NOVEL, 'Chapter Kembar');
    fs.mkdirSync(tujuanLain, { recursive: true });
    BAHASA.concat([null]).forEach((kodeBahasa) => {
        const nama = kodeBahasa ? 'script.' + kodeBahasa + '.json' : 'script.json';
        fs.copyFileSync(path.join(asli, nama), path.join(tujuanLain, nama));
    });

    const alias = path.join(ws.akar, NOVEL, 'Chapter Alias');
    try {
        fs.symlinkSync(asli, alias, 'junction');
    } catch (error) {
        throw new Error('Prasyarat lingkungan tidak terpenuhi: junction tidak dapat dibuat (' +
            error.code + '). Kasus alias pada paket ini tidak dapat diuji tanpa dukungan itu.');
    }

    const review = tinjau(ws, {
        chapter: 'Chapter Alias', owner: pemilik({ chapter: 'Chapter Alias' })
    }).review;
    assert.ok(review, 'Prasyarat: peninjauan lewat alias berhasil.');

    // Ejaan yang sama sekarang menunjuk folder fisik yang lain. Isinya identik,
    // jadi seluruh pemeriksaan revisi byte akan terlihat aman; yang menangkapnya
    // identitas fisik chapter.
    fs.rmSync(alias, { recursive: true, force: true });
    fs.symlinkSync(tujuanLain, alias, 'junction');

    const sebelum = inventaris(tujuanLain);
    const hasil = ws.renameOperations.approveAndApply({
        handle: review.handle, planFingerprint: review.planFingerprint,
        owner: pemilik({ chapter: 'Chapter Alias' })
    });
    fs.rmSync(alias, { recursive: true, force: true });

    assert.equal(hasil.ok, false);
    assert.ok(kode(hasil).includes('OWNER_CHAPTER_BERPINDAH'), JSON.stringify(kode(hasil)));
    assert.deepEqual(inventaris(tujuanLain), sebelum,
        'Chapter yang kebetulan ditunjuk ejaan itu sekarang tidak boleh tersentuh.');
});

test('konflik tidak menyiapkan ulang rencana sendiri; peninjauan baru yang menyusunnya', async (t) => {
    const ws = siapkan(t);
    const review = tinjau(ws).review;
    const byteAsli = ['script.json', 'script.en.json', 'script.ja.json']
        .map(nama => [jalur(ws, nama), fs.readFileSync(jalur(ws, nama))]);

    // Suntingan luar yang MENJAGA parity: teks sebuah dialog diganti pada sumber
    // dan pada kedua terjemahannya. Suntingan yang merusak parity akan ditolak
    // planner dengan alasan lain, dan itu bukan yang sedang diuji di sini.
    const disunting = naskahDasar();
    disunting[1].text = 'Ditulis orang lain.';
    ws.siapkanChapter(NOVEL, BAB, disunting);
    BAHASA.forEach(k => ws.siapkanTerjemahan(NOVEL, BAB, k, terjemahanDari(disunting, '[' + k.toUpperCase() + ']')));

    const ditolak = terapkan(ws, review);
    assert.equal(ditolak.state, 'ditolak');
    assert.equal(ws.renameOperations.activeReviewCount(), 1);

    // Sesi yang ditolak SEBELUM satu byte pun berubah belum habis. Begitu sebabnya
    // dibereskan, persetujuan yang sama masih berlaku: rencananya tidak pernah
    // menyentuh disk, jadi tidak ada yang perlu ditinjau ulang kreator.
    byteAsli.forEach(([berkas, isi]) => fs.writeFileSync(berkas, isi));
    const sesudahDipulihkan = terapkan(ws, review);
    assert.equal(sesudahDipulihkan.state, 'committed', JSON.stringify(sesudahDipulihkan.issues));
    assert.equal(sesudahDipulihkan.repeated, false);

    // Lalu isinya disunting lagi, supaya bagian berikutnya menguji rencana baru.
    ws.siapkanChapter(NOVEL, BAB, disunting);
    BAHASA.forEach(k => ws.siapkanTerjemahan(NOVEL, BAB, k, terjemahanDari(disunting, '[' + k.toUpperCase() + ']')));

    // Dan rencana yang baru ditinjau memang rencana atas isi yang sekarang.
    const berikutnya = tinjau(ws).review;
    assert.notEqual(berikutnya.planFingerprint, review.planFingerprint);
    assert.equal(terapkan(ws, berikutnya).state, 'committed');
    assert.ok(fs.readFileSync(jalur(ws, 'script.json'), 'utf8').includes('Ditulis orang lain.'),
        'Isi yang ditulis orang lain ikut terbawa, karena rencananya disusun di atasnya.');
});

// ============================================================================
// 5. Nol perubahan, rencana ditolak, dan pelepasan catatan
// ============================================================================

test('nama yang sama persis tidak membuka sesi dan tidak membuat transaksi', async (t) => {
    const ws = siapkan(t);
    const sebelum = jejak(ws);
    const hasil = tinjau(ws, { newName: 'Lama' });

    assert.equal(hasil.ok, true, 'Nol perubahan bukan kegagalan.');
    assert.equal(hasil.noop, true);
    assert.equal(hasil.review, null);
    assert.equal(ws.renameOperations.activeReviewCount(), 0);
    assert.deepEqual(jejak(ws), sebelum);
    assert.equal(fs.existsSync(ws.akarArtefak), false);
});

test('rencana yang ditolak planner tidak membuka sesi dan tidak membuat transaksi', async (t) => {
    const ws = siapkan(t);
    const sebelum = jejak(ws);
    const hasil = tinjau(ws, { newName: '##EXIT_LABEL##' });

    assert.equal(hasil.ok, false);
    assert.equal(hasil.review, null);
    assert.ok(kode(hasil).includes('NAMA_BARU_PERINTAH_RESMI'), JSON.stringify(kode(hasil)));
    assert.equal(ws.renameOperations.activeReviewCount(), 0);
    assert.deepEqual(jejak(ws), sebelum);
});

test('melepas sesi tidak menghapus jurnal yang dibutuhkan recovery', async (t) => {
    const ws = siapkan(t, {
        sandbox: { fsImpl: fsYangGagal('openSync', ([sasaran]) => String(sasaran).includes('.receipt.json.')) }
    });
    const review = tinjau(ws).review;
    const hasil = terapkan(ws, review);
    assert.equal(hasil.state, 'perlu-recovery', JSON.stringify(hasil.issues));

    const artefakSebelum = inventaris(ws.akarArtefak);
    assert.ok(Object.keys(artefakSebelum).length > 0);

    // Sesi dilepas, artefaknya tidak. Yang dibuang cuma catatan di memori.
    ws.renameOperations.releaseReviewsFor({ novel: NOVEL, chapter: BAB });
    assert.equal(ws.renameOperations.activeReviewCount(), 0);
    assert.deepEqual(inventaris(ws.akarArtefak), artefakSebelum);

    const tertunda = ws.renameExecutor.findPendingTransactions();
    assert.ok(tertunda.transactions.some(item => item.transactionId === hasil.result.transactionId),
        'Discovery harus tetap menemukan transaksi yang belum terminal.');
    const dipulihkan = ws.renameExecutor.recoverTransaction(hasil.result.transactionId);
    assert.equal(dipulihkan.ok, true, JSON.stringify(dipulihkan.issues));
});

test('sesi yang ditinggalkan dilepas oleh batas jumlah dan umur', async (t) => {
    let jam = 1000;
    const ws = siapkan(t, {
        sandbox: { layanan: { maxReviewSessions: 2, maxReviewAgeMs: 5000, clock: () => jam } }
    });
    const nama = ['Satu', 'Dua', 'Tiga'];
    const handles = nama.map((baru, i) => tinjau(ws, {
        newName: baru, owner: pemilik({ generation: i + 1 })
    }).review.handle);

    assert.equal(ws.renameOperations.activeReviewCount(), 2,
        'Sesi tertua dilepas begitu jumlahnya berlebih.');
    const tertua = ws.renameOperations.approveAndApply({
        handle: handles[0], planFingerprint: 'apa pun', owner: pemilik({ generation: 1 })
    });
    assert.ok(kode(tertua).includes('SESI_TIDAK_DIKENAL'));

    jam += 6000;
    const setelahLama = tinjau(ws, { newName: 'Empat', owner: pemilik({ generation: 4 }) });
    assert.equal(setelahLama.ok, true);
    assert.equal(ws.renameOperations.activeReviewCount(), 1,
        'Sesi yang kedaluwarsa dilepas sebelum sesi baru dibuka.');
    assert.equal(handles.length, 3);
});

test('melepas sesi sebuah chapter tidak menyentuh sesi chapter lain', async (t) => {
    const ws = siapkan(t);
    const satu = tinjau(ws).review;
    const dua = tinjau(ws, {
        chapter: BAB_LAIN, owner: pemilik({ chapter: BAB_LAIN })
    }).review;
    assert.equal(ws.renameOperations.activeReviewCount(), 2);

    const dilepas = ws.renameOperations.releaseReviewsFor({ novel: NOVEL, chapter: BAB });
    assert.deepEqual(dilepas.released, [satu.handle]);
    assert.equal(ws.renameOperations.activeReviewCount(), 1);
    assert.equal(ws.renameOperations.approveAndApply({
        handle: dua.handle, planFingerprint: dua.planFingerprint,
        owner: pemilik({ chapter: BAB_LAIN })
    }).state, 'committed');
});

// ============================================================================
// 5b. Umur izin, bukan sekadar pemangkasan memori
//
// Membersihkan memori dan membatasi masa berlaku izin adalah dua hal yang
// berbeda, dan menyamakannya membuat batas umur bergantung pada aktivitas yang
// tidak ada hubungannya dengan persetujuan itu. Kreator yang membuka satu
// rencana lalu menunggu lama tanpa membuka rencana lain tetap memegang izin
// menulis yang tidak pernah ditinjau ulang siapa pun.
// ============================================================================

/** Workspace dengan jam yang dikendalikan test dan batas umur yang pendek. */
function siapkanBerjam(t, umurMs) {
    let jam = 0;
    const ws = siapkan(t, {
        sandbox: { layanan: { clock: () => jam, maxReviewAgeMs: umurMs } }
    });
    ws.majukanJam = (ke) => { jam = ke; };
    return ws;
}

test('izin yang lewat umurnya ditolak saat menyetujui, tanpa menulis apa pun', async (t) => {
    const ws = siapkanBerjam(t, 100);
    const review = tinjau(ws).review;
    const sebelum = jejak(ws);

    ws.majukanJam(101);
    const hasil = terapkan(ws, review);
    assert.equal(hasil.ok, false);
    assert.equal(hasil.state, 'ditolak');
    assert.equal(hasil.expired, true);
    assert.ok(kode(hasil).includes('SESI_KEDALUWARSA'), JSON.stringify(kode(hasil)));
    assert.deepEqual(jejak(ws), sebelum,
        'Izin yang habis tidak menulis target dan tidak menghapus artefak recovery.');
    assert.equal(ws.renameOperations.activeReviewCount(), 0);
});

test('tepat pada batas umur, izinnya sudah habis; sebelum batas masih berlaku', async (t) => {
    const tepatBatas = siapkanBerjam(t, 100);
    const satu = tinjau(tepatBatas).review;
    tepatBatas.majukanJam(100);
    const diBatas = terapkan(tepatBatas, satu);
    assert.equal(diBatas.ok, false, JSON.stringify(diBatas.issues));
    assert.ok(kode(diBatas).includes('SESI_KEDALUWARSA'),
        'Sesi hidup selama umurnya KURANG DARI batas; tepat di batas ia sudah habis.');

    const sebelumBatas = siapkanBerjam(t, 100);
    const dua = tinjau(sebelumBatas).review;
    sebelumBatas.majukanJam(99);
    assert.equal(terapkan(sebelumBatas, dua).state, 'committed');
});

test('hasil terminal tetap dapat dibaca sesudah umurnya lewat, bukan disebut dibatalkan', async (t) => {
    const ws = siapkanBerjam(t, 100);
    const review = tinjau(ws).review;
    const pertama = terapkan(ws, review);
    assert.equal(pertama.state, 'committed');

    // Umur membatasi izin MENULIS, bukan hak membaca kembali apa yang sudah
    // terjadi. Menjawab "kedaluwarsa" untuk commit yang sudah tercatat akan
    // terbaca sebagai "tidak jadi", dan itu kebalikan dari kenyataannya.
    ws.majukanJam(100000);
    const ulang = terapkan(ws, review);
    assert.equal(ulang.state, 'committed');
    assert.equal(ulang.repeated, true);
    assert.equal(ulang.expired, undefined);

    const batal = ws.renameOperations.cancelReview({ handle: review.handle, owner: pemilik() });
    assert.ok(kode(batal).includes('PENERAPAN_SUDAH_SELESAI'), JSON.stringify(kode(batal)));
    assert.equal(batal.outcome.committed, true);
});

// ============================================================================
// 5c. Sasaran peninjauan wajib dokumen pemiliknya
//
// Dua sumber identitas pada satu permintaan adalah dua kesempatan untuk tidak
// cocok. Ini bukan soal renderer yang memalsukan identitas: konteks main yang
// SAH untuk chapter A tetap dapat dipasangkan dengan sasaran chapter B selama
// API-nya menerima keduanya apa adanya.
// ============================================================================

test('pemilik chapter lain tidak dapat membuka peninjauan, dan tidak mendapat handle', async (t) => {
    const ws = siapkan(t);
    const sebelum = jejak(ws);

    const silang = ws.renameOperations.beginReview({
        storyTitle: NOVEL, chapter: BAB_LAIN, selection: PILIHAN,
        newName: 'Baru', owner: pemilik()
    });
    assert.equal(silang.ok, false);
    assert.equal(silang.review, null);
    assert.ok(kode(silang).includes('SASARAN_BUKAN_DOKUMEN_PEMILIK'), JSON.stringify(kode(silang)));
    assert.equal(ws.renameOperations.activeReviewCount(), 0,
        'Permintaan yang ditolak tidak boleh meninggalkan izin yang siap diterapkan.');
    assert.deepEqual(jejak(ws), sebelum);
});

test('novel lain juga ditolak, walau nama chapternya sama persis', async (t) => {
    const ws = siapkan(t);
    const novelLain = 'Novel Tetangga';
    ws.siapkanChapter(novelLain, BAB, naskahDasar());
    BAHASA.forEach(k => ws.siapkanTerjemahan(novelLain, BAB, k, terjemahanDari(naskahDasar(), '[' + k.toUpperCase() + ']')));
    const sebelum = jejak(ws);

    const silang = ws.renameOperations.beginReview({
        storyTitle: novelLain, chapter: BAB, selection: PILIHAN,
        newName: 'Baru', owner: pemilik()
    });
    assert.equal(silang.ok, false);
    assert.ok(kode(silang).includes('SASARAN_BUKAN_DOKUMEN_PEMILIK'));
    assert.deepEqual(jejak(ws), sebelum);
    assert.deepEqual(inventaris(path.join(ws.akar, novelLain, BAB)),
        inventaris(path.join(ws.akar, novelLain, BAB)));
});

test('side story adalah dokumen tersendiri, dan pasangan yang sah tetap diterima', async (t) => {
    const ws = siapkan(t);
    const sideStory = 'SideStories/Cabang';
    const dasar = naskahDasar();
    ws.siapkanChapter(NOVEL, sideStory, dasar);
    BAHASA.forEach(k => ws.siapkanTerjemahan(NOVEL, sideStory, k, terjemahanDari(dasar, '[' + k.toUpperCase() + ']')));

    // Chapter biasa tidak boleh meninjau side story, dan sebaliknya.
    const silang = ws.renameOperations.beginReview({
        storyTitle: NOVEL, chapter: sideStory, selection: PILIHAN,
        newName: 'Baru', owner: pemilik()
    });
    assert.equal(silang.ok, false);
    assert.ok(kode(silang).includes('SASARAN_BUKAN_DOKUMEN_PEMILIK'));

    // Pasangan yang sah: pemiliknya memang side story itu.
    const sah = ws.renameOperations.beginReview({
        storyTitle: NOVEL, chapter: sideStory, selection: PILIHAN,
        newName: 'Baru', owner: pemilik({ chapter: sideStory })
    });
    assert.equal(sah.ok, true, JSON.stringify(sah.issues));
    const hasil = ws.renameOperations.approveAndApply({
        handle: sah.review.handle, planFingerprint: sah.review.planFingerprint,
        owner: pemilik({ chapter: sideStory })
    });
    assert.equal(hasil.state, 'committed', JSON.stringify(hasil.issues));
});

test('dua ejaan yang menunjuk folder fisik yang sama tetap dokumen yang sama', async (t) => {
    const ws = siapkan(t);
    const alias = path.join(ws.akar, NOVEL, 'Chapter Alias');
    try {
        fs.symlinkSync(path.join(ws.akar, NOVEL, BAB), alias, 'junction');
    } catch (error) {
        throw new Error('Prasyarat lingkungan tidak terpenuhi: junction tidak dapat dibuat (' +
            error.code + '). Semantik alias pada paket ini tidak dapat diuji tanpa dukungan itu.');
    }
    try {
        // Ejaannya berbeda, folder fisiknya sama. Koordinator dan executor sudah
        // memperlakukannya sebagai satu chapter; layanan ini tidak boleh berbeda
        // pendapat, kalau tidak ia menolak pemilik yang sebenarnya sah.
        const hasil = ws.renameOperations.beginReview({
            storyTitle: NOVEL, chapter: 'Chapter Alias', selection: PILIHAN,
            newName: 'Baru', owner: pemilik()
        });
        assert.equal(hasil.ok, true, JSON.stringify(hasil.issues));
    } finally {
        fs.rmSync(alias, { recursive: true, force: true });
    }
});

// ============================================================================
// 5d. Hasil yang diserahkan tidak pernah dibagi dengan catatan privat
// ============================================================================

test('menyunting hasil pertama tidak merusak hasil ulang maupun pembatalan', async (t) => {
    const ws = siapkan(t);
    const review = tinjau(ws).review;
    const pertama = terapkan(ws, review);
    assert.equal(pertama.state, 'committed');
    const asli = JSON.parse(JSON.stringify(pertama.result));

    // Yang rusak bukan disknya, melainkan laporan yang kelak menentukan apa yang
    // dilakukan UI. Receipt bersarang ikut disunting supaya salinan lapisan luar
    // saja tidak cukup untuk lulus.
    pertama.result.committed = false;
    pertama.result.chapter = 'PALSU';
    pertama.result.receipt = null;
    pertama.issues.push({ severity: 'error', code: 'DISUSUPI', message: 'bukan diagnosis asli' });

    const ulang = terapkan(ws, review);
    assert.deepEqual(ulang.result, asli);
    assert.ok(!kode(ulang).includes('DISUSUPI'), JSON.stringify(kode(ulang)));

    const batal = ws.renameOperations.cancelReview({ handle: review.handle, owner: pemilik() });
    assert.deepEqual(batal.outcome, asli);
});

test('menyunting receipt bersarang pada hasil ulang juga tidak menular', async (t) => {
    const ws = siapkan(t);
    const review = tinjau(ws).review;
    terapkan(ws, review);

    const ulangPertama = terapkan(ws, review);
    assert.ok(ulangPertama.result.receipt);
    ulangPertama.result.receipt.transactionId = 'PALSU';
    ulangPertama.result.receipt.documents = [];

    const ulangKedua = terapkan(ws, review);
    assert.notEqual(ulangKedua.result.receipt.transactionId, 'PALSU');
    assert.equal(ulangKedua.result.receipt.transactionId, review.handle ? ulangKedua.result.transactionId : null);
    assert.ok(ulangKedua.result.receipt.documents.length > 0);
});

test('hasil perlu-recovery mengulang diagnosisnya, bukan kehilangan sebabnya', async (t) => {
    const ws = siapkan(t, {
        sandbox: { fsImpl: fsYangGagal('openSync', ([sasaran]) => String(sasaran).includes('.receipt.json.')) }
    });
    const review = tinjau(ws).review;
    const pertama = terapkan(ws, review);
    assert.equal(pertama.state, 'perlu-recovery');
    assert.ok(kode(pertama).includes('COMMIT_TIDAK_TERCATAT'), JSON.stringify(kode(pertama)));

    // Pengulangan kegagalan yang kehilangan sebabnya lebih buruk daripada
    // kegagalannya sendiri: yang bertanya lagi menerima "gagal" tanpa satu
    // kalimat pun yang dapat ditindaklanjuti.
    const ulang = terapkan(ws, review);
    assert.equal(ulang.state, 'perlu-recovery');
    assert.equal(ulang.repeated, true);
    assert.ok(kode(ulang).includes('COMMIT_TIDAK_TERCATAT'), JSON.stringify(kode(ulang)));
    assert.deepEqual(ulang.result, pertama.result);
});

// ============================================================================
// 6. Penerapan ganda dan pembatalan sesudah commit
// ============================================================================

test('dua permintaan penerapan tidak menulis dua kali', async (t) => {
    const ws = siapkan(t);
    const review = tinjau(ws).review;

    const pertama = terapkan(ws, review);
    assert.equal(pertama.state, 'committed');
    assert.equal(pertama.repeated, false);
    const sesudahPertama = jejak(ws);

    const kedua = terapkan(ws, review);
    assert.equal(kedua.state, 'committed', 'Yang bertanya dua kali berhak jawaban yang sama.');
    assert.equal(kedua.repeated, true);
    assert.equal(kedua.result.transactionId, pertama.result.transactionId,
        'Transaksi kedua tidak pernah dibuat.');
    assert.deepEqual(jejak(ws), sesudahPertama,
        'Tidak satu byte pun berubah pada permintaan kedua.');
    assert.equal(fs.readdirSync(ws.akarArtefak).length, 1);
});

test('pembatalan sesudah commit tidak melaporkan commit itu dibatalkan', async (t) => {
    const ws = siapkan(t);
    const review = tinjau(ws).review;
    const diterapkan = terapkan(ws, review);
    assert.equal(diterapkan.state, 'committed');
    const sesudahCommit = jejak(ws);

    const batal = ws.renameOperations.cancelReview({ handle: review.handle, owner: pemilik() });
    assert.equal(batal.ok, false, 'Tidak ada yang dibatalkan: byte-nya sudah di disk.');
    assert.ok(kode(batal).includes('PENERAPAN_SUDAH_SELESAI'), JSON.stringify(kode(batal)));
    assert.equal(batal.outcome.committed, true);
    assert.equal(batal.released, true);
    assert.deepEqual(jejak(ws), sesudahCommit);

    // Dan peninjauan baru sesudahnya tetap berjalan.
    const berikutnya = tinjau(ws, { selection: { kind: 'label', index: 0, name: 'Baru' }, newName: 'Ketiga' });
    assert.equal(berikutnya.ok, true, JSON.stringify(berikutnya.issues));
    assert.equal(terapkan(ws, berikutnya.review).state, 'committed');
});

// ============================================================================
// 7. Kegagalan penulisan dan keadaan yang belum terminal
// ============================================================================

test('kegagalan di tengah penulisan dilaporkan sesuai bukti executor', async (t) => {
    // Penulisan target kedua dijatuhkan. Yang pertama sudah berubah, jadi
    // transaksinya wajib dipulihkan, bukan dilaporkan berhasil.
    let tulisan = 0;
    const ws = siapkan(t, {
        sandbox: {
            fsImpl: fsYangGagal('openSync', ([sasaran]) => {
                const nama = String(sasaran);
                if (!nama.endsWith('.tmp') || nama.includes('backup.')) return false;
                if (!/script(.[a-z]+)?.json/.test(nama)) return false;
                tulisan++;
                return tulisan === 2;
            })
        }
    });
    const review = tinjau(ws).review;
    const hasil = terapkan(ws, review);

    assert.equal(hasil.ok, false, JSON.stringify(hasil.issues));
    assert.ok(['dipulihkan', 'perlu-recovery'].includes(hasil.state), hasil.state);
    assert.equal(hasil.result.committed, false);
    assert.equal(hasil.result.receipt, null,
        'Tanpa receipt tidak ada commit, dan layanan tidak boleh mengarang satu.');
    assert.ok(kode(hasil).includes('PENERAPAN_GAGAL'), JSON.stringify(kode(hasil)));
});

test('receipt yang gagal tersimpan tetap perlu recovery, dan instance baru menemukannya', async (t) => {
    const ws = siapkan(t, {
        sandbox: { fsImpl: fsYangGagal('openSync', ([sasaran]) => String(sasaran).includes('.receipt.json.')) }
    });
    const review = tinjau(ws).review;
    const hasil = terapkan(ws, review);

    assert.equal(hasil.ok, false);
    assert.equal(hasil.state, 'perlu-recovery');
    assert.equal(hasil.result.committed, false);
    assert.ok(kode(hasil).includes('COMMIT_TIDAK_TERCATAT'), JSON.stringify(kode(hasil)));

    // Aplikasi dimulai ulang: layanan baru di atas akar yang sama. Handle lama
    // tidak berlaku lagi, tetapi jurnalnya tetap berarti.
    const lain = buatWorkspaceNovel({ akarPakai: { akar: ws.akar, akarArtefak: ws.akarArtefak } });
    const handleLama = lain.renameOperations.approveAndApply({
        handle: review.handle, planFingerprint: review.planFingerprint, owner: pemilik()
    });
    assert.equal(handleLama.ok, false);
    assert.ok(kode(handleLama).includes('SESI_TIDAK_DIKENAL'),
        'Sesi peninjauan boleh hilang saat restart; jurnal recovery tidak boleh ikut hilang.');

    const tertunda = lain.renameExecutor.findPendingTransactions();
    assert.equal(tertunda.ok, true, JSON.stringify(tertunda.issues));
    assert.ok(tertunda.transactions.some(item => item.transactionId === hasil.result.transactionId));
    assert.equal(lain.renameExecutor.recoverTransaction(hasil.result.transactionId).ok, true);
});

test('chapter yang menunggu pemulihan menahan penerapan berikutnya', async (t) => {
    const ws = siapkan(t, {
        sandbox: { fsImpl: fsYangGagal('openSync', ([sasaran]) => String(sasaran).includes('.receipt.json.')) }
    });
    const pertama = tinjau(ws).review;
    assert.equal(terapkan(ws, pertama).state, 'perlu-recovery');

    // Receipt-nya yang gagal, bukan penulisannya: seluruh dokumen sudah memakai
    // nama baru, jadi peninjauan berikutnya memilih deklarasi dengan nama itu.
    const kedua = tinjau(ws, {
        selection: { kind: 'label', index: 0, name: 'Baru' }, newName: 'BaruSekali'
    });
    assert.equal(kedua.ok, true, 'Peninjauan tetap boleh: ia tidak menulis apa pun. ' +
        JSON.stringify(kedua.issues));
    const hasil = terapkan(ws, kedua.review);
    assert.equal(hasil.ok, false);
    assert.ok(kode(hasil).includes('CHAPTER_MENUNGGU_RECOVERY'), JSON.stringify(kode(hasil)));
});
