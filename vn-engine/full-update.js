// =============================================
// full-update.js: pembaruan penuh (Tier-2) dari ZIP rilis
// ---------------------------------------------
// Tier-1 (updater.js) cuma menambal berkas teks di resources/app. Begitu rilis
// mengganti biner Electron atau node_modules, satu-satunya jalan adalah memasang
// ulang seluruh folder aplikasi. Modul ini mengerjakannya tanpa pengguna harus
// mengekstrak ZIP dan menyalin folder data sendiri.
//
// Alurnya dua babak, dan batasnya penting:
//   1. Persiapan, aplikasi masih hidup: cari aset ZIP lewat GitHub Releases API
//      pada tag rilis, unduh ke `<induk>\.gap-update\download`, cocokkan SHA-256
//      dengan `app.fullPackage` di manifest ref tag, ekstrak ke `.gap-update\new`.
//      Semua ini boleh gagal kapan saja; folder aplikasi belum disentuh.
//   2. Serah terima, saat aplikasi keluar: skrip PowerShell pembantu menunggu
//      proses aplikasi mati, MEMINDAHKAN folder data pengguna ke versi baru,
//      menukar folder (lama jadi `.gap-update\previous`), menjalankan Gap.exe baru,
//      dan mengembalikan semuanya kalau versi baru tidak memberi tanda siap.
//
// state.json di folder kerja adalah satu-satunya sumber kebenaran tentang di mana
// data pengguna sedang berada. Apa pun yang menghapus isi folder kerja WAJIB
// membaca statusnya dulu (lihat RESETTABLE_STATUSES).
// =============================================

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const zlib = require('zlib');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const { spawnSync, execFile } = require('child_process');

// ============================================================================
// 1. KONSTANTA DAN STATUS
// Nama folder kerja sengaja pendek: ZIP rilis memuat jalur relatif sampai 164
// karakter, dan setiap karakter di depan `new\Gap-win32-x64\` memakan sisa batas
// 260 karakter yang masih dipakai sebagian perkakas Windows.
// ============================================================================

const WORK_DIR_NAME = '.gap-update';
const STATE_FILE = 'state.json';
const LAST_RESULT_FILE = 'last-result.json';
const STARTED_FLAG_FILE = 'started.flag';
const HELPER_LOG_FILE = 'helper.log';
const APP_SUBDIR = path.join('resources', 'app');
const PACKAGE_EXE = 'Gap.exe';
const REQUIRED_PACKAGE_FILES = ['Gap.exe', 'Gap.exe.sig'];
const USER_AGENT = 'gap-vn-music-player-updater';

// Folder data yang selalu dibawa, apa pun isi excludePaths. Kalau manifest suatu
// hari kehilangan salah satu entri ini, data pengguna akan tertinggal di folder
// backup lalu ikut terhapus saat backup dibersihkan. Daftar tetap ini pagarnya.
const CORE_CARRY_PATHS = [
    'aset/music',
    'aset/wallpaper',
    'aset/save',
    'aset/character',
    'aset/game/visual_novels'
];

// Lokasi lama media GIF. main.js menyalinnya ke userData saat start, tapi
// pemasang yang belum pernah menjalankan migrasi itu masih punya isinya di sini.
const LEGACY_CARRY_PATHS = ['aset/gif-storage'];

// Ruang cadangan di atas ukuran ZIP + hasil ekstrak, supaya disk tidak dibuat
// penuh sampai byte terakhir oleh pembaruan.
const DISK_MARGIN_BYTES = 128 * 1024 * 1024;

const DEFAULT_TIMEOUTS = {
    waitExitSeconds: 120,
    startTimeoutSeconds: 120,
    renameRetrySeconds: 30
};

// Status yang menjamin folder kerja TIDAK memuat data pengguna, jadi isinya boleh
// dibuang. Status lain (waiting, moving-data, swapping, swapped, rollback-failed)
// berarti skrip pembantu sedang jalan atau data sedang di tengah jalan.
const RESETTABLE_STATUSES = new Set(['preparing', 'prepared', 'aborted', 'rolled-back', 'committed']);
const IN_FLIGHT_STATUSES = new Set(['handover', 'waiting', 'moving-data', 'swapping', 'swapped']);

// Rentang setelah status `handover` ditulis yang dianggap skrip pembantu masih
// mungkin baru mulai. Lewat dari ini dan proses lamanya sudah mati, berarti
// skripnya tidak pernah berjalan.
const STALE_HANDOVER_MS = 2 * 60 * 1000;

function abortError() {
    const err = new Error('Dibatalkan');
    err.code = 'ABORTED';
    return err;
}

function isAbortError(err) {
    return !!err && (err.code === 'ABORTED' || err.code === 'ABORT_ERR' || err.name === 'AbortError');
}

function samePath(a, b) {
    if (!a || !b) return false;
    const ra = path.resolve(String(a));
    const rb = path.resolve(String(b));
    return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

function isInside(child, parent) {
    const rel = path.relative(path.resolve(parent), path.resolve(child));
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function fileSize(p) {
    try { return fs.statSync(p).size; } catch (e) { return -1; }
}

function isFile(p) {
    try { return fs.statSync(p).isFile(); } catch (e) { return false; }
}

function isDir(p) {
    try { return fs.statSync(p).isDirectory(); } catch (e) { return false; }
}

function delay(ms, signal) {
    return new Promise((resolve, reject) => {
        if (signal && signal.aborted) return reject(abortError());
        const onAbort = () => { clearTimeout(timer); reject(abortError()); };
        const timer = setTimeout(() => {
            if (signal) signal.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
}

function throttle(fn, ms) {
    let last = 0;
    return (payload, force) => {
        const now = Date.now();
        if (force || now - last >= ms) {
            last = now;
            fn(payload);
        }
    };
}

// ============================================================================
// 2. MANIFEST DAN SUSUNAN FOLDER
// `app.fullPackage` dibaca dari manifest REMOTE pada ref tag. Salinan di folder
// aplikasi yang terpasang selalu tertinggal satu langkah (ZIP-nya dibangun
// sebelum hash ZIP itu sendiri diketahui), jadi jangan pernah dipakai.
// ============================================================================

function readFullPackageMeta(manifest) {
    const fp = manifest && manifest.app && manifest.app.fullPackage;
    if (!fp || typeof fp !== 'object') {
        return { ok: false, reason: 'Rilis ini belum mencantumkan paket lengkap untuk pemasangan otomatis.' };
    }
    const asset = String(fp.asset || '');
    const size = Number(fp.size);
    const sha256 = String(fp.sha256 || '').toLowerCase();
    const unpackedSize = Number(fp.unpackedSize);
    // Nama aset dipakai sebagai nama berkas di disk, jadi pemisah folder dilarang.
    if (!/^[A-Za-z0-9._+-]+\.zip$/i.test(asset)) {
        return { ok: false, reason: 'Nama paket lengkap di manifest rilis tidak valid.' };
    }
    if (!Number.isSafeInteger(size) || size <= 0) {
        return { ok: false, reason: 'Ukuran paket lengkap di manifest rilis tidak valid.' };
    }
    if (!/^[0-9a-f]{64}$/.test(sha256)) {
        return { ok: false, reason: 'Sidik SHA-256 paket lengkap di manifest rilis tidak valid.' };
    }
    // Entri yang terbawa dari rilis sebelumnya (lupa menjalankan --full-package)
    // menunjuk ZIP versi lama. Lebih baik langsung ke jalur manual daripada
    // menawarkan tombol yang pasti gagal di tengah jalan.
    const appVersion = manifest.app.version;
    if (fp.version !== undefined && String(fp.version) !== String(appVersion)) {
        return { ok: false, reason: 'Paket lengkap di manifest rilis milik versi lain.' };
    }
    return {
        ok: true,
        value: {
            asset,
            size,
            sha256,
            unpackedSize: Number.isSafeInteger(unpackedSize) && unpackedSize > 0 ? unpackedSize : 0
        }
    };
}

// Bentuk panjang dan kanonis. process.execPath bisa berbentuk nama pendek 8.3
// (C:\Users\NAMA~1\...) kalau aplikasi dibuka lewat jalur pendek, sedangkan
// Get-Process di skrip pembantu selalu melaporkan bentuk panjang. Tanpa ini
// pencocokan proses milik folder aplikasi meleset diam-diam.
function canonicalPath(p) {
    try { return fs.realpathSync.native(p); } catch (e) { return path.resolve(p); }
}

// Susunan rilis: `<folder pasang>\Gap.exe` dan kode di `<folder pasang>\resources\app`
// (tanpa ASAR). Di luar susunan itu, menukar folder bisa menyapu sesuatu yang
// bukan milik aplikasi, jadi lebih baik menolak.
function resolveInstallLayout({ appDir, execPath, isPackaged, platform }) {
    if (platform !== 'win32') {
        return { ok: false, reason: 'Pemasangan otomatis saat ini hanya tersedia di Windows.' };
    }
    if (!isPackaged) {
        return { ok: false, reason: 'Pemasangan otomatis hanya berjalan pada aplikasi hasil rilis, bukan saat dijalankan dari kode sumber.' };
    }
    const installDir = canonicalPath(path.dirname(path.resolve(execPath)));
    const expectedAppDir = path.join(installDir, APP_SUBDIR);
    if (!samePath(canonicalPath(appDir), expectedAppDir)) {
        return { ok: false, reason: 'Susunan folder aplikasi tidak dikenali, jadi pemasangan otomatis tidak dapat dipakai.' };
    }
    const parentDir = path.dirname(installDir);
    if (samePath(parentDir, installDir)) {
        return { ok: false, reason: 'Aplikasi yang dipasang langsung di akar drive tidak dapat diperbarui otomatis.' };
    }
    const workDir = path.join(parentDir, WORK_DIR_NAME);
    return {
        ok: true,
        installDir,
        installName: path.basename(installDir),
        parentDir,
        appDir: expectedAppDir,
        workDir,
        statePath: path.join(workDir, STATE_FILE),
        lastResultPath: path.join(workDir, LAST_RESULT_FILE),
        startedFlag: path.join(workDir, STARTED_FLAG_FILE),
        logPath: path.join(workDir, HELPER_LOG_FILE),
        downloadDir: path.join(workDir, 'download'),
        extractDir: path.join(workDir, 'new'),
        backupDir: path.join(workDir, 'previous'),
        packageDataDir: path.join(workDir, 'package-data')
    };
}

function normalizeCarryPath(p) {
    if (typeof p !== 'string') return null;
    const clean = p.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!clean || /^[A-Za-z]:/.test(clean)) return null;
    const parts = clean.split('/');
    if (parts.some((s) => !s || s === '.' || s === '..')) return null;
    return parts.join('/');
}

// Folder di bawah `aset/` yang dikecualikan dari manifest dianggap milik instalasi
// lokal, jadi ikut pindah. Entri lain di excludePaths (node_modules, dist, tests,
// .git) adalah artefak build dan harus datang baru.
//
// Entri yang berupa BERKAS tidak dibawa walau ada di bawah `aset/`. Contohnya
// aset/konten/about-chocomint.html: dikecualikan karena tidak ada di repo, tapi
// ikut di ZIP rilis. Membawa salinan lama berarti konten itu membeku di versi
// pertama yang pernah dipasang.
function collectCarryPaths(localManifest, appDir) {
    const exclude = (localManifest && localManifest.updater && Array.isArray(localManifest.updater.excludePaths))
        ? localManifest.updater.excludePaths
        : [];
    const fromManifest = exclude.map(normalizeCarryPath).filter((p) => p && p.startsWith('aset/'));
    const unique = Array.from(new Set([...CORE_CARRY_PATHS, ...LEGACY_CARRY_PATHS, ...fromManifest]))
        .filter((p) => !appDir || !isFile(path.join(appDir, ...p.split('/'))));
    // Jalur bersarang dibuang: memindahkan induknya sudah membawa anaknya, dan
    // memindahkan anaknya duluan akan membuat induknya pindah tanpa isi itu.
    return unique.filter((p) => !unique.some((q) => q !== p && p.startsWith(q + '/')));
}

function describeFullInstall({ manifest, layout, usedRelease }) {
    const meta = readFullPackageMeta(manifest);
    if (!layout || !layout.ok) {
        return { available: false, reason: layout ? layout.reason : 'Susunan folder aplikasi belum diketahui.' };
    }
    if (!usedRelease) {
        return { available: false, reason: 'Informasi rilis dari GitHub tidak dapat dibaca, jadi paket lengkap tidak dapat diverifikasi.' };
    }
    if (!meta.ok) return { available: false, reason: meta.reason };
    return { available: true, reason: '', asset: meta.value.asset, size: meta.value.size };
}

// ============================================================================
// 3. STATE DI FOLDER KERJA
// Ditulis atomik (berkas sementara lalu rename) karena dibaca bergantian oleh
// aplikasi dan skrip pembantu. Berkas rusak dibaca sebagai "tidak ada state",
// dan pemanggil memperlakukan itu sebagai sisa tak dikenal, bukan izin menghapus.
// ============================================================================

function readState(statePath) {
    try {
        const text = fs.readFileSync(statePath, 'utf8').replace(/^\uFEFF/, '');
        const parsed = JSON.parse(text);
        return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (e) {
        return null;
    }
}

function renameWithRetry(from, to, attempts = 10) {
    for (let i = 1; ; i++) {
        try {
            fs.renameSync(from, to);
            return;
        } catch (e) {
            // EPERM/EBUSY di Windows biasanya cuma pembaca lain yang sedang
            // membuka berkas tujuan sesaat.
            if (i >= attempts || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
            const until = Date.now() + 50 * i;
            while (Date.now() < until) { /* tunggu sebentar, sinkron */ }
        }
    }
}

function writeState(statePath, state) {
    const next = { ...state, updatedAt: new Date().toISOString() };
    const tmp = `${statePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
    renameWithRetry(tmp, statePath);
    return next;
}

function isPidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (e) {
        return e.code === 'EPERM';
    }
}

// Status `handover` yang sudah lama dan prosesnya sudah mati berarti skrip
// pembantu tidak pernah jalan (PowerShell diblokir, misalnya). Tidak ada data
// yang dipindahkan sebelum skrip menulis `moving-data`, jadi aman diturunkan.
function isStaleHandover(state, now = Date.now()) {
    if (!state || state.status !== 'handover') return false;
    const at = Date.parse(state.updatedAt || '');
    if (Number.isFinite(at) && now - at < STALE_HANDOVER_MS) return false;
    return !isPidAlive(Number(state.appPid));
}

// Dipanggil sebelum persiapan baru. Mengembalikan state lama kalau isi folder
// kerja boleh dibuang, atau alasan penolakan kalau tidak.
function assessWorkDir(layout) {
    const state = readState(layout.statePath);
    let entries = [];
    try { entries = fs.readdirSync(layout.workDir); } catch (e) { entries = []; }
    const known = new Set(['download', HELPER_LOG_FILE, LAST_RESULT_FILE]);
    const leftovers = entries.filter((n) => !known.has(n) && n !== STATE_FILE && !n.endsWith('.tmp'));

    if (!state) {
        if (!leftovers.length) return { ok: true, state: null };
        return {
            ok: false,
            reason: `Folder ${layout.workDir} berisi sisa pembaruan yang tidak dikenali. `
                + 'Periksa isinya, pindahkan berkas Anda bila ada, lalu hapus folder itu.'
        };
    }
    if (!samePath(state.installDir, layout.installDir)) {
        return {
            ok: false,
            reason: `Folder ${layout.workDir} sedang dipakai pembaruan untuk instalasi lain (${state.installDir}).`
        };
    }
    if (RESETTABLE_STATUSES.has(state.status) || isStaleHandover(state)) return { ok: true, state };
    return {
        ok: false,
        reason: `Pembaruan sebelumnya belum selesai (status: ${state.status}). Catatannya ada di ${layout.logPath}.`
    };
}

async function removeEntries(dir, names) {
    for (const name of names) {
        const target = path.join(dir, name);
        if (!isInside(target, dir)) continue;
        await fs.promises.rm(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    }
}

// Buang isi folder kerja kecuali unduhan (yang masih bisa dipakai lagi kalau
// asetnya sama) dan state. Dipanggil hanya setelah assessWorkDir mengizinkan.
async function resetWorkDir(layout, keepAsset) {
    let entries = [];
    try { entries = fs.readdirSync(layout.workDir); } catch (e) { return; }
    const drop = entries.filter((n) => n !== 'download' && n !== STATE_FILE && n !== HELPER_LOG_FILE);
    await removeEntries(layout.workDir, drop);
    try {
        const downloads = fs.readdirSync(layout.downloadDir);
        const stale = downloads.filter((n) => n !== keepAsset && n !== keepAsset + '.part');
        await removeEntries(layout.downloadDir, stale);
    } catch (e) { /* belum ada folder unduhan */ }
}

// ============================================================================
// 4. JARINGAN
// Satu pintu untuk JSON API dan unduhan. http: hanya dibuka lewat allowHttp,
// dipakai test dengan server lokal; jalur produksi selalu https.
// ============================================================================

function openUrl(url, { headers = {}, allowHttp = false, signal, timeoutMs = 30000, maxRedirects = 5 } = {}) {
    return new Promise((resolve, reject) => {
        let settled = false;
        const fail = (err) => {
            if (settled) return;
            settled = true;
            reject(err);
        };
        const visit = (current, redirectsLeft) => {
            let target;
            try { target = new URL(current); } catch (e) { return fail(new Error('Alamat unduhan tidak valid.')); }
            const lib = target.protocol === 'https:' ? https
                : (target.protocol === 'http:' && allowHttp ? http : null);
            if (!lib) return fail(new Error(`Protokol ${target.protocol} tidak diizinkan untuk pembaruan.`));

            const req = lib.get(target, { headers: { 'User-Agent': USER_AGENT, ...headers } }, (res) => {
                if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                    res.resume();
                    if (redirectsLeft <= 0) return fail(new Error('Terlalu banyak redirect.'));
                    return visit(new URL(res.headers.location, target).toString(), redirectsLeft - 1);
                }
                if (signal) {
                    const onAbort = () => res.destroy(abortError());
                    signal.addEventListener('abort', onAbort, { once: true });
                    res.once('close', () => signal.removeEventListener('abort', onAbort));
                }
                settled = true;
                resolve(res);
            });
            // Berlaku juga selama badan respons mengalir: koneksi yang diam 30 detik
            // di tengah unduhan diputus dan dicoba lagi, bukan ditunggu selamanya.
            req.setTimeout(timeoutMs, () => {
                const err = new Error('Koneksi tidak merespons.');
                err.code = 'ETIMEDOUT';
                req.destroy(err);
            });
            req.on('error', fail);
            if (signal) {
                if (signal.aborted) req.destroy(abortError());
                else signal.addEventListener('abort', () => req.destroy(abortError()), { once: true });
            }
        };
        visit(url, maxRedirects);
    });
}

async function fetchJson(url, opts = {}) {
    const res = await openUrl(url, { ...opts, headers: { Accept: 'application/vnd.github+json' } });
    if (res.statusCode !== 200) {
        res.resume();
        const err = new Error(`HTTP ${res.statusCode} dari ${url}`);
        err.statusCode = res.statusCode;
        throw err;
    }
    const chunks = [];
    for await (const chunk of res) chunks.push(chunk);
    try {
        return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch (e) {
        throw new Error('Jawaban GitHub bukan JSON yang valid.');
    }
}

async function findReleaseAsset({ cfg, tag, assetName, allowHttp, signal }) {
    const url = `${cfg.apiBase}/repos/${cfg.owner}/${cfg.repo}/releases/tags/${encodeURIComponent(tag)}`;
    let release;
    try {
        release = await fetchJson(url, { allowHttp, signal });
    } catch (e) {
        if (isAbortError(e)) throw e;
        if (e.statusCode === 404) throw new Error(`Rilis ${tag} tidak ditemukan di GitHub.`);
        throw new Error(`Informasi rilis ${tag} gagal diambil: ${e.message}`);
    }
    const assets = Array.isArray(release && release.assets) ? release.assets : [];
    const asset = assets.find((a) => a && a.name === assetName);
    if (!asset || !asset.browser_download_url) {
        throw new Error(`Berkas ${assetName} tidak ditemukan pada rilis ${tag}.`);
    }
    return { url: String(asset.browser_download_url), size: Number(asset.size) || 0 };
}

// Unduh dengan lanjutan (Range). Sisa `.part` dari percobaan yang putus tidak
// dibuang: koneksi rumahan yang putus di 150 MB tidak perlu mengulang dari nol.
async function downloadWithResume({
    url, dest, expectedSize, onProgress = () => {}, signal, allowHttp,
    maxAttempts = 5, retryDelayMs = 1000, timeoutMs = 30000
}) {
    const part = dest + '.part';
    let attempt = 0;
    let lastError = null;

    for (;;) {
        if (signal && signal.aborted) throw abortError();
        let have = Math.max(0, fileSize(part));
        if (have > expectedSize) {
            fs.rmSync(part, { force: true });
            have = 0;
        }
        if (have === expectedSize) break;
        if (attempt >= maxAttempts) {
            throw new Error(`Unduhan terputus berulang kali: ${lastError ? lastError.message : 'tanpa keterangan'}`);
        }
        attempt++;

        try {
            const headers = { Accept: 'application/octet-stream' };
            if (have > 0) headers.Range = `bytes=${have}-`;
            const res = await openUrl(url, { headers, allowHttp, signal, timeoutMs });

            let append = false;
            if (res.statusCode === 206 && have > 0) {
                const m = /^bytes (\d+)-/.exec(String(res.headers['content-range'] || ''));
                if (!m || Number(m[1]) !== have) {
                    res.resume();
                    fs.rmSync(part, { force: true });
                    throw new Error('Server melanjutkan unduhan dari posisi yang salah.');
                }
                append = true;
            } else if (res.statusCode === 416) {
                res.resume();
                fs.rmSync(part, { force: true });
                throw new Error('Server menolak melanjutkan unduhan.');
            } else if (res.statusCode !== 200) {
                res.resume();
                const err = new Error(`HTTP ${res.statusCode} saat mengunduh paket.`);
                err.retriable = res.statusCode >= 500 || res.statusCode === 408 || res.statusCode === 429;
                throw err;
            }

            let received = append ? have : 0;
            const report = throttle(onProgress, 200);
            report({ phase: 'download', received, total: expectedSize, resumed: append, attempt }, true);
            const meter = new Transform({
                transform(chunk, enc, cb) {
                    received += chunk.length;
                    if (received > expectedSize) {
                        cb(new Error('Unduhan lebih besar dari ukuran di manifest rilis.'));
                        return;
                    }
                    report({ phase: 'download', received, total: expectedSize, resumed: append, attempt });
                    cb(null, chunk);
                }
            });
            await pipeline(res, meter, fs.createWriteStream(part, { flags: append ? 'a' : 'w' }));
            report({ phase: 'download', received, total: expectedSize, resumed: append, attempt }, true);
        } catch (e) {
            if (isAbortError(e) || (signal && signal.aborted)) throw abortError();
            lastError = e;
            if (e.retriable === false) throw e;
            if (attempt >= maxAttempts) continue;
            onProgress({ phase: 'retry', attempt, maxAttempts, message: e.message });
            await delay(retryDelayMs * Math.pow(2, attempt - 1), signal);
        }
    }
    renameWithRetry(part, dest);
}

async function sha256File(filePath) {
    const hash = crypto.createHash('sha256');
    await pipeline(fs.createReadStream(filePath), new Transform({
        transform(chunk, enc, cb) { hash.update(chunk); cb(); }
    }));
    return hash.digest('hex');
}

function getFreeBytes(dir) {
    const s = fs.statfsSync(dir);
    return Number(s.bavail) * Number(s.bsize);
}

// ============================================================================
// 5. ZIP
// Dibaca sendiri lewat central directory + zlib, tanpa dependensi dan tanpa
// PowerShell. Alasannya jalur panjang: Expand-Archive dan ZipFile di Windows
// PowerShell 5.1 masih tunduk pada batas 260 karakter, sementara fs Node tidak.
// Semua jalur entri divalidasi SEBELUM satu berkas pun ditulis.
// ============================================================================

const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;
const SMALL_ENTRY_BYTES = 8 * 1024 * 1024;

function readExactly(fd, buffer, position) {
    let offset = 0;
    while (offset < buffer.length) {
        const n = fs.readSync(fd, buffer, offset, buffer.length - offset, position + offset);
        if (n <= 0) throw new Error('ZIP terpotong.');
        offset += n;
    }
    return buffer;
}

function readZipDirectory(zipPath) {
    const fd = fs.openSync(zipPath, 'r');
    try {
        const fileLength = fs.fstatSync(fd).size;
        const tailLength = Math.min(fileLength, 22 + 0xFFFF);
        const tailStart = fileLength - tailLength;
        const tail = readExactly(fd, Buffer.alloc(tailLength), tailStart);

        let eocd = -1;
        for (let i = tailLength - 22; i >= 0; i--) {
            if (tail.readUInt32LE(i) === SIG_EOCD) { eocd = i; break; }
        }
        if (eocd < 0) throw new Error('Berkas bukan ZIP yang valid.');

        let count = tail.readUInt16LE(eocd + 10);
        let cdSize = tail.readUInt32LE(eocd + 12);
        let cdOffset = tail.readUInt32LE(eocd + 16);
        if (count === 0xFFFF || cdSize === 0xFFFFFFFF || cdOffset === 0xFFFFFFFF) {
            const locatorPos = tailStart + eocd - 20;
            const locator = readExactly(fd, Buffer.alloc(20), locatorPos);
            if (locator.readUInt32LE(0) !== SIG_ZIP64_LOCATOR) throw new Error('Penanda ZIP64 tidak ditemukan.');
            const record = readExactly(fd, Buffer.alloc(56), Number(locator.readBigUInt64LE(8)));
            if (record.readUInt32LE(0) !== SIG_ZIP64_EOCD) throw new Error('Akhir direktori ZIP64 rusak.');
            count = Number(record.readBigUInt64LE(32));
            cdSize = Number(record.readBigUInt64LE(40));
            cdOffset = Number(record.readBigUInt64LE(48));
        }
        if (cdOffset + cdSize > fileLength) throw new Error('Direktori ZIP melewati ukuran berkas.');

        const cd = readExactly(fd, Buffer.alloc(cdSize), cdOffset);
        const entries = [];
        let p = 0;
        for (let n = 0; n < count; n++) {
            if (p + 46 > cd.length || cd.readUInt32LE(p) !== SIG_CENTRAL) {
                throw new Error('Direktori ZIP rusak.');
            }
            const flags = cd.readUInt16LE(p + 8);
            const method = cd.readUInt16LE(p + 10);
            const crc = cd.readUInt32LE(p + 16);
            let compressedSize = cd.readUInt32LE(p + 20);
            let size = cd.readUInt32LE(p + 24);
            const nameLength = cd.readUInt16LE(p + 28);
            const extraLength = cd.readUInt16LE(p + 30);
            const commentLength = cd.readUInt16LE(p + 32);
            let localOffset = cd.readUInt32LE(p + 42);
            const rawName = cd.subarray(p + 46, p + 46 + nameLength);
            // Bit 11 = nama UTF-8. Tanpa bit itu pembuatnya memakai code page OEM;
            // latin1 cuma pendekatan, cukup untuk nama ASCII yang dipakai rilis.
            const name = rawName.toString((flags & 0x800) ? 'utf8' : 'latin1');

            if (size === 0xFFFFFFFF || compressedSize === 0xFFFFFFFF || localOffset === 0xFFFFFFFF) {
                let e = p + 46 + nameLength;
                const end = e + extraLength;
                while (e + 4 <= end) {
                    const id = cd.readUInt16LE(e);
                    const len = cd.readUInt16LE(e + 2);
                    if (id === 0x0001) {
                        let q = e + 4;
                        if (size === 0xFFFFFFFF) { size = Number(cd.readBigUInt64LE(q)); q += 8; }
                        if (compressedSize === 0xFFFFFFFF) { compressedSize = Number(cd.readBigUInt64LE(q)); q += 8; }
                        if (localOffset === 0xFFFFFFFF) { localOffset = Number(cd.readBigUInt64LE(q)); }
                        break;
                    }
                    e += 4 + len;
                }
            }

            const normalized = name.replace(/\\/g, '/');
            entries.push({
                name: normalized,
                isDirectory: normalized.endsWith('/'),
                flags,
                method,
                crc,
                compressedSize,
                size,
                localOffset
            });
            p += 46 + nameLength + extraLength + commentLength;
        }
        return { entries, fileLength };
    } finally {
        fs.closeSync(fd);
    }
}

// null kalau jalurnya bisa keluar dari folder tujuan (zip-slip) atau memakai
// karakter yang di Windows berarti hal lain (`:` membuka alternate data stream).
function safeEntryParts(name) {
    const clean = String(name || '').replace(/\\/g, '/');
    if (!clean || clean.startsWith('/') || /^[A-Za-z]:/.test(clean)) return null;
    const parts = clean.split('/').filter((s) => s !== '');
    if (!parts.length) return null;
    if (parts.some((s) => s === '.' || s === '..' || /[<>:"|?*\x00-\x1f]/.test(s))) return null;
    return parts;
}

function localDataOffset(fd, entry) {
    const header = readExactly(fd, Buffer.alloc(30), entry.localOffset);
    if (header.readUInt32LE(0) !== SIG_LOCAL) throw new Error(`Header lokal ZIP rusak: ${entry.name}`);
    return entry.localOffset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
}

function assertEntryIntegrity(entry, length, crc) {
    if (length !== entry.size) throw new Error(`Ukuran ${entry.name} tidak sesuai isi ZIP.`);
    if ((crc >>> 0) !== entry.crc) throw new Error(`CRC ${entry.name} tidak cocok.`);
}

function readZipEntry(zipPath, entry) {
    if (entry.method !== 0 && entry.method !== 8) throw new Error(`Metode kompresi ${entry.method} tidak didukung.`);
    const fd = fs.openSync(zipPath, 'r');
    try {
        const start = localDataOffset(fd, entry);
        const raw = readExactly(fd, Buffer.alloc(entry.compressedSize), start);
        const data = entry.method === 8 ? zlib.inflateRawSync(raw) : raw;
        assertEntryIntegrity(entry, data.length, zlib.crc32(data));
        return data;
    } finally {
        fs.closeSync(fd);
    }
}

async function extractZip(zipPath, destDir, { onProgress = () => {}, signal } = {}) {
    const { entries } = readZipDirectory(zipPath);
    const plan = entries.map((entry) => {
        const parts = safeEntryParts(entry.name);
        if (!parts) throw new Error(`Paket memuat jalur yang tidak aman: ${entry.name}`);
        if (!entry.isDirectory && (entry.flags & 0x1)) throw new Error(`Paket memuat berkas terenkripsi: ${entry.name}`);
        if (!entry.isDirectory && entry.method !== 0 && entry.method !== 8) {
            throw new Error(`Metode kompresi ${entry.method} tidak didukung: ${entry.name}`);
        }
        return { entry, target: path.join(destDir, ...parts) };
    });
    const total = entries.reduce((sum, e) => sum + (e.isDirectory ? 0 : e.size), 0);
    const report = throttle(onProgress, 150);
    let done = 0;

    fs.mkdirSync(destDir, { recursive: true });
    const fd = fs.openSync(zipPath, 'r');
    try {
        for (const { entry, target } of plan) {
            if (signal && signal.aborted) throw abortError();
            if (entry.isDirectory) {
                fs.mkdirSync(target, { recursive: true });
                continue;
            }
            fs.mkdirSync(path.dirname(target), { recursive: true });
            const start = localDataOffset(fd, entry);

            if (entry.compressedSize <= SMALL_ENTRY_BYTES) {
                const raw = readExactly(fd, Buffer.alloc(entry.compressedSize), start);
                const data = entry.method === 8 ? zlib.inflateRawSync(raw) : raw;
                assertEntryIntegrity(entry, data.length, zlib.crc32(data));
                fs.writeFileSync(target, data);
            } else {
                let crc = 0;
                let written = 0;
                const base = done;
                const meter = new Transform({
                    transform(chunk, enc, cb) {
                        crc = zlib.crc32(chunk, crc);
                        written += chunk.length;
                        report({ phase: 'extract', done: base + written, total });
                        cb(null, chunk);
                    }
                });
                const stages = [fs.createReadStream(zipPath, { start, end: start + entry.compressedSize - 1 })];
                if (entry.method === 8) stages.push(zlib.createInflateRaw());
                stages.push(meter, fs.createWriteStream(target));
                if (signal) stages.push({ signal });
                await pipeline(...stages);
                assertEntryIntegrity(entry, written, crc);
            }
            done += entry.size;
            report({ phase: 'extract', done, total });
        }
        report({ phase: 'extract', done: total, total }, true);
    } finally {
        fs.closeSync(fd);
    }
    return { entryCount: entries.length, unpackedSize: total };
}

// Pemeriksaan ZIP saat rilis (update-hashes.js --full-package): bentuknya harus
// sama dengan yang nanti diharapkan updater, dan versions.json di dalamnya harus
// milik rilis ini, bukan sisa build sebelumnya.
function inspectPackageZip(zipPath) {
    const { entries } = readZipDirectory(zipPath);
    for (const e of entries) {
        if (!safeEntryParts(e.name)) throw new Error(`ZIP memuat jalur yang tidak aman: ${e.name}`);
    }
    const tops = new Set(entries.map((e) => e.name.split('/')[0]));
    if (tops.size !== 1) throw new Error('ZIP harus berisi tepat satu folder teratas.');
    const top = Array.from(tops)[0];
    const files = new Set(entries.filter((e) => !e.isDirectory).map((e) => e.name));
    for (const f of REQUIRED_PACKAGE_FILES) {
        if (!files.has(`${top}/${f}`)) throw new Error(`ZIP tidak memuat ${top}/${f}.`);
    }
    const manifestName = `${top}/resources/app/versions.json`;
    const manifestEntry = entries.find((e) => e.name === manifestName);
    if (!manifestEntry) throw new Error(`ZIP tidak memuat ${manifestName}.`);
    const manifest = JSON.parse(readZipEntry(zipPath, manifestEntry).toString('utf8').replace(/^\uFEFF/, ''));
    return {
        top,
        entryCount: entries.length,
        unpackedSize: entries.reduce((sum, e) => sum + (e.isDirectory ? 0 : e.size), 0),
        manifest
    };
}

// Hasil ekstrak harus berupa satu folder aplikasi utuh yang versinya cocok dengan
// rilis yang ditawarkan. Ini pemeriksaan terakhir sebelum folder lama disentuh.
function inspectExtracted(extractDir, { version, build } = {}) {
    const top = fs.readdirSync(extractDir, { withFileTypes: true });
    if (top.length !== 1 || !top[0].isDirectory()) {
        throw new Error('Paket harus berisi tepat satu folder aplikasi.');
    }
    const stagedDir = path.join(extractDir, top[0].name);
    for (const f of REQUIRED_PACKAGE_FILES) {
        if (!isFile(path.join(stagedDir, f))) throw new Error(`Paket tidak memuat ${f}.`);
    }
    const appDir = path.join(stagedDir, APP_SUBDIR);
    if (!isFile(path.join(appDir, 'main.js'))) throw new Error('Paket tidak memuat kode aplikasi.');
    let manifest;
    try {
        manifest = JSON.parse(fs.readFileSync(path.join(appDir, 'versions.json'), 'utf8').replace(/^\uFEFF/, ''));
    } catch (e) {
        throw new Error('versions.json di dalam paket tidak dapat dibaca.');
    }
    const pkgVersion = manifest && manifest.app && manifest.app.version;
    if (version && pkgVersion !== version) {
        throw new Error(`Paket berisi versi ${pkgVersion || '?'}, bukan ${version}.`);
    }
    const pkgBuild = Number(manifest && manifest.app && manifest.app.build) || 0;
    if (build && pkgBuild !== build) {
        throw new Error(`Paket berisi build ${pkgBuild}, bukan ${build}.`);
    }
    return { stagedDir, manifest };
}

// ============================================================================
// 6. PERSIAPAN
// Babak pertama. Aplikasi masih berjalan dan folder aplikasi tidak disentuh sama
// sekali, jadi kegagalan di sini cukup dilaporkan; tidak ada yang perlu dipulihkan.
// ============================================================================

function probeWritable(dir) {
    const probe = path.join(dir, `.gap-write-test-${process.pid}-${Date.now()}`);
    try {
        fs.writeFileSync(probe, 'ok');
        fs.unlinkSync(probe);
        return null;
    } catch (e) {
        return `Folder ${dir} tidak bisa ditulis (${e.code || e.message}). `
            + 'Pindahkan aplikasi ke folder milik Anda sendiri, misalnya Documents atau Desktop, lalu coba lagi.';
    }
}

function powershellPath() {
    return path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

// Skrip pembantu memanggil .NET langsung. Di Constrained Language Mode (AppLocker
// atau WDAC) itu ditolak, dan lebih baik ketahuan sekarang daripada sesudah
// aplikasi terlanjur ditutup.
function probePowerShell() {
    return new Promise((resolve) => {
        execFile(powershellPath(), [
            '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
            '[void][IO.Path]::GetTempPath(); exit 23'
        ], { windowsHide: true, timeout: 30000 }, (err) => {
            const code = err ? err.code : 0;
            resolve(code === 23 ? null
                : 'PowerShell tidak dapat menjalankan skrip pemasang di komputer ini, jadi pembaruan perlu dipasang manual.');
        });
    });
}

async function prepareFullUpdate({
    layout, cfg, ref, remoteManifest, latestVersion, latestBuild, fromVersion,
    onProgress = () => {}, signal, allowHttp = false,
    freeBytes = getFreeBytes, checkPowerShell = probePowerShell
}) {
    if (!layout || !layout.ok) throw new Error(layout ? layout.reason : 'Susunan folder aplikasi tidak diketahui.');
    const meta = readFullPackageMeta(remoteManifest);
    if (!meta.ok) throw new Error(meta.reason);
    const pkg = meta.value;

    onProgress({ phase: 'check' });
    const notWritable = probeWritable(layout.parentDir);
    if (notWritable) throw new Error(notWritable);

    const verdict = assessWorkDir(layout);
    if (!verdict.ok) throw new Error(verdict.reason);
    fs.mkdirSync(layout.workDir, { recursive: true });
    await resetWorkDir(layout, pkg.asset);
    fs.mkdirSync(layout.downloadDir, { recursive: true });

    const psProblem = await checkPowerShell();
    if (psProblem) throw new Error(psProblem);

    const zipPath = path.join(layout.downloadDir, pkg.asset);
    const base = {
        schema: 1,
        installDir: layout.installDir,
        workDir: layout.workDir,
        extractDir: layout.extractDir,
        backupDir: layout.backupDir,
        packageDataDir: layout.packageDataDir,
        startedFlag: layout.startedFlag,
        logPath: layout.logPath,
        appSubdir: APP_SUBDIR,
        exeName: PACKAGE_EXE,
        requiredFiles: REQUIRED_PACKAGE_FILES,
        fromVersion: fromVersion || '',
        toVersion: latestVersion || '',
        toBuild: latestBuild || 0,
        ref,
        asset: pkg.asset,
        zipPath,
        stagedDir: '',
        carryPaths: [],
        movedPaths: [],
        launchArgs: [],
        appPid: 0,
        interactive: true,
        reason: '',
        ...DEFAULT_TIMEOUTS
    };
    let state = writeState(layout.statePath, { ...base, status: 'preparing' });

    // Unduhan yang sudah utuh dari percobaan sebelumnya dipakai lagi kalau
    // hash-nya masih cocok. Yang tidak cocok dibuang, bukan dilanjutkan.
    let haveZip = false;
    if (fileSize(zipPath) === pkg.size) {
        onProgress({ phase: 'verify' });
        haveZip = (await sha256File(zipPath)) === pkg.sha256;
        if (!haveZip) fs.rmSync(zipPath, { force: true });
    } else if (fileSize(zipPath) >= 0) {
        fs.rmSync(zipPath, { force: true });
    }

    const partBytes = haveZip ? pkg.size : Math.max(0, fileSize(zipPath + '.part'));
    const needed = (pkg.size - partBytes) + (pkg.unpackedSize || pkg.size * 3) + DISK_MARGIN_BYTES;
    const free = freeBytes(layout.parentDir);
    if (Number.isFinite(free) && free < needed) {
        const mb = (n) => Math.ceil(n / (1024 * 1024));
        throw new Error(`Ruang disk tidak cukup: butuh sekitar ${mb(needed)} MB kosong, tersedia ${mb(free)} MB.`);
    }

    if (!haveZip) {
        const asset = await findReleaseAsset({ cfg, tag: ref, assetName: pkg.asset, allowHttp, signal });
        if (asset.size && asset.size !== pkg.size) {
            throw new Error('Berkas paket di halaman rilis berbeda dari yang tercatat di manifest rilis.');
        }
        await downloadWithResume({ url: asset.url, dest: zipPath, expectedSize: pkg.size, onProgress, signal, allowHttp });
        onProgress({ phase: 'verify' });
        const actual = await sha256File(zipPath);
        if (actual !== pkg.sha256) {
            fs.rmSync(zipPath, { force: true });
            throw new Error('Sidik SHA-256 paket tidak cocok dengan manifest rilis. Berkas dibuang; coba lagi nanti.');
        }
    }

    if (signal && signal.aborted) throw abortError();
    await fs.promises.rm(layout.extractDir, { recursive: true, force: true, maxRetries: 3 });
    await extractZip(zipPath, layout.extractDir, { onProgress, signal });
    const { stagedDir } = inspectExtracted(layout.extractDir, { version: latestVersion, build: latestBuild });

    state = writeState(layout.statePath, { ...state, status: 'prepared', stagedDir });
    onProgress({ phase: 'ready' });
    return { stagedDir, zipPath, asset: pkg.asset, state };
}

// ============================================================================
// 7. SERAH TERIMA KE SKRIP PEMBANTU
// Dipanggil dari `will-quit`, yaitu titik ketika semua jendela sudah tertutup dan
// penutupan tidak bisa lagi dibatalkan editor. Menulis `handover` lebih awal dari
// ini berbahaya: kalau penutupan batal (ada naskah belum disimpan), skrip pembantu
// akan menunggu proses yang tidak pernah keluar.
// ============================================================================

// Skrip ini sengaja ASCII murni: dibaca lewat ReadAllText lalu dijalankan sebagai
// ScriptBlock, jadi tidak bergantung pada code page dan tidak terkena execution
// policy (yang hanya berlaku untuk berkas .ps1 yang dijalankan sebagai skrip).
// Jalur dan isian lain datang dari state.json, tidak pernah ditempel ke teks ini.
const HELPER_SCRIPT = String.raw`param([Parameter(Mandatory = $true)][string]$StatePath)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0

$utf8 = New-Object System.Text.UTF8Encoding($false)
$state = [IO.File]::ReadAllText($StatePath) | ConvertFrom-Json
$logPath = [string]$state.logPath
$installDir = [string]$state.installDir
$stagedDir = [string]$state.stagedDir
$backupDir = [string]$state.backupDir
$packageDataDir = [string]$state.packageDataDir
$flagPath = [string]$state.startedFlag
$oldApp = [IO.Path]::Combine($installDir, [string]$state.appSubdir)
$newApp = [IO.Path]::Combine($stagedDir, [string]$state.appSubdir)

# phase: idle -> data -> swap-old -> running. Rollback membaca ini untuk tahu
# langkah mana saja yang harus dibalik.
$ctx = @{ phase = 'idle'; appExited = $false; moved = (New-Object System.Collections.ArrayList) }

# InvariantCulture wajib: pemisah ':' di format tanggal .NET adalah pemisah jam
# budaya setempat, dan budaya Indonesia memakai titik.
$invariant = [Globalization.CultureInfo]::InvariantCulture

function Write-Log([string]$message) {
    $line = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss.fff', $invariant) + '  ' + $message + [Environment]::NewLine
    try { [IO.File]::AppendAllText($logPath, $line, $utf8) } catch { }
}

function Save-State([string]$status, [string]$reason) {
    $state.status = $status
    $state.reason = $reason
    # Tiga digit milidetik: format 'o' memberi tujuh, dan Date.parse di sisi
    # aplikasi tidak wajib menerimanya.
    $state.updatedAt = (Get-Date).ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", $invariant)
    $paths = New-Object System.Collections.ArrayList
    foreach ($item in $ctx.moved) { [void]$paths.Add($item.rel) }
    $state.movedPaths = $paths.ToArray()
    $json = $state | ConvertTo-Json -Depth 6
    $tmp = $StatePath + '.helper.tmp'
    [IO.File]::WriteAllText($tmp, $json, $utf8)
    # Replace menukar isi secara atomik, jadi aplikasi yang membaca bersamaan tidak
    # pernah melihat JSON setengah jadi. Copy hanya cadangan untuk sistem berkas
    # yang menolak Replace.
    for ($i = 1; $i -le 20; $i++) {
        try {
            if ([IO.File]::Exists($StatePath)) {
                try { [IO.File]::Replace($tmp, $StatePath, $null) }
                catch { [IO.File]::Copy($tmp, $StatePath, $true) }
            } else {
                [IO.File]::Move($tmp, $StatePath)
            }
            break
        } catch {
            if ($i -eq 20) { throw }
            Start-Sleep -Milliseconds 100
        }
    }
    try { if ([IO.File]::Exists($tmp)) { [IO.File]::Delete($tmp) } } catch { }
    $suffix = ''
    if ($reason) { $suffix = ' (' + $reason + ')' }
    Write-Log ('status ' + $status + $suffix)
}

function Join-Rel([string]$root, [string]$rel) {
    return [IO.Path]::Combine($root, $rel.Replace('/', '\'))
}

function Test-Entry([string]$p) {
    return ([IO.Directory]::Exists($p) -or [IO.File]::Exists($p))
}

function New-ParentDir([string]$p) {
    $parent = [IO.Path]::GetDirectoryName($p)
    if ($parent) { [void][IO.Directory]::CreateDirectory($parent) }
}

# Antivirus atau Explorer sering masih memegang berkas beberapa detik setelah
# proses keluar, jadi rename dicoba berulang sebelum dianggap gagal.
function Move-WithRetry([string]$from, [string]$to) {
    $deadline = [DateTime]::UtcNow.AddSeconds([int]$state.renameRetrySeconds)
    while ($true) {
        try {
            if ([IO.File]::Exists($from)) { [IO.File]::Move($from, $to) }
            else { [IO.Directory]::Move($from, $to) }
            return
        } catch {
            if ([DateTime]::UtcNow -ge $deadline) { throw }
            Start-Sleep -Milliseconds 500
        }
    }
}

function Test-InstallBusy([string]$dir) {
    $prefix = $dir.TrimEnd('\') + '\'
    foreach ($p in @(Get-Process -ErrorAction SilentlyContinue)) {
        $exe = $null
        try { $exe = $p.Path } catch { $exe = $null }
        if ($exe -and $exe.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) { return $true }
    }
    return $false
}

function Stop-InstallProcesses([string]$dir) {
    $prefix = $dir.TrimEnd('\') + '\'
    foreach ($p in @(Get-Process -ErrorAction SilentlyContinue)) {
        $exe = $null
        try { $exe = $p.Path } catch { $exe = $null }
        if ($exe -and $exe.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) {
            Write-Log ('menghentikan pid ' + $p.Id)
            try { $p.Kill() } catch { }
        }
    }
    $deadline = [DateTime]::UtcNow.AddSeconds(20)
    while ((Test-InstallBusy $dir) -and [DateTime]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 300 }
}

function Wait-AppExit {
    $deadline = [DateTime]::UtcNow.AddSeconds([int]$state.waitExitSeconds)
    while ([DateTime]::UtcNow -lt $deadline) {
        if (-not (Get-Process -Id ([int]$state.appPid) -ErrorAction SilentlyContinue)) { return $true }
        Start-Sleep -Milliseconds 300
    }
    return $false
}

# Proses anak Electron (GPU, renderer, utility) memakai Gap.exe yang sama dan
# kadang hidup sesaat lebih lama dari proses utama. Folder tidak bisa di-rename
# selama satu pun masih berjalan.
function Wait-InstallIdle {
    $deadline = [DateTime]::UtcNow.AddSeconds(30)
    while ([DateTime]::UtcNow -lt $deadline) {
        if (-not (Test-InstallBusy $installDir)) { return $true }
        Start-Sleep -Milliseconds 500
    }
    return $false
}

function Start-App([string]$dir) {
    $exe = [IO.Path]::Combine($dir, [string]$state.exeName)
    if (-not [IO.File]::Exists($exe)) {
        Write-Log ('tidak ada yang bisa dijalankan di ' + $dir)
        return $null
    }
    $quoted = New-Object System.Collections.ArrayList
    foreach ($a in @($state.launchArgs)) {
        $s = [string]$a
        if ($s -match '\s') { $s = '"' + $s + '"' }
        [void]$quoted.Add($s)
    }
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $exe
    $psi.WorkingDirectory = $dir
    $psi.UseShellExecute = $false
    $psi.Arguments = ($quoted.ToArray() -join ' ')
    $proc = [System.Diagnostics.Process]::Start($psi)
    Write-Log ('menjalankan ' + $exe + ' (pid ' + $proc.Id + ')')
    return $proc
}

function Test-StagedPackage {
    foreach ($name in @($state.requiredFiles)) {
        if (-not [IO.File]::Exists([IO.Path]::Combine($stagedDir, [string]$name))) { return ('Paket baru tidak memuat ' + $name + '.') }
    }
    if (-not [IO.Directory]::Exists($newApp)) { return 'Paket baru tidak memuat folder aplikasi.' }
    if (-not [IO.Directory]::Exists($oldApp)) { return 'Folder aplikasi lama tidak ditemukan.' }
    if (Test-Entry $backupDir) { return 'Cadangan dari pembaruan sebelumnya masih ada.' }
    return $null
}

# Folder data versi baru (placeholder dan novel demo dari ZIP) diparkir dulu,
# baru folder data lama dipindah ke tempatnya. Data pengguna menang utuh; tidak
# ada penggabungan isi yang bisa menimpa berkas pengguna.
function Move-UserData {
    foreach ($rel in @($state.carryPaths)) {
        $rel = [string]$rel
        $src = Join-Rel $oldApp $rel
        if (-not (Test-Entry $src)) { continue }
        $dst = Join-Rel $newApp $rel
        $park = Join-Rel $packageDataDir $rel
        $parked = $false
        if (Test-Entry $dst) {
            New-ParentDir $park
            Move-WithRetry $dst $park
            $parked = $true
        }
        New-ParentDir $dst
        try {
            Move-WithRetry $src $dst
        } catch {
            if ($parked) { Move-WithRetry $park $dst }
            throw
        }
        [void]$ctx.moved.Add(@{ rel = $rel; parked = $parked })
        Write-Log ('data dipindah: ' + $rel)
    }
}

# Kebalikan Move-UserData. Dipanggil saat versi lama kembali di installDir dan
# versi baru kembali di stagedDir. Data pengguna dikembalikan lebih dulu; yang
# diparkir hanya isi bawaan paket.
function Restore-UserData {
    for ($i = $ctx.moved.Count - 1; $i -ge 0; $i--) {
        $item = $ctx.moved[$i]
        $inNew = Join-Rel $newApp $item.rel
        Move-WithRetry $inNew (Join-Rel $oldApp $item.rel)
        if ($item.parked) { Move-WithRetry (Join-Rel $packageDataDir $item.rel) $inNew }
        $ctx.moved.RemoveAt($i)
        Write-Log ('data dikembalikan: ' + $item.rel)
    }
}

function Watch-NewApp {
    $proc = Start-App $installDir
    if (-not $proc) { return 'Gap.exe versi baru tidak dapat dijalankan.' }
    $deadline = [DateTime]::UtcNow.AddSeconds([int]$state.startTimeoutSeconds)
    while ([DateTime]::UtcNow -lt $deadline) {
        if ([IO.File]::Exists($flagPath)) { return $null }
        if ($proc.HasExited) {
            Start-Sleep -Milliseconds 300
            if ([IO.File]::Exists($flagPath)) { return $null }
            return ('versi baru langsung keluar dengan kode ' + $proc.ExitCode)
        }
        Start-Sleep -Milliseconds 500
    }
    return ('versi baru tidak memberi tanda siap dalam ' + $state.startTimeoutSeconds + ' detik')
}

function Invoke-Rollback([string]$reason) {
    Write-Log ('memulihkan versi lama: ' + $reason)
    if ($ctx.phase -eq 'running') {
        Stop-InstallProcesses $installDir
        Move-WithRetry $installDir $stagedDir
        $ctx.phase = 'swap-old'
    }
    if ($ctx.phase -eq 'swap-old') {
        Move-WithRetry $backupDir $installDir
        $ctx.phase = 'data'
    }
    if ($ctx.phase -eq 'data') {
        Restore-UserData
        $ctx.phase = 'idle'
    }
    Save-State 'rolled-back' $reason
    if ($ctx.appExited) { [void](Start-App $installDir) }
}

function Show-Failure([string]$message) {
    if (-not $state.interactive) { return }
    try {
        Add-Type -AssemblyName System.Windows.Forms
        $nl = [Environment]::NewLine
        $text = 'Pembaruan Gap gagal dipasang dan versi sebelumnya tidak dapat dipulihkan otomatis.' + $nl + $nl +
            'Folder aplikasi: ' + $installDir + $nl +
            'Versi sebelumnya: ' + $backupDir + $nl +
            'Versi baru: ' + $stagedDir + $nl + $nl +
            'Musik, wallpaper, dan simpanan Anda ada di salah satu folder di atas. Jangan menghapus apa pun sebelum memeriksanya.' + $nl +
            'Catatan lengkap: ' + $logPath + $nl + $nl + $message
        [void][System.Windows.Forms.MessageBox]::Show($text, 'Pembaruan Gap', 'OK', 'Error')
    } catch { }
}

function Invoke-FullUpdate {
    Write-Log ('pembaruan ' + $state.fromVersion + ' -> ' + $state.toVersion)
    Save-State 'waiting' ''
    if (-not (Wait-AppExit)) {
        Save-State 'aborted' 'Aplikasi tidak tertutup dalam batas waktu, jadi pembaruan tidak dipasang.'
        return
    }
    $ctx.appExited = $true
    # Tanpa Start-App: yang masih berjalan dari folder ini biasanya jendela Gap
    # lain milik pengguna, dan membuka satu lagi cuma menggandakannya.
    if (-not (Wait-InstallIdle)) {
        Save-State 'aborted' 'Masih ada proses Gap lain yang berjalan dari folder aplikasi.'
        return
    }
    $problem = Test-StagedPackage
    if ($problem) {
        Save-State 'aborted' $problem
        [void](Start-App $installDir)
        return
    }

    Save-State 'moving-data' ''
    $ctx.phase = 'data'
    Move-UserData

    Save-State 'swapping' ''
    Move-WithRetry $installDir $backupDir
    $ctx.phase = 'swap-old'
    Move-WithRetry $stagedDir $installDir
    $ctx.phase = 'running'

    if ([IO.File]::Exists($flagPath)) { [IO.File]::Delete($flagPath) }
    Save-State 'swapped' ''
    $failure = Watch-NewApp
    if ($failure) { throw (New-Object System.Exception($failure)) }
    Save-State 'committed' ''
}

try {
    try {
        Invoke-FullUpdate
    } catch {
        $reason = $_.Exception.Message
        Write-Log ('gagal: ' + $reason)
        try {
            Invoke-Rollback $reason
        } catch {
            $why = $_.Exception.Message
            Write-Log ('PEMULIHAN GAGAL: ' + $why)
            try { Save-State 'rollback-failed' ($reason + ' | pemulihan: ' + $why) } catch { }
            Show-Failure $why
            try { [void](Start-App $installDir) } catch { }
        }
    }
} finally {
    if ($env:GAP_UPDATE_SCRIPT) { try { [IO.File]::Delete($env:GAP_UPDATE_SCRIPT) } catch { } }
}
`;

function encodePowerShell(command) {
    return Buffer.from(command, 'utf16le').toString('base64');
}

// Peluncurannya dua tahap, dan dua jalan yang tampak lebih sederhana sudah
// dicoba dan gagal diam-diam:
//   - spawn `detached: true` (DETACHED_PROCESS): powershell.exe tanpa console
//     langsung keluar dengan kode 0 tanpa menjalankan perintah apa pun.
//   - spawn biasa: libuv memasukkan anak ke job object KILL_ON_JOB_CLOSE milik
//     proses aplikasi, jadi skripnya ikut mati begitu aplikasi keluar, persis
//     saat ia baru mulai bekerja.
// Jadi PowerShell perantara dijalankan biasa dan SINKRON, dan cuma memanggil
// Start-Process. Cucu yang dibuatnya lepas dari job (job libuv mengizinkan
// silent breakaway) dan punya console tersembunyi sendiri. Sinkron itu wajib:
// kalau aplikasi keluar sebelum Start-Process sempat jalan, perantaranya ikut
// terbunuh dan tidak ada yang memasang. Biayanya sekitar satu detik saat keluar.
function launchHelper({ layout, scriptDir = os.tmpdir(), spawnSyncImpl = spawnSync } = {}) {
    const scriptPath = path.join(scriptDir, `gap-full-update-${process.pid}-${Date.now()}.ps1`);
    fs.writeFileSync(scriptPath, HELPER_SCRIPT, 'ascii');
    const psPath = powershellPath();
    const inner = '& ([ScriptBlock]::Create([IO.File]::ReadAllText($env:GAP_UPDATE_SCRIPT))) -StatePath $env:GAP_UPDATE_STATE';
    const outer = "Start-Process -FilePath $env:GAP_UPDATE_PS -WindowStyle Hidden -ArgumentList @("
        + "'-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-EncodedCommand','" + encodePowerShell(inner) + "')";
    // cwd di luar folder aplikasi: Start-Process mewariskannya ke skrip, dan cwd
    // di dalam folder yang akan di-rename ikut menguncinya.
    const result = spawnSyncImpl(psPath, [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodePowerShell(outer)
    ], {
        stdio: 'ignore',
        windowsHide: true,
        cwd: os.tmpdir(),
        timeout: 30000,
        env: { ...process.env, GAP_UPDATE_SCRIPT: scriptPath, GAP_UPDATE_STATE: layout.statePath, GAP_UPDATE_PS: psPath }
    });
    if (result.error || result.status !== 0) {
        throw new Error('Skrip pemasang gagal dijalankan: '
            + (result.error ? result.error.message : `kode ${result.status}`));
    }
    return { scriptPath };
}

function beginHandover({
    layout, localManifest, appPid = process.pid, launchArgs = [], timeouts = {},
    interactive = true, launch = launchHelper
}) {
    const state = readState(layout.statePath);
    if (!state || state.status !== 'prepared' || !samePath(state.installDir, layout.installDir)) {
        throw new Error('Paket pembaruan belum siap dipasang.');
    }
    if (!state.stagedDir || !isDir(state.stagedDir) || !isInside(state.stagedDir, layout.extractDir)) {
        throw new Error('Folder paket pembaruan tidak ditemukan.');
    }
    const next = writeState(layout.statePath, {
        ...state,
        status: 'handover',
        reason: '',
        appPid,
        launchArgs: launchArgs.map(String),
        carryPaths: collectCarryPaths(localManifest, layout.appDir),
        movedPaths: [],
        interactive: !!interactive,
        waitExitSeconds: timeouts.waitExitSeconds || DEFAULT_TIMEOUTS.waitExitSeconds,
        startTimeoutSeconds: timeouts.startTimeoutSeconds || DEFAULT_TIMEOUTS.startTimeoutSeconds,
        renameRetrySeconds: timeouts.renameRetrySeconds || DEFAULT_TIMEOUTS.renameRetrySeconds
    });
    try { fs.rmSync(layout.startedFlag, { force: true }); } catch (e) { /* tidak ada */ }
    try {
        return { state: next, helper: launch({ layout }) };
    } catch (e) {
        // Belum ada yang dipindah. `aborted` membuat start berikutnya memberi tahu
        // pengguna, bukan diam menunggu skrip yang tidak pernah ada.
        writeState(layout.statePath, { ...next, status: 'aborted', reason: e.message });
        throw e;
    }
}

// ============================================================================
// 8. SAAT APLIKASI START
// Satu fungsi untuk tiga peran: versi baru yang sedang diawasi skrip pembantu
// (beri tanda siap), versi baru yang sudah dikukuhkan (buang cadangan), dan versi
// lama yang baru dipulihkan (beri tahu pengguna, buang paket yang gagal).
// ============================================================================

function markStarted(layout) {
    try {
        fs.writeFileSync(layout.startedFlag, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), 'utf8');
        return true;
    } catch (e) {
        return false;
    }
}

// Cadangan dibuang paling akhir dan state paling akhir lagi: kalau penghapusan
// terhenti di tengah (berkas dikunci), status `committed` masih ada dan start
// berikutnya mencoba lagi, bukan mendapati sisa tak dikenal.
async function removeWorkDir(layout) {
    let entries = [];
    try { entries = fs.readdirSync(layout.workDir); } catch (e) { return; }
    const order = entries.filter((n) => n !== STATE_FILE);
    await removeEntries(layout.workDir, order);
    await fs.promises.rm(layout.statePath, { force: true });
    try { fs.rmdirSync(layout.workDir); } catch (e) { /* masih ada isi yang terkunci */ }
}

async function retireFailedAttempt(layout, state) {
    await removeEntries(layout.workDir, ['new', 'package-data', STARTED_FLAG_FILE]);
    try {
        fs.writeFileSync(layout.lastResultPath, JSON.stringify(state, null, 2), 'utf8');
        fs.rmSync(layout.statePath, { force: true });
    } catch (e) { /* biar dicoba lagi di start berikutnya */ }
}

function handleStartup({ layout, whenAppReady = (cb) => cb(), notify = () => {}, now = Date.now() } = {}) {
    if (!layout || !layout.ok) return { action: 'none' };
    let state = readState(layout.statePath);
    if (!state) return { action: 'none' };
    if (!samePath(state.installDir, layout.installDir)) return { action: 'foreign' };

    if (isStaleHandover(state, now)) {
        state = writeState(layout.statePath, {
            ...state,
            status: 'aborted',
            reason: 'Skrip pemasang tidak berjalan setelah aplikasi ditutup.'
        });
    }

    // Cleanup berjalan belakangan. Kalau sementara itu pengguna sudah memulai
    // persiapan baru, state-nya berganti dan folder kerja bukan lagi sisa yang
    // dinilai di sini; menyapunya berarti menghapus paket yang sedang diekstrak.
    const snapshot = state;
    const unchanged = (fn) => () => {
        const current = readState(layout.statePath);
        if (!current || current.status !== snapshot.status || current.updatedAt !== snapshot.updatedAt) {
            return Promise.resolve();
        }
        return fn();
    };

    switch (state.status) {
        case 'swapped': {
            // Skrip pembantu yang mati sebelum sempat mengukuhkan meninggalkan
            // `swapped` selamanya. Versi baru jelas sudah bisa start, jadi kukuhkan
            // sendiri; cadangannya dibuang di start berikutnya seperti biasa.
            const at = Date.parse(state.updatedAt || '');
            const limitMs = ((Number(state.startTimeoutSeconds) || DEFAULT_TIMEOUTS.startTimeoutSeconds) + 60) * 1000;
            if (Number.isFinite(at) && now - at > limitMs) {
                writeState(layout.statePath, { ...state, status: 'committed', reason: 'Dikukuhkan saat start.' });
                return { action: 'committed-late' };
            }
            whenAppReady(() => markStarted(layout));
            return { action: 'mark-started' };
        }
        // `cleanup` dikembalikan sebagai fungsi, bukan langsung dijalankan:
        // menghapus ribuan berkas cadangan bersamaan dengan start aplikasi cuma
        // memperlambat start. Pemanggil yang memilih kapan.
        case 'committed':
            return { action: 'cleanup', cleanup: unchanged(() => removeWorkDir(layout)) };
        case 'rolled-back':
        case 'aborted':
            notify(state);
            return { action: 'recovered', cleanup: unchanged(() => retireFailedAttempt(layout, state)) };
        case 'preparing':
        case 'prepared':
            // Paket yang disiapkan tapi tidak jadi dipasang. Hasil ekstraknya besar
            // dan sesi baru tetap akan mengekstrak ulang; unduhannya disimpan.
            return {
                action: 'discard-staged',
                cleanup: unchanged(() => removeEntries(layout.workDir, ['new', 'package-data']))
            };
        case 'rollback-failed':
            notify(state);
            return { action: 'needs-attention' };
        default:
            return { action: IN_FLIGHT_STATUSES.has(state.status) ? 'in-progress' : 'unknown' };
    }
}

module.exports = {
    WORK_DIR_NAME,
    CORE_CARRY_PATHS,
    REQUIRED_PACKAGE_FILES,
    HELPER_SCRIPT,
    readFullPackageMeta,
    resolveInstallLayout,
    collectCarryPaths,
    describeFullInstall,
    readState,
    writeState,
    assessWorkDir,
    findReleaseAsset,
    downloadWithResume,
    sha256File,
    readZipDirectory,
    readZipEntry,
    safeEntryParts,
    extractZip,
    inspectPackageZip,
    inspectExtracted,
    prepareFullUpdate,
    launchHelper,
    beginHandover,
    markStarted,
    handleStartup,
    isAbortError
};
