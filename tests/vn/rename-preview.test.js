// VN-05 B tahap 2B putaran 3A: preview rename lewat handler IPC produk.
//
// Pertanyaan yang dijawab suite ini ada dua, dan yang kedua yang paling gampang
// terlewat. Pertama, apakah rencananya benar: deklarasi yang ikut, referensi yang
// ikut, dan yang sengaja tidak ikut. Kedua, apakah melihat rencana benar-benar
// TIDAK menulis apa pun. Yang kedua dibuktikan dengan inventaris path + SHA-256
// sebelum dan sesudah, termasuk akar artefak transaksi: berkas yang lahir dan
// berkas yang hilang sama-sama terhitung, dan folder artefak yang tiba-tiba ada
// adalah tanda paling awal bahwa preview diam-diam menyiapkan transaksi.
//
// Handler-nya handler produk, dirakit lewat `createChapterServices()` yang sama
// dengan vn-engine/index.js. Disknya disk sungguhan di bawah os.tmpdir().
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { buatWorkspaceNovel } = require('./helpers/novel-crud-sandbox');
const { naskahDasar, terjemahanDari, inventaris, fsYangGagal } = require('./helpers/rename-fixture');
const renamePreview = require(path.join(__dirname, '..', '..', 'vn-engine', 'rename-preview.js'));
const { pathToFileURL } = require('node:url');

const NOVEL = 'Novel Uji';
const BAB = 'Chapter 1';

// Naskah dengan semua yang perlu dilihat sekaligus: phase, label induk beserta
// keturunannya, label bernama mirip yang TIDAK boleh ikut, referensi statis,
// tujuan dinamis, entri ber-ID, dan nama duplikat.
function naskahPreview() {
    return [
        { type: 'phase', name: 'Pembuka' },
        { type: 'label', name: 'Kota', entryId: 'e_0000000000000001' },
        { type: 'dialogue', text: 'Di kota.' },
        { type: 'label', name: 'Kota.Pasar' },
        { type: 'dialogue', text: 'Di pasar.' },
        { type: 'label', name: 'KotaBesar' },
        { type: 'dialogue', text: 'Di kota besar.' },
        { type: 'jump', target: 'Kota.Pasar' },
        { type: 'choice', text: 'Ke mana?', choices: [
            { text: 'Induk', jump: 'Kota' },
            { text: 'Tetangga', jump: 'KotaBesar' }
        ] },
        { type: 'jump', targetVar: 'tujuanDinamis', target: 'Kota' }
    ];
}

function inventarisPenuh(ws) {
    return {
        novel: inventaris(ws.akar),
        chapter: inventaris(path.join(ws.akar, NOVEL, BAB)),
        // Akar artefak sering BELUM ADA, dan itu justru keadaan yang benar untuk
        // preview. Kemunculannya sendiri sudah merupakan kegagalan.
        artefakAda: fs.existsSync(ws.akarArtefak),
        artefak: fs.existsSync(ws.akarArtefak) ? inventaris(ws.akarArtefak) : null
    };
}

function siapkan(t, opsi = {}) {
    const ws = buatWorkspaceNovel(opsi.sandbox || {});
    t.after(() => ws.bersihkan());
    const naskah = opsi.naskah || naskahPreview();
    ws.siapkanChapter(NOVEL, BAB, naskah);
    (opsi.bahasa || ['en', 'ja']).forEach((kode) => {
        ws.siapkanTerjemahan(NOVEL, BAB, kode, terjemahanDari(naskah, '[' + kode.toUpperCase() + ']'));
    });
    return ws;
}

function kode(hasil) {
    return (hasil.issues || []).map(masalah => masalah.code);
}

function pilihan(daftar, nama, index) {
    const simbol = daftar.find(s => s.name === nama && (index === undefined || s.index === index));
    assert.ok(simbol, 'Deklarasi "' + nama + '" tidak ada di daftar.');
    return { kind: simbol.kind, index: simbol.index, name: simbol.name, entryId: simbol.entryId };
}

// ============================================================================
// Daftar deklarasi
// ============================================================================

test('daftar deklarasi dibaca dari versi tersimpan beserta posisi entrinya', async (t) => {
    const ws = siapkan(t);
    const hasil = await ws.daftarSimbol(NOVEL, BAB);
    assert.equal(hasil.success, true, JSON.stringify(hasil));
    assert.deepEqual(hasil.chapter.symbols.map(s => s.name),
        ['Pembuka', 'Kota', 'Kota.Pasar', 'KotaBesar']);
    assert.deepEqual(hasil.chapter.symbols.map(s => s.kind),
        ['phase', 'label', 'label', 'label']);
    assert.deepEqual(hasil.chapter.symbols.map(s => s.index), [0, 1, 3, 5]);
    assert.equal(hasil.chapter.symbols[1].entryId, 'e_0000000000000001');
    assert.deepEqual(hasil.chapter.languages, ['en', 'ja']);
    assert.equal(typeof hasil.chapter.sourceRevision, 'string');
    assert.equal(hasil.chapter.blocked, false);
});

test('daftar deklarasi memakai isi disk, bukan isi yang dikirim pemanggil', async (t) => {
    const ws = siapkan(t);
    const sebelum = await ws.daftarSimbol(NOVEL, BAB);
    ws.siapkanChapter(NOVEL, BAB, naskahPreview().concat([{ type: 'label', name: 'Tambahan' }]));
    const sesudah = await ws.daftarSimbol(NOVEL, BAB);
    assert.equal(sebelum.chapter.symbols.length + 1, sesudah.chapter.symbols.length);
    assert.notEqual(sebelum.chapter.sourceRevision, sesudah.chapter.sourceRevision);
});

// ============================================================================
// Rencana yang benar
// ============================================================================

test('label beserta keturunannya direncanakan, tetangga yang namanya mirip tidak', async (t) => {
    const ws = siapkan(t);
    const sebelum = inventarisPenuh(ws);
    const daftar = await ws.daftarSimbol(NOVEL, BAB);
    const hasil = await ws.pratinjauRename(NOVEL, BAB, pilihan(daftar.chapter.symbols, 'Kota'), 'Ibukota');

    assert.equal(hasil.success, true, JSON.stringify(hasil));
    assert.equal(hasil.preview.status, 'siap');
    assert.equal(hasil.preview.selection.name, 'Kota');
    assert.equal(hasil.preview.newName, 'Ibukota');

    assert.deepEqual(hasil.preview.declarationMap.map(d => [d.index, d.from, d.to, d.role]), [
        [1, 'Kota', 'Ibukota', 'dipilih'],
        [3, 'Kota.Pasar', 'Ibukota.Pasar', 'keturunan']
    ]);
    assert.ok(!hasil.preview.declarationMap.some(d => d.from === 'KotaBesar'),
        'Awalan yang mirip bukan keturunan: "KotaBesar" tidak diawali "Kota.".');
    assert.equal(hasil.preview.declarationMap[0].entryId, 'e_0000000000000001');

    // Nama field yang disentuh hanya `name` dan field tujuan. Teks dialog dan
    // teks terjemahan tidak pernah ikut, dan itu justru yang paling mahal kalau
    // salah: rename yang menyentuh teks berarti naskah kreator ditulis ulang.
    const fields = new Set(hasil.preview.changes.map(c => c.field));
    assert.ok(!fields.has('text'), JSON.stringify([...fields]));
    assert.deepEqual([...fields].sort(), ['choices[0].jump', 'name', 'target']);

    const perBahasa = hasil.preview.documents
        .map(doc => [doc.role === 'source' ? 'script.json' : doc.lang, doc.changeCount]);
    assert.deepEqual(perBahasa, [['script.json', 5], ['en', 5], ['ja', 5]]);
    assert.deepEqual(inventarisPenuh(ws), sebelum, 'Preview tidak boleh menulis satu byte pun.');
});

test('tujuan yang tidak terikat deklarasi itu dilaporkan sebagai sengaja dipertahankan', async (t) => {
    const ws = siapkan(t);
    const daftar = await ws.daftarSimbol(NOVEL, BAB);
    const hasil = await ws.pratinjauRename(NOVEL, BAB, pilihan(daftar.chapter.symbols, 'Kota'), 'Ibukota');
    assert.ok(hasil.preview.references.preserved.some(r => r.value === 'KotaBesar'),
        JSON.stringify(hasil.preview.references.preserved));
});

test('tujuan dinamis dilaporkan sebagai yang belum dapat dipastikan, bukan disembunyikan', async (t) => {
    const ws = siapkan(t);
    const daftar = await ws.daftarSimbol(NOVEL, BAB);
    const hasil = await ws.pratinjauRename(NOVEL, BAB, pilihan(daftar.chapter.symbols, 'Kota'), 'Ibukota');
    assert.equal(hasil.preview.verification, 'ada-yang-tidak-dapat-dipastikan');
    assert.ok(hasil.preview.references.unverifiable.length > 0,
        'Naskah ini memuat targetVar, jadi jangkauannya memang tidak dapat dibuktikan.');
    assert.ok(hasil.preview.limits.some(b => /extension/i.test(b)),
        'Batas analisis data extension harus dinyatakan, bukan diam-diam diabaikan.');
});

test('phase dapat diganti namanya, dan prefiksnya tidak diseragamkan', async (t) => {
    const ws = siapkan(t, {
        naskah: [
            { type: 'phase', name: 'Pembuka' },
            { type: 'dialogue', text: 'Halo.' },
            { type: 'jump', target: 'fase:Pembuka' },
            { type: 'jump', target: 'phase:Pembuka' }
        ]
    });
    const sebelum = inventarisPenuh(ws);
    const daftar = await ws.daftarSimbol(NOVEL, BAB);
    const hasil = await ws.pratinjauRename(NOVEL, BAB, pilihan(daftar.chapter.symbols, 'Pembuka'), 'Prolog');

    assert.equal(hasil.success, true, JSON.stringify(hasil));
    assert.equal(hasil.preview.status, 'siap');
    const tujuan = hasil.preview.changes.filter(c => c.field === 'target' && c.scope === 'script');
    assert.deepEqual(tujuan.map(c => c.to).sort(), ['fase:Prolog', 'phase:Prolog'],
        'Keduanya sah, tetapi cuma "fase:" yang dibaca sebagai jump penutup blok.');
    assert.deepEqual(inventarisPenuh(ws), sebelum);
});

test('nama duplikat dibedakan posisinya, bukan ditebak dari namanya', async (t) => {
    const ws = siapkan(t, {
        naskah: [
            { type: 'phase', name: 'Satu' },
            { type: 'label', name: 'Kembar' },
            { type: 'dialogue', text: 'Pertama.' },
            { type: 'phase', name: 'Dua' },
            { type: 'label', name: 'Kembar' },
            { type: 'dialogue', text: 'Kedua.' }
        ]
    });
    const daftar = await ws.daftarSimbol(NOVEL, BAB);
    const kembar = daftar.chapter.symbols.filter(s => s.name === 'Kembar');
    assert.deepEqual(kembar.map(s => s.index), [1, 4],
        'Dua deklarasi bernama sama harus muncul dua kali dengan posisi yang berbeda.');

    const pertama = await ws.pratinjauRename(NOVEL, BAB, pilihan(daftar.chapter.symbols, 'Kembar', 1), 'Awal');
    const kedua = await ws.pratinjauRename(NOVEL, BAB, pilihan(daftar.chapter.symbols, 'Kembar', 4), 'Akhir');
    assert.equal(pertama.preview.declarationMap[0].index, 1);
    assert.equal(kedua.preview.declarationMap[0].index, 4);
});

// ============================================================================
// Yang dibedakan: tidak perlu, ditolak, dan gagal membaca
// ============================================================================

test('nama yang sama persis dilaporkan tidak perlu, bukan gagal', async (t) => {
    const ws = siapkan(t);
    const sebelum = inventarisPenuh(ws);
    const daftar = await ws.daftarSimbol(NOVEL, BAB);
    const hasil = await ws.pratinjauRename(NOVEL, BAB, pilihan(daftar.chapter.symbols, 'Kota'), 'Kota');

    assert.equal(hasil.success, true, 'Berhasil MELIHAT tetap sukses walau tidak ada yang diubah.');
    assert.equal(hasil.preview.status, 'tidak-perlu');
    assert.equal(hasil.preview.safeToApply, false);
    assert.equal(hasil.preview.changes.length, 0);
    assert.deepEqual(kode(hasil), []);
    assert.deepEqual(inventarisPenuh(ws), sebelum);
});

test('nama yang bentrok dengan perintah navigasi ditolak beserta alasannya', async (t) => {
    const ws = siapkan(t);
    const sebelum = inventarisPenuh(ws);
    const daftar = await ws.daftarSimbol(NOVEL, BAB);
    const hasil = await ws.pratinjauRename(NOVEL, BAB,
        pilihan(daftar.chapter.symbols, 'Kota'), '##EXIT_LABEL##');

    assert.equal(hasil.success, true, 'Rencana yang ditolak tetap harus sampai ke peninjau.');
    assert.equal(hasil.preview.status, 'tidak-aman');
    assert.equal(hasil.preview.safeToApply, false);
    assert.ok(kode(hasil).includes('NAMA_BARU_PERINTAH_RESMI'), JSON.stringify(kode(hasil)));
    assert.deepEqual(inventarisPenuh(ws), sebelum);
});

test('mengubah label menjadi sub-label ditolak sebagai pemindahan struktur', async (t) => {
    const ws = siapkan(t);
    const daftar = await ws.daftarSimbol(NOVEL, BAB);
    const hasil = await ws.pratinjauRename(NOVEL, BAB,
        pilihan(daftar.chapter.symbols, 'KotaBesar'), 'Kota.Cabang');
    assert.equal(hasil.preview.status, 'tidak-aman');
    assert.ok(kode(hasil).includes('STRUKTUR_BERUBAH'), JSON.stringify(kode(hasil)));
});

test('posisi pilihan yang sudah tidak menunjuk simbol itu ditolak dengan lokasinya', async (t) => {
    const ws = siapkan(t);
    const daftar = await ws.daftarSimbol(NOVEL, BAB);
    const pilih = pilihan(daftar.chapter.symbols, 'Kota');

    // Naskah bergeser di luar editor: entri baru disisipkan di depan.
    ws.siapkanChapter(NOVEL, BAB, [{ type: 'dialogue', text: 'Sisipan.' }].concat(naskahPreview()));
    const hasil = await ws.pratinjauRename(NOVEL, BAB, pilih, 'Ibukota');

    assert.equal(hasil.success, true);
    assert.equal(hasil.preview.status, 'tidak-aman');
    assert.ok(kode(hasil).includes('SIMBOL_ASAL_TIDAK_COCOK'), JSON.stringify(kode(hasil)));
    assert.equal(hasil.preview.selection.name, 'Pembuka',
        'Nama yang ditampilkan harus isi disk pada posisi itu, bukan nama yang diklaim pemanggil.');
    assert.equal(hasil.preview.selection.requestedName, 'Kota');
});

test('identitas entri yang berbeda ditolak walaupun namanya cocok', async (t) => {
    const ws = siapkan(t);
    const daftar = await ws.daftarSimbol(NOVEL, BAB);
    const pilih = pilihan(daftar.chapter.symbols, 'Kota');
    pilih.entryId = 'e_000000000000ffff';
    const hasil = await ws.pratinjauRename(NOVEL, BAB, pilih, 'Ibukota');
    assert.equal(hasil.preview.status, 'tidak-aman');
    assert.ok(kode(hasil).includes('SIMBOL_ASAL_ID_BERBEDA'), JSON.stringify(kode(hasil)));
});

test('permintaan tanpa pilihan atau tanpa nama baru ditolak sebelum disk disentuh', async (t) => {
    const ws = siapkan(t);
    const sebelum = inventarisPenuh(ws);
    const tanpaPilihan = await ws.handlers['rename:preview-symbol'](null, {
        storyTitle: NOVEL, chapterName: BAB, newName: 'Ibukota'
    });
    assert.equal(tanpaPilihan.success, false);
    assert.ok(kode(tanpaPilihan).includes('PILIHAN_TIDAK_LENGKAP'));

    const daftar = await ws.daftarSimbol(NOVEL, BAB);
    const tanpaNama = await ws.pratinjauRename(NOVEL, BAB, pilihan(daftar.chapter.symbols, 'Kota'), '   ');
    assert.equal(tanpaNama.success, false);
    assert.ok(kode(tanpaNama).includes('NAMA_BARU_KOSONG'));
    assert.deepEqual(inventarisPenuh(ws), sebelum);
});

test('chapter yang tidak terbaca dilaporkan gagal, bukan sebagai rencana kosong', async (t) => {
    const ws = siapkan(t);
    const hasil = await ws.handlers['rename:preview-symbol'](null, {
        storyTitle: NOVEL, chapterName: 'Chapter Yang Tidak Ada',
        selection: { kind: 'label', index: 1, name: 'Kota' }, newName: 'Ibukota'
    });
    assert.equal(hasil.success, false, JSON.stringify(hasil));
    assert.equal(hasil.preview, undefined);
    assert.ok(typeof hasil.message === 'string' && hasil.message.length > 0);
});

test('terjemahan yang rusak menggugurkan rencana, bukan diam-diam dilewati', async (t) => {
    const ws = siapkan(t);
    const berkas = path.join(ws.akar, NOVEL, BAB, 'script.ja.json');
    fs.writeFileSync(berkas, '{ bukan json', 'utf8');
    const hasil = await ws.handlers['rename:preview-symbol'](null, {
        storyTitle: NOVEL, chapterName: BAB,
        selection: { kind: 'label', index: 1, name: 'Kota' }, newName: 'Ibukota'
    });
    assert.equal(hasil.success, false);
    assert.ok(kode(hasil).includes('TERJEMAHAN_TIDAK_TERBACA'), JSON.stringify(kode(hasil)));
});

// ============================================================================
// Keadaan chapter dan pembaruan rencana
// ============================================================================

test('rencana dapat diulang dan mengikuti keadaan disk yang terbaru', async (t) => {
    const ws = siapkan(t);
    const daftar = await ws.daftarSimbol(NOVEL, BAB);
    const pilih = pilihan(daftar.chapter.symbols, 'Kota');

    const pertama = await ws.pratinjauRename(NOVEL, BAB, pilih, 'Ibukota');
    assert.equal(pertama.preview.status, 'siap');
    assert.deepEqual(pertama.preview.languages, ['en', 'ja']);

    // Bahasa baru lahir di luar editor. Rencana berikutnya harus ikut memeriksanya:
    // satu bahasa yang tertinggal memakai nama lama adalah kegagalan yang paling
    // sunyi, karena berkasnya ada dan tidak ada yang mengeluh.
    const naskah = naskahPreview();
    ws.siapkanTerjemahan(NOVEL, BAB, 'ko', terjemahanDari(naskah, '[KO]'));
    const kedua = await ws.pratinjauRename(NOVEL, BAB, pilih, 'Ibukota');
    assert.deepEqual(kedua.preview.languages, ['en', 'ja', 'ko']);
    assert.ok(kedua.preview.documents.some(doc => doc.lang === 'ko' && doc.changeCount > 0),
        JSON.stringify(kedua.preview.documents));
});

test('transaksi yang belum terminal muncul sebagai diagnosis, dan rencananya tidak dinyatakan siap', async (t) => {
    const naskah = naskahPreview();
    const ws = siapkan(t, {
        naskah,
        sandbox: {
            fsImpl: fsYangGagal('openSync', ([sasaran]) => String(sasaran).includes('.receipt.json.'))
        }
    });

    // Transaksi tertunda yang sungguhan: rename lewat executor produk yang berhenti
    // tepat sebelum bukti terminalnya tersimpan.
    const snapshot = ws.renameExecutor.readChapterSnapshot({ storyTitle: NOVEL, chapter: BAB });
    assert.equal(snapshot.ok, true, JSON.stringify(snapshot.issues));
    const persiapan = ws.renameExecutor.prepareRenameTransaction({
        snapshot: snapshot.snapshot,
        selection: { kind: 'label', index: 1, name: 'Kota' },
        newName: 'Sementara'
    });
    assert.equal(persiapan.ok, true, JSON.stringify(persiapan.issues));
    const byteAsli = ['script.json', 'script.en.json', 'script.ja.json'].map(nama => [
        path.join(ws.akar, NOVEL, BAB, nama),
        fs.readFileSync(path.join(ws.akar, NOVEL, BAB, nama))
    ]);
    // Naskah ini memuat targetVar, jadi rencananya menuntut keputusan eksplisit.
    // Yang diuji di sini keadaan chapter SESUDAH apply gagal, bukan gerbang keputusannya.
    const diterapkan = ws.renameExecutor.applyRenameTransaction(persiapan.transaction, {
        decision: {
            acknowledgedUnverifiable: true,
            planFingerprint: persiapan.transaction.planFingerprint
        }
    });
    assert.equal(diterapkan.state, 'perlu-recovery', JSON.stringify(diterapkan.issues));

    // Isi chapternya dikembalikan seperti semula, artefaknya TIDAK. Keadaan ini
    // benar-benar mungkin: seseorang memulihkan berkasnya sendiri dari backup tanpa
    // menutup transaksinya. Yang tersisa persis yang mau diuji di sini, yaitu
    // rencana yang isinya sehat di atas chapter yang keadaannya belum pasti.
    byteAsli.forEach(([berkas, isi]) => fs.writeFileSync(berkas, isi));

    const daftar = await ws.daftarSimbol(NOVEL, BAB);
    assert.equal(daftar.success, true);
    assert.equal(daftar.chapter.blocked, true);
    assert.ok(kode(daftar).includes('CHAPTER_MENUNGGU_RECOVERY'), JSON.stringify(kode(daftar)));

    const hasil = await ws.pratinjauRename(NOVEL, BAB, pilihan(daftar.chapter.symbols, 'Kota'), 'Ibukota');
    assert.equal(hasil.success, true);
    assert.equal(hasil.preview.blocked, true);
    assert.equal(hasil.preview.status, 'siap',
        'Rencananya sendiri sehat: yang belum pasti keadaan chapternya, bukan rencananya.');
    assert.equal(hasil.preview.safeToApply, false,
        'Chapter yang keadaannya belum pasti tidak boleh menghasilkan rencana yang dinyatakan siap.');
    assert.ok(kode(hasil).includes('CHAPTER_MENUNGGU_RECOVERY'), JSON.stringify(kode(hasil)));
});

// ============================================================================
// Siapa yang boleh bertanya
//
// "Permintaannya menyebut chapter yang sah" dan "pemanggilnya memang editor"
// adalah dua pertanyaan. Yang pertama dijawab resolver path sejak awal; yang
// kedua tidak dijawab siapa pun sampai putaran ini. Jawabannya tidak boleh datang
// dari payload, karena apa pun yang dikirim renderer dapat ditulis renderer mana
// pun, termasuk yang menyebut dirinya editor.
// ============================================================================

/** Perakitan handler tanpa disk, untuk menguji penjaganya sendiri. */
function rakitHandler(opsi = {}) {
    const handlers = {};
    renamePreview.registerHandlers(Object.assign({
        ipcMain: { handle: (kunci, fn) => { handlers[kunci] = fn; } },
        renameExecutor: null
    }, opsi));
    return handlers;
}

const SELALU_EDITOR = () => true;

function senderEditor(id, url) {
    return { id, isDestroyed: () => false, getURL: () => url };
}

function frameUtama() {
    return { parent: null, routingId: 1 };
}

test('perakitan tanpa executor menjawab dengan sebabnya, bukan melempar', async (t) => {
    const handlers = rakitHandler({ isEditorSender: SELALU_EDITOR });
    const daftar = await handlers['rename:list-symbols'](null, { storyTitle: NOVEL, chapterName: BAB });
    assert.equal(daftar.success, false);
    assert.ok(kode(daftar).includes('LAYANAN_RENAME_TIDAK_TERPASANG'), JSON.stringify(kode(daftar)));
    const pratinjau = await handlers['rename:preview-symbol'](null, {
        storyTitle: NOVEL, chapterName: BAB,
        selection: { kind: 'label', index: 1, name: 'Kota' }, newName: 'Ibukota'
    });
    assert.equal(pratinjau.success, false);
    assert.ok(kode(pratinjau).includes('LAYANAN_RENAME_TIDAK_TERPASANG'));
});

test('perakitan tanpa penjaga pemanggil menolak kedua channel', async (t) => {
    // Dependency yang belum terpasang bukan izin. Perakitan yang lupa memasang
    // penjaganya harus berbunyi, bukan berubah menjadi channel terbuka.
    const handlers = rakitHandler();
    for (const channel of ['rename:list-symbols', 'rename:preview-symbol']) {
        const hasil = await handlers[channel](null, {
            storyTitle: NOVEL, chapterName: BAB,
            selection: { kind: 'label', index: 1, name: 'Kota' }, newName: 'Ibukota'
        });
        assert.equal(hasil.success, false, channel);
        assert.ok(kode(hasil).includes('PEMANGGIL_BUKAN_EDITOR'), channel + ': ' + JSON.stringify(kode(hasil)));
    }
});

test('pemanggil yang bukan editor ditolak sebelum satu berkas pun dibaca', async (t) => {
    const ws = siapkan(t);
    const sebelum = inventarisPenuh(ws);
    const asing = { sender: senderEditor(999999, 'https://example.invalid/bukan-editor') };

    for (const channel of ['rename:list-symbols', 'rename:preview-symbol']) {
        const hasil = await ws.handlers[channel](asing, {
            storyTitle: NOVEL, chapterName: BAB,
            selection: { kind: 'label', index: 1, name: 'Kota' }, newName: 'Ibukota',
            // Payload yang mengangkat dirinya sendiri. Kalau ini cukup, penjaganya
            // tidak menjaga apa pun.
            isEditor: true
        });
        assert.equal(hasil.success, false, channel);
        assert.ok(kode(hasil).includes('PEMANGGIL_BUKAN_EDITOR'), channel + ': ' + JSON.stringify(kode(hasil)));
        assert.equal(hasil.chapter, undefined, channel);
        assert.equal(hasil.preview, undefined, channel);
    }
    assert.deepEqual(inventarisPenuh(ws), sebelum);
});

test('pemanggil editor yang sah tetap dilayani kedua channel', async (t) => {
    const ws = siapkan(t);
    const daftar = await ws.handlers['rename:list-symbols'](ws.eventEditor, {
        storyTitle: NOVEL, chapterName: BAB
    });
    assert.equal(daftar.success, true, JSON.stringify(daftar));
    const pratinjau = await ws.handlers['rename:preview-symbol'](ws.eventEditor, {
        storyTitle: NOVEL, chapterName: BAB,
        selection: pilihan(daftar.chapter.symbols, 'Kota'), newName: 'Ibukota'
    });
    assert.equal(pratinjau.success, true, JSON.stringify(pratinjau));
    assert.equal(pratinjau.preview.status, 'siap');
});

// Lokasi halaman editor PRODUK, dirakit dari lokasi yang dipakai penjaga itu
// sendiri. Akar aplikasi ini memuat spasi, jadi URL-nya ber-escape, dan itu justru
// salah satu kasus yang perlu dibuktikan: pencocokan string mentah akan menolak
// editor yang sah.
const EDITOR_URL = pathToFileURL(renamePreview.EDITOR_PAGE_PATH).href;

test('lokasi halaman editor produk memuat spasi yang ter-escape di URL-nya', () => {
    assert.match(EDITOR_URL, /%20/,
        'Kalau akar aplikasi tidak lagi memuat spasi, kasus escape di bawah kehilangan giginya.');
    assert.equal(renamePreview.isEditorPage(EDITOR_URL), true);
});

test('nama berkas yang sama di tempat lain bukan halaman editor', () => {
    const lain = pathToFileURL(path.join(__dirname, 'vnManager.html')).href;
    assert.equal(renamePreview.isEditorPage(lain), false,
        'Nama berkas bukan identitas: siapa pun dapat menamai berkasnya sendiri.');
    assert.equal(renamePreview.isEditorPage('https://example.invalid/vnManager.html'), false,
        'Halaman jaringan tidak pernah menjadi editor produk.');
    assert.equal(renamePreview.isEditorPage('http://localhost/aset/game/vnManager.html'), false);
    assert.equal(renamePreview.isEditorPage('bukan url sama sekali'), false);
    assert.equal(renamePreview.isEditorPage(''), false);
    assert.equal(renamePreview.isEditorPage(null), false);
});

test('query dan hash tidak mengubah berkas mana yang dimuat, jadi tidak menolak', () => {
    assert.equal(renamePreview.isEditorPage(EDITOR_URL + '?novel=Uji'), true);
    assert.equal(renamePreview.isEditorPage(EDITOR_URL + '#bab-1'), true);
    assert.equal(renamePreview.isEditorPage(EDITOR_URL + '?novel=Uji#bab-1'), true);
});

test('penjaga pemanggil hanya menerima halaman editor pada jendela utama', () => {
    const editorURL = EDITOR_URL;
    const contents = { id: 7 };
    const jendela = { isDestroyed: () => false, webContents: contents };
    const penjaga = renamePreview.createEditorSenderGuard({ getMainWindow: () => jendela });

    assert.equal(penjaga({ sender: senderEditor(7, editorURL), senderFrame: frameUtama() }), true);
    assert.equal(penjaga({ sender: senderEditor(8, editorURL), senderFrame: frameUtama() }), false, 'webContents lain');
    assert.equal(penjaga({ sender: senderEditor(7, 'file:///C:/app/index.html'), senderFrame: frameUtama() }), false,
        'Jendela yang sama, halaman yang bukan editor.');
    // Jendela yang identitasnya BENAR, halamannya cuma bernama sama. Di sini
    // penjaga path menjadi satu-satunya yang menolak.
    assert.equal(penjaga({ sender: senderEditor(7,
        pathToFileURL(path.join(__dirname, 'vnManager.html')).href), senderFrame: frameUtama() }), false);
    assert.equal(penjaga({ sender: senderEditor(7, 'https://example.invalid/vnManager.html'), senderFrame: frameUtama() }), false);
    assert.equal(penjaga({ sender: senderEditor(7, 'bukan url sama sekali'), senderFrame: frameUtama() }), false);
    assert.equal(penjaga({}), false, 'Permintaan tanpa sender.');
    assert.equal(penjaga(null), false);

    const mati = { id: 7, isDestroyed: () => true, getURL: () => editorURL };
    assert.equal(penjaga({ sender: mati, senderFrame: frameUtama() }), false, 'Sender yang sudah mati.');
    assert.equal(penjaga({ sender: senderEditor(7, editorURL), senderFrame: { parent: {} } }), false,
        'Iframe/guest tidak boleh mewarisi otorisasi webContents parent.');
});

test('penjaga tanpa sumber otorisasi menolak semuanya', () => {
    const editorURL = EDITOR_URL;
    // Perakitan tanpa `getMainWindow`, dan perakitan yang jendelanya sudah hilang.
    // Keduanya kehilangan sumber yang menentukan siapa editornya, dan jawaban yang
    // hilang bukan izin.
    assert.equal(renamePreview.createEditorSenderGuard({})({ sender: senderEditor(7, editorURL), senderFrame: frameUtama() }), false);
    assert.equal(renamePreview.createEditorSenderGuard()({ sender: senderEditor(7, editorURL), senderFrame: frameUtama() }), false);
    const kosong = renamePreview.createEditorSenderGuard({ getMainWindow: () => null });
    assert.equal(kosong({ sender: senderEditor(7, editorURL), senderFrame: frameUtama() }), false);
    const hancur = renamePreview.createEditorSenderGuard({
        getMainWindow: () => ({ isDestroyed: () => true, webContents: { id: 7 } })
    });
    assert.equal(hancur({ sender: senderEditor(7, editorURL), senderFrame: frameUtama() }), false);
    const melempar = renamePreview.createEditorSenderGuard({
        getMainWindow: () => { throw new Error('jendela sedang dibongkar'); }
    });
    assert.equal(melempar({ sender: senderEditor(7, editorURL), senderFrame: frameUtama() }), false);
});

// ============================================================================
// Preview tidak menyiapkan apa pun
// ============================================================================

test('preview berkali-kali tidak meninggalkan artefak, tiket, atau kandidat', async (t) => {
    const ws = siapkan(t);
    const sebelum = inventarisPenuh(ws);
    const daftar = await ws.daftarSimbol(NOVEL, BAB);
    const pilih = pilihan(daftar.chapter.symbols, 'Kota');

    for (const nama of ['Ibukota', 'Metropolis', '##EXIT_LABEL##', 'Kota', 'Kota.Cabang']) {
        const hasil = await ws.pratinjauRename(NOVEL, BAB, pilih, nama);
        assert.equal(hasil.success, true, nama + ': ' + JSON.stringify(hasil));
        // Kandidat naskah hasil rename sengaja tidak ikut keluar: satu salinan lagi
        // yang bisa disangka otoritatif oleh pemanggil berikutnya.
        assert.equal(hasil.preview.candidate, undefined, nama);
        assert.equal(hasil.preview.transactionId, undefined, nama);
        assert.equal(hasil.preview.snapshotId, undefined, nama);
        assert.equal(hasil.preview.planFingerprint, undefined, nama);
    }
    assert.deepEqual(inventarisPenuh(ws), sebelum,
        'Lima preview berturut-turut tidak boleh meninggalkan satu berkas pun.');
});

test('preview tidak mengambil kepemilikan operasi chapter', async (t) => {
    const ws = siapkan(t);
    const kunci = ws.koordinator.chapterKey(path.join(ws.akar, NOVEL, BAB));
    const daftar = await ws.daftarSimbol(NOVEL, BAB);
    await ws.pratinjauRename(NOVEL, BAB, pilihan(daftar.chapter.symbols, 'Kota'), 'Ibukota');
    assert.equal(ws.koordinator.isBusy(kunci), false,
        'Kepemilikan yang tidak dilepas akan menahan writer dokumen tanpa sebab.');

    // Dan sebaliknya: writer yang sah tetap bisa menulis sesudah preview berjalan.
    const naskah = await ws.baca(NOVEL, BAB);
    const disimpan = await ws.handlers['save-script-content'](null, {
        storyTitle: NOVEL, chapterName: BAB,
        scriptContent: naskah.data.concat([{ type: 'dialogue', text: 'Baris baru.' }]),
        baseRevision: naskah.revision
    });
    assert.equal(disimpan.success, true, JSON.stringify(disimpan));
});
