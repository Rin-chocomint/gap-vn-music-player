// Pembaruan penuh (Tier-2): unduh, verifikasi, ekstrak, serah terima ke skrip
// PowerShell, pemindahan data, penukaran folder, dan rollback. Semua berjalan di
// temp sistem dengan rilis tiruan dan server lokal; tidak ada jaringan luar dan
// tidak ada folder aplikasi atau data pengguna sungguhan yang disentuh.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const fu = require('../../vn-engine/full-update');
const R = require('./helpers/fake-release');

const onWindows = process.platform === 'win32';
const winOnly = onWindows ? {} : { skip: 'skrip pembantu dan susunan rilis khusus Windows' };

function layoutFor(installDir) {
    return fu.resolveInstallLayout({
        appDir: path.join(installDir, 'resources', 'app'),
        execPath: path.join(installDir, 'Gap.exe'),
        isPackaged: true,
        platform: 'win32'
    });
}

function localManifestOf(appDir) {
    return JSON.parse(fs.readFileSync(path.join(appDir, 'versions.json'), 'utf8'));
}

// Satu skenario lengkap: instalasi lama, paket baru di server lokal, persiapan
// lewat prepareFullUpdate, lalu Gap.exe paket diganti hardlink node supaya
// "versi baru" bisa benar-benar dijalankan skrip pembantu.
async function setupScenario({ installName, dropFirstAfter = 0 } = {}) {
    const root = R.makeRoot();
    const config = {
        modulePath: R.MODULE_PATH,
        markerPath: path.join(root, 'launches.log'),
        handoverPath: path.join(root, 'handover.json'),
        newVersion: R.NEW_VERSION
    };
    const zip = R.buildPackageZip({ config });
    const old = R.buildOldInstall(root, { installName, config });
    const server = await R.startReleaseServer({ zip, dropFirstAfter });
    const layout = layoutFor(old.installDir);
    return { root, config, zip, old, server, layout };
}

async function prepare(sc, extra = {}) {
    const progress = [];
    const result = await fu.prepareFullUpdate({
        layout: sc.layout,
        cfg: sc.server.cfg,
        ref: R.TAG,
        remoteManifest: R.remoteManifest(sc.zip),
        latestVersion: R.NEW_VERSION,
        latestBuild: 2,
        fromVersion: R.OLD_VERSION,
        allowHttp: true,
        onProgress: (p) => progress.push(p),
        ...extra
    });
    return { result, progress };
}

function startOldApp(sc, handover) {
    fs.writeFileSync(sc.config.handoverPath, JSON.stringify(handover));
    const child = spawn(path.join(sc.old.installDir, 'Gap.exe'),
        [path.join('resources', 'app', 'main.js'), '--fake-mode=initiate'],
        { cwd: sc.old.installDir, stdio: 'ignore', windowsHide: true });
    return child;
}

function waitForStatus(sc, statuses, timeoutMs = 60000) {
    return R.waitFor(() => {
        const s = fu.readState(sc.layout.statePath);
        return s && statuses.includes(s.status) ? s : null;
    }, timeoutMs, 'status ' + statuses.join('/'));
}

async function teardown(sc, extraPids = []) {
    await R.killMarked(sc.config.markerPath, extraPids);
    await sc.server.close();
    R.removeRoot(sc.root);
}

const USER_RELS = [
    'aset/music/lagu satu.mp3',
    'aset/music/Album [live]/trek.ogg',
    'aset/save/slot1.json',
    'aset/character/c.json',
    'aset/game/visual_novels/Novel Ku/script.json',
    'aset/game/visual_novels/Demo/script.json',
    'aset/gif-storage/lama.gif'
];

// ============================================================================
// Manifest, susunan folder, dan daftar data yang dibawa
// ============================================================================

test('fullPackage di manifest: valid, rusak, dan milik versi lain', () => {
    const base = { version: '1.0.0', fullPackage: { asset: 'Gap-1.0.0-win-x64.zip', size: 10, sha256: 'a'.repeat(64) } };
    assert.equal(fu.readFullPackageMeta({ app: base }).ok, true);
    assert.equal(fu.readFullPackageMeta({ app: { version: '1.0.0' } }).ok, false);
    for (const bad of [
        { asset: '../Gap.zip' }, { asset: 'Gap.exe' }, { size: 0 }, { size: 1.5 }, { sha256: 'xyz' }
    ]) {
        const r = fu.readFullPackageMeta({ app: { ...base, fullPackage: { ...base.fullPackage, ...bad } } });
        assert.equal(r.ok, false, JSON.stringify(bad));
    }
    const stale = fu.readFullPackageMeta({ app: { ...base, fullPackage: { ...base.fullPackage, version: '0.9.0' } } });
    assert.equal(stale.ok, false);
    assert.match(stale.reason, /versi lain/);
});

test('susunan folder: dev, susunan asing, dan jalur pendek dinormalkan', () => {
    assert.equal(fu.resolveInstallLayout({ appDir: 'C:\\a\\resources\\app', execPath: 'C:\\a\\Gap.exe', isPackaged: false, platform: 'win32' }).ok, false);
    assert.equal(fu.resolveInstallLayout({ appDir: 'C:\\a\\resources\\app', execPath: 'C:\\a\\Gap.exe', isPackaged: true, platform: 'linux' }).ok, false);
    assert.equal(fu.resolveInstallLayout({ appDir: 'C:\\a\\app', execPath: 'C:\\a\\Gap.exe', isPackaged: true, platform: 'win32' }).ok, false);

    const ok = fu.resolveInstallLayout({ appDir: 'C:\\x\\Gap\\resources\\app', execPath: 'C:\\x\\Gap\\Gap.exe', isPackaged: true, platform: 'win32' });
    assert.equal(ok.ok, true);
    assert.equal(ok.workDir, path.join('C:\\x', fu.WORK_DIR_NAME));
    assert.equal(ok.backupDir, path.join('C:\\x', fu.WORK_DIR_NAME, 'previous'));
});

test('jalur pendek 8.3 di execPath jadi bentuk panjang', { ...winOnly }, () => {
    const root = R.makeRoot();
    try {
        const installDir = path.join(root, 'Gap Lama', 'Gap-win32-x64');
        fs.mkdirSync(path.join(installDir, 'resources', 'app'), { recursive: true });
        const layout = layoutFor(installDir);
        assert.equal(layout.ok, true);
        assert.equal(layout.installDir, fs.realpathSync.native(installDir));
        assert.doesNotMatch(layout.installDir, /~\d/);
    } finally {
        R.removeRoot(root);
    }
});

test('data yang dibawa: folder inti selalu ada, berkas dan non-aset tidak', () => {
    const root = R.makeRoot();
    try {
        const appDir = path.join(root, 'app');
        R.writeFile(path.join(appDir, 'aset', 'konten', 'about.html'), 'x');
        const carry = fu.collectCarryPaths({
            updater: { excludePaths: ['node_modules', 'dist', 'aset/konten/about.html', 'aset/screens', 'aset/screens/sub', '../aset/x', 'aset/music'] }
        }, appDir);
        for (const p of fu.CORE_CARRY_PATHS) assert.ok(carry.includes(p), p);
        assert.ok(carry.includes('aset/gif-storage'));
        assert.ok(carry.includes('aset/screens'));
        assert.ok(!carry.includes('aset/screens/sub'), 'jalur bersarang dibuang');
        assert.ok(!carry.includes('aset/konten/about.html'), 'berkas tidak dibawa');
        assert.ok(!carry.some((p) => p.includes('node_modules') || p.includes('..')));
        assert.deepEqual(fu.collectCarryPaths({}).slice().sort(), [...fu.CORE_CARRY_PATHS, 'aset/gif-storage'].sort());
    } finally {
        R.removeRoot(root);
    }
});

// ============================================================================
// ZIP
// ============================================================================

test('ZIP: zip-slip ditolak sebelum satu berkas pun ditulis', async () => {
    const root = R.makeRoot();
    try {
        for (const evil of ['../keluar.txt', 'a/../../keluar.txt', 'C:/Windows/x.txt', 'a/b:stream.txt', '/abs.txt']) {
            const zipPath = path.join(root, 'evil.zip');
            fs.writeFileSync(zipPath, R.makeZip([{ name: 'ok.txt', data: 'aman' }, { name: evil, data: 'jahat' }]));
            const dest = path.join(root, 'out');
            await assert.rejects(fu.extractZip(zipPath, dest), /tidak aman/, evil);
            assert.equal(fs.existsSync(path.join(dest, 'ok.txt')), false, 'berkas sebelum entri jahat pun tidak boleh tertulis');
            assert.equal(fs.existsSync(path.join(root, 'keluar.txt')), false);
        }
    } finally {
        R.removeRoot(root);
    }
});

test('ZIP: CRC yang tidak cocok menggagalkan ekstrak', async () => {
    const root = R.makeRoot();
    try {
        const zipPath = path.join(root, 'crc.zip');
        fs.writeFileSync(zipPath, R.makeZip([{ name: 'a.txt', data: 'isi', badCrc: true }]));
        await assert.rejects(fu.extractZip(zipPath, path.join(root, 'out')), /CRC/);
    } finally {
        R.removeRoot(root);
    }
});

test('ZIP: pemeriksaan paket rilis membaca folder atas, ukuran terurai, dan versions.json', () => {
    const root = R.makeRoot();
    try {
        const zipPath = path.join(root, 'pkg.zip');
        fs.writeFileSync(zipPath, R.buildPackageZip({ config: { modulePath: R.MODULE_PATH } }));
        const info = fu.inspectPackageZip(zipPath);
        assert.equal(info.top, 'Gap-win32-x64');
        assert.equal(info.manifest.app.version, R.NEW_VERSION);
        assert.ok(info.unpackedSize > 9 * 1024 * 1024);

        const noSig = path.join(root, 'nosig.zip');
        fs.writeFileSync(noSig, R.makeZip([
            { name: 'Gap-win32-x64/Gap.exe', data: 'x' },
            { name: 'Gap-win32-x64/resources/app/versions.json', data: '{}' }
        ]));
        assert.throws(() => fu.inspectPackageZip(noSig), /Gap\.exe\.sig/);
    } finally {
        R.removeRoot(root);
    }
});

// ============================================================================
// Persiapan: unduh, verifikasi, ekstrak
// ============================================================================

test('persiapan: koneksi putus di tengah dilanjutkan dengan Range, hash cocok, paket terekstrak', { ...winOnly }, async () => {
    const sc = await setupScenario({ dropFirstAfter: 3 * 1024 * 1024 });
    try {
        const { result, progress } = await prepare(sc);
        assert.equal(sc.server.stats.api, 1);
        assert.equal(sc.server.stats.blob, 2, 'satu putus, satu lanjutan');
        assert.equal(sc.server.stats.ranges[0], null);
        assert.match(sc.server.stats.ranges[1], /^bytes=\d+-$/);
        assert.ok(Number(/\d+/.exec(sc.server.stats.ranges[1])[0]) > 0, 'lanjutan tidak mulai dari nol');
        assert.ok(progress.some((p) => p.phase === 'retry'), 'progres melaporkan percobaan ulang');
        assert.ok(progress.some((p) => p.phase === 'download' && p.resumed));
        assert.ok(progress.some((p) => p.phase === 'extract'));
        assert.equal(progress[progress.length - 1].phase, 'ready');

        assert.equal(R.sha256(fs.readFileSync(result.zipPath)), R.sha256(sc.zip));
        assert.equal(fs.existsSync(result.zipPath + '.part'), false);
        assert.ok(fs.existsSync(path.join(result.stagedDir, 'Gap.exe.sig')));
        assert.equal(fs.statSync(path.join(result.stagedDir, 'resources', 'app', 'node_modules', 'dep', 'blob.bin')).size, 9 * 1024 * 1024);

        const state = fu.readState(sc.layout.statePath);
        assert.equal(state.status, 'prepared');
        assert.equal(state.stagedDir, result.stagedDir);

        // Folder aplikasi lama belum disentuh sama sekali.
        assert.deepEqual(R.hashTree(sc.old.appDir, USER_RELS), sc.old.userHashes);
        assert.equal(localManifestOf(sc.old.appDir).app.version, R.OLD_VERSION);

        // Persiapan ulang memakai ZIP yang sudah utuh, tanpa mengunduh lagi.
        await prepare(sc);
        assert.equal(sc.server.stats.blob, 2);
    } finally {
        await teardown(sc);
    }
});

test('persiapan: hash tidak cocok membuang unduhan dan tidak mengekstrak', { ...winOnly }, async () => {
    const sc = await setupScenario();
    try {
        await assert.rejects(fu.prepareFullUpdate({
            layout: sc.layout, cfg: sc.server.cfg, ref: R.TAG,
            remoteManifest: R.remoteManifest(sc.zip, { sha256: 'b'.repeat(64) }),
            latestVersion: R.NEW_VERSION, latestBuild: 2, allowHttp: true
        }), /SHA-256/);
        assert.equal(fs.existsSync(path.join(sc.layout.downloadDir, R.ASSET)), false);
        assert.equal(fs.existsSync(sc.layout.extractDir), false);
        assert.equal(fu.readState(sc.layout.statePath).status, 'preparing');
    } finally {
        await teardown(sc);
    }
});

test('persiapan: ruang disk kurang ditolak sebelum mengunduh', { ...winOnly }, async () => {
    const sc = await setupScenario();
    try {
        await assert.rejects(prepare(sc, { freeBytes: () => 10 * 1024 * 1024 }), /Ruang disk tidak cukup/);
        assert.equal(sc.server.stats.blob, 0);
        assert.equal(sc.server.stats.api, 0);
    } finally {
        await teardown(sc);
    }
});

test('persiapan: aset tidak ada di rilis, dan ukuran di API berbeda dari manifest', { ...winOnly }, async () => {
    const sc = await setupScenario();
    try {
        await assert.rejects(fu.prepareFullUpdate({
            layout: sc.layout, cfg: sc.server.cfg, ref: R.TAG,
            remoteManifest: R.remoteManifest(sc.zip, { asset: 'Gap-lain-win-x64.zip' }),
            latestVersion: R.NEW_VERSION, latestBuild: 2, allowHttp: true
        }), /tidak ditemukan pada rilis/);
        await assert.rejects(fu.prepareFullUpdate({
            layout: sc.layout, cfg: sc.server.cfg, ref: R.TAG,
            remoteManifest: R.remoteManifest(sc.zip, { size: sc.zip.length + 1 }),
            latestVersion: R.NEW_VERSION, latestBuild: 2, allowHttp: true
        }), /berbeda dari yang tercatat/);
        assert.equal(sc.server.stats.blob, 0);
    } finally {
        await teardown(sc);
    }
});

test('persiapan: http ditolak tanpa allowHttp, dan pembaruan yang sedang berjalan tidak ditimpa', { ...winOnly }, async () => {
    const sc = await setupScenario();
    try {
        await assert.rejects(prepare(sc, { allowHttp: false }), /Protokol http: tidak diizinkan/);

        fs.mkdirSync(sc.layout.workDir, { recursive: true });
        fu.writeState(sc.layout.statePath, { installDir: sc.layout.installDir, status: 'swapped' });
        await assert.rejects(prepare(sc), /belum selesai \(status: swapped\)/);
        fu.writeState(sc.layout.statePath, { installDir: 'D:\\lain\\Gap', status: 'prepared' });
        await assert.rejects(prepare(sc), /instalasi lain/);
    } finally {
        await teardown(sc);
    }
});

// ============================================================================
// Serah terima: skrip pembantu sungguhan, proses sungguhan
// ============================================================================

async function prepareAndLinkExe(sc) {
    const { result } = await prepare(sc);
    // Paket tiruan membawa Gap.exe placeholder; hardlink node supaya skrip
    // pembantu bisa menjalankan "versi baru".
    R.linkNode(path.join(result.stagedDir, 'Gap.exe'));
    return result;
}

const FAST = { waitExitSeconds: 20, startTimeoutSeconds: 20, renameRetrySeconds: 5 };

test('pasang: data dipindah, folder ditukar, versi baru start, cadangan dibuang di start berikutnya', { ...winOnly, timeout: 120000 }, async () => {
    // Nama folder pasang sengaja beda dari folder teratas ZIP.
    const sc = await setupScenario({ installName: 'Gap Player' });
    try {
        await prepareAndLinkExe(sc);
        startOldApp(sc, { launchArgs: [path.join('resources', 'app', 'main.js'), '--fake-mode=success'], timeouts: FAST });
        const state = await waitForStatus(sc, ['committed', 'rolled-back', 'rollback-failed', 'aborted']);
        assert.equal(state.status, 'committed', state.reason);

        const installDir = sc.layout.installDir;
        const newApp = path.join(installDir, 'resources', 'app');
        assert.equal(localManifestOf(newApp).app.version, R.NEW_VERSION);
        assert.equal(fs.readFileSync(path.join(installDir, 'Gap.exe.sig'), 'utf8'), 'new-sig');

        // Data pengguna utuh byte per byte di versi baru, termasuk demo yang
        // diubah pengguna (menang atas demo bawaan paket).
        assert.deepEqual(R.hashTree(newApp, USER_RELS), sc.old.userHashes);
        // Folder yang tidak dimiliki pengguna tetap isi paket.
        assert.ok(fs.existsSync(path.join(newApp, 'aset', 'wallpaper', 'Buat Folder disni.txt')));
        // Berkas di excludePaths tidak dibawa: konten paket baru yang dipakai.
        assert.equal(fs.readFileSync(path.join(newApp, 'aset', 'konten', 'about.html'), 'utf8'), '<p>about versi baru</p>');

        // Versi lama utuh di cadangan, tanpa folder data.
        const backupApp = path.join(sc.layout.backupDir, 'resources', 'app');
        assert.equal(localManifestOf(backupApp).app.version, R.OLD_VERSION);
        assert.equal(fs.existsSync(path.join(backupApp, 'aset', 'music')), false);
        assert.equal(fs.existsSync(path.join(backupApp, 'aset', 'save')), false);
        // Isi bawaan paket yang tergeser diparkir, bukan dicampur ke data pengguna.
        assert.ok(fs.existsSync(path.join(sc.layout.packageDataDir, 'aset', 'music', 'Buat Folder disni, lalu isi dengan musik.txt')));
        assert.equal(fs.existsSync(path.join(newApp, 'aset', 'music', 'Buat Folder disni, lalu isi dengan musik.txt')), false);
        assert.deepEqual(state.movedPaths.slice().sort(), [
            'aset/character', 'aset/game/visual_novels', 'aset/gif-storage', 'aset/music', 'aset/save'
        ]);

        const markers = R.readMarkers(sc.config.markerPath);
        assert.ok(markers.some((m) => m.version === R.NEW_VERSION && m.msg === 'startup mark-started'));
        const handover = markers.find((m) => m.msg.startsWith('handover '));
        const scriptPath = handover.msg.slice('handover '.length);
        await R.waitFor(() => !fs.existsSync(scriptPath), 10000, 'skrip pembantu di temp dihapus');
        assert.match(fs.readFileSync(sc.layout.logPath, 'utf8'), /status committed/);

        // Start berikutnya: cadangan dan folder kerja dibuang, data tetap.
        await R.killMarked(sc.config.markerPath);
        const startup = fu.handleStartup({ layout: sc.layout });
        assert.equal(startup.action, 'cleanup');
        await startup.cleanup();
        assert.equal(fs.existsSync(sc.layout.workDir), false);
        assert.deepEqual(R.hashTree(newApp, USER_RELS), sc.old.userHashes);
    } finally {
        await teardown(sc);
    }
});

async function assertRolledBack(sc, state) {
    assert.equal(state.status, 'rolled-back', state.reason);
    const oldApp = path.join(sc.layout.installDir, 'resources', 'app');
    assert.equal(localManifestOf(oldApp).app.version, R.OLD_VERSION);
    assert.equal(fs.readFileSync(path.join(sc.layout.installDir, 'Gap.exe.sig'), 'utf8'), 'old-sig');
    assert.deepEqual(R.hashTree(oldApp, USER_RELS), sc.old.userHashes);
    assert.equal(fs.readFileSync(path.join(oldApp, 'aset', 'konten', 'about.html'), 'utf8'), '<p>about versi lama</p>');
    assert.equal(fs.existsSync(sc.layout.backupDir), false);
    // Paket baru kembali utuh di staging, dengan isi bawaannya sendiri.
    const stagedApp = path.join(state.stagedDir, 'resources', 'app');
    assert.equal(localManifestOf(stagedApp).app.version, R.NEW_VERSION);
    assert.ok(fs.existsSync(path.join(stagedApp, 'aset', 'music', 'Buat Folder disni, lalu isi dengan musik.txt')));
    assert.equal(fs.readFileSync(path.join(stagedApp, 'aset', 'game', 'visual_novels', 'Demo', 'script.json'), 'utf8'), '{"versi":"paket baru"}');
    assert.deepEqual(state.movedPaths, []);
}

async function assertOldRelaunchedAndRetire(sc) {
    const relaunch = await R.waitFor(() => R.readMarkers(sc.config.markerPath)
        .find((m) => m.version === R.OLD_VERSION && m.msg.startsWith('startup ')), 15000, 'versi lama dijalankan ulang');
    assert.equal(relaunch.msg, 'startup recovered');

    await R.killMarked(sc.config.markerPath);
    let noticed = null;
    const startup = fu.handleStartup({ layout: sc.layout, notify: (s) => { noticed = s; } });
    assert.equal(startup.action, 'recovered');
    assert.ok(noticed && noticed.reason);
    await startup.cleanup();
    assert.equal(fs.existsSync(sc.layout.extractDir), false);
    assert.equal(fs.existsSync(sc.layout.statePath), false);
    assert.ok(fs.existsSync(sc.layout.lastResultPath));
    assert.ok(fs.existsSync(path.join(sc.layout.downloadDir, R.ASSET)), 'unduhan disimpan untuk percobaan berikutnya');
    assert.deepEqual(R.hashTree(path.join(sc.layout.installDir, 'resources', 'app'), USER_RELS), sc.old.userHashes);
}

test('rollback: versi baru langsung keluar, versi lama dan datanya kembali', { ...winOnly, timeout: 120000 }, async () => {
    const sc = await setupScenario();
    try {
        await prepareAndLinkExe(sc);
        startOldApp(sc, { launchArgs: [path.join('resources', 'app', 'main.js'), '--fake-mode=crash'], timeouts: FAST });
        const state = await waitForStatus(sc, ['committed', 'rolled-back', 'rollback-failed', 'aborted']);
        await assertRolledBack(sc, state);
        assert.match(state.reason, /keluar dengan kode 3/);
        await assertOldRelaunchedAndRetire(sc);
    } finally {
        await teardown(sc);
    }
});

test('rollback: versi baru menggantung tanpa tanda siap, prosesnya dihentikan', { ...winOnly, timeout: 120000 }, async () => {
    const sc = await setupScenario();
    try {
        await prepareAndLinkExe(sc);
        startOldApp(sc, {
            launchArgs: [path.join('resources', 'app', 'main.js'), '--fake-mode=hang'],
            timeouts: { ...FAST, startTimeoutSeconds: 4 }
        });
        const state = await waitForStatus(sc, ['committed', 'rolled-back', 'rollback-failed', 'aborted']);
        await assertRolledBack(sc, state);
        assert.match(state.reason, /tanda siap/);
        const hung = R.readMarkers(sc.config.markerPath).find((m) => m.msg === 'hang');
        assert.ok(hung);
        assert.equal(R.isAlive(hung.pid), false, 'proses versi baru yang menggantung dihentikan');
        await assertOldRelaunchedAndRetire(sc);
    } finally {
        await teardown(sc);
    }
});

test('rollback: folder data terkunci di tengah pemindahan, folder aplikasi tidak ditukar', { ...winOnly, timeout: 120000 }, async () => {
    const sc = await setupScenario();
    let locker = null;
    try {
        await prepareAndLinkExe(sc);
        // Proses lain yang cwd-nya di dalam aset/save memegang folder itu, jadi
        // tidak bisa di-rename. aset/music sudah terlanjur pindah sebelumnya.
        locker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'],
            { cwd: path.join(sc.old.appDir, 'aset', 'save'), stdio: 'ignore', windowsHide: true });
        await R.sleep(500);
        startOldApp(sc, {
            launchArgs: [path.join('resources', 'app', 'main.js'), '--fake-mode=success'],
            timeouts: { ...FAST, renameRetrySeconds: 3 }
        });
        const state = await waitForStatus(sc, ['committed', 'rolled-back', 'rollback-failed', 'aborted']);
        await assertRolledBack(sc, state);
        const log = fs.readFileSync(sc.layout.logPath, 'utf8');
        assert.match(log, /data dipindah: aset\/music/);
        assert.match(log, /data dikembalikan: aset\/music/);
        assert.doesNotMatch(log, /status swapping/);
        await assertOldRelaunchedAndRetire(sc);
    } finally {
        await teardown(sc, locker ? [locker.pid] : []);
    }
});

test('batal: aplikasi tidak keluar dalam batas waktu, tidak ada yang dipindah', { ...winOnly, timeout: 120000 }, async () => {
    const sc = await setupScenario();
    try {
        await prepareAndLinkExe(sc);
        startOldApp(sc, {
            launchArgs: [path.join('resources', 'app', 'main.js'), '--fake-mode=success'],
            timeouts: { ...FAST, waitExitSeconds: 3 },
            neverExit: true
        });
        const state = await waitForStatus(sc, ['committed', 'rolled-back', 'rollback-failed', 'aborted']);
        assert.equal(state.status, 'aborted');
        assert.match(state.reason, /tidak tertutup/);
        assert.deepEqual(R.hashTree(sc.old.appDir, USER_RELS), sc.old.userHashes);
        assert.ok(fs.existsSync(path.join(state.stagedDir, 'Gap.exe')));
        // Tidak ada instance baru yang dibuka: aplikasinya masih jalan.
        assert.equal(R.readMarkers(sc.config.markerPath).filter((m) => m.msg.startsWith('startup ')).length, 0);
    } finally {
        await teardown(sc);
    }
});

// ============================================================================
// Start aplikasi dan penjaga folder kerja
// ============================================================================

test('start: handover basi diturunkan jadi aborted, cleanup tertunda tidak menyapu persiapan baru', { ...winOnly }, async () => {
    const root = R.makeRoot();
    try {
        const installDir = path.join(root, 'apps', 'Gap-win32-x64');
        fs.mkdirSync(path.join(installDir, 'resources', 'app'), { recursive: true });
        const layout = layoutFor(installDir);
        fs.mkdirSync(path.join(layout.extractDir, 'Gap-win32-x64'), { recursive: true });

        // PID yang pasti sudah mati: proses yang baru saja selesai.
        const done = spawn(process.execPath, ['-e', '0'], { stdio: 'ignore' });
        await new Promise((r) => done.on('exit', r));
        fs.writeFileSync(layout.statePath, JSON.stringify({
            installDir: layout.installDir, status: 'handover', appPid: done.pid, updatedAt: '2020-01-01T00:00:00.000Z'
        }));
        let noticed = null;
        const r1 = fu.handleStartup({ layout, notify: (s) => { noticed = s; } });
        assert.equal(r1.action, 'recovered');
        assert.equal(noticed.status, 'aborted');
        assert.match(noticed.reason, /tidak berjalan/);

        // Persiapan baru dimulai sebelum cleanup sempat jalan: state berganti,
        // cleanup harus mundur dan tidak menghapus folder paket.
        fu.writeState(layout.statePath, { installDir: layout.installDir, status: 'preparing' });
        await r1.cleanup();
        assert.ok(fs.existsSync(path.join(layout.extractDir, 'Gap-win32-x64')));
        assert.equal(fu.readState(layout.statePath).status, 'preparing');

        // State milik instalasi lain tidak disentuh.
        fu.writeState(layout.statePath, { installDir: 'D:\\lain\\Gap', status: 'committed' });
        assert.equal(fu.handleStartup({ layout }).action, 'foreign');
    } finally {
        R.removeRoot(root);
    }
});

test('serah terima ditolak kalau paket belum disiapkan', { ...winOnly }, () => {
    const root = R.makeRoot();
    try {
        const installDir = path.join(root, 'apps', 'Gap-win32-x64');
        fs.mkdirSync(path.join(installDir, 'resources', 'app'), { recursive: true });
        const layout = layoutFor(installDir);
        fs.mkdirSync(layout.workDir, { recursive: true });
        let launched = false;
        fu.writeState(layout.statePath, { installDir: layout.installDir, status: 'preparing' });
        assert.throws(() => fu.beginHandover({ layout, localManifest: {}, launch: () => { launched = true; } }), /belum siap/);
        fu.writeState(layout.statePath, {
            installDir: layout.installDir, status: 'prepared', stagedDir: path.join(root, 'di-luar-staging')
        });
        assert.throws(() => fu.beginHandover({ layout, localManifest: {}, launch: () => { launched = true; } }), /tidak ditemukan/);
        assert.equal(launched, false);
    } finally {
        R.removeRoot(root);
    }
});

// ============================================================================
// Alat rilis: update-hashes.js --full-package
// ============================================================================

test('update-hashes --full-package mengisi fullPackage dan menolak ZIP basi', async () => {
    const tools = require('../../update-hashes');
    const root = R.makeRoot();
    try {
        const files = { 'main.js': 'a'.repeat(64) };
        const pkgManifest = { app: { version: '1.2.3-nightly.4', build: 40 }, files };
        const zipPath = path.join(root, 'Gap-1.2.3-nightly.4-win-x64.zip');
        fs.writeFileSync(zipPath, R.makeZip([
            { name: 'Gap-win32-x64/Gap.exe', data: 'exe' },
            { name: 'Gap-win32-x64/Gap.exe.sig', data: 'sig' },
            { name: 'Gap-win32-x64/resources/app/versions.json', data: JSON.stringify(pkgManifest) }
        ]));
        const versionsFile = path.join(root, 'versions.json');
        fs.writeFileSync(versionsFile, JSON.stringify({ app: { version: '1.2.3-nightly.4', build: 40, requiresFullUpdate: true }, files }));

        await tools.fillFullPackage(zipPath, versionsFile);
        const written = JSON.parse(fs.readFileSync(versionsFile, 'utf8')).app.fullPackage;
        assert.equal(written.asset, path.basename(zipPath));
        assert.equal(written.size, fs.statSync(zipPath).size);
        assert.equal(written.sha256, R.sha256(fs.readFileSync(zipPath)));
        assert.equal(written.unpackedSize, 6 + JSON.stringify(pkgManifest).length);
        assert.equal(written.version, '1.2.3-nightly.4');
        assert.equal(written.build, 40);

        // Versi naik di repo tapi ZIP lama: ditolak, manifest tidak berubah.
        const before = fs.readFileSync(versionsFile, 'utf8');
        const bumped = JSON.parse(before);
        bumped.app.build = 41;
        fs.writeFileSync(versionsFile, JSON.stringify(bumped));
        await assert.rejects(tools.fillFullPackage(zipPath, versionsFile), /Bangun ulang ZIP/);
        bumped.app.build = 40;
        bumped.files = { 'main.js': 'b'.repeat(64) };
        fs.writeFileSync(versionsFile, JSON.stringify(bumped));
        await assert.rejects(tools.fillFullPackage(zipPath, versionsFile), /hash berkas/);

        // Rilis berikutnya: entri milik versi lama dibuang oleh update-hashes biasa.
        const next = { app: { version: '1.2.3-nightly.5', build: 41, fullPackage: written } };
        const logs = [];
        const origLog = console.log;
        console.log = (...a) => logs.push(a.join(' '));
        try { tools.dropStaleFullPackage(next); } finally { console.log = origLog; }
        assert.equal(next.app.fullPackage, undefined);
        assert.ok(logs.some((l) => l.includes('--full-package')));
    } finally {
        R.removeRoot(root);
    }
});
