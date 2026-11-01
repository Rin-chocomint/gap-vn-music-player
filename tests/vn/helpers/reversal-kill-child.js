// Proses anak yang SENGAJA dimatikan di tengah pembalikan rename.
//
// Kegagalan tulis buatan berguna, tetapi ia tidak sama dengan proses yang hilang:
// yang gagal menulis tetap sempat menjalankan penanganan error, menulis penanda
// jurnal, dan bahkan memulihkan dirinya sendiri. Yang dibuktikan di sini keadaan
// yang tidak sempat ditangani siapa pun, jadi prosesnya harus benar-benar
// berhenti, bukan berpura-pura gagal.
//
// Caranya: fs yang dioper ke layanan tetap fs asli, kecuali satu titik. Sesudah
// rename atomik BENAR-BENAR mendarat pada dokumen pertama, ia menulis penanda lalu
// memblokir selamanya. Tidak ada yang dilempar, jadi tidak ada catch yang jalan,
// tidak ada jurnal yang diperbarui, dan tidak ada pemulihan langsung. Induknya
// yang menembak proses ini sesudah melihat penandanya.
//
// Yang dipakai di bawah layanan PRODUK, dirakit lewat sandbox yang sama dengan
// test lain. Yang disuntik cuma jeda pada filesystem, bukan cabang khusus di
// dalam executor.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { buatWorkspaceNovel } = require('./novel-crud-sandbox');

const konfigurasi = JSON.parse(process.argv[2]);
const { akar, akarArtefak, novel, chapter, penandaSiap, penandaParsial } = konfigurasi;
const arah = konfigurasi.arah || 'undo';
const chapterDir = path.join(akar, novel, chapter);
const dokumenPertama = path.join(chapterDir, 'script.json');

function tulisPenanda(target, isi) {
    // Lewat temp lalu rename, supaya induknya tidak pernah membaca JSON separuh.
    const sementara = target + '.tmp';
    fs.writeFileSync(sementara, JSON.stringify(isi, null, 2), 'utf8');
    fs.renameSync(sementara, target);
}

function sidik(berkas) {
    return crypto.createHash('sha256').update(fs.readFileSync(berkas)).digest('hex');
}

const BERKAS = ['script.json', 'script.en.json', 'script.ja.json'];
const potret = () => BERKAS.reduce((hasil, nama) => {
    hasil[nama] = sidik(path.join(chapterDir, nama));
    return hasil;
}, {});

// Saklarnya baru dibuka sesudah rename-nya committed. Kalau ia aktif sejak awal,
// yang terhenti justru rename-nya, dan yang diuji bukan lagi pembalikan.
let bersenjata = false;
const fsImpl = Object.assign({}, fs, {
    renameSync(...argumen) {
        const hasil = fs.renameSync(...argumen);
        if (!bersenjata) return hasil;
        if (path.resolve(argumen[1]) !== path.resolve(dokumenPertama)) return hasil;

        tulisPenanda(penandaParsial, { target: dokumenPertama, pid: process.pid, potret: potret() });
        // Berhenti di sini, selamanya, tanpa membakar CPU. Bukan exit: proses yang
        // keluar sendiri masih sempat menjalankan handler-nya, dan itu persis yang
        // TIDAK boleh terjadi pada uji ini.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
        return hasil;
    }
});

const ws = buatWorkspaceNovel({ akarPakai: { akar, akarArtefak }, fsImpl });
const pemilik = { novel, chapter, generation: 1 };
const ops = ws.renameOperations;

function gagal(tahap, hasil) {
    tulisPenanda(penandaSiap, {
        committed: false, tahap, issues: (hasil && hasil.issues) || []
    });
    process.exit(2);
}

const sebelumRename = potret();

const ditinjau = ops.beginReview({
    storyTitle: novel, chapter, owner: pemilik,
    selection: { kind: 'label', index: 0, name: 'Lama' }, newName: 'Baru'
});
if (!ditinjau.ok) gagal('beginReview', ditinjau);

const diterapkan = ops.approveAndApply({
    handle: ditinjau.review.handle,
    planFingerprint: ditinjau.review.planFingerprint,
    owner: pemilik
});
if (diterapkan.state !== 'committed') gagal('approveAndApply', diterapkan);

const sesudahRename = potret();

if (arah === 'redo') {
    // Untuk arah Redo, pembatalannya harus selesai lebih dulu supaya ada yang
    // dapat diulang.
    const dibatalkan = ops.beginUndoReview({ storyTitle: novel, chapter, owner: pemilik });
    if (!dibatalkan.ok) gagal('beginUndoReview', dibatalkan);
    const hasilUndo = ops.approveAndApply({
        handle: dibatalkan.review.handle,
        planFingerprint: dibatalkan.review.planFingerprint,
        owner: pemilik,
        approval: { direction: 'undo', planFingerprint: dibatalkan.review.planFingerprint,
            historyPosition: dibatalkan.review.historyPosition }
    });
    if (hasilUndo.state !== 'committed') gagal('approveAndApply undo', hasilUndo);
}

const dibuka = arah === 'undo'
    ? ops.beginUndoReview({ storyTitle: novel, chapter, owner: pemilik })
    : ops.beginRedoReview({ storyTitle: novel, chapter, owner: pemilik });
if (!dibuka.ok) gagal('beginReversalReview', dibuka);

// Keadaan tepat SEBELUM pembalikan, yang nanti harus dikembalikan pemulihan.
tulisPenanda(penandaSiap, {
    committed: true,
    arah,
    sebelumRename,
    sesudahRename,
    sebelumPembalikan: potret(),
    transactionId: dibuka.review.sourceTransactionId,
    pid: process.pid
});

bersenjata = true;
ops.approveAndApply({
    handle: dibuka.review.handle,
    planFingerprint: dibuka.review.planFingerprint,
    owner: pemilik,
    approval: { direction: arah, planFingerprint: dibuka.review.planFingerprint,
        historyPosition: dibuka.review.historyPosition }
});

// Tidak pernah sampai ke sini: jeda di atas menahan prosesnya sampai ditembak
// induknya. Kalau baris ini sempat jalan, penandanya yang bicara, dan uji di
// induk memang memeriksanya.
tulisPenanda(penandaParsial + '.terlewat', { catatan: 'pembalikan selesai tanpa dihentikan' });
