/**
 * update-hashes.js
 * Script untuk memperbarui hash di versions.json setelah pengembangan
 *
 * Jalankan dengan: node update-hashes.js
 *
 * Saat rilis, sesudah ZIP dibangun dan ditandatangani:
 *   node update-hashes.js --full-package dist\Gap-<versi>-win-x64.zip
 * Mengisi app.fullPackage (nama, ukuran, SHA-256) untuk pembaruan penuh otomatis.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const klawSync = require('klaw-sync');
const fullUpdate = require('./vn-engine/full-update');

const VERSIONS_FILE = path.join(__dirname, 'versions.json');

// Ekstensi file yang dikelola updater Tier-1 (kode & konfigurasi teks).
// Aset biner (font/gambar/ico) sengaja TIDAK dikelola di sini — perubahannya
// lewat Tier-2 (download ZIP rilis penuh) supaya download per-file tetap ringan.
const MANAGED_EXTENSIONS = ['.html', '.js', '.css', '.json', '.wgsl', '.md', '.txt'];

// File yang tidak boleh ikut manifest meski ekstensinya cocok.
const ALWAYS_EXCLUDE_FILES = ['versions.json', 'package-lock.json'];

// Fungsi untuk menghitung hash SHA-256
function calculateFileHash(filePath) {
    try {
        if (!fs.existsSync(filePath)) {
            console.log(`File tidak ditemukan: ${filePath}`);
            return null;
        }
        const content = fs.readFileSync(filePath);
        return crypto.createHash('sha256').update(content).digest('hex');
    } catch (e) {
        console.error(`Error membaca file ${filePath}:`, e.message);
        return null;
    }
}

// Normalisasi path relatif ke bentuk forward-slash (POSIX) agar konsisten
// dengan path yang dipakai untuk URL raw.githubusercontent.
function toPosixRelative(absPath) {
    return path.relative(__dirname, absPath).split(path.sep).join('/');
}

// Bangun ulang manifest `files`: hash SHA-256 semua file terkelola.
// excludePaths diambil dari versions.updater.excludePaths (mis. node_modules,
// dist, aset/music, aset/wallpaper, dll) agar konten user tidak ikut.
function buildFilesManifest(versions) {
    const excludePaths = (versions.updater && Array.isArray(versions.updater.excludePaths))
        ? versions.updater.excludePaths.map(p => p.replace(/\\/g, '/'))
        : [];

    const isExcluded = (relPosix) => {
        if (ALWAYS_EXCLUDE_FILES.includes(relPosix)) return true;
        return excludePaths.some(ex => relPosix === ex || relPosix.startsWith(ex + '/'));
    };

    const entries = klawSync(__dirname, {
        nodir: true,
        // Buang seluruh isi folder yang dikecualikan sedini mungkin (lebih cepat).
        filter: (item) => {
            const relPosix = toPosixRelative(item.path);
            return !isExcluded(relPosix);
        }
    });

    const files = {};
    let count = 0;
    for (const item of entries) {
        const relPosix = toPosixRelative(item.path);
        const ext = path.extname(relPosix).toLowerCase();
        if (!MANAGED_EXTENSIONS.includes(ext)) continue;
        if (isExcluded(relPosix)) continue;

        const hash = calculateFileHash(item.path);
        if (hash) {
            files[relPosix] = hash;
            count++;
        }
    }

    // Urutkan key agar diff git pada versions.json stabil & mudah dibaca.
    const sorted = {};
    for (const key of Object.keys(files).sort()) sorted[key] = files[key];

    console.log(`\nManifest 'files': ${count} file terkelola di-hash.`);
    return sorted;
}

// Main
function main() {
    console.log('Update Hash Tool\n');
    console.log('Membaca versions.json...');

    // Baca versions.json
    let versions;
    try {
        versions = JSON.parse(fs.readFileSync(VERSIONS_FILE, 'utf-8'));
    } catch (e) {
        console.error('Gagal membaca versions.json:', e.message);
        process.exit(1);
    }

    // Update hash untuk setiap komponen
    console.log('\nMemperbarui hash komponen:\n');

    let updated = 0;
    for (const [name, info] of Object.entries(versions.components || {})) {
        const filePath = path.join(__dirname, info.file);
        const newHash = calculateFileHash(filePath);

        if (newHash) {
            const oldHash = info.hash || '(tidak ada)';
            const changed = oldHash !== newHash;

            versions.components[name].hash = newHash;

            if (changed) {
                console.log(`  ok ${name}`);
                console.log(`    File: ${info.file}`);
                console.log(`    Old:  ${oldHash.substring(0, 16)}...`);
                console.log(`    New:  ${newHash.substring(0, 16)}...`);
                console.log('');
                updated++;
            } else {
                console.log(`  ○ ${name} (tidak berubah)`);
            }
        }
    }

    // Bangun ulang manifest `files` (daftar lengkap file terkelola + hash).
    // Ini yang dipakai updater untuk mendeteksi file mana yang berubah/ditambah/dihapus.
    console.log('\nMembangun manifest files lengkap...');
    versions.files = buildFilesManifest(versions);

    dropStaleFullPackage(versions);

    // Simpan kembali
    console.log('\nMenyimpan versions.json...');
    try {
        fs.writeFileSync(VERSIONS_FILE, JSON.stringify(versions, null, 4), 'utf-8');
        console.log(`\nSelesai! ${updated} komponen diperbarui.`);
    } catch (e) {
        console.error('Gagal menyimpan versions.json:', e.message);
        process.exit(1);
    }
}

// app.fullPackage milik versi/build lain pasti menunjuk ZIP lama. Dibuang di sini
// supaya rilis yang lupa diisi ulang jatuh ke jalur unduh manual dengan jelas,
// bukan menawarkan pemasangan otomatis yang gagal di tengah jalan.
function dropStaleFullPackage(versions) {
    const app = versions.app || {};
    const fp = app.fullPackage;
    if (fp && (fp.version !== app.version || Number(fp.build) !== Number(app.build))) {
        console.log(`\napp.fullPackage (${fp.asset}) milik rilis lain, dibuang.`);
        delete app.fullPackage;
    }
    if (!app.fullPackage) {
        console.log('\nSesudah ZIP rilis dibangun dan ditandatangani, isi paket lengkapnya dengan:');
        console.log('  node update-hashes.js --full-package dist\\Gap-' + app.version + '-win-x64.zip');
    }
}

// ZIP memuat versions.json, jadi hash ZIP baru diketahui sesudah ZIP jadi. Nilai
// yang ditulis di sini memang tidak ikut masuk ZIP; updater membacanya dari
// manifest di ref tag. Karena itu ZIP-nya diperiksa dulu: versi, build, dan daftar
// hash berkas di dalamnya harus sama persis dengan versions.json di repo, kalau
// tidak ZIP itu dibangun dari pohon kerja yang lain.
async function fillFullPackage(zipArg, versionsFile = VERSIONS_FILE) {
    const zipPath = path.resolve(zipArg);
    const versions = JSON.parse(fs.readFileSync(versionsFile, 'utf-8'));
    const app = versions.app || {};

    const inspected = fullUpdate.inspectPackageZip(zipPath);
    const pkgApp = (inspected.manifest && inspected.manifest.app) || {};
    if (pkgApp.version !== app.version || Number(pkgApp.build) !== Number(app.build)) {
        throw new Error(`ZIP berisi ${pkgApp.version} build ${pkgApp.build}, versions.json di repo ${app.version} build ${app.build}. Bangun ulang ZIP-nya.`);
    }
    if (JSON.stringify(inspected.manifest.files || {}) !== JSON.stringify(versions.files || {})) {
        throw new Error('Daftar hash berkas di dalam ZIP berbeda dari versions.json. ZIP dibangun sebelum update-hashes terakhir; bangun ulang ZIP-nya.');
    }

    const fullPackage = {
        asset: path.basename(zipPath),
        size: fs.statSync(zipPath).size,
        sha256: await fullUpdate.sha256File(zipPath),
        unpackedSize: inspected.unpackedSize,
        version: app.version,
        build: Number(app.build)
    };
    const check = fullUpdate.readFullPackageMeta({ app: { ...app, fullPackage } });
    if (!check.ok) throw new Error(check.reason);

    versions.app.fullPackage = fullPackage;
    fs.writeFileSync(versionsFile, JSON.stringify(versions, null, 4), 'utf-8');
    console.log(`app.fullPackage diisi dari ${fullPackage.asset}:`);
    console.log(`  ukuran       ${fullPackage.size} byte (${inspected.entryCount} entri, ${fullPackage.unpackedSize} byte terurai)`);
    console.log(`  sha256       ${fullPackage.sha256}`);
    console.log(`  folder atas  ${inspected.top}/`);
    if (!app.requiresFullUpdate) {
        console.log('  catatan      requiresFullUpdate false: pemasang yang sudah kompatibel tetap memakai Tier-1.');
    }
}

if (require.main === module) {
    const at = process.argv.indexOf('--full-package');
    if (at !== -1) {
        const zipArg = process.argv[at + 1];
        if (!zipArg) {
            console.error('Pakai: node update-hashes.js --full-package <berkas ZIP rilis>');
            process.exit(1);
        }
        fillFullPackage(zipArg).catch((e) => {
            console.error('Gagal mengisi app.fullPackage:', e.message);
            process.exit(1);
        });
    } else {
        main();
    }
}

module.exports = { buildFilesManifest, dropStaleFullPackage, fillFullPackage };
