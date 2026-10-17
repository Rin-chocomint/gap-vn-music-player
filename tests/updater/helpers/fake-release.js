// Rilis tiruan untuk test pembaruan penuh: ZIP buatan sendiri, server lokal yang
// meniru GitHub Releases API dan CDN aset, dan instalasi palsu di temp sistem.
//
// Gap.exe palsu adalah hardlink ke node.exe yang menjalankan test. Dengan begitu
// skrip pembantu benar-benar menunggu PID, melihat proses dari folder aplikasi
// lewat Get-Process, menjalankan "versi baru", dan mematikannya saat rollback,
// persis jalur produksinya. Yang tidak ikut teruji cuma Electron-nya sendiri.

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const zlib = require('zlib');
const crypto = require('crypto');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const MODULE_PATH = path.join(REPO_ROOT, 'vn-engine', 'full-update.js');
const OLD_VERSION = '9.9.9-test.1';
const NEW_VERSION = '9.9.9-test.2';
const TAG = 'v' + NEW_VERSION;
const ASSET = `Gap-${NEW_VERSION}-win-x64.zip`;

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// ---- ZIP ----

function makeZip(entries) {
    const parts = [];
    const central = [];
    let offset = 0;
    for (const e of entries) {
        const name = Buffer.from(e.name, 'utf8');
        const isDir = e.name.endsWith('/');
        const data = isDir ? Buffer.alloc(0) : Buffer.from(e.data || '');
        const method = isDir ? 0 : (e.method === undefined ? 8 : e.method);
        const payload = method === 8 ? zlib.deflateRawSync(data) : data;
        const crc = e.badCrc ? (zlib.crc32(data) ^ 0xFFFF) >>> 0 : zlib.crc32(data);

        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(0x800, 6);
        local.writeUInt16LE(method, 8);
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(payload.length, 18);
        local.writeUInt32LE(data.length, 22);
        local.writeUInt16LE(name.length, 26);
        parts.push(local, name, payload);

        const c = Buffer.alloc(46);
        c.writeUInt32LE(0x02014b50, 0);
        c.writeUInt16LE(20, 4);
        c.writeUInt16LE(20, 6);
        c.writeUInt16LE(0x800, 8);
        c.writeUInt16LE(method, 10);
        c.writeUInt32LE(crc, 16);
        c.writeUInt32LE(payload.length, 20);
        c.writeUInt32LE(data.length, 24);
        c.writeUInt16LE(name.length, 28);
        c.writeUInt32LE(isDir ? 0x10 : 0, 38);
        c.writeUInt32LE(offset, 42);
        central.push(c, name);
        offset += 30 + name.length + payload.length;
    }
    const cd = Buffer.concat(central);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(cd.length, 12);
    eocd.writeUInt32LE(offset, 16);
    return Buffer.concat([...parts, cd, eocd]);
}

// ---- Aplikasi palsu ----
// Diserialkan lewat toString() ke resources/app/main.js instalasi palsu, jadi
// `require`, `__dirname`, dan `process` di dalamnya milik proses Gap.exe palsu.
function fakeMain(CONFIG) {
    const fs = require('fs');
    const path = require('path');
    const fullUpdate = require(CONFIG.modulePath);
    const mode = (process.argv.find((a) => a.startsWith('--fake-mode=')) || '').slice('--fake-mode='.length);
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, 'versions.json'), 'utf8'));
    const version = manifest.app.version;
    const log = (msg) => fs.appendFileSync(CONFIG.markerPath,
        JSON.stringify({ pid: process.pid, version, mode, msg }) + '\n');
    const layout = fullUpdate.resolveInstallLayout({
        appDir: __dirname, execPath: process.execPath, isPackaged: true, platform: process.platform
    });

    if (mode === 'initiate') {
        const cfg = JSON.parse(fs.readFileSync(CONFIG.handoverPath, 'utf8'));
        const { helper } = fullUpdate.beginHandover({
            layout, localManifest: manifest, launchArgs: cfg.launchArgs, timeouts: cfg.timeouts, interactive: false
        });
        log('handover ' + helper.scriptPath);
        if (cfg.neverExit) setInterval(() => {}, 1000);
        else setTimeout(() => process.exit(0), cfg.exitDelayMs || 1500);
    } else if (version === CONFIG.newVersion && mode === 'crash') {
        log('crash');
        process.exit(3);
    } else if (version === CONFIG.newVersion && mode === 'hang') {
        log('hang');
        setInterval(() => {}, 1000);
    } else {
        // Jalur start sungguhan: handleStartup yang sama dengan yang dipanggil
        // updater.js. whenAppReady di sini cuma jeda pendek pengganti did-finish-load.
        const result = fullUpdate.handleStartup({ layout, whenAppReady: (cb) => setTimeout(cb, 200) });
        log('startup ' + result.action);
        setTimeout(() => process.exit(0), 3000);
    }
}

function fakeMainSource(config) {
    return `'use strict';\n(${fakeMain.toString()})(${JSON.stringify(config)});\n`;
}

function linkNode(dest) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.rmSync(dest, { force: true });
    try {
        fs.linkSync(process.execPath, dest);
    } catch (e) {
        fs.copyFileSync(process.execPath, dest);
    }
}

// ---- Root temp ----

function makeRoot() {
    // Sengaja lewat os.tmpdir() apa adanya: di mesin ini bentuknya nama pendek
    // 8.3, dan resolveInstallLayout harus menormalkannya.
    return fs.mkdtempSync(path.join(os.tmpdir(), 'gap-full-update-'));
}

function removeRoot(root) {
    const tmp = fs.realpathSync.native(os.tmpdir());
    const real = fs.realpathSync.native(root);
    const rel = path.relative(tmp, real);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || !path.basename(real).startsWith('gap-full-update-')) {
        throw new Error('Menolak menghapus di luar temp test: ' + real);
    }
    fs.rmSync(real, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

// ---- Paket baru ----

function buildPackageZip({ config, extra = [] } = {}) {
    const top = 'Gap-win32-x64/';
    const app = top + 'resources/app/';
    const big = crypto.randomBytes(9 * 1024 * 1024);
    const entries = [
        { name: top },
        { name: top + 'Gap.exe', data: 'placeholder, diganti hardlink node setelah ekstrak', method: 0 },
        { name: top + 'Gap.exe.sig', data: 'new-sig' },
        { name: top + 'resources/' },
        { name: app },
        { name: app + 'main.js', data: fakeMainSource(config) },
        {
            name: app + 'versions.json',
            data: JSON.stringify({ app: { version: NEW_VERSION, build: 2 }, files: { 'main.js': 'x' } }, null, 4)
        },
        { name: app + 'aset/music/Buat Folder disni, lalu isi dengan musik.txt', data: '' },
        { name: app + 'aset/wallpaper/Buat Folder disni.txt', data: '' },
        { name: app + 'aset/game/visual_novels/Demo/script.json', data: '{"versi":"paket baru"}' },
        { name: app + 'aset/konten/about.html', data: '<p>about versi baru</p>' },
        // > 8 MB terkompresi: lewat jalur ekstrak streaming, bukan buffer.
        { name: app + 'node_modules/dep/blob.bin', data: big },
        { name: app + 'node_modules/dep/index.js', data: 'module.exports = 2;' },
        ...extra
    ];
    return makeZip(entries);
}

// ---- Instalasi lama ----

function writeFile(p, data) {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, data);
}

function buildOldInstall(root, { installName = 'Gap-win32-x64', config }) {
    const parentDir = path.join(root, 'apps [ü] x');
    const installDir = path.join(parentDir, installName);
    const appDir = path.join(installDir, 'resources', 'app');
    linkNode(path.join(installDir, 'Gap.exe'));
    writeFile(path.join(installDir, 'Gap.exe.sig'), 'old-sig');
    writeFile(path.join(appDir, 'main.js'), fakeMainSource(config));
    writeFile(path.join(appDir, 'versions.json'), JSON.stringify({
        app: { version: OLD_VERSION, build: 1 },
        updater: {
            excludePaths: [
                'node_modules', 'tests', 'aset/konten/about.html', 'aset/music', 'aset/wallpaper',
                'aset/save', 'aset/character', 'aset/game/visual_novels'
            ]
        }
    }, null, 4));
    writeFile(path.join(appDir, 'aset', 'konten', 'about.html'), '<p>about versi lama</p>');

    // Data pengguna. aset/wallpaper sengaja tidak ada: jalur yang tidak ada
    // harus dilewati, bukan menggagalkan pembaruan.
    const userFiles = {
        'aset/music/lagu satu.mp3': crypto.randomBytes(200 * 1024),
        'aset/music/Album [live]/trek.ogg': crypto.randomBytes(64 * 1024),
        'aset/save/slot1.json': '{"slot":1}',
        'aset/character/c.json': '{"nama":"Rin"}',
        'aset/game/visual_novels/Novel Ku/script.json': '{"buatan":"pengguna"}',
        'aset/game/visual_novels/Demo/script.json': '{"versi":"diubah pengguna"}',
        'aset/gif-storage/lama.gif': crypto.randomBytes(1024)
    };
    const hashes = {};
    for (const [rel, data] of Object.entries(userFiles)) {
        writeFile(path.join(appDir, ...rel.split('/')), data);
        hashes[rel] = sha256(Buffer.from(data));
    }
    return { parentDir, installDir, appDir, userHashes: hashes };
}

function hashTree(appDir, rels) {
    const out = {};
    for (const rel of rels) {
        const p = path.join(appDir, ...rel.split('/'));
        out[rel] = fs.existsSync(p) ? sha256(fs.readFileSync(p)) : null;
    }
    return out;
}

// ---- Server rilis ----

function startReleaseServer({ zip, dropFirstAfter = 0, assetName = ASSET, tag = TAG }) {
    const stats = { api: 0, blob: 0, ranges: [] };
    let dropped = false;
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        const base = `http://127.0.0.1:${server.address().port}`;
        if (url.pathname === `/api/repos/owner/repo/releases/tags/${encodeURIComponent(tag)}`) {
            stats.api++;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                tag_name: tag,
                assets: [
                    { name: 'catatan.txt', size: 3, browser_download_url: `${base}/lain` },
                    { name: assetName, size: zip.length, browser_download_url: `${base}/download/${assetName}` }
                ]
            }));
            return;
        }
        if (url.pathname === `/download/${assetName}`) {
            // Seperti GitHub: halaman unduhan mengalihkan ke CDN bertanda tangan.
            res.writeHead(302, { Location: `/blob/${assetName}?sig=uji` });
            res.end();
            return;
        }
        if (url.pathname === `/blob/${assetName}`) {
            stats.blob++;
            const range = req.headers.range || null;
            stats.ranges.push(range);
            let start = 0;
            if (range) start = Number(/^bytes=(\d+)-$/.exec(range)[1]);
            const body = zip.subarray(start);
            const headers = { 'Content-Length': body.length, 'Accept-Ranges': 'bytes' };
            if (range) headers['Content-Range'] = `bytes ${start}-${zip.length - 1}/${zip.length}`;
            res.writeHead(range ? 206 : 200, headers);
            if (!dropped && dropFirstAfter > 0) {
                dropped = true;
                res.write(body.subarray(0, dropFirstAfter), () => setTimeout(() => res.socket.destroy(), 50));
                return;
            }
            res.end(body);
            return;
        }
        res.writeHead(404);
        res.end();
    });
    return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => {
            const base = `http://127.0.0.1:${server.address().port}`;
            resolve({
                stats,
                cfg: { apiBase: `${base}/api`, owner: 'owner', repo: 'repo' },
                close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); })
            });
        });
    });
}

function remoteManifest(zip, overrides = {}) {
    return {
        app: {
            version: NEW_VERSION,
            build: 2,
            requiresFullUpdate: true,
            fullPackage: {
                asset: ASSET,
                size: zip.length,
                sha256: sha256(zip),
                unpackedSize: zip.length * 2,
                version: NEW_VERSION,
                build: 2,
                ...overrides
            }
        }
    };
}

// ---- Proses ----

function readMarkers(markerPath) {
    try {
        return fs.readFileSync(markerPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    } catch (e) {
        return [];
    }
}

function isAlive(pid) {
    try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

async function killMarked(markerPath, extraPids = []) {
    const pids = new Set([...readMarkers(markerPath).map((m) => m.pid), ...extraPids]);
    for (const pid of pids) {
        try { process.kill(pid); } catch (e) { /* sudah mati */ }
    }
    const until = Date.now() + 10000;
    while (Date.now() < until && [...pids].some(isAlive)) await sleep(200);
}

function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(check, timeoutMs, label) {
    const until = Date.now() + timeoutMs;
    for (;;) {
        const value = check();
        if (value) return value;
        if (Date.now() > until) throw new Error('Waktu habis menunggu: ' + label);
        await sleep(250);
    }
}

module.exports = {
    MODULE_PATH,
    OLD_VERSION,
    NEW_VERSION,
    TAG,
    ASSET,
    sha256,
    makeZip,
    fakeMainSource,
    linkNode,
    makeRoot,
    removeRoot,
    buildPackageZip,
    buildOldInstall,
    hashTree,
    startReleaseServer,
    remoteManifest,
    readMarkers,
    isAlive,
    killMarked,
    sleep,
    waitFor,
    writeFile
};
