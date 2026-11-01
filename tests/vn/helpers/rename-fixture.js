// Chapter uji di direktori sementara milik eksekusi test ini.
//
// Tidak satu pun test rename-executor boleh menulis ke novel sungguhan. Yang
// dibuat di sini punya akar sendiri di bawah os.tmpdir(), dan penghapusannya
// dijaga asersi supaya salah tulis path tidak berubah menjadi rm di tempat lain.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { engineDir } = require('./paths');

const { createRenameExecutor } = require(path.join(engineDir, 'rename-executor.js'));

// Naskah kecil dengan keluaran yang bisa dilacak: satu label induk, satu
// keturunan, referensi ke keduanya, satu field asing milik extension, dan satu
// entri ber-ID. Semuanya harus selamat menyeberangi rename.
function naskahDasar() {
    return [
        { type: 'label', name: 'Lama' },
        { type: 'dialogue', text: 'Di blok lama', entryId: 'e_0000000000000001' },
        { type: 'label', name: 'Lama.Anak' },
        { type: 'dialogue', text: 'Di anak', muatanExtension: { versi: 3, data: [1, 2] } },
        { type: 'jump', target: 'Lama.Anak' },
        { type: 'choice', text: 'Ke mana?', choices: [
            { text: 'Induk', jump: 'Lama' },
            { text: 'Tetangga', jump: 'LamaSekali' }
        ] },
        { type: 'label', name: 'LamaSekali' },
        { type: 'dialogue', text: 'Di tetangga' }
    ];
}

function terjemahanDari(dasar, penanda) {
    return dasar.map((entri) => {
        const salinan = JSON.parse(JSON.stringify(entri));
        if (typeof salinan.text === 'string') salinan.text = penanda + ' ' + salinan.text;
        if (Array.isArray(salinan.choices)) {
            salinan.choices = salinan.choices.map((opsi) => {
                const o = JSON.parse(JSON.stringify(opsi));
                if (typeof o.text === 'string') o.text = penanda + ' ' + o.text;
                return o;
            });
        }
        return salinan;
    });
}

function sha(isi) {
    return crypto.createHash('sha256').update(isi).digest('hex');
}

/**
 * Isi sebuah folder beserta sidik jarinya.
 *
 * Membandingkan hash berkas lama saja tidak cukup: berkas yang BERTAMBAH (temp
 * yang tertinggal, backup yang bocor ke pohon novel) dan berkas yang HILANG
 * sama-sama tidak terlihat dari situ.
 */
function inventaris(dir) {
    const hasil = {};
    fs.readdirSync(dir, { withFileTypes: true }).forEach((entri) => {
        const target = path.join(dir, entri.name);
        hasil[entri.name] = entri.isDirectory()
            ? '<folder>' : sha(fs.readFileSync(target)).slice(0, 16);
    });
    return hasil;
}

/**
 * @param {object} t konteks test node:test, dipakai untuk pembersihan
 * @param {{chapter?:string, languages?:string[], indent?:number}} [opsi]
 */
function buatChapterUji(t, opsi = {}) {
    const akar = fs.mkdtempSync(path.join(os.tmpdir(), 'vn-uji-rename-'));
    t.after(() => {
        // Penjaga yang sengaja ada: kalau path-nya pernah salah dirakit, yang
        // dihapus bukan folder sementara ini.
        if (!path.resolve(akar).startsWith(path.resolve(os.tmpdir()))) {
            throw new Error('Folder uji berada di luar tmpdir: ' + akar);
        }
        fs.rmSync(akar, { recursive: true, force: true });
    });

    const novelsRoot = path.join(akar, 'novels');
    const artifactsRoot = path.join(akar, 'artifacts');
    const chapter = opsi.chapter || 'Bab Satu';
    const languages = opsi.languages || ['en', 'ja'];
    const indent = opsi.indent === undefined ? 2 : opsi.indent;

    const bagian = chapter.split('/');
    const chapterDir = path.join(novelsRoot, 'Novel Uji', ...bagian);
    fs.mkdirSync(chapterDir, { recursive: true });
    fs.mkdirSync(artifactsRoot, { recursive: true });

    const dasar = naskahDasar();
    fs.writeFileSync(path.join(chapterDir, 'script.json'), JSON.stringify(dasar, null, indent));
    languages.forEach((kode) => {
        fs.writeFileSync(path.join(chapterDir, 'script.' + kode + '.json'),
            JSON.stringify(terjemahanDari(dasar, '[' + kode.toUpperCase() + ']'), null, indent));
    });
    // Tetangga yang tidak boleh disentuh operasi apa pun.
    fs.writeFileSync(path.join(chapterDir, 'catatan-tetangga.txt'), 'jangan disentuh');

    return {
        akar, novelsRoot, artifactsRoot, chapterDir,
        storyTitle: 'Novel Uji', chapter, languages,
        buatLayanan(tambahan = {}) {
            return createRenameExecutor(Object.assign(
                { visualNovelsRoot: novelsRoot, artifactsRoot }, tambahan));
        },
        jalurDokumen(kode) {
            return path.join(chapterDir, kode ? 'script.' + kode + '.json' : 'script.json');
        },
        bacaDokumen(kode) {
            return JSON.parse(fs.readFileSync(this.jalurDokumen(kode), 'utf8'));
        },
        byteDokumen(kode) {
            return fs.readFileSync(this.jalurDokumen(kode));
        },
        revisiDokumen(kode) {
            return sha(this.byteDokumen(kode));
        },
        inventarisChapter() { return inventaris(chapterDir); },
        inventarisArtefak() { return inventaris(artifactsRoot); },
        /** Snapshot + persiapan sekali jalan untuk kasus yang memang sehat. */
        siapkan(layanan, pilihan = {}) {
            const snap = layanan.readChapterSnapshot({ storyTitle: 'Novel Uji', chapter });
            if (!snap.ok) throw new Error('Snapshot gagal: ' + JSON.stringify(snap.issues));
            return layanan.prepareRenameTransaction({
                snapshot: snap.snapshot,
                selection: pilihan.selection || { kind: 'label', index: 0, name: 'Lama' },
                newName: pilihan.newName || 'Baru'
            });
        }
    };
}

/** fs asli dengan satu operasi yang gagal saat predikat terpenuhi. */
function fsYangGagal(operasi, predikat, kode = 'EIO') {
    let urutan = 0;
    return Object.assign({}, fs, {
        [operasi](...argumen) {
            urutan++;
            if (predikat(argumen, urutan)) {
                const error = new Error('kegagalan disengaja pada ' + operasi);
                error.code = kode;
                throw error;
            }
            return fs[operasi](...argumen);
        }
    });
}

module.exports = {
    naskahDasar,
    terjemahanDari,
    sha,
    inventaris,
    buatChapterUji,
    fsYangGagal
};
