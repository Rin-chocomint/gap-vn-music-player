// Anak proses yang sengaja dimatikan di tengah transaksi referensi aset (VN-07 C3E).
//
// Throw yang ditangkap bukan bukti kehilangan proses: pemulihan langsung, finally, dan
// penanda jurnal masih sempat jalan. Anak ini membunuh dirinya sendiri dengan SIGKILL
// di satu titik, lalu test membuktikan keadaan disk dan pemulihan lewat instance baru.
//
// Titik:
//   backup    sesudah backup pertama mendarat (jurnal masih "preparing")
//   target    sesudah dokumen kedua diganti
//   receipt   tepat sebelum receipt mendarat (semua dokumen sudah kandidat)
//   committed sesudah receipt mendarat, sebelum penanda jurnal committed
//
// Dijalankan hanya oleh asset-reference-transaction.test.js, dengan akar milik test itu.
const fs = require('node:fs');
const path = require('node:path');

const [, , novelsRoot, renameRoot, assetRoot, point] = process.argv;
const engineDir = path.resolve(__dirname, '..', '..', '..', 'vn-engine');
const { createChapterServices } = require(path.join(engineDir, 'chapter-services.js'));
const { composeAssetReferenceTransactions } = require(path.join(engineDir, 'asset-reference-transaction.js'));

const novelsPrefix = path.resolve(novelsRoot) + path.sep;
let targetRenames = 0;
// Tanpa flush, tanpa catatan, tanpa finally.
const die = () => process.kill(process.pid, 'SIGKILL');
const killingFs = Object.assign({}, fs, {
    renameSync(from, to) {
        const name = path.basename(to);
        if (point === 'receipt' && name === 'receipt.json') die();
        const result = fs.renameSync(from, to);
        if (point === 'backup' && /^backup-\d+\.bin$/.test(name)) die();
        if (point === 'committed' && name === 'receipt.json') die();
        if (point === 'target' && path.resolve(to).startsWith(novelsPrefix) && ++targetRenames === 2) die();
        return result;
    }
});

const services = createChapterServices({ visualNovelsRoot: novelsRoot, artifactsRoot: renameRoot });
const service = composeAssetReferenceTransactions({
    chapterServices: services, artifactsRoot: assetRoot, fsImpl: killingFs,
    newTransactionId: () => 'ar_anak_' + point
});

(async () => {
    const plan = await service.previewReplaceReference({
        novelTitle: 'Novel', operation: 'replace-reference', source: 'bg.png', target: 'alt.png'
    });
    if (!plan.success || plan.status !== 'reviewable') {
        console.error('RENCANA_GAGAL ' + JSON.stringify(plan.blockers || plan));
        process.exit(2);
    }
    const result = await service.applyReplaceReference(plan);
    // Tidak boleh sampai sini: titik matinya tidak pernah tercapai.
    console.error('TIDAK_MATI ' + JSON.stringify(result));
    process.exit(4);
})().catch((error) => {
    console.error('GAGAL ' + (error && error.stack ? error.stack : String(error)));
    process.exit(3);
});
