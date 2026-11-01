// VN-04 (B): preview tidak meninggalkan bekas di progres pemain.
//
// Preview Live bukan simulasi. Ia menjalankan engine loop yang sama persis dengan
// gameplay, jadi tiap efek samping milik gameplay dipunyai preview juga: baris
// yang "sudah dibaca", snapshot variabel cerita, flag hub, isi vfs, achievement.
//
// YANG PALING PENTING DI BERKAS INI, dan yang paling gampang salah: izin menulis
// mengikuti ASAL operasi, bukan keberadaan preview. Versi pertama gerbang ini
// memakai satu boolean global, dan akibatnya jendela hub preview yang terbuka
// ikut menelan flag dan menolak save pemain yang masih sah. Karena itu test di
// sini memanggil handler dengan SENDER yang berbeda-beda, bukan cuma membalik
// hasil sebuah boolean dari true ke false. Membalik boolean akan meloloskan
// justru bug yang paling mahal.
//
// Window preview dibuat lewat jalur pembuatan yang sesungguhnya dengan
// BrowserWindow tiruan yang punya lifecycle (closed/isDestroyed), bukan dikenali
// lewat nama variabel di dalam source. Yang diuji kepemilikan dan lifecycle-nya.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const crypto = require('node:crypto');
const Module = require('node:module');
const { EventEmitter } = require('node:events');
const {
    muatCoreTerisolasi, muatProgressGate, muatSaveSystem
} = require('./helpers/engine-sandbox');
const { engineDir } = require('./helpers/paths');
// Sandbox player dipakai bagian terakhir berkas ini: proxy command yang engine
// serahkan ke kreator harus diuji lewat display-controller asli, bukan ditiru.
const { buatPlayer } = require('./helpers/player-sandbox');

const SCRIPT = [
    { type: 'dialogue', text: 'Baris satu' },
    { type: 'dialogue', text: 'Baris dua' }
];

// Nomor webContents window gameplay. Angka apa pun boleh asal bukan milik window
// preview; yang penting ia TIDAK pernah didaftarkan sebagai pemilik preview.
const GAMEPLAY_ID = 1000;
const gameplayEvent = () => ({ sender: { id: GAMEPLAY_ID, send() {} } });

function loadModule(filename, overrides) {
    const full = path.join(engineDir, filename);
    const mod = new Module(full, module);
    mod.filename = full;
    mod.paths = Module._nodeModulePaths(engineDir);
    mod.require = (id) => Object.prototype.hasOwnProperty.call(overrides, id)
        ? overrides[id]
        : require(id.startsWith('.') ? path.resolve(engineDir, id) : id);
    mod._compile(fs.readFileSync(full, 'utf8'), full);
    return mod.exports;
}

/** BrowserWindow tiruan yang benar-benar punya siklus hidup. */
function makeWindowClass(opened) {
    let nextId = 2000;
    return class FakeWindow extends EventEmitter {
        constructor() {
            super();
            this.destroyed = false;
            this.webContents = new EventEmitter();
            this.webContents.id = nextId++;
            this.webContents.send = () => {};
            this.webContents.isDestroyed = () => this.destroyed;
            this.webContents.executeJavaScript = async () => {};
            opened.push(this);
        }
        loadFile(file) { this.loaded = file; }
        isDestroyed() { return this.destroyed; }
        show() {}
        focus() {}
        close() { this.destroyed = true; this.emit('closed'); }
    };
}

/**
 * Rakitan seperti index.js, dengan window tiruan dan novel fixture di direktori
 * sementara di luar repo. Satu gerbang dipakai bersama semua modul; memberi tiap
 * modul gerbangnya sendiri akan membuat seluruh berkas ini lulus tanpa menguji
 * apa pun.
 */
function assemble(t, options = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vn04b-'));
    t.after(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch (e) { /* biarkan */ } });

    const novel = path.join(root, 'Novel Uji');
    fs.mkdirSync(path.join(novel, 'Chapter 1'), { recursive: true });
    fs.writeFileSync(path.join(novel, 'hub-flags.json'), JSON.stringify({ flags: { asli: true } }));
    fs.writeFileSync(path.join(novel, 'vfs.json'), JSON.stringify({ files: { 'a.chr': 1 } }));
    fs.writeFileSync(path.join(novel, 'story-vars.json'), JSON.stringify({ vars: { afeksi: 1 } }));
    fs.writeFileSync(path.join(novel, 'achievements.json'), JSON.stringify(options.defs || []));
    fs.writeFileSync(path.join(novel, 'player.html'), '<!doctype html><title>Fixture custom</title>');
    // Naskah sungguhan di disk: save-system dan loader membacanya dari sana saat
    // test menjalankan penulis aslinya, bukan dari jawaban fs tiruan.
    fs.writeFileSync(path.join(novel, 'Chapter 1', 'script.json'), JSON.stringify(options.naskah || SCRIPT));

    const script = options.naskah || SCRIPT;
    const gate = muatProgressGate();
    const { core } = muatCoreTerisolasi({ naskah: script, gate, novelExists: true });

    const windows = [];
    const previewHandlers = {};
    const preview = loadModule('preview-manager.js', {
        './core': core,
        electron: {
            BrowserWindow: makeWindowClass(windows),
            ipcMain: {
                on: (name, fn) => { previewHandlers[name] = fn; },
                handle: (name, fn) => { previewHandlers[name] = fn; }
            }
        },
        './hub-scaffolder': { ensureLocalHub() {} },
        // startEmbeddedPlaythrough menyusun path chapter dari direktori aplikasi
        // yang sesungguhnya, bukan dari fixture. Tanpa pengalihan ini ia gagal
        // membaca script.json lalu keluar SEBELUM masuk mode preview, dan test
        // isolasinya akan hijau tanpa pernah ada preview yang berjalan. Yang
        // dialihkan cuma pembacaan naskah; sisanya tetap fs sungguhan supaya bukti
        // sidik jari direktori di bawah tetap berarti.
        fs: Object.assign({}, fs, {
            readFileSync: (p, ...rest) => String(p).endsWith('script.json')
                ? JSON.stringify(script)
                : fs.readFileSync(p, ...rest)
        }),
        './player-source-resolver': {
            resolvePlayerSource: (_chapter, global) => require(path.join(engineDir, 'player-source-resolver'))
                .resolvePlayerSource(path.join(novel, 'Chapter 1'), global, novel)
        }
    });
    preview.registerHandlers();

    gate.setPreviewContext({
        isPreviewSender: (id) => preview.isPreviewSender(id),
        isPreviewSession: () => preview.isPreviewSession(),
        hasActivePreview: () => preview.isAnyPreviewActive(),
        overlayForSender: (id) => preview.overlayForSender(id),
        overlayForSession: () => preview.overlayForSession(),
        captureSessionToken: () => preview.captureSessionToken()
    });

    const hubHandlers = {};
    const hub = loadModule('hub-config-manager.js', { './progress-gate': gate });
    // Koordinator wajib sejak VN-07 C3C. Handler state pemain yang diuji di sini
    // sendiri tidak mengambil lock, jadi koordinator kosong cukup.
    const { createChapterCoordinator } = require(path.join(engineDir, 'chapter-coordinator.js'));
    hub.registerHandlers({
        ipcMain: {
            handle: (name, fn) => { hubHandlers[name] = fn; },
            on: (name, fn) => { hubHandlers[name] = fn; }
        },
        visualNovelsDirectory: root,
        getMainWindow: () => null,
        chapterCoordinator: createChapterCoordinator({})
    });

    const achievementHandlers = {};
    const achievements = loadModule('achievement-manager.js', { './progress-gate': gate });
    // Koordinator wajib sejak VN-07 C3D. Beda dengan hub di atas: save-defs (data kreator,
    // ikut koordinator) diuji menulis di sini, dan koordinator kosong menahan semua tulisan
    // novel. Jadi yang dipakai koordinator chapter-services seperti di index.js, dengan
    // akar artefak bersaudara di temp, bukan di dalam pohon novel.
    const artifactsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vn04b-transaksi-'));
    t.after(() => { try { fs.rmSync(artifactsRoot, { recursive: true, force: true }); } catch (e) { /* biarkan */ } });
    const { createChapterServices } = require(path.join(engineDir, 'chapter-services.js'));
    achievements.registerHandlers({
        ipcMain: { handle: (name, fn) => { achievementHandlers[name] = fn; } },
        visualNovelsDirectory: root,
        chapterCoordinator: createChapterServices({ visualNovelsRoot: root, artifactsRoot }).coordinator
    });

    // Pelacak seen: tiruan yang mencatat pemanggilan (default), atau pelacak
    // SUNGGUHAN yang menulis seen.json ke fixture. Yang kedua dipakai test bukti
    // disk: tiruan bisa membuktikan sebuah fungsi dipanggil, tidak bisa
    // membuktikan berkasnya lahir di tempat yang benar.
    const seen = [];
    const pelacakSeen = options.seenNyata
        ? require(path.join(engineDir, 'seen-tracker')).buatPelacak(root)
        : {
            tandaiBaris(storyTitle, chapter, speaker, text) {
                seen.push({ storyTitle, chapter, text });
                return false;
            }
        };
    core.setSeenTracker(pelacakSeen);

    const setFlag = (event, key = 'baru') => hubHandlers['vn-hub:set-story-flag'](event,
        { novelTitle: 'Novel Uji', key, value: true });
    const readFlags = () => JSON.parse(fs.readFileSync(path.join(novel, 'hub-flags.json'), 'utf8')).flags;

    return {
        root, novel, gate, core, preview, previewHandlers, windows,
        hubHandlers, achievementHandlers, seen, pelacakSeen, setFlag, readFlags
    };
}

function playerSession(core) {
    core.setState({
        currentStoryTitle: 'Novel Uji',
        currentChapter: 'Chapter 1',
        currentVNIndex: 0,
        currentVNScript: SCRIPT,
        vnDialogueHistory: [],
        currentVNState: { variables: { afeksi: 5 }, backgroundStack: [{}] }
    });
}

function playToEnd(core, steps = 4) {
    for (let i = 0; i < steps; i++) {
        core.processAndSendVNUpdate();
        core.incrementIndex();
    }
}

/** Sidik jari seluruh isi direktori: path relatif -> SHA-256. */
function inventory(root) {
    const result = new Map();
    const walk = (dir, prefix) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            const relative = prefix ? prefix + '/' + entry.name : entry.name;
            if (entry.isDirectory()) walk(full, relative);
            else result.set(relative, crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex'));
        }
    };
    walk(root, '');
    return result;
}

/** Beda dua inventaris: yang bertambah, hilang, dan berubah isinya. */
function inventoryDiff(before, after) {
    return {
        bertambah: [...after.keys()].filter((k) => !before.has(k)),
        hilang: [...before.keys()].filter((k) => !after.has(k)),
        berubah: [...after.keys()].filter((k) => before.has(k) && before.get(k) !== after.get(k))
    };
}

// =============================================
// R1: izin mengikuti asal operasi, bukan keberadaan preview
// =============================================

test('hub preview terbuka tidak menelan flag dari gameplay yang sah', async (t) => {
    const p = assemble(t);
    playerSession(p.core);
    const win = p.preview.openHubPreview('Novel Uji', {}, p.root);

    assert.ok(win, 'Jendela hub preview harus benar-benar terbuka.');
    assert.equal(p.preview.isAnyPreviewActive(), true, 'Ada preview hidup.');
    assert.equal(p.core.getState().currentVNState.variables.afeksi, 5,
        'Hub preview berdiri sendiri: ia tidak mengambil alih sesi gameplay.');

    const result = await p.setFlag(gameplayEvent());
    assert.equal(result.skipped, undefined,
        'Operasi gameplay tidak boleh dilewati hanya karena ada window preview lain terbuka.');
    assert.equal(p.readFlags().baru, true, 'Flag pemain harus benar-benar tertulis.');
});

test('save gameplay tetap tersedia selama jendela hub preview terbuka', async (t) => {
    const p = assemble(t);
    playerSession(p.core);
    p.preview.openHubPreview('Novel Uji', {}, p.root);

    const { handlers, tulisan } = muatSaveSystem({ core: p.core, gate: p.gate });
    const replies = [];
    handlers['vn-engine:save-game'](
        { sender: { id: GAMEPLAY_ID, send: (...a) => replies.push(a) } }, { slotId: 1 });
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(tulisan.length, 1, 'Save gameplay ditolak: ' + JSON.stringify(replies));
});

test('flag dari jendela hub preview ditahan, lalu gameplay menulis lagi setelah ditutup', async (t) => {
    const p = assemble(t);
    const win = p.preview.openHubPreview('Novel Uji', {}, p.root);

    const result = await p.setFlag({ sender: win.webContents });
    assert.equal(result.skipped, 'preview');
    assert.equal(p.readFlags().baru, undefined, 'Flag dari preview tidak boleh mendarat.');

    win.close();
    await p.setFlag(gameplayEvent());
    assert.equal(p.readFlags().baru, true, 'Gameplay kembali menulis sesudah preview ditutup.');
});

test('save ditolak saat sesi engine dipegang preview, walau pengirimnya gameplay', async (t) => {
    const p = assemble(t);
    playerSession(p.core);
    const wc = { id: 3001, isDestroyed: () => false, send() {} };
    p.preview.startEmbeddedPlaythrough(wc, 'Novel Uji', 'Chapter 1');

    const { handlers, tulisan } = muatSaveSystem({ core: p.core, gate: p.gate });
    const replies = [];
    handlers['vn-engine:save-game'](
        { sender: { id: GAMEPLAY_ID, send: (channel, data) => replies.push({ channel, data }) } }, { slotId: 1 });
    await new Promise((resolve) => setImmediate(resolve));

    // Sender-nya gameplay, tapi currentVNState sudah milik preview. Menulisnya
    // atas nama pemain akan menyimpan isi preview ke slot save-nya.
    assert.deepEqual(tulisan, [], 'Potret preview tidak boleh tersimpan atas nama gameplay.');
    assert.equal(replies.length, 1);
    assert.equal(replies[0].channel, 'vn-engine:save-error');
});

// =============================================
// R2: preview custom per-entri, termasuk lifecycle-nya
// =============================================

test('IPC dari preview custom per-entri tidak mengubah flag pemain', async (t) => {
    const p = assemble(t);
    p.previewHandlers['vn-engine:preview-special-event'](gameplayEvent(),
        { novel: 'Novel Uji', chapter: 'Chapter 1', type: 'dialogue', text: 'Preview' });

    assert.equal(p.windows.length, 1, 'Jalur custom per-entri harus membuka satu window.');
    assert.match(p.windows[0].loaded, /player\.html$/, 'Yang dimuat player.html milik chapter.');

    const result = await p.setFlag({ sender: p.windows[0].webContents });
    assert.equal(result.skipped, 'preview',
        'Jalur ini tidak memasang flag mode apa pun, jadi predikat berbasis flag melewatkannya.');
    assert.equal(p.readFlags().baru, undefined, 'hub-flags.json tidak boleh berubah.');
});

test('tutup lalu buka ulang preview custom tidak meninggalkan identitas basi', async (t) => {
    const p = assemble(t);
    const open = () => p.previewHandlers['vn-engine:preview-special-event'](gameplayEvent(),
        { novel: 'Novel Uji', chapter: 'Chapter 1', type: 'dialogue', text: 'Preview' });

    open();
    const first = p.windows[0];
    const firstId = first.webContents.id;
    first.close();

    // Identitas yang tertinggal di daftar akan menolak window gameplay berikutnya
    // yang kebetulan mewarisi nomor webContents yang sama.
    assert.equal(p.preview.isPreviewSender(firstId), false,
        'Nomor webContents window yang sudah ditutup harus dilepas dari daftar pemilik preview.');

    open();
    const second = p.windows[p.windows.length - 1];
    assert.notEqual(second.webContents.id, firstId, 'Window kedua punya identitas sendiri.');
    assert.equal(p.preview.isPreviewSender(second.webContents.id), true,
        'Window pengganti harus terdaftar, bukan mewarisi status window lama.');

    const result = await p.setFlag({ sender: second.webContents });
    assert.equal(result.skipped, 'preview');
});

// =============================================
// Penulis internal engine: seen, story-vars, autosave
// =============================================

test('playthrough tersemat tidak menandai baris terbaca dan tidak menulis story-vars', (t) => {
    const p = assemble(t);
    playerSession(p.core);
    const wc = { id: 3002, isDestroyed: () => false, send() {} };
    p.preview.startEmbeddedPlaythrough(wc, 'Novel Uji', 'Chapter 1');

    p.seen.length = 0;
    playToEnd(p.core);

    assert.deepEqual(p.seen, [], 'Preview tidak boleh menandai baris terbaca milik pemain.');
    assert.equal(p.preview.isPreviewSender(wc.id), true,
        'webview yang sedang memutar playthrough juga permukaan preview.');
});

test('berhenti Live memulihkan sesi tapi webview-nya tetap permukaan preview', async (t) => {
    const p = assemble(t);
    playerSession(p.core);
    const wc = { id: 3003, isDestroyed: () => false, send() {} };
    p.preview.startEmbeddedPlaythrough(wc, 'Novel Uji', 'Chapter 1');
    p.preview.stopEmbeddedPlaythrough();

    // Dua umur yang berbeda, dan menyamakannya adalah bug tersendiri. Sesi Live
    // selesai, jadi penulis internal gameplay boleh mencatat lagi. Tapi webview
    // editornya masih hidup dan langsung dipakai mode Per-scene, yang mengirim
    // update-display ke webview yang sama persis.
    assert.equal(p.preview.isPreviewSession(), false, 'Sesi engine kembali milik gameplay.');
    assert.equal(p.preview.isPreviewSender(wc.id), true,
        'Berhenti menjalankan interpreter tidak mengubah webview editor jadi permukaan gameplay.');

    p.seen.length = 0;
    playerSession(p.core);
    playToEnd(p.core);
    assert.ok(p.seen.length > 0,
        'Gerbang yang lupa membuka kembali jauh lebih sunyi daripada yang lupa menutup: ' +
        'progres pemain berhenti tercatat tanpa satu pun error.');

    // Dan IPC baru dari webview itu tetap tertahan, tanpa timer atau callback apa pun.
    const before = inventory(p.root);
    await p.setFlag({ sender: wc });
    assert.deepEqual(inventoryDiff(before, inventory(p.root)), { bertambah: [], hilang: [], berubah: [] },
        'Operasi IPC BARU sesudah stop, bukan callback tertunda.');
});

test('Per-scene yang dibuka tanpa pernah menjalankan Live tetap tertahan', async (t) => {
    const p = assemble(t);
    // Jalur Per-scene tidak pernah memanggil preview:play-chapter. Perlindungan
    // yang menumpang jalur Live berarti kreator harus menyalakan Live dulu supaya
    // tulisannya tertahan, dan itu bukan perlindungan.
    const wc = { id: 3004, isDestroyed: () => false, send() {} };
    p.previewHandlers['preview:register-surface']({ sender: wc }, { webContentsId: wc.id });

    assert.equal(p.preview.isPreviewSession(), false, 'Per-scene tidak mengambil alih sesi engine.');
    assert.equal(p.preview.isPreviewSender(wc.id), true);

    const result = await p.setFlag({ sender: wc });
    assert.equal(result.skipped, 'preview');
    assert.equal(p.readFlags().baru, undefined);
});

test('start dan stop Live berulang pada webview yang sama tetap tertahan', async (t) => {
    const p = assemble(t);
    playerSession(p.core);
    const wc = { id: 3005, isDestroyed: () => false, send() {} };

    for (let putaran = 0; putaran < 3; putaran++) {
        p.preview.startEmbeddedPlaythrough(wc, 'Novel Uji', 'Chapter 1');
        p.preview.stopEmbeddedPlaythrough();
        assert.equal(p.preview.isPreviewSender(wc.id), true,
            'Putaran ke-' + (putaran + 1) + ': identitasnya tidak boleh hilang di tengah jalan.');
    }

    const result = await p.setFlag({ sender: wc });
    assert.equal(result.skipped, 'preview');
});

test('identitas dilepas saat webContents-nya benar-benar dihancurkan', async (t) => {
    const p = assemble(t);
    // webview editor bukan BrowserWindow: ia tidak pernah mengirim 'closed' dan
    // punya 'destroyed' sendiri. Menunggu event yang salah membuat identitasnya
    // tertinggal selamanya.
    const wc = new EventEmitter();
    wc.id = 3006;
    wc.send = () => {};
    wc.isDestroyed = () => false;

    p.previewHandlers['preview:register-surface']({ sender: wc }, { webContentsId: wc.id });
    assert.equal(p.preview.isPreviewSender(wc.id), true);

    wc.emit('destroyed');
    assert.equal(p.preview.isPreviewSender(wc.id), false,
        'Identitas basi menolak window gameplay berikutnya yang mewarisi nomor yang sama.');

    await p.setFlag({ sender: { id: wc.id } });
    assert.equal(p.readFlags().baru, true, 'Nomor itu kembali jadi milik gameplay.');
});

// =============================================
// Urutan aktivasi: pendaftaran dari lifecycle main, bukan dari dom-ready
// =============================================

/** Host renderer tiruan yang bisa menempelkan webview seperti Electron. */
function makeHost(url) {
    const host = new EventEmitter();
    host.getURL = () => url;
    host.attachWebview = (guest) => host.emit('did-attach-webview', {}, guest);
    return host;
}

function makeGuest(id) {
    const guest = new EventEmitter();
    guest.id = id;
    guest.send = () => {};
    guest.isDestroyed = () => false;
    return guest;
}

test('webview yang menempel di editor terdaftar sebelum dom-ready sempat terjadi', async (t) => {
    const p = assemble(t);
    const host = makeHost('file:///app/aset/game/vnManager.html');
    assert.equal(p.preview.watchPreviewHost(host), true);

    const guest = makeGuest(4001);
    host.attachWebview(guest);

    // Belum ada satu pun dom-ready, belum ada invoke dari editor. Celah antara
    // webview menempel dan dom-ready itulah yang dulu terbuka lebar.
    assert.equal(p.preview.isPreviewSender(guest.id), true,
        'Pendaftaran harus sudah berlaku sebelum guest menjalankan apa pun.');

    const result = await p.setFlag({ sender: guest });
    assert.equal(result.skipped, 'preview');
    assert.equal(p.readFlags().baru, undefined);
});

test('webview di luar editor tidak ikut ditandai preview', (t) => {
    const p = assemble(t);
    // Jendela yang sama juga memuat index.html beserta webview YouTube Music.
    const host = makeHost('file:///app/index.html');
    p.preview.watchPreviewHost(host);

    const guest = makeGuest(4002);
    host.attachWebview(guest);

    assert.equal(p.preview.isPreviewSender(guest.id), false,
        'Yang menentukan halaman yang sedang dipegang host saat webview menempel.');
});

test('mengawasi host yang sama dua kali tidak menumpuk listener', (t) => {
    const p = assemble(t);
    const host = makeHost('file:///app/aset/game/vnManager.html');

    assert.equal(p.preview.watchPreviewHost(host), true);
    assert.equal(p.preview.watchPreviewHost(host), false, 'Pemasangan kedua harus ditolak.');
    assert.equal(host.listenerCount('did-attach-webview'), 1);
});

test('registrasi ulang satu permukaan tidak menumpuk listener destroyed', (t) => {
    const p = assemble(t);
    const guest = makeGuest(4003);

    for (let i = 0; i < 4; i++) {
        p.previewHandlers['preview:register-surface']({ sender: guest }, { webContentsId: guest.id });
    }
    assert.equal(guest.listenerCount('destroyed'), 1,
        'webview yang sama didaftarkan ulang tiap ganti mode; listener-nya tidak boleh ikut menumpuk.');

    guest.emit('destroyed');
    assert.equal(p.preview.isPreviewSender(guest.id), false);
});

test('pendaftaran yang lifecycle-nya tidak terpantau dilaporkan gagal, bukan sukses diam', (t) => {
    const p = assemble(t);
    // Nomor yang objek webContents-nya tidak bisa ditemukan: tidak ada yang bisa
    // disambungkan ke 'destroyed', jadi identitasnya akan tertinggal selamanya.
    const hasil = p.previewHandlers['preview:register-surface']({}, { webContentsId: 4004 });

    assert.equal(hasil.success, false, 'Tanpa cleanup, ini bukan pendaftaran yang selesai.');
    assert.equal(hasil.protected, true, 'Tapi nomornya tetap diklaim: melindungi dulu, mengeluh kemudian.');
    assert.equal(hasil.tracked, false);
    assert.match(hasil.message, /lifecycle/i, 'Pesannya harus menyebut apa yang sebenarnya gagal.');
    assert.equal(p.preview.isPreviewSender(4004), true);
});

test('webview yang hancur sebelum jawaban tetap terlepas dari daftar', (t) => {
    const p = assemble(t);
    const guest = makeGuest(4005);
    p.previewHandlers['preview:register-surface']({ sender: guest }, { webContentsId: guest.id });

    // Jawaban invoke belum tentu sampai ke renderer yang sudah hilang; yang
    // menentukan pelepasannya lifecycle webContents, bukan siapa yang menunggu.
    guest.emit('destroyed');

    assert.equal(p.preview.isPreviewSender(guest.id), false);
    assert.equal(guest.listenerCount('destroyed'), 0, 'Listener sekali pakai harus ikut lepas.');
});

test('permukaan preview bisa dilepas eksplisit sebelum webContents-nya hancur', async (t) => {
    const p = assemble(t);
    const wc = { id: 3007, isDestroyed: () => false, send() {} };
    p.previewHandlers['preview:register-surface']({ sender: wc }, { webContentsId: wc.id });
    assert.equal(p.preview.isPreviewSender(wc.id), true);

    p.previewHandlers['preview:release-surface']({ sender: wc }, { webContentsId: wc.id });
    assert.equal(p.preview.isPreviewSender(wc.id), false);

    await p.setFlag({ sender: wc });
    assert.equal(p.readFlags().baru, true);
});

// =============================================
// Achievement dan data kreator
// =============================================

test('unlock dan sweep achievement ditahan bila pengirimnya preview', async (t) => {
    const defs = [{ id: 'tamat', title: 'Tamat', unlockFlag: 'asli' }];
    const p = assemble(t, { defs });
    const win = p.preview.openHubPreview('Novel Uji', {}, p.root);
    const fromPreview = { sender: win.webContents };

    const unlock = await p.achievementHandlers['achievements:unlock'](fromPreview,
        { novelTitle: 'Novel Uji', id: 'tamat' });
    const list = await p.achievementHandlers['achievements:list'](fromPreview, { novelTitle: 'Novel Uji' });

    assert.equal(unlock.skipped, 'preview');
    assert.deepEqual(list.newlyUnlocked, [], 'Sweep itu penulis walau namanya terbaca seperti pembacaan.');
    assert.equal(fs.existsSync(path.join(p.novel, 'achievements-state.json')), false,
        'Berkas progres achievement tidak boleh lahir dari preview.');
});

test('sweep achievement dari gameplay tetap membuka kunci walau preview terbuka', async (t) => {
    const defs = [{ id: 'tamat', title: 'Tamat', unlockFlag: 'asli' }];
    const p = assemble(t, { defs });
    p.preview.openHubPreview('Novel Uji', {}, p.root);

    const list = await p.achievementHandlers['achievements:list'](gameplayEvent(), { novelTitle: 'Novel Uji' });

    assert.equal(list.newlyUnlocked.length, 1, 'Flag yang sudah truthy harus tetap membuka achievement.');
    assert.equal(fs.existsSync(path.join(p.novel, 'achievements-state.json')), true);
});

test('definisi achievement milik kreator tetap boleh ditulis dari editor saat preview terbuka', async (t) => {
    const p = assemble(t);
    const win = p.preview.openHubPreview('Novel Uji', {}, p.root);

    const result = await p.achievementHandlers['achievements:save-defs']({ sender: win.webContents }, {
        novelTitle: 'Novel Uji',
        defs: [{ id: 'baru', title: 'Baru' }]
    });

    assert.equal(result.success, true);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(p.novel, 'achievements.json'), 'utf8'))
        .map((d) => d.id), ['baru'],
        'achievements.json itu data kreator, bukan progres pemain. Menahannya akan membuat ' +
        'editor gagal menyimpan hanya karena ada preview terbuka di sebelahnya.');
});

// =============================================
// Bukti disk: sidik jari direktori sebelum dan sesudah
// =============================================

test('preview tidak mengubah satu berkas pun di direktori novel', async (t) => {
    const defs = [{ id: 'tamat', title: 'Tamat', unlockFlag: 'asli' }];
    const p = assemble(t, { defs });
    const hubWindow = p.preview.openHubPreview('Novel Uji', {}, p.root);
    p.previewHandlers['vn-engine:preview-special-event'](gameplayEvent(),
        { novel: 'Novel Uji', chapter: 'Chapter 1', type: 'dialogue', text: 'Preview' });
    const customWindow = p.windows[p.windows.length - 1];

    const before = inventory(p.root);

    for (const sender of [{ sender: hubWindow.webContents }, { sender: customWindow.webContents }]) {
        await p.hubHandlers['vn-hub:set-story-flag'](sender, { novelTitle: 'Novel Uji', key: 'baru', value: true });
        await p.hubHandlers['vn-hub:clear-story-flags'](sender, 'Novel Uji');
        await p.hubHandlers['vn-novel:vfs-set'](sender, { novelTitle: 'Novel Uji', key: 'b.chr', value: 2 });
        await p.hubHandlers['vn-novel:vfs-remove'](sender, { novelTitle: 'Novel Uji', key: 'a.chr' });
        await p.hubHandlers['vn-hub:clear-story-vars'](sender, 'Novel Uji');
        await p.hubHandlers['vn-player:persist-story-vars'](sender,
            { novelTitle: 'Novel Uji', chapter: 'Chapter 1', vars: { afeksi: 99 } });
        await p.achievementHandlers['achievements:unlock'](sender, { novelTitle: 'Novel Uji', id: 'tamat' });
        await p.achievementHandlers['achievements:list'](sender, { novelTitle: 'Novel Uji' });
    }

    assert.deepEqual(inventoryDiff(before, inventory(p.root)), { bertambah: [], hilang: [], berubah: [] },
        'Enam belas operasi tulis dari dua permukaan preview tidak boleh meninggalkan satu byte pun.');
});

test('kontrol: gameplay benar-benar mengubah berkas yang diharapkan', async (t) => {
    const defs = [{ id: 'tamat', title: 'Tamat', unlockFlag: 'asli' }];
    const p = assemble(t, { defs });
    const before = inventory(p.root);

    await p.hubHandlers['vn-hub:set-story-flag'](gameplayEvent(), { novelTitle: 'Novel Uji', key: 'baru', value: true });
    await p.hubHandlers['vn-novel:vfs-set'](gameplayEvent(), { novelTitle: 'Novel Uji', key: 'b.chr', value: 2 });
    await p.hubHandlers['vn-player:persist-story-vars'](gameplayEvent(),
        { novelTitle: 'Novel Uji', chapter: 'Chapter 1', vars: { afeksi: 99 } });
    await p.achievementHandlers['achievements:list'](gameplayEvent(), { novelTitle: 'Novel Uji' });

    const diff = inventoryDiff(before, inventory(p.root));
    assert.deepEqual(diff.berubah.sort(),
        ['Novel Uji/hub-flags.json', 'Novel Uji/story-vars.json', 'Novel Uji/vfs.json'],
        'Tanpa ini, test isolasi di atas bisa hijau hanya karena penulisnya tidak pernah jalan.');
    assert.deepEqual(diff.bertambah, ['Novel Uji/achievements-state.json'],
        'Berkas yang BARU LAHIR juga harus terdeteksi, bukan cuma yang berubah isinya.');
    assert.deepEqual(diff.hilang, []);
});

test('kontrol: penghapusan berkas progres ikut terdeteksi inventaris', async (t) => {
    const p = assemble(t);
    const before = inventory(p.root);

    await p.hubHandlers['vn-hub:clear-story-vars'](gameplayEvent(), 'Novel Uji');

    assert.deepEqual(inventoryDiff(before, inventory(p.root)).hilang, ['Novel Uji/story-vars.json'],
        'Menghapus juga mengubah progres, dan itu yang paling mahal kalau lolos diam-diam.');
});

// =============================================
// Overlay: progres sementara yang bisa dibaca kembali
// =============================================

test('flag yang ditulis preview terbaca lagi oleh preview yang sama', async (t) => {
    const p = assemble(t);
    const win = p.preview.openHubPreview('Novel Uji', {}, p.root);
    const from = { sender: win.webContents };

    await p.setFlag(from, 'rute');
    const readBack = await p.hubHandlers['vn-hub:get-story-flags'](from, 'Novel Uji');

    assert.equal(readBack.flags.rute, true,
        'Menahan tulisan tanpa overlay membuat naskah bercabang salah di preview ' +
        'dan benar di gameplay: bug yang paling melelahkan untuk dikejar kreator.');
    assert.equal(readBack.flags.asli, true, 'Nilai awal pemain tetap jadi dasarnya.');
    assert.equal(p.readFlags().rute, undefined, 'Disk pemain tidak boleh ikut berubah.');
});

test('penghapusan di preview tidak dihidupkan lagi oleh pembacaan disk', async (t) => {
    const p = assemble(t);
    const win = p.preview.openHubPreview('Novel Uji', {}, p.root);
    const from = { sender: win.webContents };

    await p.hubHandlers['vn-hub:clear-story-vars'](from, 'Novel Uji');
    const readBack = await p.hubHandlers['vn-hub:get-story-vars'](from, 'Novel Uji');

    assert.deepEqual(readBack.vars, {},
        'Tanpa nisan, pembacaan berikutnya jatuh ke disk dan nilai yang dihapus hidup lagi.');
    assert.equal(JSON.parse(fs.readFileSync(path.join(p.novel, 'story-vars.json'), 'utf8')).vars.afeksi, 1,
        'Berkas pemain tetap utuh.');
});

test('achievement yang dibuka preview terlihat terbuka di preview itu saja', async (t) => {
    const defs = [{ id: 'tamat', title: 'Tamat' }];
    const p = assemble(t, { defs });
    const win = p.preview.openHubPreview('Novel Uji', {}, p.root);
    const from = { sender: win.webContents };

    const unlock = await p.achievementHandlers['achievements:unlock'](from, { novelTitle: 'Novel Uji', id: 'tamat' });
    const list = await p.achievementHandlers['achievements:list'](from, { novelTitle: 'Novel Uji' });
    const listGameplay = await p.achievementHandlers['achievements:list'](gameplayEvent(), { novelTitle: 'Novel Uji' });

    assert.equal(unlock.skipped, 'preview');
    assert.equal(list.achievements[0].unlocked, true, 'Preview melihat hasil aksinya sendiri.');
    assert.equal(listGameplay.achievements[0].unlocked, false, 'Gameplay tidak ikut terpengaruh.');
    assert.equal(fs.existsSync(path.join(p.novel, 'achievements-state.json')), false,
        'Membaca daftar tidak boleh diam-diam melahirkan berkas progres.');
});

test('dua preview yang berdiri sendiri tidak berbagi perubahan', async (t) => {
    const p = assemble(t);
    const first = p.preview.openHubPreview('Novel Uji', {}, p.root);
    p.previewHandlers['vn-engine:preview-special-event'](gameplayEvent(),
        { novel: 'Novel Uji', chapter: 'Chapter 1', type: 'dialogue', text: 'Preview' });
    const second = p.windows[p.windows.length - 1];

    await p.setFlag({ sender: first.webContents }, 'dariSatu');
    const readTwo = await p.hubHandlers['vn-hub:get-story-flags']({ sender: second.webContents }, 'Novel Uji');

    assert.equal(readTwo.flags.dariSatu, undefined,
        'Kreator yang membuka dua preview sedang membandingkan dua keadaan; ' +
        'overlay bersama membuat perubahan di satu jendela muncul di jendela lain.');
});

test('preview berikutnya pada permukaan yang sama tidak mewarisi overlay lama', async (t) => {
    const p = assemble(t);
    const win = p.preview.openHubPreview('Novel Uji', {}, p.root);
    const id = win.webContents.id;
    await p.setFlag({ sender: win.webContents }, 'lama');

    // Permukaannya berakhir: overlay-nya ikut dibuang, bukan disimpan untuk nanti.
    p.previewHandlers['preview:release-surface']({ sender: win.webContents }, { webContentsId: id });
    p.previewHandlers['preview:register-surface']({ sender: win.webContents }, { webContentsId: id });

    const readBack = await p.hubHandlers['vn-hub:get-story-flags']({ sender: win.webContents }, 'Novel Uji');
    assert.equal(readBack.flags.lama, undefined,
        'Preview baru mengikuti kebijakan nilai awal, bukan mewarisi sesi sebelumnya.');
    assert.equal(readBack.flags.asli, true, 'Nilai awalnya kembali dari progres pemain.');
});

test('kondisi cerita di sesi preview membaca flag lewat overlay, bukan disk', (t) => {
    const naskah = [
        { type: 'dialogue', text: 'Mulai' },
        { type: 'load_hub_flags', prefix: 'hf_', source: 'both' },
        { type: 'dialogue', text: 'Sesudah' }
    ];
    const p = assemble(t, { naskah });
    playerSession(p.core);
    const wc = { id: 3101, isDestroyed: () => false, send() {} };
    p.preview.startEmbeddedPlaythrough(wc, 'Novel Uji', 'Chapter 1');

    // Yang ditulis lewat jalur IPC milik permukaan yang sama harus terlihat oleh
    // engine loop sesi itu: keduanya satu playthrough.
    const overlay = p.preview.overlayForSession();
    assert.ok(overlay, 'Sesi preview harus punya overlay.');
    overlay.writeDoc('Novel Uji', 'hub-flags', { flags: { asli: true, dariPreview: true } });

    p.core.processAndSendVNUpdate();
    p.core.incrementIndex();
    p.core.processAndSendVNUpdate();

    const vars = p.core.getState().currentVNState.variables;
    assert.equal(vars.hf_dariPreview, true,
        'Overlay yang cuma dipasang di setter membuat preview menulis ke satu tempat ' +
        'lalu membaca dari tempat lain.');
});

test('gameplay tetap menulis progresnya sendiri selagi hub preview terbuka', async (t) => {
    const p = assemble(t);
    const win = p.preview.openHubPreview('Novel Uji', {}, p.root);

    await p.setFlag(gameplayEvent(), 'dariGameplay');
    await p.setFlag({ sender: win.webContents }, 'dariPreview');

    assert.equal(p.readFlags().dariGameplay, true, 'Tulisan gameplay mendarat di disk.');
    assert.equal(p.readFlags().dariPreview, undefined, 'Tulisan preview tidak.');

    win.close();
    assert.equal(p.readFlags().dariGameplay, true,
        'Membuang overlay preview tidak boleh ikut membuang tulisan gameplay.');
});

// =============================================
// Kepemilikan pekerjaan async dan pemulihan sesi
// =============================================

test('token pekerjaan lama kedaluwarsa begitu sesinya berganti', (t) => {
    const p = assemble(t);
    playerSession(p.core);
    const wc = { id: 3201, isDestroyed: () => false, send() {} };

    p.preview.startEmbeddedPlaythrough(wc, 'Novel Uji', 'Chapter 1');
    const tokenPreview = p.preview.captureSessionToken();
    assert.equal(p.preview.isSessionTokenCurrent(tokenPreview), true);

    p.preview.stopEmbeddedPlaythrough();
    assert.equal(p.preview.isSessionTokenCurrent(tokenPreview), false,
        'Callback yang selesai sesudah stop tidak boleh mengaku milik sesi sekarang.');

    // Sesi baru pada webview yang sama: nomor sender-nya identik, jadi sender saja
    // tidak pernah bisa membedakan dua sesi berurutan.
    p.preview.startEmbeddedPlaythrough(wc, 'Novel Uji', 'Chapter 1');
    const tokenBaru = p.preview.captureSessionToken();
    assert.equal(p.preview.isSessionTokenCurrent(tokenPreview), false,
        'Pekerjaan sesi lama tetap ditolak walau webview-nya sama persis.');
    assert.equal(p.preview.isSessionTokenCurrent(tokenBaru), true,
        'Pekerjaan sesi baru harus tetap bekerja.');
});

test('token yang tidak dikenali dianggap kedaluwarsa', (t) => {
    const p = assemble(t);
    assert.equal(p.preview.isSessionTokenCurrent(null), false);
    assert.equal(p.preview.isSessionTokenCurrent({}), false,
        'Menerima token yang tidak dikenali sama saja tidak punya penjaga.');
});

test('preview kedua ditolak dengan diagnosis, bukan menimpa backup preview pertama', (t) => {
    const p = assemble(t);
    playerSession(p.core);
    const sebelum = JSON.stringify(p.core.getState().currentVNState.variables);

    const wc = { id: 3202, isDestroyed: () => false, send() {} };
    p.preview.startEmbeddedPlaythrough(wc, 'Novel Uji', 'Chapter 1');

    // Slot backup cuma satu. Preview kedua yang memotret state milik preview
    // pertama menyimpan isi preview sebagai "sesi gameplay", dan sesi pemain yang
    // asli tidak bisa dipulihkan siapa pun lagi.
    const hasil = p.preview.openPlayerPreview('Novel Uji', {}, p.root, 'Chapter 1');
    assert.equal(hasil && hasil.success, false, 'Overlap yang belum didukung harus ditolak.');
    assert.equal(hasil.code, 'PREVIEW_SESI_BENTROK', 'Penolakannya harus terdiagnosis.');

    p.preview.stopEmbeddedPlaythrough();
    assert.equal(JSON.stringify(p.core.getState().currentVNState.variables), sebelum,
        'Sesi asli tetap bisa pulih utuh sesudah penolakan.');
});

test('sesudah restore, cerita dan urutan undian lanjut sama dengan kontrol tanpa preview', (t) => {
    const naskah = [
        { type: 'dialogue', text: 'A' },
        { type: 'set_var', name: 'undian', op: 'random', value: [1, 1000000] },
        { type: 'dialogue', text: 'B' }
    ];

    // Kontrol: tidak pernah membuka preview sama sekali.
    const kontrol = assemble(t, { naskah });
    kontrol.core.setState({
        currentStoryTitle: 'Novel Uji', currentChapter: 'Chapter 1',
        currentVNIndex: 0, currentVNScript: naskah, vnDialogueHistory: [],
        currentVNState: { variables: {}, backgroundStack: [{}], rng: { versi: 1, semai: 777, langkah: 0 } }
    });
    playToEnd(kontrol.core, 2);
    const acuan = kontrol.core.getState().currentVNState;

    // Jalur yang sama, tapi disela preview lalu dipulihkan.
    const p = assemble(t, { naskah });
    p.core.setState({
        currentStoryTitle: 'Novel Uji', currentChapter: 'Chapter 1',
        currentVNIndex: 0, currentVNScript: naskah, vnDialogueHistory: [],
        currentVNState: { variables: {}, backgroundStack: [{}], rng: { versi: 1, semai: 777, langkah: 0 } }
    });
    const wc = { id: 3203, isDestroyed: () => false, send() {} };
    p.preview.startEmbeddedPlaythrough(wc, 'Novel Uji', 'Chapter 1');
    playToEnd(p.core, 2);                       // preview ikut mengambil undian
    p.preview.stopEmbeddedPlaythrough();
    playToEnd(p.core, 2);                       // baru gameplay yang sesungguhnya

    const sesudah = p.core.getState().currentVNState;
    // Kesamaan objek saja bukan bukti restore benar: yang membuktikan adalah
    // cerita yang dilanjutkan DAN satu undian sesudahnya.
    assert.equal(sesudah.variables.undian, acuan.variables.undian,
        'Undian sesudah restore harus sama dengan jalur yang tidak pernah membuka preview.');
    assert.deepEqual(sesudah.rng, acuan.rng, 'Posisi urutan undian ikut pulih, bukan cuma nilainya.');
});

test('gagal memuat chapter tidak meninggalkan sesi setengah terambil alih', (t) => {
    const p = assemble(t);
    playerSession(p.core);
    const sebelum = {
        judul: p.core.getState().currentStoryTitle,
        variabel: JSON.stringify(p.core.getState().currentVNState.variables)
    };

    const hasil = p.preview.startEmbeddedPlaythrough(null, 'Novel Uji', 'Chapter 1');

    assert.equal(hasil.success, false, 'webContents tidak sah harus ditolak.');
    assert.equal(p.preview.isPreviewSession(), false,
        'Kegagalan sebelum pengambilalihan tidak boleh menyalakan mode preview.');
    assert.equal(p.core.getState().currentStoryTitle, sebelum.judul);
    assert.equal(JSON.stringify(p.core.getState().currentVNState.variables), sebelum.variabel);
});

// =============================================
// Umur konteks: permukaan, sesi, dan overlay hidup sendiri-sendiri
// =============================================

test('sentuhan pertama membekukan dokumen, tulisan gameplay sesudahnya tidak menembus', async (t) => {
    const p = assemble(t);
    const win = p.preview.openHubPreview('Novel Uji', {}, p.root);
    const dariPreview = { sender: win.webContents };

    // Preview cuma MEMBACA. Tanpa kebijakan sentuhan pertama, pembacaan kedua
    // menjawab nilai yang berbeda dan naskah bercabang di tengah sesi karena
    // pemain di window sebelah menyimpan progresnya.
    assert.equal((await p.hubHandlers['vn-hub:get-story-flags'](dariPreview, 'Novel Uji')).flags.asli, true);

    await p.hubHandlers['vn-hub:set-story-flag'](gameplayEvent(),
        { novelTitle: 'Novel Uji', key: 'asli', value: false });
    assert.equal(p.readFlags().asli, false, 'Kontrol: gameplay benar-benar menulis ke disk.');

    assert.equal((await p.hubHandlers['vn-hub:get-story-flags'](dariPreview, 'Novel Uji')).flags.asli, true,
        'Dokumen yang sudah dibaca preview mengikuti disk pemain.');
    assert.equal((await p.hubHandlers['vn-hub:get-story-flags'](gameplayEvent(), 'Novel Uji')).flags.asli, false,
        'Gameplay tetap membaca berkasnya sendiri, bukan salinan beku milik preview.');
});

test('berkas yang lahir dari gameplay tidak muncul di preview yang sudah menyentuhnya', async (t) => {
    const defs = [{ id: 'tamat', title: 'Tamat' }];
    const p = assemble(t, { defs });
    const win = p.preview.openHubPreview('Novel Uji', {}, p.root);
    const dariPreview = { sender: win.webContents };

    // achievements-state.json belum ada sama sekali saat preview menyentuhnya.
    assert.equal(fs.existsSync(path.join(p.novel, 'achievements-state.json')), false);
    const awal = await p.achievementHandlers['achievements:list'](dariPreview, { novelTitle: 'Novel Uji' });
    assert.equal(awal.achievements[0].unlocked, false);

    await p.achievementHandlers['achievements:unlock'](gameplayEvent(), { novelTitle: 'Novel Uji', id: 'tamat' });
    assert.equal(fs.existsSync(path.join(p.novel, 'achievements-state.json')), true,
        'Kontrol: gameplay benar-benar melahirkan berkas progresnya.');

    const lagi = await p.achievementHandlers['achievements:list'](dariPreview, { novelTitle: 'Novel Uji' });
    assert.equal(lagi.achievements[0].unlocked, false,
        'Yang belum ada saat disentuh tetap dianggap belum ada sampai preview berakhir.');
});

test('stop lalu start Live pada webview yang sama tidak mewarisi progres sementara', async (t) => {
    const p = assemble(t);
    playerSession(p.core);
    const wc = { id: 3301, isDestroyed: () => false, send() {} };

    p.preview.startEmbeddedPlaythrough(wc, 'Novel Uji', 'Chapter 1');
    await p.setFlag({ sender: wc }, 'sesiLama');
    assert.equal((await p.hubHandlers['vn-hub:get-story-flags']({ sender: wc }, 'Novel Uji')).flags.sesiLama, true,
        'Prasyarat: sesi pertama memang melihat tulisannya sendiri.');

    p.preview.stopEmbeddedPlaythrough();
    p.preview.startEmbeddedPlaythrough(wc, 'Novel Uji', 'Chapter 1');

    // Nomor webview-nya identik. Overlay yang menempel pada permukaan (bukan pada
    // sesi) membuat sesi kedua melanjutkan keadaan sesi yang sudah ditutup kreator.
    assert.equal((await p.hubHandlers['vn-hub:get-story-flags']({ sender: wc }, 'Novel Uji')).flags.sesiLama, undefined,
        'Sesi baru mewarisi flag sesi yang sudah dihentikan.');
    assert.equal((await p.hubHandlers['vn-hub:get-story-flags']({ sender: wc }, 'Novel Uji')).flags.asli, true,
        'Nilai awalnya kembali dari progres pemain.');
    assert.equal(p.readFlags().sesiLama, undefined, 'Disk pemain tidak tersentuh sepanjang keduanya.');
});

test('Per-scene sesudah Live memakai konteks baru, dan tetap tertahan', async (t) => {
    const p = assemble(t);
    playerSession(p.core);
    const wc = { id: 3302, isDestroyed: () => false, send() {} };

    p.preview.startEmbeddedPlaythrough(wc, 'Novel Uji', 'Chapter 1');
    await p.setFlag({ sender: wc }, 'dariLive');
    p.preview.stopEmbeddedPlaythrough();

    // Sesudah stop, webview-nya langsung dipakai mode Per-scene. Ia masih preview
    // (tulisannya tetap ditahan), tapi ia bukan lagi sesi yang barusan ditutup.
    const hasil = await p.setFlag({ sender: wc }, 'dariPerScene');
    assert.equal(hasil.skipped, 'preview', 'Berhenti menjalankan interpreter bukan izin menulis.');

    const dibaca = await p.hubHandlers['vn-hub:get-story-flags']({ sender: wc }, 'Novel Uji');
    assert.equal(dibaca.flags.dariPerScene, true, 'Per-scene tetap melihat perubahannya sendiri.');
    assert.equal(dibaca.flags.dariLive, undefined, 'Sisa sesi Live tidak ikut terbawa.');
    assert.equal(p.readFlags().dariPerScene, undefined);
});

test('overlay sesi player preview ikut dibuang saat jendelanya ditutup', (t) => {
    const p = assemble(t);
    playerSession(p.core);

    const pertama = p.preview.openPlayerPreview('Novel Uji', {}, p.root, 'Chapter 1');
    // persistStoryVars penulis core yang sesungguhnya, bukan overlay yang ditulis test.
    p.core.setState({ currentVNState: { variables: { dariSesiLama: 81 } } });
    p.core.persistStoryVars();
    assert.equal(p.preview.overlayForSession().readDoc('Novel Uji', 'story-vars').value.vars.dariSesiLama, 81,
        'Prasyarat: sesi pertama memang menyimpan sesuatu.');

    pertama.close();
    assert.equal(p.preview.isPreviewSession(), false, 'Menutup jendelanya mengakhiri sesinya.');

    p.preview.openPlayerPreview('Novel Uji', {}, p.root, 'Chapter 1');
    assert.equal(p.preview.overlayForSession().readDoc('Novel Uji', 'story-vars').hit, false,
        'Preview berikutnya mewarisi overlay sesi yang sudah ditutup.');
});

test('IPC player preview dan pembacaan interpreter memakai konteks yang sama', async (t) => {
    const naskah = [
        { type: 'load_hub_flags', prefix: 'hf_', source: 'hub-flags' },
        { type: 'dialogue', text: 'Sesudah' }
    ];
    const p = assemble(t, { naskah });
    playerSession(p.core);

    const win = p.preview.openPlayerPreview('Novel Uji', {}, p.root, 'Chapter 1');
    await p.setFlag({ sender: win.webContents }, 'pilihan');
    p.core.processAndSendVNUpdate();

    const vars = p.core.getState().currentVNState.variables;
    assert.equal(vars.hf_asli, true, 'Kontrol: interpreter memang membaca fixture yang sama.');
    assert.equal(vars.hf_pilihan, true,
        'Setter IPC dan kondisi cerita mengambil cabang yang berbeda di dalam satu preview.');
});

test('sweep achievement preview mengikuti flag sementara tanpa menulis progres pemain', async (t) => {
    const defs = [{ id: 'uji', title: 'Uji', unlockFlag: 'tercapai' }];
    const p = assemble(t, { defs });
    const win = p.preview.openHubPreview('Novel Uji', {}, p.root);
    const dariPreview = { sender: win.webContents };
    const sebelum = inventory(p.root);

    await p.setFlag(dariPreview, 'tercapai');
    const hasil = await p.achievementHandlers['achievements:list'](dariPreview,
        { novelTitle: 'Novel Uji', sweep: true });

    assert.equal(hasil.achievements[0].unlocked, true,
        'Satu-satunya jalur unlock otomatis harus bisa dicoba sebelum novelnya dirilis.');
    assert.deepEqual(hasil.newlyUnlocked.map((d) => d.id), ['uji']);
    assert.deepEqual(inventoryDiff(sebelum, inventory(p.root)), { bertambah: [], hilang: [], berubah: [] },
        'Hasilnya sementara: tidak satu byte pun mendarat di progres pemain.');

    const gameplay = await p.achievementHandlers['achievements:list'](gameplayEvent(),
        { novelTitle: 'Novel Uji', sweep: true });
    assert.equal(gameplay.achievements[0].unlocked, false,
        'Flag pemicunya cuma ada di preview, jadi gameplay tidak ikut membukanya.');
});

test('sweep:false tetap pembacaan murni, juga di dalam preview', async (t) => {
    const defs = [{ id: 'uji', title: 'Uji', unlockFlag: 'tercapai' }];
    const p = assemble(t, { defs });
    const win = p.preview.openHubPreview('Novel Uji', {}, p.root);
    const dariPreview = { sender: win.webContents };

    await p.setFlag(dariPreview, 'tercapai');
    const hasil = await p.achievementHandlers['achievements:list'](dariPreview,
        { novelTitle: 'Novel Uji', sweep: false });

    assert.deepEqual(hasil.newlyUnlocked, [], 'Membuka panel Extras bukan memainkan novelnya.');
    assert.equal(hasil.achievements[0].unlocked, false);
});

// =============================================
// Pengambilalihan: satu aturan untuk semua pintu masuk
// =============================================

function startLabel(p, labelName) {
    return p.previewHandlers['vn-engine:preview-label'](gameplayEvent(), {
        labelName, basePath: p.root, entries: [{ type: 'dialogue', text: labelName }]
    });
}

test('preview label kedua tidak menimpa backup sesi gameplay', (t) => {
    const p = assemble(t);
    playerSession(p.core);
    const asal = structuredClone(p.core.getState().currentVNState);

    startLabel(p, 'Pertama');
    startLabel(p, 'Kedua');
    p.previewHandlers['vn-engine:close-preview-window'](gameplayEvent());

    assert.deepEqual(p.core.getState().currentVNState, asal,
        'Yang dipulihkan isi preview pertama, bukan sesi pemain yang asli.');
});

test('preview label kedua tetap berjalan, bukan ditolak', (t) => {
    // Kreator yang menekan Preview di label lain tanpa menutup jendelanya dulu
    // sedang melakukan hal yang wajar. Menolaknya bikin tombolnya tampak rusak.
    const p = assemble(t);
    playerSession(p.core);

    startLabel(p, 'Pertama');
    startLabel(p, 'Kedua');

    assert.equal(p.preview.isPreviewSession(), true, 'Preview kedua benar-benar jalan.');
    assert.equal(p.core.getState().currentVNScript[0].name, 'Kedua',
        'Yang tampil potongan label yang barusan diminta.');
});

test('preview label dan preview chapter tidak saling mengambil alih diam-diam', (t) => {
    const p = assemble(t);
    playerSession(p.core);
    const asal = structuredClone(p.core.getState().currentVNState);

    startLabel(p, 'Pertama');
    const hasil = p.preview.openPlayerPreview('Novel Uji', {}, p.root, 'Chapter 1');

    assert.equal(hasil && hasil.success, false, 'Arah label lalu chapter juga overlap.');
    assert.equal(hasil.code, 'PREVIEW_SESI_BENTROK', 'Penolakannya harus terdiagnosis.');

    p.previewHandlers['vn-engine:close-preview-window'](gameplayEvent());
    assert.deepEqual(p.core.getState().currentVNState, asal,
        'Preview yang ditolak tidak boleh merusak pemulihan preview yang masih berjalan.');
});

test('preview label ditolak saat Live memegang sesi, dengan diagnosis ke pemintanya', (t) => {
    const p = assemble(t);
    playerSession(p.core);
    const wc = { id: 3303, isDestroyed: () => false, send() {} };
    p.preview.startEmbeddedPlaythrough(wc, 'Novel Uji', 'Chapter 1');
    const naskahLive = p.core.getState().currentVNScript;

    const diterima = [];
    p.previewHandlers['vn-engine:preview-label'](
        { sender: { id: 9999, send: (kanal, info) => diterima.push({ kanal, info }) } },
        { labelName: 'Pertama', basePath: p.root, entries: [{ type: 'dialogue', text: 'Pertama' }] });

    assert.equal(p.core.getState().currentVNScript, naskahLive,
        'Sesi Live tidak boleh kehilangan naskahnya karena pintu masuk lain.');
    assert.equal(diterima.length, 1, 'Pemintanya harus diberi tahu, bukan cuma log di main.');
    assert.equal(diterima[0].kanal, 'vn-engine:preview-refused');
    assert.match(diterima[0].info.message, /preview/i);
});

test('cerita lanjut normal sesudah preview label dipulihkan', (t) => {
    const p = assemble(t);
    playerSession(p.core);

    startLabel(p, 'Pertama');
    startLabel(p, 'Kedua');
    p.previewHandlers['vn-engine:close-preview-window'](gameplayEvent());

    // Kesamaan objek bukan bukti restore benar: yang membuktikan cerita yang jalan.
    p.core.processAndSendVNUpdate();
    p.core.incrementIndex();
    p.core.processAndSendVNUpdate();
    assert.equal(p.core.getState().currentVNIndex, 1);
    assert.equal(p.core.getState().currentVNState.variables.afeksi, 5);
});

// =============================================
// Kelanjutan yang menyeberangi IPC: pemiliknya ditentukan saat pekerjaan dibuat
// =============================================

/** Handler runtime asli, dirakit seperti index.js. */
function runtimeHandlers(p) {
    const handlers = {};
    const ipc = loadModule('ipc-handlers.js', {
        electron: {
            ipcMain: {
                on: (name, fn) => { handlers[name] = fn; },
                handle: (name, fn) => { handlers[name] = fn; }
            }
        },
        './core': p.core,
        './preview-manager': p.preview,
        './stall-detector': { buatDetektor: () => ({ mulai() {} }) }
    });
    // Koordinator wajib sejak VN-07 C3D (materialisasi hub novel lama). Kanal
    // kelanjutan yang diuji di sini tidak menulis pohon novel.
    const { createChapterCoordinator } = require(path.join(engineDir, 'chapter-coordinator.js'));
    ipc.registerHandlers({ getMainWindow: () => null, visualNovelsDirectory: p.root,
        chapterCoordinator: createChapterCoordinator({}) });
    return handlers;
}

test('kelanjutan preview yang selesai sesudah stop tidak memajukan gameplay', async (t) => {
    const p = assemble(t);
    playerSession(p.core);
    const handlers = runtimeHandlers(p);
    const wc = { id: 3401, isDestroyed: () => false, send() {} };

    p.preview.startEmbeddedPlaythrough(wc, 'Novel Uji', 'Chapter 1');
    const token = p.preview.captureSessionToken();
    // Pekerjaan dibuat sekarang, selesainya nanti: QTE, jeda media, command async,
    // atau titik tengah transisi. Yang membedakannya cuma token itu.
    let selesaikan;
    const pekerjaan = new Promise((resolve) => { selesaikan = resolve; })
        .then(() => handlers['vn-engine:request-next-line']({ sender: wc }, { sessionToken: token }));

    p.preview.stopEmbeddedPlaythrough();
    const sebelum = p.core.getState().currentVNIndex;
    selesaikan();
    await pekerjaan;

    assert.equal(p.core.getState().currentVNIndex, sebelum,
        'Kelanjutan milik preview memajukan cerita pemain yang sudah dipulihkan.');
});

test('kelanjutan sesi lama ditolak walau webview-nya dipakai sesi baru', (t) => {
    const p = assemble(t);
    playerSession(p.core);
    const handlers = runtimeHandlers(p);
    const wc = { id: 3402, isDestroyed: () => false, send() {} };

    p.preview.startEmbeddedPlaythrough(wc, 'Novel Uji', 'Chapter 1');
    const tokenLama = p.preview.captureSessionToken();
    p.preview.stopEmbeddedPlaythrough();
    p.preview.startEmbeddedPlaythrough(wc, 'Novel Uji', 'Chapter 1');

    // Nomor pengirimnya identik pada kedua sesi, jadi identitas permukaan saja
    // tidak akan pernah bisa membedakan keduanya.
    handlers['vn-engine:request-next-line']({ sender: wc }, { sessionToken: tokenLama });
    assert.equal(p.core.getState().currentVNIndex, 0, 'Pekerjaan sesi yang sudah ditutup ikut memajukan sesi baru.');

    handlers['vn-engine:request-next-line']({ sender: wc }, { sessionToken: p.preview.captureSessionToken() });
    assert.equal(p.core.getState().currentVNIndex, 1, 'Kelanjutan sesi yang sedang berjalan tetap harus bekerja.');
});

test('kelanjutan tanpa token dinilai dari kepemilikan permukaan', (t) => {
    // Custom player milik kreator dan novel lama tidak tahu-menahu soal token.
    // Menolak semuanya berarti novel-novel itu berhenti bisa dimainkan.
    const p = assemble(t);
    playerSession(p.core);
    const handlers = runtimeHandlers(p);
    const wc = { id: 3403, isDestroyed: () => false, send() {} };

    p.preview.startEmbeddedPlaythrough(wc, 'Novel Uji', 'Chapter 1');
    p.preview.stopEmbeddedPlaythrough();

    handlers['vn-engine:request-next-line']({ sender: wc });
    assert.equal(p.core.getState().currentVNIndex, 0,
        'Permukaan preview tidak boleh menggerakkan sesi gameplay.');

    handlers['vn-engine:request-next-line'](gameplayEvent());
    assert.equal(p.core.getState().currentVNIndex, 1, 'Kontrol: pemain tetap bisa maju.');
});

test('klik pemain yang payload-nya lahir sebelum preview tetap sah sesudahnya', (t) => {
    // Nomor urut global yang naik tiap perpindahan sesi akan menolak ini, dan
    // gejalanya jauh lebih mahal daripada bug yang sedang dijaga: cerita pemain
    // berhenti maju karena kreator membuka lalu menutup preview di sebelahnya.
    const p = assemble(t);
    playerSession(p.core);
    const handlers = runtimeHandlers(p);
    const tokenPemain = p.preview.captureSessionToken();

    const wc = { id: 3404, isDestroyed: () => false, send() {} };
    p.preview.startEmbeddedPlaythrough(wc, 'Novel Uji', 'Chapter 1');
    p.preview.stopEmbeddedPlaythrough();

    handlers['vn-engine:request-next-line'](gameplayEvent(), { sessionToken: tokenPemain });
    assert.equal(p.core.getState().currentVNIndex, 1);
});

test('pilihan dan transisi ikut dijaga, bukan cuma permintaan baris', (t) => {
    const p = assemble(t);
    playerSession(p.core);
    const handlers = runtimeHandlers(p);
    const wc = { id: 3405, isDestroyed: () => false, send() {} };

    p.preview.startEmbeddedPlaythrough(wc, 'Novel Uji', 'Chapter 1');
    const token = p.preview.captureSessionToken();
    p.preview.stopEmbeddedPlaythrough();

    handlers['vn-engine:transition-done']({ sender: wc }, { sessionToken: token });
    assert.equal(p.core.getState().currentVNIndex, 0, 'Titik tengah transisi milik preview juga memajukan cerita.');

    const hasil = handlers['vn-engine:set-variable']({ sender: wc },
        { name: 'dariCommandLama', op: '=', value: 1, sessionToken: token });
    assert.equal(hasil.ok, false, 'Command async yang telat tidak boleh menaruh hasilnya di sesi pemain.');
    assert.equal(p.core.getState().currentVNState.variables.dariCommandLama, undefined);
});

// =============================================
// API command renderer sampai handler runtime
// =============================================
// Yang diuji di sini SAMBUNGANNYA, bukan salah satu ujungnya. Test yang mengirim
// token buatan langsung ke handler membuktikan handler-nya menolak, tapi tidak
// membuktikan proxy command benar-benar mengirim token itu. Justru di proxy itulah
// celahnya: klik, auto, dan transisi sudah membawa token, sementara API yang
// engine serahkan ke command milik kreator masih mengirim tanpa token.

/**
 * Rakit display-controller asli di atas sandbox player, dengan ipcRenderer yang
 * menyalurkan kirimannya ke handler runtime asli.
 *
 * `terkirim` mencatat bentuk kiriman apa adanya, supaya bisa dibedakan antara
 * "ditahan di renderer" dan "sampai ke main lalu ditolak di sana".
 */
function commandBridge(p, wc) {
    const handlers = runtimeHandlers(p);
    const player = buatPlayer();
    const terkirim = [];
    const ipcRenderer = {
        send(channel, ...args) {
            terkirim.push([channel, ...args]);
            return handlers[channel]({ sender: wc }, ...args);
        },
        invoke(channel, ...args) {
            terkirim.push([channel, ...args]);
            return Promise.resolve(handlers[channel]({ sender: wc }, ...args));
        }
    };
    const requireAsli = player.sandbox.require;
    player.sandbox.require = (id) => (id === 'electron' ? { ipcRenderer } : requireAsli(id));
    const display = player.muat('display-controller.js', 'VNDisplay');

    let api = null;
    player.sandbox.VNRegistry.get = () => (_data, commandApi) => { api = commandApi; };

    return {
        terkirim,
        /** Satu baris `custom` masuk, seperti payload dari engine. */
        render(token) {
            player.lifecycle.beginEntry();
            player.lifecycle.adoptSession(token);
            display.renderContent({ type: 'custom', command: 'tertunda', sessionToken: token });
            return api;
        }
    };
}

test('kontrol: command aktif menulis hasilnya lalu maju, lewat kedua alias API', async (t) => {
    const p = assemble(t);
    playerSession(p.core);
    const wc = { id: 3501, isDestroyed: () => false, send() {} };
    const jembatan = commandBridge(p, wc);

    p.preview.startEmbeddedPlaythrough(wc, 'Novel Uji', 'Chapter 1');
    const api = jembatan.render(p.preview.captureSessionToken());

    const hasil = await api.ipcRenderer.invoke('vn-engine:set-variable', { name: 'hasil', value: 7 });
    assert.equal(hasil.ok, true, 'Minigame yang sedang dimainkan harus tetap bisa menyimpan skornya.');
    assert.equal(p.core.getState().currentVNState.variables.hasil, 7);

    api.ipc.send('vn-engine:request-next-line');
    assert.equal(p.core.getState().currentVNIndex, 1, 'Dan tetap boleh memajukan ceritanya sendiri.');
});

test('kedua alias API command membawa token sesi yang sama', () => {
    // `api.ipc` dan `api.ipcRenderer` proxy yang sama, tapi itu detail yang bisa
    // berubah. Yang dijaga: menutup satu alias saja berarti jalur lama tetap terbuka.
    const p = assemble({ after() {} });
    playerSession(p.core);
    const wc = { id: 3502, isDestroyed: () => false, send() {} };
    const jembatan = commandBridge(p, wc);

    p.preview.startEmbeddedPlaythrough(wc, 'Novel Uji', 'Chapter 1');
    const token = p.preview.captureSessionToken();
    const api = jembatan.render(token);

    api.ipcRenderer.send('vn-engine:request-next-line');
    assert.equal(jembatan.terkirim[0][1].sessionToken.sessionId, token.sessionId,
        'Proxy command tidak meneruskan token yang sudah dipegang renderer.');
});

test('command sesi lama tidak memajukan sesi baru yang payload-nya belum sampai', (t) => {
    const p = assemble(t);
    playerSession(p.core);
    const wc = { id: 3503, isDestroyed: () => false, send() {} };
    const jembatan = commandBridge(p, wc);

    p.preview.startEmbeddedPlaythrough(wc, 'Novel Uji', 'Chapter 1');
    const api = jembatan.render(p.preview.captureSessionToken());

    // Jendela yang tidak dijaga epoch sama sekali: main sudah mengganti sesinya,
    // renderer belum menerima payload pertama sesi baru. Epoch command lama masih
    // current, dan nomor webview-nya sama persis pada kedua sesi.
    p.preview.stopEmbeddedPlaythrough();
    p.preview.startEmbeddedPlaythrough(wc, 'Novel Uji', 'Chapter 1');

    api.ipc.send('vn-engine:request-next-line');

    assert.equal(jembatan.terkirim.length, 1,
        'Prasyarat: kirimannya memang lewat renderer, jadi yang menahan bukan epoch.');
    assert.equal(p.core.getState().currentVNIndex, 0,
        'Kelanjutan milik sesi yang sudah ditutup memajukan sesi penggantinya.');
});

test('invoke dari command lama tidak menulis ke variabel sesi baru', async (t) => {
    const p = assemble(t);
    playerSession(p.core);
    const wc = { id: 3504, isDestroyed: () => false, send() {} };
    const jembatan = commandBridge(p, wc);

    p.preview.startEmbeddedPlaythrough(wc, 'Novel Uji', 'Chapter 1');
    const apiLama = jembatan.render(p.preview.captureSessionToken());

    p.preview.stopEmbeddedPlaythrough();
    p.preview.startEmbeddedPlaythrough(wc, 'Novel Uji', 'Chapter 1');
    jembatan.render(p.preview.captureSessionToken());   // payload sesi baru sudah tampil

    // set-variable menaruh hasil command ke variabel cerita HIDUP, dan jalur itu
    // tidak lewat penjaga epoch sama sekali.
    const hasil = await apiLama.ipc.invoke('vn-engine:set-variable',
        { name: 'hasilLama', op: '=', value: 99 });

    assert.equal(hasil.ok, false, 'Hasil sesi lama harus ditolak, bukan diterima diam-diam.');
    assert.equal(p.core.getState().currentVNState.variables.hasilLama, undefined,
        'Hasil minigame sesi yang sudah ditutup mendarat di sesi yang sedang berjalan.');
});

test('command tanpa token mengirim dalam bentuk lama dan tetap memajukan cerita', (t) => {
    // Player yang berjalan tanpa payload bertoken (custom player, novel lama).
    // Menolak semua kiriman tanpa token untuk menutup celah proxy ini berarti
    // novel-novel itu berhenti bisa dimainkan.
    const p = assemble(t);
    playerSession(p.core);
    const jembatan = commandBridge(p, { id: GAMEPLAY_ID, isDestroyed: () => false, send() {} });
    const api = jembatan.render(undefined);

    api.ipc.send('vn-engine:request-next-line');

    assert.deepEqual(jembatan.terkirim, [['vn-engine:request-next-line']],
        'Tanpa token, bentuk kirimannya harus sama persis seperti sebelumnya.');
    assert.equal(p.core.getState().currentVNIndex, 1);
});

// =============================================
// Seen sementara: preview punya riwayat bacanya sendiri
// =============================================
// Dulu preview tidak mengisi `payload.seen` sama sekali, dan skip hanya-terbaca
// di preview berperilaku seperti mode "semua teks". Kreator yang menguji
// pengaturannya sendiri melihat skip melewati baris yang belum pernah dibaca
// siapa pun. Catatannya sekarang ada, cuma tempatnya overlay sesi.

/** webContents preview yang merekam payload yang diterimanya. */
function webviewPerekam(id) {
    const payload = [];
    return {
        id, payload,
        isDestroyed: () => false,
        send(channel, data) { if (channel === 'vn-engine:update-display') payload.push(data); },
        terakhir() { return payload[payload.length - 1]; }
    };
}

/** Sidik jari baris, dihitung dengan implementasi produk. */
function sidik(speaker, text) {
    return require(path.join(engineDir, 'seen-tracker')).sidikBaris(speaker, text);
}

function seenPath(p) {
    return path.join(p.novel, 'saves', 'seen.json');
}

test('baris baru di preview dilaporkan belum terbaca, bukan dilewati skip', (t) => {
    const p = assemble(t, { seenNyata: true });
    playerSession(p.core);
    const wc = webviewPerekam(3601);

    p.preview.startEmbeddedPlaythrough(wc, 'Novel Uji', 'Chapter 1');
    p.core.processAndSendVNUpdate();

    assert.equal(wc.terakhir().seen, false,
        'Kalau ini true, skip hanya-terbaca melewati baris yang belum pernah dibaca: ' +
        'persis kebalikan dari yang diminta pengaturannya.');
});

test('kunjungan ulang dalam sesi preview yang sama dilaporkan sudah terbaca', (t) => {
    const p = assemble(t, { seenNyata: true });
    playerSession(p.core);
    const wc = webviewPerekam(3602);

    p.preview.startEmbeddedPlaythrough(wc, 'Novel Uji', 'Chapter 1');
    p.core.processAndSendVNUpdate();
    // Kreator mengulang potongan yang sama, mis. sesudah mengubah satu baris.
    p.core.setState({ currentVNIndex: 0 });
    p.core.processAndSendVNUpdate();

    assert.equal(wc.terakhir().seen, true, 'Riwayat sesi preview harus bisa dilewati skip.');
    assert.equal(fs.existsSync(seenPath(p)), false, 'Dan tidak satu byte pun mendarat di catatan pemain.');
});

test('nilai awal riwayat preview diambil dari catatan pemain', (t) => {
    const p = assemble(t, { seenNyata: true });
    // Pemain sudah pernah membaca baris pertama chapter ini.
    fs.mkdirSync(path.join(p.novel, 'saves'), { recursive: true });
    fs.writeFileSync(seenPath(p), JSON.stringify({
        version: 1,
        chapters: { 'Chapter 1': [sidik(undefined, 'Baris satu')] }
    }));
    playerSession(p.core);
    const wc = webviewPerekam(3603);

    p.preview.startEmbeddedPlaythrough(wc, 'Novel Uji', 'Chapter 1');
    p.core.processAndSendVNUpdate();

    assert.equal(wc.terakhir().seen, true,
        'Preview yang mulai dari nol akan menyuruh kreator membaca ulang seluruh chapter.');
});

test('sesi preview berikutnya tidak mewarisi riwayat baca sementara', (t) => {
    const p = assemble(t, { seenNyata: true });
    playerSession(p.core);
    const wc = webviewPerekam(3604);

    p.preview.startEmbeddedPlaythrough(wc, 'Novel Uji', 'Chapter 1');
    p.core.processAndSendVNUpdate();
    assert.equal(wc.terakhir().seen, false);

    p.preview.stopEmbeddedPlaythrough();
    p.preview.startEmbeddedPlaythrough(wc, 'Novel Uji', 'Chapter 1');
    p.core.processAndSendVNUpdate();

    assert.equal(wc.terakhir().seen, false,
        'Riwayat sementara dibuang bersama sesinya, sama seperti flag dan variabel.');
});

test('kontrol: gameplay mencatat baris terbaca ke seen.json sungguhan', (t) => {
    const p = assemble(t, { seenNyata: true });
    playerSession(p.core);

    p.core.processAndSendVNUpdate();
    // Tulisan pelacak DITUNDA 1500 ms. Menyimpulkan isi disk sebelum antreannya
    // dikeluarkan berarti menguji timer, bukan penulisnya.
    p.pelacakSeen.tulisSekarang();

    assert.equal(fs.existsSync(seenPath(p)), true, 'Tanpa ini, test isolasi di atas hijau tanpa penulis yang hidup.');
    const isi = JSON.parse(fs.readFileSync(seenPath(p), 'utf8'));
    assert.deepEqual(isi.chapters['Chapter 1'], [sidik(undefined, 'Baris satu')]);
});

// =============================================
// Bukti disk untuk save dan seen: penulis asli di atas fixture sementara
// =============================================
// Yang dijaga di sini bukan "fungsi tertentu tidak dipanggil", melainkan "tidak
// ada berkas yang lahir, berubah, atau hilang". Penulis tiruan tidak bisa
// membuktikan itu: ia membuktikan pemanggilan, bukan akibatnya di disk.

/** save-system ASLI yang menulis ke fixture temp, lengkap dengan validasi path. */
function saveSystemNyata(p) {
    return muatSaveSystem({ core: p.core, gate: p.gate, rootData: p.root, naskahJson: null });
}

/** Beri antrean save kesempatan menyelesaikan tulisannya. */
function tungguAntrean() {
    return new Promise((resolve) => setImmediate(resolve));
}

test('save dan autosave dari sesi preview tidak melahirkan berkas apa pun', async (t) => {
    const p = assemble(t, { seenNyata: true });
    playerSession(p.core);
    const { handlers } = saveSystemNyata(p);
    const wc = webviewPerekam(3611);
    const sebelum = inventory(p.root);

    p.preview.startEmbeddedPlaythrough(wc, 'Novel Uji', 'Chapter 1');
    playToEnd(p.core);                                   // baris terbaca sementara
    handlers['vn-engine:save-game']({ sender: { id: wc.id, send() {} } }, { slotId: 1 });
    handlers['vn-engine:save-game'](gameplayEvent(), { slotId: 2 });   // sesi preview, walau pengirimnya gameplay
    await tungguAntrean();
    p.pelacakSeen.tulisSekarang();                       // keluarkan tulisan seen yang tertunda

    assert.deepEqual(inventoryDiff(sebelum, inventory(p.root)), { bertambah: [], hilang: [], berubah: [] },
        'Preview tidak boleh meninggalkan satu berkas save atau seen pun.');
});

test('kontrol: gameplay benar-benar melahirkan save dan seen di disk', async (t) => {
    const p = assemble(t, { seenNyata: true });
    playerSession(p.core);
    const { handlers } = saveSystemNyata(p);
    const sebelum = inventory(p.root);

    playToEnd(p.core);
    handlers['vn-engine:save-game'](gameplayEvent(), { slotId: 1 });
    await tungguAntrean();
    p.pelacakSeen.tulisSekarang();

    const beda = inventoryDiff(sebelum, inventory(p.root));
    assert.deepEqual(beda.bertambah.sort(),
        ['Novel Uji/saves/save_slot_1.json', 'Novel Uji/saves/seen.json'],
        'Penulis save dan seen harus benar-benar hidup; kalau tidak, isolasi di atas tak berarti.');
    assert.deepEqual(beda.hilang, []);
});

test('preview pada novel yang progresnya masih kosong juga tidak melahirkan apa pun', async (t) => {
    const p = assemble(t, { seenNyata: true });
    // Progres pemain dikosongkan lebih dulu: yang dijaga bukan cuma "isinya tidak
    // berubah", tapi juga "berkasnya tidak tiba-tiba ada".
    ['hub-flags.json', 'vfs.json', 'story-vars.json'].forEach((nama) => {
        fs.unlinkSync(path.join(p.novel, nama));
    });
    playerSession(p.core);
    const { handlers } = saveSystemNyata(p);
    const win = p.preview.openHubPreview('Novel Uji', {}, p.root);
    const wc = webviewPerekam(3612);
    const sebelum = inventory(p.root);

    await p.setFlag({ sender: win.webContents }, 'dariPreview');
    await p.hubHandlers['vn-hub:get-story-vars']({ sender: win.webContents }, 'Novel Uji');
    p.preview.startEmbeddedPlaythrough(wc, 'Novel Uji', 'Chapter 1');
    playToEnd(p.core);
    handlers['vn-engine:save-game']({ sender: { id: wc.id, send() {} } }, { slotId: 1 });
    await tungguAntrean();
    p.pelacakSeen.tulisSekarang();

    assert.deepEqual(inventoryDiff(sebelum, inventory(p.root)), { bertambah: [], hilang: [], berubah: [] },
        'Membaca progres yang belum ada tidak boleh diam-diam melahirkannya.');
});

// =============================================
// Gerbangnya sendiri
// =============================================

test('konteks yang melempar dihitung sebagai preview, bukan sebagai gameplay', () => {
    const gate = muatProgressGate();
    gate.setPreviewContext({
        isPreviewSender: () => { throw new Error('preview-manager belum siap'); },
        isPreviewSession: () => { throw new Error('preview-manager belum siap'); },
        hasActivePreview: () => false
    });

    assert.equal(gate.canWriteFromSender(1), false,
        'Menahan paling jauh kehilangan pembukuan beberapa detik; menebak ke arah ' +
        'sebaliknya menimpa progres pemain dengan isi preview.');
    assert.equal(gate.canWriteFromSession(), false);
});

test('tanpa konteks terpasang, gerbangnya terbuka', () => {
    const gate = muatProgressGate();
    assert.equal(gate.hasPreviewContext(), false);
    assert.equal(gate.canWriteFromSender(1), true,
        'Engine yang dimuat unit test dan jalur non-Electron tidak boleh berhenti ' +
        'menulis apa pun cuma karena perakitnya belum lengkap.');
    assert.equal(gate.canWriteFromSession(), true);
});

test('pengirim yang tidak dikenali tidak dianggap preview', () => {
    const gate = muatProgressGate();
    gate.setPreviewContext({
        isPreviewSender: (id) => id === 2000,
        isPreviewSession: () => false,
        hasActivePreview: () => true
    });

    // Daftarnya deny-list. Arah sebaliknya gagal dengan diam: satu jalur yang lupa
    // mendaftar akan menghentikan pencatatan progres tanpa satu pun error.
    assert.equal(gate.canWriteFromSender(null), true);
    assert.equal(gate.canWriteFromSender(undefined), true);
    assert.equal(gate.canWriteFromSender(2000), false);
});
