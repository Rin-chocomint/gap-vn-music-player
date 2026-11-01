// Anak proses yang sengaja dimatikan di tengah penerapan identitas chapter.
//
// Polanya sama dengan rename-kill-child.cjs: throw yang ditangkap `catch` bukan
// bukti kehilangan proses, jadi anak ini membunuh dirinya sendiri dengan SIGKILL
// tepat sesudah target pertama (script.json) diganti. Jurnal dan backup di akar
// artefak tetap selesai lebih dulu; yang hilang cuma sisa penerapannya.
//
// Yang dijalankan perakitan PRODUK (createChapterServices): peninjauan dan
// persetujuan lewat rename-operations, transaksi lewat executor yang sama. Hanya
// dijalankan identity-setup-apply.test.js dengan folder sementara milik test itu.
const fs = require('node:fs');
const path = require('node:path');

const [, , novelsRoot, artifactsRoot, chapterDir, storyTitle, chapter] = process.argv;
const engineDir = path.resolve(__dirname, '..', '..', '..', 'vn-engine');
const { createChapterServices } = require(path.join(engineDir, 'chapter-services.js'));

let renameIntoChapter = 0;
const killingFs = Object.assign({}, fs, {
    renameSync(from, to) {
        const result = fs.renameSync(from, to);
        if (path.resolve(path.dirname(to)) === path.resolve(chapterDir)) {
            renameIntoChapter++;
            if (renameIntoChapter === 1) {
                // Tanpa flush, tanpa catatan, tanpa finally.
                process.kill(process.pid, 'SIGKILL');
            }
        }
        return result;
    }
});

const services = createChapterServices({
    visualNovelsRoot: novelsRoot,
    artifactsRoot,
    fsImpl: killingFs,
    newTransactionId: () => 'rn_identitas_anak'
});

const owner = { novel: storyTitle, chapter };
const review = services.renameOperations.beginIdentityReview({ storyTitle, chapter, owner });
if (!review.ok || !review.review) {
    console.error('REVIEW_GAGAL ' + JSON.stringify(review.issues));
    process.exit(2);
}

services.renameOperations.approveIdentitySetup({
    handle: review.review.handle,
    planFingerprint: review.review.planFingerprint,
    owner
});

// Tidak boleh sampai sini: kalau proses masih hidup, target pertama tidak pernah
// diganti dan uji kehilangan proses tidak menguji apa pun.
console.error('TIDAK_MATI');
process.exit(4);
