// Anak proses yang sengaja dimatikan di tengah penerapan rename.
//
// Throw yang selalu ditangkap `catch` bukan bukti kehilangan proses: blok
// `finally`, penanda jurnal, dan snapshot di memori semuanya masih sempat
// berjalan. Yang diuji di sini keadaan sesudah proses benar-benar hilang tanpa
// sempat membereskan apa pun, jadi anak ini membunuh dirinya sendiri dengan
// SIGKILL tepat sesudah target pertama diganti.
//
// Dijalankan hanya oleh rename-executor.test.js, dengan folder uji milik test
// tersebut. Ia tidak pernah menyentuh novel sungguhan.
const fs = require('node:fs');
const path = require('node:path');

const [, , novelsRoot, artifactsRoot, chapterDir, storyTitle, chapter] = process.argv;
const engineDir = path.resolve(__dirname, '..', '..', '..', 'vn-engine');
const { createRenameExecutor } = require(path.join(engineDir, 'rename-executor.js'));

// Yang dihitung cuma rename yang mendarat DI DALAM folder chapter. Backup dan
// jurnal juga memakai atomicWriteFileSync, dan keduanya harus tetap selesai:
// tanpa itu, yang diuji bukan "mati sesudah target pertama" melainkan "mati
// sebelum sempat menyiapkan apa pun".
let renameKeChapter = 0;
const fsPembunuh = Object.assign({}, fs, {
    renameSync(dari, ke) {
        const hasil = fs.renameSync(dari, ke);
        if (path.resolve(path.dirname(ke)) === path.resolve(chapterDir)) {
            renameKeChapter++;
            if (renameKeChapter === 1) {
                // Tanpa flush, tanpa catatan, tanpa finally.
                process.kill(process.pid, 'SIGKILL');
            }
        }
        return hasil;
    }
});

const layanan = createRenameExecutor({
    visualNovelsRoot: novelsRoot,
    artifactsRoot,
    fsImpl: fsPembunuh,
    newTransactionId: () => 'rn_anak_uji'
});

const snapshot = layanan.readChapterSnapshot({ storyTitle, chapter });
if (!snapshot.ok) {
    console.error('SNAPSHOT_GAGAL ' + JSON.stringify(snapshot.issues));
    process.exit(2);
}

const persiapan = layanan.prepareRenameTransaction({
    snapshot: snapshot.snapshot,
    selection: { kind: 'label', index: 0, name: 'Lama' },
    newName: 'Baru'
});
if (!persiapan.ok) {
    console.error('PERSIAPAN_GAGAL ' + JSON.stringify(persiapan.issues));
    process.exit(3);
}

layanan.applyRenameTransaction(persiapan.transaction);

// Tidak boleh sampai sini: kalau proses masih hidup, target pertama tidak pernah
// diganti dan uji kehilangan proses tidak menguji apa pun.
console.error('TIDAK_MATI');
process.exit(4);
