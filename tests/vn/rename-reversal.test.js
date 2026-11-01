// VN-05 B tahap 2B putaran 3C: pembatalan dan pengulangan rename lintas dokumen.
//
// Satu kalimat yang diuji suite ini: MEMBATALKAN RENAME MENGEMBALIKAN BYTE YANG
// DULU BENAR-BENAR ADA DI DISK, ATAU TIDAK MENGEMBALIKAN APA PUN SAMA SEKALI.
// Karena itu hampir seluruh asersi di bawah berakhir pada SHA-256 berkas, bukan
// pada isi yang diparse: naskah yang sama persis dapat ditulis dengan indentasi
// yang berbeda, dan pembatalan yang "benar isinya" tetap menghapus perapian orang
// lain tanpa jejak. Yang memulihkan isi belum tentu memulihkan berkas.
//
// Yang kedua, dan sama pentingnya: pembatalan di sini TRANSAKSI BARU, bukan
// recovery atas transaksi lama. Bedanya terlihat justru saat pembatalan itu
// sendiri gagal. Memulihkan sebuah Undo yang gagal mengembalikan keadaan sebelum
// UNDO, yaitu hasil rename yang sudah sah committed, bukan keadaan sebelum rename.
// Bagian 6 di bawah membuktikan tepat itu.
//
// Layanannya dirakit `createChapterServices()` yang sama dengan perakitan produk,
// di atas filesystem sungguhan di bawah os.tmpdir().
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { buatWorkspaceNovel } = require('./helpers/novel-crud-sandbox');
const { naskahDasar, terjemahanDari, inventaris, fsYangGagal } = require('./helpers/rename-fixture');

const NOVEL = 'Novel Uji';
const BAB = 'Chapter 1';
const BAB_LAIN = 'Chapter 2';
const BAHASA = ['en', 'ja'];
const PILIHAN = { kind: 'label', index: 0, name: 'Lama' };
const BERKAS = ['script.json', 'script.en.json', 'script.ja.json'];

function pemilik(tambahan) {
    return Object.assign({ novel: NOVEL, chapter: BAB, generation: 1 }, tambahan);
}

function siapkan(t, opsi = {}) {
    const ws = buatWorkspaceNovel(opsi.sandbox || {});
    t.after(() => ws.bersihkan());
    const dasar = opsi.naskah || naskahDasar();
    if (opsi.indent === undefined) {
        ws.siapkanChapter(NOVEL, BAB, dasar);
        BAHASA.forEach(kode => ws.siapkanTerjemahan(NOVEL, BAB, kode,
            terjemahanDari(dasar, '[' + kode.toUpperCase() + ']')));
    } else {
        ws.siapkanChapterKosong(NOVEL, BAB);
        // Indentasi yang BUKAN keluaran serializer produk. Rename menulis ulang
        // ketiganya dengan format serializer, jadi pembatalan yang benar harus
        // mengembalikan format aslinya juga, bukan cuma isinya.
        fs.writeFileSync(jalur(ws, 'script.json'), JSON.stringify(dasar, null, opsi.indent), 'utf8');
        BAHASA.forEach(kode => fs.writeFileSync(jalur(ws, 'script.' + kode + '.json'),
            JSON.stringify(terjemahanDari(dasar, '[' + kode.toUpperCase() + ']'), null, opsi.indent),
            'utf8'));
    }
    fs.writeFileSync(jalur(ws, 'catatan-tetangga.txt'), 'jangan disentuh', 'utf8');
    ws.siapkanChapter(NOVEL, BAB_LAIN, dasar);
    return ws;
}

function jalur(ws, nama, bab = BAB) {
    return path.join(ws.akar, NOVEL, bab, nama);
}

const sha = (berkas) => crypto.createHash('sha256').update(fs.readFileSync(berkas)).digest('hex');

/** Sidik jari ketiga dokumen chapter sekaligus. Inilah satuan bukti suite ini. */
function potret(ws) {
    const hasil = {};
    BERKAS.forEach((nama) => { hasil[nama] = sha(jalur(ws, nama)); });
    return hasil;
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
    const permintaan = Object.assign({
        handle: review.handle,
        planFingerprint: review.planFingerprint
    }, opsi);
    // Disetel SESUDAH penggabungan: pemanggil yang tidak menyebut pemilik akan
    // membawa `owner: undefined` yang justru menimpa bawaannya.
    permintaan.owner = opsi.owner || pemilik();
    return ws.renameOperations.approveAndApply(permintaan);
}

/** Rename yang memang sehat, sampai committed. Prasyarat hampir semua kasus. */
function renameSampaiCommit(ws, opsi = {}) {
    const dibuka = tinjau(ws, opsi);
    assert.equal(dibuka.ok, true, 'Prasyarat: peninjauan rename berhasil. ' +
        JSON.stringify(dibuka.issues));
    const hasil = terapkan(ws, dibuka.review,
        Object.assign({ owner: opsi.owner }, opsi.terapkan || {}));
    assert.equal(hasil.state, 'committed', 'Prasyarat: rename-nya committed. ' +
        JSON.stringify(kode(hasil)));
    return { review: dibuka.review, hasil };
}

function bukaBalikan(ws, arah, opsi = {}) {
    const permintaan = {
        storyTitle: NOVEL, chapter: opsi.chapter || BAB, owner: opsi.owner || pemilik()
    };
    return arah === 'undo'
        ? ws.renameOperations.beginUndoReview(permintaan)
        : ws.renameOperations.beginRedoReview(permintaan);
}

function setujuiBalikan(ws, review, opsi = {}) {
    const persetujuan = Object.assign({
        direction: opsi.direction || review.operation,
        planFingerprint: review.planFingerprint,
        historyPosition: review.historyPosition
    }, opsi.approval || {});
    return ws.renameOperations.approveAndApply(Object.assign({
        handle: review.handle,
        planFingerprint: review.planFingerprint,
        owner: opsi.owner || pemilik(),
        approval: opsi.tanpaPersetujuan ? undefined : persetujuan
    }, opsi.tambahan || {}));
}

/** Satu langkah balikan yang memang sehat, dari membuka sampai committed. */
function balikkan(ws, arah, opsi = {}) {
    const dibuka = bukaBalikan(ws, arah, opsi);
    assert.equal(dibuka.ok, true, 'Prasyarat: peninjauan ' + arah + ' berhasil. ' +
        JSON.stringify(dibuka.issues));
    const hasil = setujuiBalikan(ws, dibuka.review, opsi);
    return { review: dibuka.review, hasil };
}

/**
 * Rename berantai `Lama` -> nama[0] -> nama[1] -> ... , seluruhnya committed.
 *
 * Mengembalikan potret byte SESUDAH tiap langkah, dengan potret awal di indeks 0,
 * sehingga `tahap[n]` adalah keadaan sesudah rename ke-n.
 */
function renameBerantai(ws, nama) {
    const tahap = [potret(ws)];
    let sekarang = 'Lama';
    nama.forEach((baru) => {
        renameSampaiCommit(ws, {
            selection: { kind: 'label', index: 0, name: sekarang }, newName: baru
        });
        tahap.push(potret(ws));
        sekarang = baru;
    });
    return tahap;
}

function riwayat(ws, opsi = {}) {
    return ws.renameOperations.inspectChapter({
        storyTitle: NOVEL, chapter: opsi.chapter || BAB, owner: opsi.owner || pemilik()
    });
}

/**
 * fs asli dengan satu operasi yang gagal, tetapi HANYA sesudah saklarnya dibuka.
 *
 * Yang diuji bagian 5 dan 6 adalah pembatalan yang gagal DI ATAS rename yang
 * berhasil. Kegagalan yang sudah aktif sejak awal akan menjatuhkan rename-nya
 * lebih dulu, dan yang tersisa untuk diuji cuma jalur yang sudah dibuktikan 3B.
 */
function fsGagalSetelahSaklar(operasi, cocok, kodeError = 'EIO') {
    const saklar = { aktif: false };
    return {
        saklar,
        fsImpl: fsYangGagal(operasi, (argumen, urutan) => saklar.aktif && cocok(argumen, urutan),
            kodeError)
    };
}

const temporerUntuk = (nama) => ([sasaran]) => {
    const teks = String(sasaran);
    // Penulis atomik menulis ke `.<nama berkas>.<pid>.<token>.tmp` lebih dulu.
    // Backup transaksi memakai pola nama yang sama, jadi ia harus disisihkan:
    // kegagalan pada backup ditolak jauh sebelum satu target pun disentuh, dan
    // itu kasus yang berbeda.
    return teks.includes(nama) && teks.endsWith('.tmp') && !teks.includes('backup.');
};

// ============================================================================
// 1. Pembatalan mengembalikan byte, bukan sekadar isi
// ============================================================================

test('undo mengembalikan ketiga dokumen persis seperti sebelum rename', async (t) => {
    const ws = siapkan(t);
    const sebelum = potret(ws);
    const tetanggaSebelum = sha(jalur(ws, 'catatan-tetangga.txt'));
    const babLainSebelum = inventaris(path.join(ws.akar, NOVEL, BAB_LAIN));

    renameSampaiCommit(ws);
    const sesudahRename = potret(ws);
    assert.notDeepEqual(sesudahRename, sebelum, 'Prasyarat: rename benar-benar mengubah ketiganya.');

    const { review, hasil } = balikkan(ws, 'undo');
    assert.equal(hasil.ok, true, JSON.stringify(kode(hasil)));
    assert.equal(hasil.state, 'committed');
    assert.equal(hasil.result.operation, 'undo');
    assert.ok(hasil.result.receipt, 'Pembatalan pun cuma selesai kalau receipt-nya tersimpan.');

    assert.deepEqual(potret(ws), sebelum,
        'Undo satu langkah harus mengembalikan SELURUH dokumen, sumber dan terjemahan.');

    // Angka yang dibaca peninjau adalah byte yang benar-benar mendarat.
    review.documents.forEach((doc) => {
        const nama = doc.role === 'source' ? 'script.json' : 'script.' + doc.lang + '.json';
        assert.equal(sha(jalur(ws, nama)), doc.candidateByteRevision, nama);
        assert.equal(doc.byteRevision, sesudahRename[nama],
            nama + ': yang ditinjau harus keadaan SESUDAH rename, bukan keadaan lain.');
    });

    assert.equal(sha(jalur(ws, 'catatan-tetangga.txt')), tetanggaSebelum,
        'Berkas tetangga tidak pernah bagian dari transaksi mana pun.');
    assert.deepEqual(inventaris(path.join(ws.akar, NOVEL, BAB_LAIN)), babLainSebelum);
});

test('redo mengembalikan hasil rename persis, dan keduanya dapat diulang berkali-kali', async (t) => {
    const ws = siapkan(t);
    const sebelum = potret(ws);
    renameSampaiCommit(ws);
    const sesudah = potret(ws);

    for (let putaran = 0; putaran < 2; putaran++) {
        assert.equal(balikkan(ws, 'undo').hasil.state, 'committed', 'undo putaran ' + putaran);
        assert.deepEqual(potret(ws), sebelum, 'undo putaran ' + putaran);
        assert.equal(balikkan(ws, 'redo').hasil.state, 'committed', 'redo putaran ' + putaran);
        assert.deepEqual(potret(ws), sesudah, 'redo putaran ' + putaran);
    }
});

test('indentasi asli ikut kembali, bukan cuma isinya', async (t) => {
    // Berkasnya ditulis dengan indentasi empat spasi, sedangkan serializer produk
    // menulis dua. Pembatalan yang menyusun ulang naskah dari nama akan lulus
    // perbandingan isi dan gagal di sini, dan itu memang bedanya.
    const ws = siapkan(t, { indent: 4 });
    const mentahSebelum = BERKAS.map(nama => fs.readFileSync(jalur(ws, nama), 'utf8'));
    assert.ok(mentahSebelum[0].includes('\n        "type"') === false
        || mentahSebelum[0].includes('    {'), 'Prasyarat: berkasnya memang berindentasi empat.');

    renameSampaiCommit(ws);
    assert.ok(fs.readFileSync(jalur(ws, 'script.json'), 'utf8').includes('  {'),
        'Prasyarat: rename menulis ulang dengan format serializer.');

    assert.equal(balikkan(ws, 'undo').hasil.state, 'committed');
    BERKAS.forEach((nama, index) => {
        assert.equal(fs.readFileSync(jalur(ws, nama), 'utf8'), mentahSebelum[index],
            nama + ': byte pembatalan harus sama persis, termasuk indentasinya.');
    });
});

// ============================================================================
// 2. Disiplin tumpukan
// ============================================================================

test('dua rename berurutan dibatalkan dan diulang menurut urutannya', async (t) => {
    const ws = siapkan(t);
    const tahap = [potret(ws)];

    renameSampaiCommit(ws);
    tahap.push(potret(ws));
    renameSampaiCommit(ws, {
        selection: { kind: 'label', index: 0, name: 'Baru' }, newName: 'BaruSekali'
    });
    tahap.push(potret(ws));

    assert.equal(riwayat(ws).history.position, 2);

    assert.equal(balikkan(ws, 'undo').hasil.state, 'committed');
    assert.deepEqual(potret(ws), tahap[1], 'Undo pertama mengembalikan rename KEDUA.');
    assert.equal(balikkan(ws, 'undo').hasil.state, 'committed');
    assert.deepEqual(potret(ws), tahap[0], 'Undo kedua mengembalikan rename PERTAMA.');

    const habis = bukaBalikan(ws, 'undo');
    assert.equal(habis.ok, false);
    assert.ok(kode(habis).includes('TIDAK_ADA_YANG_DAPAT_DIBATALKAN'), JSON.stringify(kode(habis)));

    assert.equal(balikkan(ws, 'redo').hasil.state, 'committed');
    assert.deepEqual(potret(ws), tahap[1], 'Redo pertama mengulang rename PERTAMA.');
    assert.equal(balikkan(ws, 'redo').hasil.state, 'committed');
    assert.deepEqual(potret(ws), tahap[2], 'Redo kedua mengulang rename KEDUA.');

    const cukup = bukaBalikan(ws, 'redo');
    assert.equal(cukup.ok, false);
    assert.ok(kode(cukup).includes('TIDAK_ADA_YANG_DAPAT_DIULANG'), JSON.stringify(kode(cukup)));
});

test('chapter tanpa rename pada sesi ini tidak menawarkan pembatalan apa pun', async (t) => {
    const ws = siapkan(t);
    const sebelum = potret(ws);

    const undo = bukaBalikan(ws, 'undo');
    assert.equal(undo.ok, false);
    assert.ok(kode(undo).includes('TIDAK_ADA_YANG_DAPAT_DIBATALKAN'), JSON.stringify(kode(undo)));
    const redo = bukaBalikan(ws, 'redo');
    assert.equal(redo.ok, false);
    assert.ok(kode(redo).includes('TIDAK_ADA_YANG_DAPAT_DIULANG'), JSON.stringify(kode(redo)));
    assert.deepEqual(potret(ws), sebelum);

    // Batas yang memang ada dan sengaja tidak disamarkan: riwayat hidup di memori.
    // Aplikasi yang dimulai ulang kehilangan tawaran Undo-nya, walau artefak
    // transaksinya tetap utuh di disk.
    renameSampaiCommit(ws);
    const lain = buatWorkspaceNovel({ akarPakai: { akar: ws.akar, akarArtefak: ws.akarArtefak } });
    const sesudahRestart = lain.renameOperations.beginUndoReview({
        storyTitle: NOVEL, chapter: BAB, owner: pemilik()
    });
    assert.equal(sesudahRestart.ok, false);
    assert.ok(kode(sesudahRestart).includes('TIDAK_ADA_YANG_DAPAT_DIBATALKAN'),
        JSON.stringify(kode(sesudahRestart)));
});

test('rename baru memotong cabang redo, rename yang ditolak tidak', async (t) => {
    const ws = siapkan(t);
    renameSampaiCommit(ws);
    assert.equal(balikkan(ws, 'undo').hasil.state, 'committed');
    assert.equal(riwayat(ws).history.canRedo, true, 'Prasyarat: ada cabang redo.');

    // Rename yang DITOLAK tidak menyentuh satu byte pun, jadi ia tidak memotong
    // apa pun. Dokumen yang berubah di tengah jalan adalah penyebab penolakan
    // yang paling lazim.
    const ditinjau = tinjau(ws).review;
    fs.writeFileSync(jalur(ws, 'script.ja.json'),
        fs.readFileSync(jalur(ws, 'script.ja.json'), 'utf8') + '\n', 'utf8');
    const gagal = terapkan(ws, ditinjau);
    assert.equal(gagal.state, 'ditolak', JSON.stringify(kode(gagal)));
    assert.equal(riwayat(ws).history.canRedo, true,
        'Rencana yang ditolak tidak pernah menulis, jadi ia tidak memotong cabang redo.');

    // Kembalikan berkasnya supaya rename berikutnya memang sehat.
    fs.writeFileSync(jalur(ws, 'script.ja.json'),
        fs.readFileSync(jalur(ws, 'script.ja.json'), 'utf8').replace(/\n$/, ''), 'utf8');

    renameSampaiCommit(ws, { newName: 'BaruLain' });
    const sesudah = riwayat(ws).history;
    assert.equal(sesudah.canRedo, false,
        'Rename baru yang committed memotong cabang redo: byte sesudahnya sudah bukan ' +
        'byte yang dulu dibatalkan.');
    assert.equal(sesudah.entries.length, 1);
    assert.equal(sesudah.position, 1);
    assert.equal(sesudah.entries[0].newName, 'BaruLain');

    const habis = bukaBalikan(ws, 'redo');
    assert.equal(habis.ok, false);
    assert.ok(kode(habis).includes('TIDAK_ADA_YANG_DAPAT_DIULANG'), JSON.stringify(kode(habis)));
});

// ============================================================================
// 3. Perubahan lain yang berisiko tertimpa membatalkan pembalikan
// ============================================================================

test('perubahan indentasi saja pada satu terjemahan sudah membatalkan undo', async (t) => {
    const ws = siapkan(t);
    renameSampaiCommit(ws);
    const sesudahRename = potret(ws);

    // Naskahnya sama persis, cuma formatnya yang lain. Revisi konten planner
    // memang mengabaikan format, dan justru karena itu ia tidak boleh dipakai
    // sebagai izin menimpa: perapian orang lain akan hilang tanpa jejak.
    const isi = JSON.parse(fs.readFileSync(jalur(ws, 'script.ja.json'), 'utf8'));
    fs.writeFileSync(jalur(ws, 'script.ja.json'), JSON.stringify(isi, null, 4), 'utf8');
    const setelahDirapikan = potret(ws);

    const undo = bukaBalikan(ws, 'undo');
    assert.equal(undo.ok, false);
    assert.ok(kode(undo).includes('DOKUMEN_BERUBAH'), JSON.stringify(kode(undo)));
    assert.deepEqual(potret(ws), setelahDirapikan, 'Tidak satu berkas pun boleh tersentuh.');
    assert.notDeepEqual(potret(ws), sesudahRename);
});

test('bahasa yang bertambah atau hilang membatalkan undo', async (t) => {
    const ws = siapkan(t);
    renameSampaiCommit(ws);
    const sesudahRename = potret(ws);

    const berkasBaru = jalur(ws, 'script.id.json');
    fs.copyFileSync(jalur(ws, 'script.en.json'), berkasBaru);
    const bertambah = bukaBalikan(ws, 'undo');
    assert.equal(bertambah.ok, false);
    assert.ok(kode(bertambah).includes('DAFTAR_BAHASA_BERUBAH'), JSON.stringify(kode(bertambah)));
    assert.deepEqual(potret(ws), sesudahRename);
    assert.ok(fs.existsSync(berkasBaru), 'Bahasa baru tidak boleh ikut dihapus pembalikan.');

    fs.rmSync(berkasBaru);
    const dihapus = jalur(ws, 'script.ja.json');
    const isiJa = fs.readFileSync(dihapus);
    fs.rmSync(dihapus);
    const hilang = bukaBalikan(ws, 'undo');
    assert.equal(hilang.ok, false);
    assert.ok(kode(hilang).includes('DAFTAR_BAHASA_BERUBAH'), JSON.stringify(kode(hilang)));
    assert.equal(fs.existsSync(dihapus), false,
        'Bahasa yang sengaja dihapus tidak boleh lahir kembali dari backup.');

    fs.writeFileSync(dihapus, isiJa);
    assert.equal(bukaBalikan(ws, 'undo').ok, true,
        'Sesudah daftarnya utuh lagi, pembatalannya boleh dibuka.');
});

test('perubahan yang datang sesudah peninjauan undo dibuka ditolak saat menerapkan', async (t) => {
    const ws = siapkan(t);
    renameSampaiCommit(ws);
    const dibuka = bukaBalikan(ws, 'undo');
    assert.equal(dibuka.ok, true, JSON.stringify(dibuka.issues));

    // Peninjauan tidak menahan kunci apa pun, dan memang tidak boleh: yang
    // menjaga penerapannya pemeriksaan revisi byte tepat sebelum menulis.
    const sisipan = JSON.parse(fs.readFileSync(jalur(ws, 'script.json'), 'utf8'));
    sisipan.push({ type: 'dialogue', text: 'ditambahkan orang lain' });
    fs.writeFileSync(jalur(ws, 'script.json'), JSON.stringify(sisipan, null, 2), 'utf8');
    const sebelumTerapkan = potret(ws);

    const hasil = setujuiBalikan(ws, dibuka.review);
    assert.equal(hasil.ok, false);
    assert.equal(hasil.state, 'ditolak');
    assert.ok(kode(hasil).includes('DOKUMEN_BERUBAH'), JSON.stringify(kode(hasil)));
    assert.deepEqual(potret(ws), sebelumTerapkan,
        'Penolakan berarti nol byte berubah, termasuk pada dokumen yang masih cocok.');
    assert.equal(riwayat(ws).history.position, 1, 'Penolakan tidak memindahkan riwayat.');
});

test('alias chapter yang dialihkan sesudah peninjauan undo membatalkan penerapan', async (t) => {
    const ws = siapkan(t);
    const asli = path.join(ws.akar, NOVEL, BAB);
    const tujuanLain = path.join(ws.akar, NOVEL, 'Chapter Kembar');
    fs.mkdirSync(tujuanLain, { recursive: true });

    const alias = path.join(ws.akar, NOVEL, 'Chapter Alias');
    try {
        fs.symlinkSync(asli, alias, 'junction');
    } catch (error) {
        throw new Error('Prasyarat lingkungan tidak terpenuhi: junction tidak dapat dibuat (' +
            error.code + '). Kasus alias pada paket ini tidak dapat diuji tanpa dukungan itu.');
    }
    try {
        const pemilikAlias = pemilik({ chapter: 'Chapter Alias' });
        renameSampaiCommit(ws, { chapter: 'Chapter Alias', owner: pemilikAlias });

        // Salinan yang isinya identik dengan hasil rename tadi. Seluruh
        // pemeriksaan revisi byte karena itu akan terlihat aman; yang
        // menangkapnya identitas FISIK chapter.
        BERKAS.forEach(nama => fs.copyFileSync(path.join(asli, nama), path.join(tujuanLain, nama)));

        const dibuka = ws.renameOperations.beginUndoReview({
            storyTitle: NOVEL, chapter: 'Chapter Alias', owner: pemilikAlias
        });
        assert.equal(dibuka.ok, true, JSON.stringify(dibuka.issues));

        fs.rmSync(alias, { recursive: true, force: true });
        fs.symlinkSync(tujuanLain, alias, 'junction');
        const kembarSebelum = inventaris(tujuanLain);
        const asliSebelum = potret(ws);

        const hasil = setujuiBalikan(ws, dibuka.review, { owner: pemilikAlias });
        assert.equal(hasil.ok, false);
        // Yang bicara lebih dulu di sini bukan pemeriksaan dokumen, melainkan
        // pemeriksaan artefak: jurnal rename tadi mencatat ejaan alias beserta
        // folder fisik yang dulu ditunjuknya, jadi begitu ejaan itu dialihkan,
        // KEADAAN transaksi chapter ini tidak lagi dapat dipastikan sama sekali.
        // Keadaan yang tidak diketahui bukan izin menulis, dan penolakannya
        // memang harus menyebut itu, bukan sekadar 'dokumen berubah'.
        assert.ok(kode(hasil).includes('ARTEFAK_TIDAK_DAPAT_DIPERIKSA'), JSON.stringify(kode(hasil)));
        assert.ok(kode(hasil).includes('JURNAL_CHAPTER_BERPINDAH'), JSON.stringify(kode(hasil)));
        assert.deepEqual(inventaris(tujuanLain), kembarSebelum,
            'Chapter yang kebetulan ditunjuk ejaan itu sekarang tidak boleh tersentuh.');
        assert.deepEqual(potret(ws), asliSebelum,
            'Chapter aslinya juga tidak: penolakan berarti nol byte berubah di mana pun.');
    } finally {
        fs.rmSync(alias, { recursive: true, force: true });
    }
});

// ============================================================================
// 4. Pemilik, arah, sidik jari, umur, panggilan ganda, dan salinan hasil
// ============================================================================

test('pemilik chapter lain tidak dapat membuka pembatalan chapter ini', async (t) => {
    const ws = siapkan(t);
    renameSampaiCommit(ws);
    const sesudah = potret(ws);

    const asing = ws.renameOperations.beginUndoReview({
        storyTitle: NOVEL, chapter: BAB, owner: pemilik({ chapter: BAB_LAIN })
    });
    assert.equal(asing.ok, false);
    assert.ok(kode(asing).includes('SASARAN_BUKAN_DOKUMEN_PEMILIK'), JSON.stringify(kode(asing)));
    assert.equal(asing.review, null, 'Penolakan tidak boleh menyisakan handle yang siap dipakai.');
    assert.deepEqual(potret(ws), sesudah);

    // Pemilik yang sah tetap diterima, jadi yang ditolak memang ketidakcocokannya.
    assert.equal(bukaBalikan(ws, 'undo').ok, true);
});

test('persetujuan pembalikan mengikat arah, sidik jari, dan posisi riwayat', async (t) => {
    const ws = siapkan(t);
    renameSampaiCommit(ws);
    const sesudah = potret(ws);
    const dibuka = bukaBalikan(ws, 'undo');
    const review = dibuka.review;

    const tanpa = setujuiBalikan(ws, review, { tanpaPersetujuan: true });
    assert.ok(kode(tanpa).includes('PERSETUJUAN_BELUM_ADA'), JSON.stringify(kode(tanpa)));

    const arahLain = setujuiBalikan(ws, review, { direction: 'redo' });
    assert.ok(kode(arahLain).includes('PERSETUJUAN_BUKAN_UNTUK_ARAH_INI'), JSON.stringify(kode(arahLain)));

    const sidikLain = setujuiBalikan(ws, review, {
        approval: { planFingerprint: 'sha256-bukan-ini' }
    });
    assert.ok(kode(sidikLain).includes('PERSETUJUAN_UNTUK_RENCANA_LAIN'), JSON.stringify(kode(sidikLain)));

    const posisiLain = setujuiBalikan(ws, review, { approval: { historyPosition: 99 } });
    assert.ok(kode(posisiLain).includes('PERSETUJUAN_POSISI_RIWAYAT_LAIN'), JSON.stringify(kode(posisiLain)));

    assert.deepEqual(potret(ws), sesudah, 'Empat penolakan, nol byte berubah.');
    assert.equal(riwayat(ws).history.position, 1);

    // Sesi yang sama tetap dapat dipakai sesudah penolakan yang tidak menulis.
    assert.equal(setujuiBalikan(ws, review).state, 'committed');
});

test('persetujuan rename tidak berlaku untuk pembalikan, dan sebaliknya', async (t) => {
    const ws = siapkan(t);
    renameSampaiCommit(ws);

    // Persetujuan pembalikan disodorkan ke sesi rename.
    const rename = tinjau(ws, { selection: { kind: 'label', index: 0, name: 'Baru' },
        newName: 'BaruSekali' });
    const salahArah = terapkan(ws, rename.review, {
        approval: { direction: 'undo', planFingerprint: rename.review.planFingerprint,
            historyPosition: 1 }
    });
    assert.equal(salahArah.ok, false);
    assert.ok(kode(salahArah).includes('PERSETUJUAN_BUKAN_UNTUK_ARAH_INI'), JSON.stringify(kode(salahArah)));

    // Dan keputusan gaya rename disodorkan ke sesi pembalikan: bentuknya memang
    // tidak menyebut arah, jadi ia gugur sebagai persetujuan pembalikan.
    const undo = bukaBalikan(ws, 'undo').review;
    const keputusanRename = ws.renameOperations.approveAndApply({
        handle: undo.handle, planFingerprint: undo.planFingerprint, owner: pemilik(),
        decision: { planFingerprint: undo.planFingerprint, acknowledgedUnverifiable: true }
    });
    assert.equal(keputusanRename.ok, false);
    assert.ok(kode(keputusanRename).includes('PERSETUJUAN_BELUM_ADA'),
        JSON.stringify(kode(keputusanRename)));
});

test('riwayat yang bergeser sesudah peninjauan membatalkan persetujuan lama', async (t) => {
    const ws = siapkan(t);
    renameSampaiCommit(ws);
    const dibuka = bukaBalikan(ws, 'undo');
    assert.equal(dibuka.ok, true, JSON.stringify(dibuka.issues));

    // Rename lain committed selagi peninjauan pembatalan menunggu. Yang teratas
    // sekarang bukan lagi transaksi yang ditinjau tadi.
    renameSampaiCommit(ws, { selection: { kind: 'label', index: 0, name: 'Baru' },
        newName: 'BaruSekali' });
    const sesudah = potret(ws);

    const hasil = setujuiBalikan(ws, dibuka.review);
    assert.equal(hasil.ok, false);
    assert.ok(kode(hasil).includes('RIWAYAT_SUDAH_BERGESER'), JSON.stringify(kode(hasil)));
    assert.deepEqual(potret(ws), sesudah);
    assert.equal(riwayat(ws).history.position, 2);
});

test('izin pembalikan yang lewat umurnya ditolak tanpa menulis', async (t) => {
    let jam = 1000;
    const ws = siapkan(t, { sandbox: { layanan: { clock: () => jam, maxReviewAgeMs: 60 } } });
    renameSampaiCommit(ws);
    const sesudah = potret(ws);

    const dibuka = bukaBalikan(ws, 'undo');
    assert.equal(dibuka.ok, true, JSON.stringify(dibuka.issues));
    jam += 60;

    const hasil = setujuiBalikan(ws, dibuka.review);
    assert.equal(hasil.ok, false);
    assert.equal(hasil.expired, true);
    assert.ok(kode(hasil).includes('SESI_KEDALUWARSA'), JSON.stringify(kode(hasil)));
    assert.deepEqual(potret(ws), sesudah);
    assert.equal(riwayat(ws).history.position, 1, 'Izin yang habis tidak memindahkan riwayat.');
});

test('persetujuan yang datang dua kali tidak menulis dua kali', async (t) => {
    const ws = siapkan(t);
    const sebelum = potret(ws);
    renameSampaiCommit(ws);

    const dibuka = bukaBalikan(ws, 'undo');
    const pertama = setujuiBalikan(ws, dibuka.review);
    assert.equal(pertama.state, 'committed');
    assert.equal(pertama.repeated, false);
    const artefakSesudahPertama = inventaris(ws.akarArtefak);

    const kedua = setujuiBalikan(ws, dibuka.review);
    assert.equal(kedua.state, 'committed');
    assert.equal(kedua.repeated, true, 'Jawaban kedua harus jawaban yang sama, bukan transaksi kedua.');
    assert.equal(kedua.result.transactionId, pertama.result.transactionId);
    assert.deepEqual(potret(ws), sebelum);
    assert.deepEqual(inventaris(ws.akarArtefak), artefakSesudahPertama,
        'Tidak ada folder transaksi kedua yang lahir dari klik kedua.');
    assert.equal(riwayat(ws).history.position, 0, 'Riwayat cuma bergerak sekali.');
});

test('hasil pembalikan yang disunting pemanggil tidak merusak jawaban berikutnya', async (t) => {
    const ws = siapkan(t);
    renameSampaiCommit(ws);
    const dibuka = bukaBalikan(ws, 'undo');
    const pertama = setujuiBalikan(ws, dibuka.review);
    assert.equal(pertama.state, 'committed');

    pertama.result.state = 'disunting';
    pertama.result.receipt.documents = [];
    pertama.result.operation = 'redo';
    pertama.issues.push({ severity: 'error', code: 'DISISIPKAN' });

    const kedua = setujuiBalikan(ws, dibuka.review);
    assert.equal(kedua.result.state, 'committed');
    assert.equal(kedua.result.operation, 'undo');
    assert.ok(kedua.result.receipt.documents.length > 0,
        'Receipt bersarang pun harus salinan lepas, bukan objek yang sama.');
    assert.equal(kode(kedua).includes('DISISIPKAN'), false);

    // Riwayat yang dibaca pemanggil juga salinan: menyuntingnya tidak mengubah
    // keputusan berikutnya.
    const dibaca = riwayat(ws);
    dibaca.history.position = 99;
    dibaca.history.entries[0].currentTransactionId = 'rn_palsu';
    assert.equal(riwayat(ws).history.position, 0);
    assert.equal(bukaBalikan(ws, 'redo').ok, true);
});

// ============================================================================
// 5. Pembalikan yang gagal di tengah tidak pernah terbaca sebagai berhasil
// ============================================================================

test('undo yang gagal menulis dokumen kedua tidak memindahkan riwayat', async (t) => {
    const { saklar, fsImpl } = fsGagalSetelahSaklar('openSync', temporerUntuk('script.en.json'));
    const ws = siapkan(t, { sandbox: { fsImpl } });
    const sebelum = potret(ws);
    renameSampaiCommit(ws);
    const sesudahRename = potret(ws);

    saklar.aktif = true;
    const dibuka = bukaBalikan(ws, 'undo');
    assert.equal(dibuka.ok, true, JSON.stringify(dibuka.issues));
    const hasil = setujuiBalikan(ws, dibuka.review);

    assert.equal(hasil.ok, false, JSON.stringify(kode(hasil)));
    assert.equal(hasil.state, 'dipulihkan',
        'Dokumen sumber sudah sempat ditulis, dan pemulihan langsung mengembalikannya.');
    assert.equal(hasil.result.committed, false);
    assert.equal(hasil.result.receipt, null, 'Tanpa receipt tidak ada commit yang boleh diklaim.');
    assert.ok(kode(hasil).includes('PENERAPAN_GAGAL'), JSON.stringify(kode(hasil)));

    const sesudahGagal = riwayat(ws).history;
    assert.equal(sesudahGagal.position, 1, 'Pembatalan yang gagal tidak membatalkan apa pun.');
    assert.equal(sesudahGagal.canRedo, false,
        'Undo yang gagal tidak boleh dilaporkan berhasil lewat tawaran Redo.');
    assert.notDeepEqual(potret(ws), sebelum,
        'Chapter tidak boleh setengah kembali ke keadaan sebelum rename.');
    assert.deepEqual(potret(ws), sesudahRename,
        'Pemulihan mengembalikan keadaan SEBELUM pembatalan, yaitu hasil rename yang sah.');
    assert.equal(riwayat(ws).pending.length, 0,
        'Pemulihan yang tuntas melepaskan chapternya lagi.');

    // Dan pembatalan berikutnya memang boleh dicoba lagi sesudah disknya sehat.
    saklar.aktif = false;
    assert.equal(balikkan(ws, 'undo').hasil.state, 'committed');
    assert.deepEqual(potret(ws), sebelum);
});

test('receipt pembalikan yang gagal tersimpan menahan chapter sampai dipulihkan', async (t) => {
    const { saklar, fsImpl } = fsGagalSetelahSaklar('openSync',
        ([sasaran]) => String(sasaran).includes('.receipt.json.'));
    const ws = siapkan(t, { sandbox: { fsImpl } });
    renameSampaiCommit(ws);
    const sesudahRename = potret(ws);

    saklar.aktif = true;
    const hasil = balikkan(ws, 'undo').hasil;
    assert.equal(hasil.ok, false);
    assert.equal(hasil.state, 'perlu-recovery');
    assert.ok(kode(hasil).includes('COMMIT_TIDAK_TERCATAT'), JSON.stringify(kode(hasil)));
    assert.equal(riwayat(ws).history.position, 1,
        'Byte-nya memang sudah kembali, tetapi tanpa receipt transaksinya belum selesai.');

    // Chapter tertahan: pekerjaan baru apa pun ditolak sampai pemulihannya beres.
    const periksa = riwayat(ws);
    assert.equal(periksa.pending.length, 1, JSON.stringify(periksa.pending));
    assert.equal(periksa.pending[0].kind, 'restore');
    assert.equal(periksa.pending[0].transactionId, hasil.result.transactionId);
    assert.equal(periksa.pending[0].ownedByThisChapter, true);

    const rename = tinjau(ws, { selection: { kind: 'label', index: 0, name: 'Lama' },
        newName: 'BaruLagi' });
    assert.equal(rename.ok, true, 'Peninjauan tidak menulis, jadi ia tetap boleh.');
    const ditahan = terapkan(ws, rename.review);
    assert.equal(ditahan.ok, false);
    assert.ok(kode(ditahan).includes('CHAPTER_MENUNGGU_RECOVERY'), JSON.stringify(kode(ditahan)));

    // Pemulihan terarah lewat layanan, dengan konteks pemilik dari main.
    saklar.aktif = false;
    const dipulihkan = ws.renameOperations.recoverPendingTransaction({
        storyTitle: NOVEL, chapter: BAB, owner: pemilik(),
        transactionId: hasil.result.transactionId
    });
    assert.equal(dipulihkan.ok, true, JSON.stringify(kode(dipulihkan)));
    assert.equal(dipulihkan.state, 'sudah-dipulihkan');
    assert.deepEqual(potret(ws), sesudahRename,
        'Memulihkan sebuah Undo mengembalikan keadaan sebelum UNDO, yaitu hasil rename.');
    assert.equal(riwayat(ws).pending.length, 0);

    // Dan chapternya bebas lagi: hasil "perlu-recovery" yang tersimpan tidak
    // menahan apa pun sesudah buktinya di disk berubah.
    const lagi = balikkan(ws, 'undo').hasil;
    assert.equal(lagi.state, 'committed', JSON.stringify(kode(lagi)));
    assert.equal(riwayat(ws).history.position, 0);
});

// ============================================================================
// 6. Mati di tengah pembalikan, lalu instance baru yang memulihkannya
// ============================================================================

// Kegagalan tepat sebelum bukti selesainya tersimpan adalah bentuk paling murni
// dari "mati di tengah": seluruh dokumen sudah ditulis, tetapi tidak ada satu pun
// catatan yang boleh menyebut transaksi itu selesai. Dari luar ia tidak dapat
// dibedakan dari proses yang benar-benar terbunuh di detik itu, dan memang tidak
// boleh dibedakan.
function terputusSebelumBukti(t, arah) {
    const { saklar, fsImpl } = fsGagalSetelahSaklar('openSync',
        ([sasaran]) => String(sasaran).includes('.receipt.json.'));
    const ws = siapkan(t, { sandbox: { fsImpl } });
    const sebelumRename = potret(ws);
    renameSampaiCommit(ws);
    const sesudahRename = potret(ws);

    if (arah === 'redo') {
        assert.equal(balikkan(ws, 'undo').hasil.state, 'committed');
        assert.deepEqual(potret(ws), sebelumRename);
    }

    saklar.aktif = true;
    const hasil = balikkan(ws, arah).hasil;
    assert.equal(hasil.ok, false, JSON.stringify(kode(hasil)));
    assert.equal(hasil.state, 'perlu-recovery');
    assert.ok(kode(hasil).includes('COMMIT_TIDAK_TERCATAT'), JSON.stringify(kode(hasil)));

    return { ws, sebelumRename, sesudahRename, id: hasil.result.transactionId };
}

test('instance baru memulihkan undo yang terputus ke keadaan sesudah rename', async (t) => {
    const { ws, sebelumRename, sesudahRename, id } = terputusSebelumBukti(t, 'undo');
    assert.deepEqual(potret(ws), sebelumRename,
        'Prasyarat: seluruh dokumen sempat ditulis, yang hilang cuma buktinya.');

    // Aplikasi mati: layanan baru di atas akar yang sama, tanpa satu pun catatan
    // memori dari proses sebelumnya, dan tanpa kegagalan yang disuntik. Yang
    // tersisa cuma artefak di disk.
    const lain = buatWorkspaceNovel({ akarPakai: { akar: ws.akar, akarArtefak: ws.akarArtefak } });
    const tertunda = lain.renameOperations.inspectChapter({
        storyTitle: NOVEL, chapter: BAB, owner: pemilik()
    });
    assert.equal(tertunda.history.position, 0, 'Riwayat memang tidak melewati restart.');
    assert.equal(tertunda.history.entries.length, 0);
    assert.equal(tertunda.pending.length, 1, JSON.stringify(tertunda.pending));
    assert.equal(tertunda.pending[0].transactionId, id);
    assert.equal(tertunda.pending[0].kind, 'restore');
    assert.ok(tertunda.pending[0].restoreOf, 'Transaksi pembalikan mencatat apa yang dibalikkannya.');
    assert.equal(tertunda.pending[0].ownedByThisChapter, true);

    const dipulihkan = lain.renameOperations.recoverPendingTransaction({
        storyTitle: NOVEL, chapter: BAB, owner: pemilik(), transactionId: id
    });
    assert.equal(dipulihkan.ok, true, JSON.stringify(kode(dipulihkan)));
    assert.equal(dipulihkan.state, 'sudah-dipulihkan');
    assert.equal(dipulihkan.restored.length, 3,
        'Ketiga dokumen memang perlu ditulis balik, bukan cuma sebagiannya.');

    // Inilah inti bagian ini: memulihkan transaksi UNDO mengembalikan keadaan
    // sebelum UNDO itu, yaitu hasil rename yang sudah sah committed. Rename-nya
    // tidak ikut dibatalkan, dan memang tidak boleh: receipt-nya bukti ia selesai.
    assert.deepEqual(potret(ws), sesudahRename);
    assert.notDeepEqual(potret(ws), sebelumRename);
    assert.equal(lain.renameOperations.inspectChapter({
        storyTitle: NOVEL, chapter: BAB, owner: pemilik()
    }).pending.length, 0);
});

test('instance baru memulihkan redo yang terputus ke keadaan sesudah pembatalan', async (t) => {
    const { ws, sebelumRename, id } = terputusSebelumBukti(t, 'redo');

    const lain = buatWorkspaceNovel({ akarPakai: { akar: ws.akar, akarArtefak: ws.akarArtefak } });
    const dipulihkan = lain.renameOperations.recoverPendingTransaction({
        storyTitle: NOVEL, chapter: BAB, owner: pemilik(), transactionId: id
    });
    assert.equal(dipulihkan.ok, true, JSON.stringify(kode(dipulihkan)));
    assert.equal(dipulihkan.restored.length, 3);

    // Arahnya berlawanan, aturannya sama: yang dikembalikan keadaan sebelum
    // transaksi yang gagal itu, yaitu hasil pembatalan yang tadi sudah committed.
    assert.deepEqual(potret(ws), sebelumRename);
});

test('undo yang terputus tidak pernah terbaca sebagai pembatalan yang berhasil', async (t) => {
    const { saklar, fsImpl } = fsGagalSetelahSaklar('openSync',
        ([sasaran]) => String(sasaran).includes('.receipt.json.'));
    const ws = siapkan(t, { sandbox: { fsImpl } });
    renameSampaiCommit(ws);

    saklar.aktif = true;
    const hasil = balikkan(ws, 'undo').hasil;
    assert.equal(hasil.state, 'perlu-recovery');

    // Instance baru: tidak ada riwayat yang mengklaim pembatalan itu selesai, dan
    // transaksinya tetap terbaca tertunda walau seluruh byte-nya sudah kembali.
    const lain = buatWorkspaceNovel({ akarPakai: { akar: ws.akar, akarArtefak: ws.akarArtefak } });
    const periksa = lain.renameOperations.inspectChapter({
        storyTitle: NOVEL, chapter: BAB, owner: pemilik()
    });
    assert.equal(periksa.history.canRedo, false);
    assert.equal(periksa.pending.length, 1, JSON.stringify(periksa.pending));
    assert.equal(periksa.pending[0].state, 'seluruhnya-menerapkan',
        'Seluruh dokumennya memang sudah ditulis; yang belum ada adalah bukti selesainya.');
});

// ============================================================================
// 7. Pemulihan berulang, artefak rusak, dan jenis jurnal yang tidak dikenal
// ============================================================================

test('pemulihan yang sama dua kali tidak menulis dua kali', async (t) => {
    const { saklar, fsImpl } = fsGagalSetelahSaklar('openSync',
        ([sasaran]) => String(sasaran).includes('.receipt.json.'));
    const ws = siapkan(t, { sandbox: { fsImpl } });
    renameSampaiCommit(ws);
    saklar.aktif = true;
    const id = balikkan(ws, 'undo').hasil.result.transactionId;
    saklar.aktif = false;

    const minta = () => ws.renameOperations.recoverPendingTransaction({
        storyTitle: NOVEL, chapter: BAB, owner: pemilik(), transactionId: id
    });
    const pertama = minta();
    assert.equal(pertama.ok, true, JSON.stringify(kode(pertama)));
    const sesudah = potret(ws);
    const artefak = inventaris(ws.akarArtefak);

    const kedua = minta();
    assert.equal(kedua.ok, false);
    assert.ok(kode(kedua).includes('TRANSAKSI_BUKAN_TERTUNDA'), JSON.stringify(kode(kedua)));
    assert.deepEqual(potret(ws), sesudah, 'Pemulihan kedua tidak menyentuh satu berkas pun.');
    assert.deepEqual(inventaris(ws.akarArtefak), artefak, 'Artefaknya tetap ada sebagai riwayat.');
});

test('backup pembalikan yang rusak menolak pemulihan dan mempertahankan artefaknya', async (t) => {
    const { ws, sesudahRename, id } = terputusSebelumBukti(t, 'undo');

    const folder = path.join(ws.akarArtefak, id);
    const backup = path.join(folder, 'backup.script.json');
    assert.ok(fs.existsSync(backup), 'Prasyarat: backup pembalikan memang ada.');
    fs.writeFileSync(backup, 'bukan isi yang dicatat jurnal', 'utf8');
    const sebelum = potret(ws);

    const dipulihkan = ws.renameOperations.recoverPendingTransaction({
        storyTitle: NOVEL, chapter: BAB, owner: pemilik(), transactionId: id
    });
    assert.equal(dipulihkan.ok, false);
    assert.ok(kode(dipulihkan).includes('BACKUP_TIDAK_DAPAT_DIPAKAI'), JSON.stringify(kode(dipulihkan)));
    assert.deepEqual(potret(ws), sebelum,
        'Pemulihan yang tidak terbukti aman untuk SELURUH dokumen tidak menimpa satu pun.');
    assert.notDeepEqual(potret(ws), sesudahRename);
    assert.ok(fs.existsSync(backup), 'Artefaknya dipertahankan supaya keputusannya bisa eksplisit.');
    assert.ok(fs.existsSync(path.join(folder, 'journal.json')));
    assert.equal(riwayat(ws).pending.length, 1, 'Chapter tetap tertahan, bukan diam-diam dibuka.');

    // Dan chapternya memang tertahan untuk pekerjaan baru, bukan cuma dilaporkan.
    const rename = tinjau(ws, { selection: { kind: 'label', index: 0, name: 'Lama' }, newName: 'Lain' });
    const ditahan = terapkan(ws, rename.review);
    assert.equal(ditahan.ok, false);
    assert.ok(kode(ditahan).includes('CHAPTER_MENUNGGU_RECOVERY'), JSON.stringify(kode(ditahan)));
});

test('jurnal dengan jenis yang tidak dikenal ditolak tanpa dihapus', async (t) => {
    const { saklar, fsImpl } = fsGagalSetelahSaklar('openSync',
        ([sasaran]) => String(sasaran).includes('.receipt.json.'));
    const ws = siapkan(t, { sandbox: { fsImpl } });
    renameSampaiCommit(ws);
    saklar.aktif = true;
    const id = balikkan(ws, 'undo').hasil.result.transactionId;
    saklar.aktif = false;

    const berkasJurnal = path.join(ws.akarArtefak, id, 'journal.json');
    const jurnal = JSON.parse(fs.readFileSync(berkasJurnal, 'utf8'));
    assert.equal(jurnal.kind, 'restore', 'Prasyarat: jurnal pembalikan menyebut jenisnya.');
    assert.equal(jurnal.restoreOf.length > 0, true);
    fs.writeFileSync(berkasJurnal,
        JSON.stringify(Object.assign({}, jurnal, { kind: 'dari-versi-depan' }), null, 2), 'utf8');
    const sebelum = potret(ws);

    const periksa = ws.renameExecutor.inspectTransaction(id);
    assert.equal(periksa.ok, false);
    assert.ok(kode(periksa).includes('JURNAL_JENIS_ASING'), JSON.stringify(kode(periksa)));

    const dipulihkan = ws.renameOperations.recoverPendingTransaction({
        storyTitle: NOVEL, chapter: BAB, owner: pemilik(), transactionId: id
    });
    assert.equal(dipulihkan.ok, false);
    assert.deepEqual(potret(ws), sebelum);
    assert.equal(fs.existsSync(berkasJurnal), true,
        'Jenis yang tidak dikenal punya aturan pemulihannya sendiri, jadi artefaknya dibiarkan.');
});

test('jurnal rename lama yang belum punya jenis tetap terbaca', async (t) => {
    const ws = siapkan(t, {
        sandbox: { fsImpl: fsYangGagal('openSync',
            ([sasaran]) => String(sasaran).includes('.receipt.json.')) }
    });
    const rename = tinjau(ws).review;
    const hasil = terapkan(ws, rename);
    assert.equal(hasil.state, 'perlu-recovery');

    // Jurnal seperti yang ditulis versi sebelum pembalikan ada: tanpa `kind`
    // sama sekali. Ia tidak boleh terbaca sebagai versi asing, kalau tidak
    // transaksi yang tertunda saat aplikasi diperbarui tertahan selamanya.
    const berkasJurnal = path.join(ws.akarArtefak, hasil.result.transactionId, 'journal.json');
    const jurnal = JSON.parse(fs.readFileSync(berkasJurnal, 'utf8'));
    assert.equal(jurnal.kind, 'rename');
    delete jurnal.kind;
    fs.writeFileSync(berkasJurnal, JSON.stringify(jurnal, null, 2), 'utf8');

    const periksa = ws.renameExecutor.inspectTransaction(hasil.result.transactionId);
    assert.equal(periksa.ok, true, JSON.stringify(kode(periksa)));
    assert.equal(periksa.kind, 'rename', 'Jenis yang tidak disebut berarti rename.');
    assert.equal(ws.renameExecutor.recoverTransaction(hasil.result.transactionId).ok, true);
});

test('transaksi tertunda chapter lain tidak menjatuhkan pemeriksaan chapter ini', async (t) => {
    const { ws, id } = terputusSebelumBukti(t, 'undo');

    // Chapter yang sedang tertahan memang melaporkannya, dan keadaannya DIKETAHUI:
    // 'ok' menjawab 'apakah keadaannya pasti', bukan 'apakah tidak ada masalah'.
    const idRename = riwayat(ws).history.entries[0].transactionId;
    const sendiri = riwayat(ws);
    assert.equal(sendiri.ok, true, JSON.stringify(kode(sendiri)));
    assert.equal(sendiri.pending.length, 1);

    // Chapter tetangga tidak ikut ditahan dan tidak ikut membaca diagnosisnya.
    const tetangga = ws.renameOperations.inspectChapter({
        storyTitle: NOVEL, chapter: BAB_LAIN, owner: pemilik({ chapter: BAB_LAIN })
    });
    assert.equal(tetangga.ok, true, JSON.stringify(kode(tetangga)));
    assert.deepEqual(tetangga.pending, []);
    assert.deepEqual(tetangga.issues, []);
    assert.equal(tetangga.history.canUndo, false);

    // Kegagalan yang BERALAMAT pada chapter ini pun tetap tinggal di sini. Receipt
    // rename yang rusak membuat keadaan transaksinya tidak dapat dipastikan, dan
    // pemiliknya tetap terbaca dari jurnal, jadi yang ditahan cuma chapter itu.
    const berkasReceipt = path.join(ws.akarArtefak, idRename, 'receipt.json');
    assert.ok(fs.existsSync(berkasReceipt), 'Prasyarat: receipt rename memang tersimpan.');
    fs.writeFileSync(berkasReceipt, '{"receiptFormatVersion":1}', 'utf8');

    const beralamat = riwayat(ws);
    assert.equal(beralamat.ok, false, 'Chapter pemiliknya memang tidak lagi pasti.');
    assert.ok(beralamat.pending.some(item => item.transactionId === idRename),
        JSON.stringify(beralamat.pending));

    const tetanggaTetap = ws.renameOperations.inspectChapter({
        storyTitle: NOVEL, chapter: BAB_LAIN, owner: pemilik({ chapter: BAB_LAIN })
    });
    assert.equal(tetanggaTetap.ok, true,
        'Kegagalan yang sudah punya alamat tidak boleh menahan chapter lain. ' +
        JSON.stringify(kode(tetanggaTetap)));
    assert.deepEqual(tetanggaTetap.pending, []);

    fs.rmSync(berkasReceipt);

    // Tetapi transaksi yang PEMILIKNYA tidak lagi terbaca menyangkut semua chapter,
    // karena 'belum diketahui' bukan berarti 'milik chapter lain'.
    const berkasJurnal = path.join(ws.akarArtefak, id, 'journal.json');
    const jurnal = JSON.parse(fs.readFileSync(berkasJurnal, 'utf8'));
    fs.writeFileSync(berkasJurnal,
        JSON.stringify(Object.assign({}, jurnal, { kind: 'dari-versi-depan' }), null, 2), 'utf8');

    const sesudahRusak = ws.renameOperations.inspectChapter({
        storyTitle: NOVEL, chapter: BAB_LAIN, owner: pemilik({ chapter: BAB_LAIN })
    });
    assert.equal(sesudahRusak.ok, false);
    assert.equal(sesudahRusak.pending.length, 1);
    assert.equal(sesudahRusak.pending[0].stateKnown, false);
    assert.equal(sesudahRusak.pending[0].ownedByThisChapter, false,
        'Pemiliknya justru yang tidak terbukti, jadi ia tidak boleh diakui milik chapter ini.');
});

test('pemulihan menolak transaksi yang bukan milik chapter yang sedang dibuka', async (t) => {
    const { saklar, fsImpl } = fsGagalSetelahSaklar('openSync',
        ([sasaran]) => String(sasaran).includes('.receipt.json.'));
    const ws = siapkan(t, { sandbox: { fsImpl } });
    renameSampaiCommit(ws);
    saklar.aktif = true;
    const id = balikkan(ws, 'undo').hasil.result.transactionId;
    saklar.aktif = false;
    const sebelum = potret(ws);

    const asing = ws.renameOperations.recoverPendingTransaction({
        storyTitle: NOVEL, chapter: BAB_LAIN, owner: pemilik({ chapter: BAB_LAIN }),
        transactionId: id
    });
    assert.equal(asing.ok, false);
    assert.ok(kode(asing).includes('TRANSAKSI_BUKAN_MILIK_DOKUMEN_INI'), JSON.stringify(kode(asing)));
    assert.deepEqual(potret(ws), sebelum);

    const takDikenal = ws.renameOperations.recoverPendingTransaction({
        storyTitle: NOVEL, chapter: BAB, owner: pemilik(), transactionId: 'rn_tidak_ada'
    });
    assert.equal(takDikenal.ok, false);
    assert.ok(kode(takDikenal).includes('TRANSAKSI_BUKAN_TERTUNDA'), JSON.stringify(kode(takDikenal)));

    // Sasarannya memang harus datang dari daftar temuan executor sendiri, jadi
    // pemilik yang sah tetap dapat menyelesaikan miliknya.
    const sah = ws.renameOperations.recoverPendingTransaction({
        storyTitle: NOVEL, chapter: BAB, owner: pemilik(), transactionId: id
    });
    assert.equal(sah.ok, true, JSON.stringify(kode(sah)));
});

test('backup rename yang rusak membatalkan pembatalannya sejak ditinjau', async (t) => {
    const ws = siapkan(t);
    const { hasil } = renameSampaiCommit(ws);
    const sesudahRename = potret(ws);

    // Keadaan sebelum rename cuma ada di satu tempat, yaitu backup transaksi itu.
    // Kalau isinya tidak lagi sama dengan yang dicatat jurnal, tidak ada cara
    // membuktikan byte mana yang benar, dan menebaknya berarti menimpa naskah
    // kreator dengan isi yang tidak jelas asalnya.
    const backup = path.join(ws.akarArtefak, hasil.result.transactionId, 'backup.script.ja.json');
    assert.ok(fs.existsSync(backup), 'Prasyarat: backup rename memang tersimpan.');
    fs.writeFileSync(backup, 'bukan isi yang dicatat jurnal', 'utf8');

    const undo = bukaBalikan(ws, 'undo');
    assert.equal(undo.ok, false);
    assert.ok(kode(undo).includes('BACKUP_TIDAK_DAPAT_DIPAKAI'), JSON.stringify(kode(undo)));
    assert.equal(undo.review, null);
    assert.deepEqual(potret(ws), sesudahRename, 'Penolakan sejak ditinjau berarti nol byte berubah.');
    assert.equal(riwayat(ws).pending.length, 0,
        'Peninjauan yang ditolak tidak boleh meninggalkan transaksi tertunda yang menahan chapter.');
    assert.equal(riwayat(ws).history.canUndo, true,
        'Riwayatnya tetap utuh: yang gagal pembacaan backup, bukan rename-nya.');
});

test('transaksi yang masih tertunda tidak dapat dibalikkan', async (t) => {
    const { ws, id } = terputusSebelumBukti(t, 'undo');

    // Transaksi tanpa bukti terminal belum punya keadaan SESUDAH yang sah.
    // Membalikkannya berarti memakai byte yang belum pernah dinyatakan selesai
    // sebagai patokan, dan itu justru menutup jalan pemulihannya.
    const dicoba = ws.renameExecutor.prepareRestoreTransaction({ sourceTransactionId: id });
    assert.equal(dicoba.ok, false);
    assert.ok(kode(dicoba).includes('SUMBER_PEMBALIKAN_BUKAN_COMMIT'), JSON.stringify(kode(dicoba)));
    assert.equal(dicoba.transaction, null);
});

test('transaksi yang belum committed tidak dapat dibalikkan', async (t) => {
    const ws = siapkan(t);
    const { hasil } = renameSampaiCommit(ws);

    // Transaksi yang sudah dipulihkan, bukan committed: tidak ada keadaan sesudah
    // yang dapat dibalik darinya.
    const belum = ws.renameExecutor.prepareRestoreTransaction({
        sourceTransactionId: 'rn_tidak_ada'
    });
    assert.equal(belum.ok, false);

    const sudah = ws.renameExecutor.prepareRestoreTransaction({
        sourceTransactionId: hasil.result.transactionId
    });
    assert.equal(sudah.ok, true, JSON.stringify(kode(sudah)));
    assert.equal(sudah.transaction.kind, 'restore');
    assert.equal(sudah.transaction.restoreOf, hasil.result.transactionId);
    assert.equal(sudah.transaction.plan, undefined,
        'Pembalikan tidak punya rencana planner, dan tidak boleh berpura-pura punya.');
});

// ============================================================================
// 8. Isi yang paling gampang hilang: tujuan dinamis, field extension, terjemahan
// ============================================================================

test('naskah dengan tujuan dinamis kembali persis tanpa menuntut keputusan lagi', async (t) => {
    const dinamis = naskahDasar().concat([
        { type: 'jump', targetVar: 'tujuanDinamis', target: 'Lama' }
    ]);
    const ws = siapkan(t, { naskah: dinamis });
    const sebelum = potret(ws);

    const dibuka = tinjau(ws);
    assert.equal(dibuka.review.requiresDecision, true,
        'Prasyarat: rencananya memang menuntut keputusan eksplisit.');
    const rename = terapkan(ws, dibuka.review, {
        decision: { planFingerprint: dibuka.review.planFingerprint, acknowledgedUnverifiable: true }
    });
    assert.equal(rename.state, 'committed', JSON.stringify(kode(rename)));

    // Pembalikan menulis byte yang pernah benar-benar ada, jadi tidak ada tujuan
    // yang perlu ditebak lagi. Yang tetap dituntut persetujuan ARAH-nya.
    const undo = bukaBalikan(ws, 'undo');
    assert.equal(undo.review.operation, 'undo');
    const hasil = setujuiBalikan(ws, undo.review);
    assert.equal(hasil.state, 'committed', JSON.stringify(kode(hasil)));
    assert.deepEqual(potret(ws), sebelum);
});

test('field extension, entryId, dan teks tiap bahasa kembali utuh', async (t) => {
    const ws = siapkan(t);
    const sumberSebelum = JSON.parse(fs.readFileSync(jalur(ws, 'script.json'), 'utf8'));
    const jaSebelum = JSON.parse(fs.readFileSync(jalur(ws, 'script.ja.json'), 'utf8'));
    const sebelum = potret(ws);

    renameSampaiCommit(ws);
    assert.equal(balikkan(ws, 'undo').hasil.state, 'committed');

    const sumber = JSON.parse(fs.readFileSync(jalur(ws, 'script.json'), 'utf8'));
    assert.deepEqual(sumber, sumberSebelum);
    assert.deepEqual(sumber[3].muatanExtension, { versi: 3, data: [1, 2] },
        'Field milik extension bukan urusan rename, dan bukan urusan pembatalan.');
    assert.equal(sumber[1].entryId, 'e_0000000000000001');
    assert.equal(sumber[0].name, 'Lama');

    const ja = JSON.parse(fs.readFileSync(jalur(ws, 'script.ja.json'), 'utf8'));
    assert.deepEqual(ja, jaSebelum);
    assert.ok(ja[1].text.startsWith('[JA] '), 'Teks terjemahan tidak boleh tertukar antar-bahasa.');
    const en = JSON.parse(fs.readFileSync(jalur(ws, 'script.en.json'), 'utf8'));
    assert.ok(en[1].text.startsWith('[EN] '));

    assert.deepEqual(potret(ws), sebelum);
});

// ============================================================================
// 9. Batas panjang riwayat
// ============================================================================

test('riwayat dipangkas pada batasnya, dan yang tertua yang dilepas', async (t) => {
    const ws = siapkan(t, { sandbox: { layanan: { maxHistoryEntries: 3 } } });
    assert.equal(ws.renameOperations.maxHistoryEntries, 3,
        'Batasnya dapat disetel perakitan, bukan angka mati di dalam modul.');

    // Akar artefak baru lahir saat transaksi pertama menulis ke sana.
    const artefakSebelumRename = fs.existsSync(ws.akarArtefak)
        ? Object.keys(inventaris(ws.akarArtefak)).length : 0;
    renameBerantai(ws, ['B1', 'B2', 'B3', 'B4', 'B5']);

    const sesudah = riwayat(ws).history;
    assert.equal(sesudah.entries.length, 3, 'Panjangnya berhenti di batas.');
    assert.equal(sesudah.position, 3, 'Seluruh entri yang tersisa masih berlaku.');
    assert.equal(sesudah.limit, 3, 'Batasnya ikut dilaporkan, bukan harus ditebak.');
    assert.equal(sesudah.dropped, 2, 'Dua entri tertua dilepas.');
    assert.deepEqual(sesudah.entries.map(entry => entry.newName), ['B3', 'B4', 'B5'],
        'Yang tertua yang dilepas, bukan yang terbaru.');

    // Yang dilepas catatan di memori, dan cuma itu. Artefak kelima transaksi tetap
    // ada: rename yang entrinya dibuang tetap berlaku dan tetap punya bukti
    // selesainya, dan bukti itu satu-satunya jalan pulih kalau sesuatu terputus.
    const artefak = Object.keys(inventaris(ws.akarArtefak));
    assert.equal(artefak.length, artefakSebelumRename + 5,
        'Pemangkasan riwayat tidak boleh menghapus satu folder transaksi pun.');
    artefak.forEach((nama) => {
        if (!nama.startsWith('rn_')) return;
        assert.equal(fs.existsSync(path.join(ws.akarArtefak, nama, 'journal.json')), true, nama);
        assert.equal(fs.existsSync(path.join(ws.akarArtefak, nama, 'receipt.json')), true, nama);
        assert.equal(fs.existsSync(path.join(ws.akarArtefak, nama, 'backup.script.json')), true, nama);
    });
});

test('undo berhenti di batas riwayat yang tersisa, lalu redo mengembalikannya', async (t) => {
    const ws = siapkan(t, { sandbox: { layanan: { maxHistoryEntries: 3 } } });
    const tahap = renameBerantai(ws, ['B1', 'B2', 'B3', 'B4', 'B5']);

    // Tiga entri yang tersisa mengembalikan tiga langkah, urutannya tetap terbalik.
    assert.equal(balikkan(ws, 'undo').hasil.state, 'committed');
    assert.deepEqual(potret(ws), tahap[4]);
    assert.equal(balikkan(ws, 'undo').hasil.state, 'committed');
    assert.deepEqual(potret(ws), tahap[3]);
    assert.equal(balikkan(ws, 'undo').hasil.state, 'committed');
    assert.deepEqual(potret(ws), tahap[2]);

    // Dan berhenti di situ. Dua rename pertama sudah di luar riwayat, jadi
    // keadaan sebelum keduanya memang tidak lagi ditawarkan.
    const habis = bukaBalikan(ws, 'undo');
    assert.equal(habis.ok, false);
    assert.ok(kode(habis).includes('TIDAK_ADA_YANG_DAPAT_DIBATALKAN'), JSON.stringify(kode(habis)));
    assert.deepEqual(potret(ws), tahap[2], 'Penolakan tidak mengubah satu byte pun.');
    assert.notDeepEqual(potret(ws), tahap[0]);
    assert.equal(riwayat(ws).history.position, 0);

    assert.equal(balikkan(ws, 'redo').hasil.state, 'committed');
    assert.deepEqual(potret(ws), tahap[3]);
    assert.equal(balikkan(ws, 'redo').hasil.state, 'committed');
    assert.deepEqual(potret(ws), tahap[4]);
    assert.equal(balikkan(ws, 'redo').hasil.state, 'committed');
    assert.deepEqual(potret(ws), tahap[5], 'Redo penuh kembali ke keadaan terakhir.');
    assert.equal(riwayat(ws).history.position, 3);
});

test('rename yang ditolak tidak menambah maupun memangkas riwayat', async (t) => {
    const ws = siapkan(t, { sandbox: { layanan: { maxHistoryEntries: 3 } } });
    renameBerantai(ws, ['B1', 'B2', 'B3']);

    const sebelum = riwayat(ws).history;
    assert.equal(sebelum.entries.length, 3, 'Prasyarat: riwayatnya sudah pas di batas.');
    assert.equal(sebelum.dropped, 0);
    const potretSebelum = potret(ws);

    // Rencana yang ditolak tidak pernah menulis, jadi ia tidak berhak mendorong
    // entri apa pun. Kalau ia tetap mendorong, entri tertua akan ikut terlepas
    // karena batasnya, dan satu langkah Undo yang sah hilang tanpa sebab.
    const ditinjau = tinjau(ws, { selection: { kind: 'label', index: 0, name: 'B3' },
        newName: 'B4' }).review;
    fs.writeFileSync(jalur(ws, 'script.en.json'),
        fs.readFileSync(jalur(ws, 'script.en.json'), 'utf8') + '\n', 'utf8');
    const gagal = terapkan(ws, ditinjau);
    assert.equal(gagal.state, 'ditolak', JSON.stringify(kode(gagal)));

    const sesudah = riwayat(ws).history;
    assert.equal(sesudah.entries.length, 3);
    assert.equal(sesudah.dropped, 0, 'Tidak ada yang dipangkas karena tidak ada yang ditambah.');
    assert.deepEqual(sesudah.entries.map(entry => entry.transactionId),
        sebelum.entries.map(entry => entry.transactionId),
        'Entri yang sama persis, dalam urutan yang sama.');

    // Kembalikan berkasnya, lalu buktikan ketiga entri itu memang masih dapat
    // dibatalkan: riwayatnya tidak cuma tampak utuh, ia memang utuh.
    fs.writeFileSync(jalur(ws, 'script.en.json'),
        fs.readFileSync(jalur(ws, 'script.en.json'), 'utf8').replace(/\n$/, ''), 'utf8');
    assert.deepEqual(potret(ws), potretSebelum);
    assert.equal(balikkan(ws, 'undo').hasil.state, 'committed');
    assert.equal(balikkan(ws, 'undo').hasil.state, 'committed');
    assert.equal(balikkan(ws, 'undo').hasil.state, 'committed');
    assert.equal(riwayat(ws).history.position, 0);
});

test('batas riwayat berlaku per chapter fisik, bukan per layanan', async (t) => {
    const ws = siapkan(t, { sandbox: { layanan: { maxHistoryEntries: 2 } } });
    renameBerantai(ws, ['B1', 'B2', 'B3']);
    assert.equal(riwayat(ws).history.dropped, 1);

    // Chapter tetangga punya jatahnya sendiri, dan rename di sini tidak boleh
    // memakan jatah chapter sebelah.
    const pemilikLain = pemilik({ chapter: BAB_LAIN });
    const dibuka = ws.renameOperations.beginReview({
        storyTitle: NOVEL, chapter: BAB_LAIN, selection: PILIHAN, newName: 'Baru',
        owner: pemilikLain
    });
    assert.equal(dibuka.ok, true, JSON.stringify(dibuka.issues));
    const hasil = terapkan(ws, dibuka.review, { owner: pemilikLain });
    assert.equal(hasil.state, 'committed', JSON.stringify(kode(hasil)));

    const tetangga = ws.renameOperations.inspectChapter({
        storyTitle: NOVEL, chapter: BAB_LAIN, owner: pemilikLain
    }).history;
    assert.equal(tetangga.entries.length, 1);
    assert.equal(tetangga.dropped, 0);
    assert.equal(riwayat(ws).history.entries.length, 2, 'Riwayat chapter ini tidak ikut bergeser.');
});

// ============================================================================
// 10. Proses yang benar-benar hilang di tengah pembalikan
//
// Kegagalan tulis buatan pada bagian 5 dan 6 membuktikan hal yang penting, tetapi
// bukan hal ini. Proses yang gagal menulis masih sempat menjalankan penanganan
// error-nya: ia memperbarui penanda jurnal, dan pada sebagian kasus memulihkan
// dirinya sendiri sebelum pulang. Proses yang DIHENTIKAN tidak sempat apa-apa.
//
// Karena itu satu kasus di bawah memakai proses anak sungguhan yang ditembak
// induknya tepat sesudah dokumen pertama tergantikan. Yang dijalankan anak itu
// layanan produk lewat sandbox yang sama; yang disuntik cuma jeda pada
// filesystem, dan jeda itu tidak melempar apa pun sehingga tidak ada catch yang
// jalan. SIGKILL tetap bukan bukti tahan mati listrik.
// ============================================================================

const BERKAS_ANAK = path.join(__dirname, 'helpers', 'reversal-kill-child.js');

/** Tunggu sebuah penanda muncul, dengan batas waktu yang tegas. */
async function tungguPenanda(berkas, batasMs, keterangan) {
    const mulai = Date.now();
    while (Date.now() - mulai < batasMs) {
        if (fs.existsSync(berkas)) return JSON.parse(fs.readFileSync(berkas, 'utf8'));
        await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error('Penanda "' + path.basename(berkas) + '" tidak muncul dalam ' +
        batasMs + 'ms. ' + keterangan);
}

function masihHidup(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        // ESRCH berarti pid-nya memang sudah tidak ada. EPERM berarti prosesnya
        // masih ada, cuma tidak boleh disentuh dari sini, dan itu tetap "hidup".
        return error.code === 'EPERM';
    }
}

test('proses yang dihentikan di tengah undo dipulihkan instance baru', { timeout: 120000 },
    async (t) => {
        const ws = siapkan(t);
        const induk = path.dirname(ws.akar);
        const folderPenanda = path.join(induk, 'penanda');
        // Di luar akar novel DAN di luar akar artefak: yang di dalam novel akan
        // terbaca sebagai isi chapter, dan yang di dalam artefak akan terbaca
        // sebagai folder transaksi asing yang menahan seluruh chapter.
        fs.mkdirSync(folderPenanda, { recursive: true });
        const penandaSiap = path.join(folderPenanda, 'siap.json');
        const penandaParsial = path.join(folderPenanda, 'parsial.json');

        const tetanggaSebelum = sha(jalur(ws, 'catatan-tetangga.txt'));
        const babLainSebelum = inventaris(path.join(ws.akar, NOVEL, BAB_LAIN));

        const anak = spawn(process.execPath, [BERKAS_ANAK, JSON.stringify({
            akar: ws.akar, akarArtefak: ws.akarArtefak, novel: NOVEL, chapter: BAB,
            penandaSiap, penandaParsial, arah: 'undo'
        })], { stdio: ['ignore', 'pipe', 'pipe'] });
        let galatAnak = '';
        anak.stderr.on('data', potongan => { galatAnak += potongan.toString(); });
        // Kepemilikannya jelas: yang membuat proses ini yang menutupnya, bahkan
        // kalau asersi di bawah gagal lebih dulu.
        t.after(() => { try { anak.kill('SIGKILL'); } catch (_) { /* sudah mati */ } });

        const siap = await tungguPenanda(penandaSiap, 60000, galatAnak);
        assert.equal(siap.committed, true,
            'Prasyarat: rename-nya harus committed dulu. ' + JSON.stringify(siap));
        assert.deepEqual(potret(ws), siap.sesudahRename);
        assert.deepEqual(siap.sebelumPembalikan, siap.sesudahRename,
            'Pembalikan berangkat dari hasil rename, bukan dari keadaan lain.');

        await tungguPenanda(penandaParsial, 60000, galatAnak);

        // --- Tembak, lalu buktikan ia benar-benar mati ---
        anak.kill('SIGKILL');
        const [kodeKeluar, sinyal] = await once(anak, 'exit');
        assert.equal(anak.killed, true);
        assert.ok(sinyal === 'SIGKILL' || kodeKeluar !== 0,
            'Anaknya harus berhenti karena ditembak, bukan pulang dengan sukses. kode=' +
            kodeKeluar + ' sinyal=' + sinyal);
        assert.equal(masihHidup(siap.pid), false, 'Proses anak masih ada sesudah ditembak.');
        assert.equal(fs.existsSync(penandaParsial + '.terlewat'), false,
            'Pembalikannya tidak boleh sempat selesai; yang diuji justru yang terputus.');

        // --- Keadaan di disk memang parsial, bukan gagal sebelum menulis ---
        const parsial = potret(ws);
        assert.equal(parsial['script.json'], siap.sebelumRename['script.json'],
            'Dokumen pertama sudah tergantikan sebelum prosesnya hilang.');
        assert.equal(parsial['script.en.json'], siap.sesudahRename['script.en.json'],
            'Terjemahan pertama belum sempat ditulis.');
        assert.equal(parsial['script.ja.json'], siap.sesudahRename['script.ja.json'],
            'Terjemahan kedua belum sempat ditulis.');
        assert.notDeepEqual(parsial, siap.sesudahRename);
        assert.notDeepEqual(parsial, siap.sebelumRename);

        // --- Instance baru, tanpa satu pun catatan memori dari proses tadi ---
        const lain = buatWorkspaceNovel({
            akarPakai: { akar: ws.akar, akarArtefak: ws.akarArtefak }
        });
        const periksa = lain.renameOperations.inspectChapter({
            storyTitle: NOVEL, chapter: BAB, owner: pemilik()
        });
        assert.equal(periksa.history.entries.length, 0, 'Riwayat memang tidak melewati proses.');
        assert.equal(periksa.history.canRedo, false,
            'Pembalikan yang terputus tidak boleh ditawarkan sebagai sesuatu yang berhasil.');
        assert.equal(periksa.pending.length, 1, JSON.stringify(periksa.pending));
        const tertunda = periksa.pending[0];
        assert.equal(tertunda.kind, 'restore');
        assert.equal(tertunda.restoreOf, siap.transactionId);
        assert.equal(tertunda.state, 'sebagian-menerapkan',
            'Keadaannya dibaca dari hash target di disk, bukan dari catatan yang tidak sempat ditulis.');
        assert.equal(fs.existsSync(path.join(ws.akarArtefak, tertunda.transactionId, 'receipt.json')),
            false, 'Tanpa receipt tidak ada commit, dan memang tidak ada yang mengarangnya.');

        const dipulihkan = lain.renameOperations.recoverPendingTransaction({
            storyTitle: NOVEL, chapter: BAB, owner: pemilik(), transactionId: tertunda.transactionId
        });
        assert.equal(dipulihkan.ok, true, JSON.stringify(kode(dipulihkan)));
        assert.equal(dipulihkan.state, 'sudah-dipulihkan');
        assert.equal(dipulihkan.restored.length, 1,
            'Cuma dokumen yang sempat tergantikan yang perlu ditulis balik.');

        // Inti bagian ini: byte demi byte kembali ke keadaan SEBELUM pembalikan,
        // termasuk kedua terjemahan. Rename-nya tetap berlaku karena receipt-nya
        // bukti ia selesai.
        assert.deepEqual(potret(ws), siap.sebelumPembalikan);
        assert.notDeepEqual(potret(ws), siap.sebelumRename);
        assert.equal(sha(jalur(ws, 'catatan-tetangga.txt')), tetanggaSebelum,
            'Berkas tetangga tidak pernah bagian dari transaksi mana pun.');
        assert.deepEqual(inventaris(path.join(ws.akar, NOVEL, BAB_LAIN)), babLainSebelum);
        assert.equal(lain.renameOperations.inspectChapter({
            storyTitle: NOVEL, chapter: BAB, owner: pemilik()
        }).pending.length, 0, 'Chapter yang sudah dipulihkan tidak boleh tetap tertahan.');

        // --- Dan transaksi sah berikutnya benar-benar bisa selesai ---
        const lanjut = lain.renameOperations.beginReview({
            storyTitle: NOVEL, chapter: BAB, owner: pemilik(),
            selection: { kind: 'label', index: 0, name: 'Baru' }, newName: 'BaruLagi'
        });
        assert.equal(lanjut.ok, true, JSON.stringify(lanjut.issues));
        const hasilLanjut = lain.renameOperations.approveAndApply({
            handle: lanjut.review.handle, planFingerprint: lanjut.review.planFingerprint,
            owner: pemilik()
        });
        assert.equal(hasilLanjut.state, 'committed', JSON.stringify(kode(hasilLanjut)));
        lanjut.review.documents.forEach((doc) => {
            const nama = doc.role === 'source' ? 'script.json' : 'script.' + doc.lang + '.json';
            assert.equal(sha(jalur(ws, nama)), doc.candidateByteRevision, nama);
        });
    });
