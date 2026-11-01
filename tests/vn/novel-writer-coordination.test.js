// VN-07 C3B: writer aset, metadata, manifest, dan struktur novel/chapter ikut
// koordinator chapter yang SAMA dengan writer naskah dan executor rename.
//
// Semuanya lewat handler produk (novel-crud.js, asset-manager.js) di disk sementara,
// dengan koordinator dari perakitan chapter-services.js yang juga dipakai writer
// naskah, ditambah satu test lewat vn-engine/index.js. Yang dibuktikan: lock novel
// atau chapter menahan writer yang relevan; transaksi tertunda menahan per novel;
// dependency yang hilang; alias dan batas akar fisik; asal dan tujuan rename diambil
// sekaligus; batal, penolakan, dan exception tidak meninggalkan lock; jawaban dialog
// yang tertahan tidak menulis ke folder pengganti. Penolakan meninggalkan byte dan
// inventaris fixture utuh. Belum ada transaksi media + JSON; ini cuma partisipasi.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { buatWorkspaceNovel, createEditorFrame, loadProfileBaseline } = require('./helpers/novel-crud-sandbox');
const { naskahDasar } = require('./helpers/rename-fixture');
const { engineDir } = require('./helpers/paths');

const assetManager = require(path.join(engineDir, 'asset-manager.js'));
const novelCrud = require(path.join(engineDir, 'novel-crud.js'));
const { createChapterCoordinator } = require(path.join(engineDir, 'chapter-coordinator.js'));

const PNG = Buffer.from('89504e470d0a1a0a0000000d', 'hex');
const PNG_BARU = Buffer.from('89504e470d0a1a0a00000042', 'hex');

const DIALOG_MESSAGE = {
    NOVEL_SEDANG_DIPAKAI: /sedang dipakai operasi lain/,
    NOVEL_MENUNGGU_RECOVERY: /menunggu pemulihan/,
    ARTEFAK_TIDAK_DAPAT_DIPERIKSA: /tidak dapat dipastikan/,
    NOVEL_DI_LUAR_AKAR: /folder novel menunjuk ke luar/,
    LOKASI_DI_LUAR_AKAR: /tujuannya menunjuk ke luar/
};

function codes(result) {
    return ((result && result.issues) || []).map(item => item.code);
}

function seedNovel(parent, name) {
    const dir = path.join(parent, name);
    fs.mkdirSync(path.join(dir, 'Bab 1'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'Bab 2'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'novel-meta.json'),
        JSON.stringify({ id: 'id-' + name, title: name, storyDesc: 'Lama', cover: 'cover.png' }, null, 2));
    fs.writeFileSync(path.join(dir, 'cover.png'), PNG);
    fs.writeFileSync(path.join(dir, 'bg.png'), PNG);
    fs.writeFileSync(path.join(dir, 'chapters.json'), JSON.stringify([{ folder: 'Bab 1', order: 0 }], null, 2));
    fs.writeFileSync(path.join(dir, 'hub-config.json'), JSON.stringify({ chapterConfig: {} }, null, 2));
    fs.writeFileSync(path.join(dir, 'Bab 1', 'script.json'), JSON.stringify(naskahDasar(), null, 2));
    fs.writeFileSync(path.join(dir, 'Bab 1', 'a.png'), PNG);
    fs.writeFileSync(path.join(dir, 'Bab 2', 'script.json'), JSON.stringify(naskahDasar(), null, 2));
    return dir;
}

// Isi pohon apa adanya: hash dan mtime berkas, mtime folder, target tautan. Tautan
// tidak diikuti, jadi junction ke luar tercatat sebagai tautan, bukan isinya.
function inventory(dir) {
    const out = {};
    const walk = (current) => {
        for (const name of fs.readdirSync(current).sort()) {
            const full = path.join(current, name);
            const key = path.relative(dir, full).split(path.sep).join('/');
            const stat = fs.lstatSync(full);
            if (stat.isSymbolicLink()) { out[key] = 'link:' + fs.readlinkSync(full); continue; }
            if (stat.isDirectory()) { out[key + '/'] = stat.mtimeMs; walk(full); continue; }
            out[key] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex') + ':' + stat.mtimeMs;
        }
    };
    walk(dir);
    return out;
}

function makeJunction(target, link) {
    try {
        fs.symlinkSync(target, link, 'junction');
    } catch (error) {
        throw new Error('Prasyarat lingkungan tidak terpenuhi: junction tidak dapat dibuat (' + error.code + ').');
    }
}

// Dialog native tiruan: tiap showOpenDialog menunggu sampai test menjawabnya. Yang
// diganti cuma pemilihan path; penyalinan dan penolakannya tetap milik handler produk.
function heldDialog() {
    const waiting = [];
    const errors = [];
    return {
        errors,
        get open() { return waiting.length; },
        showOpenDialog: () => new Promise(resolve => waiting.push(resolve)),
        showErrorBox: (title, message) => { errors.push({ title, message }); },
        answer(filePaths) {
            assert.equal(waiting.length, 1, 'Prasyarat: tepat satu dialog terbuka.');
            waiting.shift()(filePaths ? { canceled: false, filePaths } : { canceled: true, filePaths: [] });
        }
    };
}

/**
 * Workspace novel-crud produk plus asset-manager produk dengan koordinator yang sama,
 * dua novel berawalan sama (Novel, Novel2), dan berkas "pilihan dialog" di luar akar.
 */
function setup(t, options = {}) {
    const ws = buatWorkspaceNovel(options.workspace || {});
    t.after(() => ws.bersihkan());
    seedNovel(ws.akar, 'Novel');
    seedNovel(ws.akar, 'Novel2');
    const k = options.chapterCoordinator || ws.koordinator;
    const dialog = heldDialog();
    assetManager.registerHandlers({
        ipcMain: { handle: (channel, fn) => { ws.handlers[channel] = fn; } },
        visualNovelsDirectory: ws.akar,
        getMainWindow: () => null,
        chapterCoordinator: k,
        dialog
    });
    const picked = path.join(ws.workDir, 'pilihan', 'baru.png');
    fs.mkdirSync(path.dirname(picked), { recursive: true });
    fs.writeFileSync(picked, PNG_BARU);
    const dir = (relative) => path.join(ws.akar, ...relative.split('/'));
    const fx = {
        ws, k, dialog, picked, dir,
        novelKey: (name) => k.novelKey(dir(name)),
        chapterKey: (relative) => k.chapterKey(dir(relative)),
        call: (channel, payload) => ws.handlers[channel](null, payload),
        start: (storyTitle, chapterName) =>
            ws.handlers['open-file-dialog'](null, { fileType: 'image', storyTitle, chapterName }),
        // Salin lewat dialog. Dialog cuma dijawab kalau handler memang membukanya:
        // penolakan sebelum dialog tidak boleh membuka apa pun.
        async copy(storyTitle, chapterName, answer = [picked]) {
            const pending = fx.start(storyTitle, chapterName);
            if (dialog.open === 1) dialog.answer(answer);
            return pending;
        }
    };
    return fx;
}

// Satu panggilan untuk tiap writer yang disambungkan, dalam urutan yang bisa sukses
// berurutan di novel yang sama (yang mengubah struktur di akhir).
//
// Writer Profil/Struktur Chapter (VN-07 C3G) dipanggil seperti editor yang baru memuat
// dokumennya: dari frame editor, dengan baseline terbitan sesi dokumen sesaat sebelum
// simpan. `withoutSession` untuk novel yang memang tidak dapat diikat sesi (alias ke
// luar akar); writer-nya tetap wajib menolak dengan alasan akar, sebelum baseline ditanya.
function writers(fx, novel, options = {}) {
    const file = { name: 'tambah.png', buffer: PNG_BARU };
    const ws = fx.ws;
    const domain = (channel, payload, baselineOf) => async () => ws.handlers[channel](ws.eventEditor, Object.assign(
        { novelTitle: novel }, payload, options.withoutSession ? {} : { baseline: await baselineOf(novel) }));
    const profile = name => ws.baselineProfil(name);
    const manifest = name => ws.baselineStruktur(name);
    return [
        ['add-asset-file (akar)', () => fx.call('add-asset-file', { novelTitle: novel, chapterName: '', file })],
        ['add-asset-file (chapter)', () => fx.call('add-asset-file', { novelTitle: novel, chapterName: 'Bab 1', file })],
        ['replace-asset-file', () => fx.call('replace-asset-file',
            { novelTitle: novel, relativePath: 'Bab 1/a.png', buffer: PNG_BARU })],
        ['delete-asset-file', () => fx.call('delete-asset-file', { novelTitle: novel, relativePath: 'bg.png' })],
        ['open-file-dialog', () => fx.copy(novel, 'Bab 1')],
        ['update-novel-details', domain('update-novel-details',
            { storyDesc: 'Baru', coverFile: { name: 'cover.png', buffer: PNG_BARU } }, profile)],
        ['update-story-desc', domain('update-story-desc', { storyDesc: 'Tagline' }, profile)],
        ['chapter-manifest:save', domain('chapter-manifest:save', {
            entries: [{ folder: 'Bab 2' }, { folder: 'Bab 1' }],
            chapterMeta: { 'Bab 1': { badge: 'Baru' } }
        }, manifest)],
        ['chapter-manifest:delete', domain('chapter-manifest:delete', {}, manifest)],
        ['create-new-chapter', () => fx.call('create-new-chapter', { storyTitle: novel, newChapterName: 'Bab 3' })],
        ['rename-chapter', () => fx.call('rename-chapter',
            { novelTitle: novel, oldChapterName: 'Bab 2', newChapterName: 'Bab 2 Baru' })],
        ['delete-chapter', () => fx.call('delete-chapter', { novelTitle: novel, chapterName: 'Bab 3' })],
        ['novel:rename', () => fx.call('novel:rename', { originalTitle: novel, newTitle: novel + ' Baru' })]
    ];
}

async function expectRefused(fx, label, run, code) {
    const shown = fx.dialog.errors.length;
    const result = await run();
    if (label === 'open-file-dialog') {
        assert.equal(result, null, label);
        assert.equal(fx.dialog.errors.length, shown + 1, label + ': alasan tampil tepat sekali.');
        const box = fx.dialog.errors[shown];
        assert.equal(box.title, 'Aset Tidak Disalin', label);
        assert.match(box.message, DIALOG_MESSAGE[code], label + ': ' + box.message);
        return { message: box.message };
    }
    assert.equal(result && result.success, false, label + ': ' + JSON.stringify(result));
    assert.ok(codes(result).includes(code), label + ': ' + JSON.stringify(codes(result)));
    return result;
}

async function expectWritten(fx, label, run) {
    const result = await run();
    if (label === 'open-file-dialog') {
        assert.equal(result, 'baru.png', label + ': ' + JSON.stringify(fx.dialog.errors.slice(-1)));
        return result;
    }
    assert.equal(result && result.success, true, label + ': ' + JSON.stringify(result));
    return result;
}

const readMeta = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'novel-meta.json'), 'utf8'));

// ============================================================================
// Lock
// ============================================================================

test('lock novel menahan semua writer aset, metadata, manifest, dan struktur novel itu; Novel2 tetap jalan', async (t) => {
    const fx = setup(t);
    const lease = fx.k.acquireNovel(fx.novelKey('Novel'));
    assert.ok(lease);
    const before = inventory(fx.dir('Novel'));

    for (const [label, run] of writers(fx, 'Novel')) {
        await expectRefused(fx, label, run, 'NOVEL_SEDANG_DIPAKAI');
    }
    assert.deepEqual(inventory(fx.dir('Novel')), before, 'Tidak ada byte Novel yang berubah selama lock dipegang.');
    assert.equal(fs.existsSync(fx.dir('Novel Baru')), false);

    // Kunci "novel2" diawali teks "novel", tetapi bukan di bawahnya.
    for (const [label, run] of writers(fx, 'Novel2')) await expectWritten(fx, label, run);
    assert.ok(fs.existsSync(fx.dir('Novel2 Baru/Bab 2 Baru/script.json')));

    lease.release();
    for (const [label, run] of writers(fx, 'Novel')) await expectWritten(fx, label, run);
    const moved = fx.dir('Novel Baru');
    assert.equal(fs.readFileSync(path.join(moved, 'Bab 1', 'baru.png')).equals(PNG_BARU), true);
    assert.equal(fs.readFileSync(path.join(moved, 'Bab 1', 'a.png')).equals(PNG_BARU), true);
    assert.equal(fs.readFileSync(path.join(moved, 'cover.png')).equals(PNG_BARU), true);
    assert.equal(fs.existsSync(path.join(moved, 'bg.png')), false);
    assert.equal(fs.existsSync(path.join(moved, 'chapters.json')), false);
    assert.equal(fs.existsSync(path.join(moved, 'Bab 3')), false);
    assert.ok(fs.existsSync(path.join(moved, 'Bab 2 Baru', 'script.json')));
    assert.deepEqual([readMeta(moved).title, readMeta(moved).storyDesc], ['Novel Baru', 'Tagline']);
    assert.equal(JSON.parse(fs.readFileSync(path.join(moved, 'hub-config.json'), 'utf8')).chapterConfig['Bab 1'].badge, 'Baru');
    assert.equal(fx.k.isNovelBusy(fx.novelKey('Novel Baru')), false, 'Tidak ada lease yang tertinggal.');
});

test('lock chapter menahan writer aset dan struktur yang menyentuh novelnya; writer naskah chapter lain dan novel lain jalan', async (t) => {
    const fx = setup(t);
    const lease = fx.k.acquire(fx.chapterKey('Novel/Bab 1'));
    assert.ok(lease);
    const before = inventory(fx.dir('Novel'));
    const file = { name: 'x.png', buffer: PNG_BARU };

    for (const [label, run] of [
        ['add-asset-file', () => fx.call('add-asset-file', { novelTitle: 'Novel', chapterName: 'Bab 1', file })],
        ['replace-asset-file', () => fx.call('replace-asset-file',
            { novelTitle: 'Novel', relativePath: 'Bab 1/a.png', buffer: PNG_BARU })],
        ['delete-asset-file', () => fx.call('delete-asset-file', { novelTitle: 'Novel', relativePath: 'Bab 1/a.png' })],
        ['open-file-dialog', () => fx.copy('Novel', 'Bab 1')],
        ['rename-chapter', () => fx.call('rename-chapter',
            { novelTitle: 'Novel', oldChapterName: 'Bab 1', newChapterName: 'Bab 1 Baru' })],
        ['delete-chapter', () => fx.call('delete-chapter', { novelTitle: 'Novel', chapterName: 'Bab 1' })],
        // Writer tingkat novel ikut tertahan: lock novel bentrok dengan chapter mana pun
        // di bawahnya, jadi manifest tidak ditulis selagi satu chapter dipegang.
        ['add-asset-file (akar)', () => fx.call('add-asset-file', { novelTitle: 'Novel', chapterName: '', file })],
        ['chapter-manifest:save', () => fx.ws.simpanStruktur('Novel',
            { entries: [{ folder: 'Bab 2' }, { folder: 'Bab 1' }] })]
    ]) {
        await expectRefused(fx, label, run, 'NOVEL_SEDANG_DIPAKAI');
    }
    assert.deepEqual(inventory(fx.dir('Novel')), before);

    const saved = await fx.ws.simpan('Novel', 'Bab 2', naskahDasar().concat([{ type: 'dialogue', text: 'Tambahan' }]));
    assert.equal(saved.success, true, 'Writer naskah chapter lain cuma memegang chapternya: ' + JSON.stringify(saved));
    await expectWritten(fx, 'add-asset-file', () => fx.call('add-asset-file',
        { novelTitle: 'Novel2', chapterName: 'Bab 1', file }));

    lease.release();
    await expectWritten(fx, 'add-asset-file', () => fx.call('add-asset-file',
        { novelTitle: 'Novel', chapterName: 'Bab 1', file }));
});

test('rename novel dan chapter mengambil asal dan tujuan sekaligus; tujuan yang dipegang menolak tanpa lock asal tertinggal', async (t) => {
    const fx = setup(t);
    const before = inventory(fx.ws.akar);

    const target = fx.k.acquireNovel(fx.novelKey('Novel Tujuan'));
    await expectRefused(fx, 'novel:rename', () => fx.call('novel:rename',
        { originalTitle: 'Novel', newTitle: 'Novel Tujuan' }), 'NOVEL_SEDANG_DIPAKAI');
    assert.equal(fx.k.isNovelBusy(fx.novelKey('Novel')), false, 'Penolakan tidak meninggalkan lock asal.');
    target.release();

    const chapterTarget = fx.k.acquire(fx.chapterKey('Novel/Bab Tujuan'));
    await expectRefused(fx, 'rename-chapter', () => fx.call('rename-chapter',
        { novelTitle: 'Novel', oldChapterName: 'Bab 1', newChapterName: 'Bab Tujuan' }), 'NOVEL_SEDANG_DIPAKAI');
    assert.equal(fx.k.isBusy(fx.chapterKey('Novel/Bab 1')), false, 'Penolakan tidak meninggalkan lock chapter asal.');
    chapterTarget.release();
    assert.deepEqual(inventory(fx.ws.akar), before, 'Tidak ada yang dipindah.');

    // Novel lain yang dipegang tidak menyangkut keduanya.
    const other = fx.k.acquireNovel(fx.novelKey('Novel2'));
    await expectWritten(fx, 'rename-chapter', () => fx.call('rename-chapter',
        { novelTitle: 'Novel', oldChapterName: 'Bab 1', newChapterName: 'Bab Tujuan' }));
    await expectWritten(fx, 'novel:rename', () => fx.call('novel:rename',
        { originalTitle: 'Novel', newTitle: 'Novel Tujuan' }));
    other.release();
    assert.ok(fs.existsSync(fx.dir('Novel Tujuan/Bab Tujuan/script.json')));
    assert.equal(fs.existsSync(fx.dir('Novel')), false);
    assert.equal(fx.k.isNovelBusy(fx.novelKey('Novel Tujuan')), false);
});

// ============================================================================
// Transaksi tertunda dan dependency
// ============================================================================

test('transaksi tertunda menahan writer novel pemiliknya, juga chapter lain; novel lain jalan; tanpa alamat dan owner tak dikenal menahan semua', async (t) => {
    let failReceipt = true;
    const unreadable = new Set();
    const unlisted = new Set();
    const denied = (message) => Object.assign(new Error(message), { code: 'EACCES' });
    const fsImpl = Object.assign({}, fs, {
        openSync(target, ...rest) {
            if (failReceipt && String(target).includes('.receipt.json.')) {
                throw Object.assign(new Error('Receipt sengaja gagal.'), { code: 'EIO' });
            }
            return fs.openSync(target, ...rest);
        },
        readFileSync(target, ...rest) {
            if (unreadable.has(path.resolve(String(target)))) throw denied('Berkas sengaja tidak dapat dibaca.');
            return fs.readFileSync(target, ...rest);
        },
        readdirSync(target, ...rest) {
            if (unlisted.has(path.resolve(String(target)))) throw denied('Folder sengaja tidak dapat dibaca.');
            return fs.readdirSync(target, ...rest);
        }
    });
    const fx = setup(t, { workspace: { fsImpl } });
    const executor = fx.ws.renameExecutor;
    const snapshot = executor.readChapterSnapshot({ storyTitle: 'Novel', chapter: 'Bab 1' });
    const prepared = executor.prepareRenameTransaction({
        snapshot: snapshot.snapshot, selection: { kind: 'label', index: 0, name: 'Lama' }, newName: 'Baru'
    });
    const applied = executor.applyRenameTransaction(prepared.transaction);
    assert.equal(applied.state, 'perlu-recovery', JSON.stringify(applied.issues));
    const pendingId = prepared.transaction.transactionId;
    failReceipt = false;

    const before = inventory(fx.dir('Novel'));
    for (const [label, run] of writers(fx, 'Novel')) {
        const refused = await expectRefused(fx, label, run, 'NOVEL_MENUNGGU_RECOVERY');
        assert.ok(refused.message.includes(pendingId), label + ': ' + refused.message);
    }
    assert.deepEqual(inventory(fx.dir('Novel')), before, 'Byte parsial yang akan dipulihkan tetap utuh.');
    assert.equal(fx.k.isNovelBusy(fx.novelKey('Novel')), false, 'Penolakan pending melepas lease-nya.');

    const story = (novel, text) => () => fx.ws.simpanDeskripsi(novel, text);
    await expectWritten(fx, 'update-story-desc', story('Novel2', 'Bebas'));
    await expectWritten(fx, 'open-file-dialog', () => fx.copy('Novel2', 'Bab 2'));

    // Target transaksi Novel tidak terbaca: kegagalan beralamat, Novel2 tidak ikut membeku.
    unreadable.add(path.resolve(fx.dir('Novel/Bab 1/script.json')));
    await expectRefused(fx, 'update-story-desc', story('Novel', 'X'), 'ARTEFAK_TIDAK_DAPAT_DIPERIKSA');
    await expectWritten(fx, 'update-story-desc', story('Novel2', 'Tetap bebas'));
    unreadable.clear();

    // Jurnal tanpa owner: tidak ada alamat, semua novel tertahan.
    const journal = path.join(fx.ws.akarArtefak, pendingId, 'journal.json');
    const original = fs.readFileSync(journal, 'utf8');
    const stripped = JSON.parse(original);
    delete stripped.chapter.canonicalKey;
    fs.writeFileSync(journal, JSON.stringify(stripped));
    await expectRefused(fx, 'update-story-desc', story('Novel2', 'X'), 'ARTEFAK_TIDAK_DAPAT_DIPERIKSA');
    await expectRefused(fx, 'add-asset-file', () => fx.call('add-asset-file',
        { novelTitle: 'Novel2', chapterName: '', file: { name: 'x.png', buffer: PNG } }), 'ARTEFAK_TIDAK_DAPAT_DIPERIKSA');
    fs.writeFileSync(journal, original);

    // Enumerasi akar artefak gagal: semua novel tertahan, termasuk novel baru.
    unlisted.add(path.resolve(fx.ws.akarArtefak));
    await expectRefused(fx, 'update-story-desc', story('Novel2', 'X'), 'ARTEFAK_TIDAK_DAPAT_DIPERIKSA');
    await expectRefused(fx, 'create-new-novel', () => fx.call('create-new-novel',
        { title: 'Novel Lain', storyDesc: '', cover: { name: 'cover.png', buffer: PNG } }), 'ARTEFAK_TIDAK_DAPAT_DIPERIKSA');
    assert.equal(fs.existsSync(fx.dir('Novel Lain')), false);
    unlisted.clear();

    const recovered = executor.recoverTransaction(pendingId);
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    await expectWritten(fx, 'update-story-desc', story('Novel', 'Sesudah pulih'));
    assert.equal(readMeta(fx.dir('Novel')).storyDesc, 'Sesudah pulih');
});

test('dependency hilang: tanpa koordinator atau koordinator bentuk lama perakitan gagal sebelum ada handler; koordinator tanpa layanan transaksi menahan semua writer', async (t) => {
    const bare = createChapterCoordinator({});
    const fx = setup(t, { workspace: { chapterCoordinator: bare }, chapterCoordinator: bare });

    const registered = {};
    const ipcMain = { handle: (channel, fn) => { registered[channel] = fn; } };
    const base = { ipcMain, visualNovelsDirectory: fx.ws.akar, getMainWindow: () => null, dialog: fx.dialog };
    assert.throws(() => assetManager.registerHandlers(base), /chapterCoordinator wajib/);
    const old = createChapterCoordinator({});
    const oldShape = { chapterKey: old.chapterKey, acquire: old.acquire, isBusy: old.isBusy, pendingFor: old.pendingFor };
    assert.throws(() => assetManager.registerHandlers(Object.assign({ chapterCoordinator: oldShape }, base)),
        /novelKey, acquireGroup, pendingForNovel/);
    // Sesi dokumen disertakan supaya yang diuji di sini cuma bentuk koordinatornya.
    assert.throws(() => novelCrud.registerHandlers(Object.assign({
        chapterCoordinator: oldShape, appDir: path.dirname(engineDir), editorSessions: fx.ws.editorSessions
    }, base)), /novelKey, acquireGroup, pendingForNovel/);
    // Tanpa sesi dokumen (VN-07 C3G) writer Profil/Struktur Chapter tidak punya gerbang
    // baseline, jadi perakitan gagal, bukan memasang writer tanpa gerbang.
    assert.throws(() => novelCrud.registerHandlers(Object.assign({
        chapterCoordinator: createChapterCoordinator({}), appDir: path.dirname(engineDir)
    }, base)), /editorSessions wajib/);
    assert.deepEqual(Object.keys(registered), [], 'Tidak ada handler yang terpasang setengah.');

    // Koordinator cadangan index.js saat layanan transaksi gagal dirakit.
    const before = inventory(fx.ws.akar);
    for (const [label, run] of writers(fx, 'Novel')) {
        const refused = await expectRefused(fx, label, run, 'ARTEFAK_TIDAK_DAPAT_DIPERIKSA');
        if (label !== 'open-file-dialog') {
            assert.ok(codes(refused).includes('LAYANAN_TRANSAKSI_TIDAK_TERPASANG'), label + ': ' + JSON.stringify(codes(refused)));
        }
    }
    assert.deepEqual(inventory(fx.ws.akar), before);
    const listed = await fx.call('get-all-novel-assets', 'Novel');
    assert.ok(listed.some(item => item.relativePath === 'bg.png'), 'Pembaca aset tetap menjawab.');
});

// ============================================================================
// Identitas fisik
// ============================================================================

test('alias dan batas akar fisik: alias internal berbagi lock pemiliknya, alias ke luar akar ditolak tanpa menyentuh luar', async (t) => {
    const fx = setup(t);
    const outside = seedNovel(fx.ws.workDir, 'luar');
    const outsideChapter = path.join(fx.ws.workDir, 'bab-luar');
    fs.mkdirSync(outsideChapter);
    fs.writeFileSync(path.join(outsideChapter, 'a.png'), PNG);
    makeJunction(fx.dir('Novel'), fx.dir('Novel Alias'));
    makeJunction(outside, fx.dir('Luar'));
    makeJunction(outsideChapter, fx.dir('Novel/Bab Luar'));
    makeJunction(fx.dir('Novel2/Bab 1'), fx.dir('Novel/Bab Pinjam'));
    assert.equal(fx.novelKey('Novel Alias'), fx.novelKey('Novel'), 'Prasyarat: alias internal satu kunci dengan pemiliknya.');

    const lease = fx.k.acquireNovel(fx.novelKey('Novel'));
    for (const [label, run] of writers(fx, 'Novel Alias')) {
        await expectRefused(fx, label, run, 'NOVEL_SEDANG_DIPAKAI');
    }
    lease.release();
    await expectWritten(fx, 'update-story-desc', () => fx.ws.simpanDeskripsi('Novel Alias', 'Lewat alias'));
    assert.equal(readMeta(fx.dir('Novel')).storyDesc, 'Lewat alias', 'Tulisan lewat alias mendarat di pemiliknya.');

    const outsideBefore = inventory(outside);
    const outsideChapterBefore = inventory(outsideChapter);
    const bound = await fx.ws.handlers['editor-session:bind'](fx.ws.eventEditor, { novelTitle: 'Luar' });
    assert.ok(codes(bound).includes('NOVEL_DI_LUAR_AKAR'), 'Sesi dokumen tidak dapat diikat ke luar akar: ' + JSON.stringify(bound));
    for (const [label, run] of writers(fx, 'Luar', { withoutSession: true })) {
        await expectRefused(fx, label, run, 'NOVEL_DI_LUAR_AKAR');
    }
    await expectRefused(fx, 'delete-novel-folder', () => fx.call('delete-novel-folder', 'Luar'), 'NOVEL_DI_LUAR_AKAR');

    const file = { name: 'x.png', buffer: PNG_BARU };
    for (const [label, run] of [
        ['add-asset-file', () => fx.call('add-asset-file', { novelTitle: 'Novel', chapterName: 'Bab Luar', file })],
        ['replace-asset-file', () => fx.call('replace-asset-file',
            { novelTitle: 'Novel', relativePath: 'Bab Luar/a.png', buffer: PNG_BARU })],
        ['delete-asset-file', () => fx.call('delete-asset-file', { novelTitle: 'Novel', relativePath: 'Bab Luar/a.png' })],
        ['open-file-dialog', () => fx.copy('Novel', 'Bab Luar')],
        ['rename-chapter', () => fx.call('rename-chapter',
            { novelTitle: 'Novel', oldChapterName: 'Bab Luar', newChapterName: 'Bab X' })],
        ['delete-chapter', () => fx.call('delete-chapter', { novelTitle: 'Novel', chapterName: 'Bab Luar' })]
    ]) {
        await expectRefused(fx, label, run, 'LOKASI_DI_LUAR_AKAR');
    }
    assert.equal(fx.dialog.open, 0, 'Lokasi luar ditolak sebelum dialog dibuka.');
    assert.deepEqual(inventory(outside), outsideBefore);
    assert.deepEqual(inventory(outsideChapter), outsideChapterBefore);
    assert.equal(fs.lstatSync(fx.dir('Novel/Bab Luar')).isSymbolicLink(), true);

    // Chapter junction ke novel lain di dalam akar: kuncinya milik Novel2.
    const borrowed = fx.k.acquireNovel(fx.novelKey('Novel2'));
    await expectRefused(fx, 'replace-asset-file', () => fx.call('replace-asset-file',
        { novelTitle: 'Novel', relativePath: 'Bab Pinjam/a.png', buffer: PNG_BARU }), 'NOVEL_SEDANG_DIPAKAI');
    await expectWritten(fx, 'add-asset-file', () => fx.call('add-asset-file',
        { novelTitle: 'Novel', chapterName: 'Bab 1', file }));
    borrowed.release();
    await expectWritten(fx, 'replace-asset-file', () => fx.call('replace-asset-file',
        { novelTitle: 'Novel', relativePath: 'Bab Pinjam/a.png', buffer: PNG_BARU }));
    assert.equal(fs.readFileSync(fx.dir('Novel2/Bab 1/a.png')).equals(PNG_BARU), true);
});

// ============================================================================
// Pelepasan
// ============================================================================

test('batal, penolakan, dan exception di dalam lease tidak meninggalkan lock; byte utuh', async (t) => {
    const fx = setup(t);
    const novel = fx.novelKey('Novel');
    const free = (label) => assert.equal(fx.k.isNovelBusy(novel), false, label + ': lock Novel tidak tertinggal.');
    // Struktur Chapter dimuat selagi hub-config.json masih sehat; berkas itu rusak sesudahnya.
    const manifestBaseline = await fx.ws.baselineStruktur('Novel');
    fs.writeFileSync(fx.dir('Novel/hub-config.json'), '{rusak');
    const before = inventory(fx.dir('Novel'));

    assert.equal(await fx.copy('Novel', 'Bab 1', null), null);
    assert.equal(fx.dialog.errors.length, 0, 'Batal bukan kesalahan.');
    free('dialog batal');

    assert.equal(await fx.copy('Novel', 'Bab 1', [path.join(fx.ws.workDir, 'pilihan', 'hilang.png')]), null);
    assert.equal(fx.dialog.errors[fx.dialog.errors.length - 1].title, 'Error Menyalin Aset');
    free('sumber hilang');

    // Buffer.from melempar sesudah lease diambil (Profil: sesudah baseline sah lolos).
    for (const [label, run] of [
        ['add-asset-file', () => fx.call('add-asset-file', { novelTitle: 'Novel', chapterName: 'Bab 1', file: { name: 'x.png' } })],
        ['replace-asset-file', () => fx.call('replace-asset-file', { novelTitle: 'Novel', relativePath: 'Bab 1/a.png' })],
        ['update-novel-details', () => fx.ws.simpanProfil('Novel',
            { storyDesc: 'X', coverFile: { name: 'cover.png', buffer: {} } })]
    ]) {
        const result = await run();
        assert.equal(result.success, false, label + ': ' + JSON.stringify(result));
        if (label === 'update-novel-details') {
            assert.equal(codes(result).length, 0, 'Exception di dalam lease, bukan penolakan gerbang: ' + JSON.stringify(result));
        }
        free(label);
    }

    const manifest = await fx.ws.handlers['chapter-manifest:save'](fx.ws.eventEditor, { novelTitle: 'Novel',
        entries: [{ folder: 'Bab 1' }], chapterMeta: { 'Bab 1': { hidden: true } }, baseline: manifestBaseline });
    assert.equal(manifest.success, false);
    assert.equal(manifest.code, 'DOKUMEN_RUSAK', JSON.stringify(manifest));
    assert.match(manifest.message, /hub-config\.json di disk rusak/);
    free('manifest ditolak di dalam lease');
    assert.deepEqual(inventory(fx.dir('Novel')), before, 'Jalur batal dan gagal tidak menulis apa pun.');

    // Rename yang gagal di tengah dipulihkan di dalam lease, lalu kedua kuncinya lepas.
    const blocker = fx.dir('Novel/saves/save_slot_1.json');
    fs.mkdirSync(blocker, { recursive: true });
    const failed = await fx.call('novel:rename', { originalTitle: 'Novel', newTitle: 'Novel Gagal' });
    assert.equal(failed.success, false, JSON.stringify(failed));
    assert.equal(failed.rolledBack, true, JSON.stringify(failed));
    assert.ok(fs.existsSync(fx.dir('Novel/Bab 1/script.json')));
    assert.equal(fs.existsSync(fx.dir('Novel Gagal')), false);
    free('rename gagal');
    assert.equal(fx.k.isNovelBusy(fx.novelKey('Novel Gagal')), false, 'Lock tujuan tidak tertinggal.');

    fs.rmdirSync(blocker);
    await expectWritten(fx, 'open-file-dialog', () => fx.copy('Novel', 'Bab 1'));
    await expectWritten(fx, 'novel:rename', () => fx.call('novel:rename', { originalTitle: 'Novel', newTitle: 'Novel Gagal' }));
});

// ============================================================================
// Dialog native
// ============================================================================

test('dialog tertahan: lock tidak dipegang selama dialog, dan owner yang berubah sesudahnya tidak ditulisi', async (t) => {
    const fx = setup(t);
    const cover = { name: 'cover.png', buffer: PNG };

    // Chapter diganti folder lain bernama sama selama dialog terbuka.
    let pending = fx.start('Novel', 'Bab 1');
    assert.equal(fx.dialog.open, 1);
    assert.equal(fx.k.isNovelBusy(fx.novelKey('Novel')), false, 'Dialog tidak memegang lock.');
    await expectWritten(fx, 'update-story-desc', () => fx.ws.simpanDeskripsi('Novel', 'Selama dialog'));
    await expectWritten(fx, 'rename-chapter', () => fx.call('rename-chapter',
        { novelTitle: 'Novel', oldChapterName: 'Bab 1', newChapterName: 'Bab 1 Lama' }));
    await expectWritten(fx, 'create-new-chapter', () => fx.call('create-new-chapter',
        { storyTitle: 'Novel', newChapterName: 'Bab 1' }));
    fx.dialog.answer([fx.picked]);
    assert.equal(await pending, null);
    assert.match(fx.dialog.errors[fx.dialog.errors.length - 1].message, /berubah selama dialog/);
    assert.equal(fs.existsSync(fx.dir('Novel/Bab 1/baru.png')), false, 'Chapter pengganti tidak ditulisi.');
    assert.equal(fs.existsSync(fx.dir('Novel/Bab 1 Lama/baru.png')), false);

    // Novel dipindah lalu dibuat ulang dengan judul yang sama.
    pending = fx.start('Novel2', '');
    await expectWritten(fx, 'novel:rename', () => fx.call('novel:rename', { originalTitle: 'Novel2', newTitle: 'Novel2 Pindah' }));
    await expectWritten(fx, 'create-new-novel', () => fx.call('create-new-novel', { title: 'Novel2', storyDesc: '', cover }));
    const replacement = inventory(fx.dir('Novel2'));
    fx.dialog.answer([fx.picked]);
    assert.equal(await pending, null);
    assert.match(fx.dialog.errors[fx.dialog.errors.length - 1].message, /berubah selama dialog/);
    assert.deepEqual(inventory(fx.dir('Novel2')), replacement, 'Novel pengganti tidak ditulisi.');
    assert.equal(fs.existsSync(fx.dir('Novel2 Pindah/baru.png')), false);

    // Novel dipindah tanpa pengganti: folder lamanya tidak dibuat ulang.
    pending = fx.start('Novel2 Pindah', 'Bab 1');
    await expectWritten(fx, 'novel:rename', () => fx.call('novel:rename',
        { originalTitle: 'Novel2 Pindah', newTitle: 'Novel2 Akhir' }));
    fx.dialog.answer([fx.picked]);
    assert.equal(await pending, null);
    assert.equal(fs.existsSync(fx.dir('Novel2 Pindah')), false, 'mkdir rekursif tidak menghidupkan folder lama.');
    assert.equal(fs.existsSync(fx.dir('Novel2 Akhir/Bab 1/baru.png')), false);

    // Lock diambil operasi lain selama dialog: ditolak sesudah dialog.
    pending = fx.start('Novel', 'Bab 2');
    const lease = fx.k.acquireNovel(fx.novelKey('Novel'));
    fx.dialog.answer([fx.picked]);
    assert.equal(await pending, null);
    assert.match(fx.dialog.errors[fx.dialog.errors.length - 1].message, /sedang dipakai/);
    lease.release();
    assert.equal(fs.existsSync(fx.dir('Novel/Bab 2/baru.png')), false);

    // Kontrol: folder fisiknya sama, tulisan di tempat lain selama dialog tidak menggugurkan jawaban.
    pending = fx.start('Novel', 'Bab 2');
    await expectWritten(fx, 'add-asset-file', () => fx.call('add-asset-file',
        { novelTitle: 'Novel', chapterName: '', file: { name: 'x.png', buffer: PNG } }));
    await expectWritten(fx, 'add-asset-file', () => fx.call('add-asset-file',
        { novelTitle: 'Novel', chapterName: 'Bab 2', file: { name: 'x.png', buffer: PNG } }));
    fx.dialog.answer([fx.picked]);
    assert.equal(await pending, 'baru.png');
    assert.equal(fs.readFileSync(fx.dir('Novel/Bab 2/baru.png')).equals(PNG_BARU), true);
    assert.equal(fx.k.isNovelBusy(fx.novelKey('Novel')), false);
});

// ============================================================================
// Metadata novel
// ============================================================================

test('create-new-novel, onboarding, migrasi meta legacy, dan hapus folder novel ikut lock novel; tiket onboarding tidak hangus saat ditolak', async (t) => {
    const fx = setup(t);
    const cover = { name: 'cover.png', buffer: PNG };

    const target = fx.k.acquireNovel(fx.novelKey('Novel Baru'));
    await expectRefused(fx, 'create-new-novel', () => fx.call('create-new-novel',
        { title: 'Novel Baru', storyDesc: '', cover }), 'NOVEL_SEDANG_DIPAKAI');
    assert.equal(fs.existsSync(fx.dir('Novel Baru')), false);
    target.release();
    const created = await expectWritten(fx, 'create-new-novel', () => fx.call('create-new-novel',
        { title: 'Novel Baru', storyDesc: '', cover }));
    const ticket = { novelTitle: 'Novel Baru', expectedNovelId: created.novelId };

    const metaPath = fx.dir('Novel Baru/novel-meta.json');
    const metaBefore = fs.readFileSync(metaPath, 'utf8');
    const lease = fx.k.acquireNovel(fx.novelKey('Novel Baru'));
    const consumed = await expectRefused(fx, 'consume-new-novel-onboarding',
        () => fx.call('consume-new-novel-onboarding', ticket), 'NOVEL_SEDANG_DIPAKAI');
    assert.equal(consumed.shouldShow, false);
    await expectRefused(fx, 'mark-new-novel-onboarding-seen',
        () => fx.call('mark-new-novel-onboarding-seen', ticket), 'NOVEL_SEDANG_DIPAKAI');
    assert.equal(fs.readFileSync(metaPath, 'utf8'), metaBefore);
    lease.release();
    const shown = await fx.call('consume-new-novel-onboarding', ticket);
    assert.equal(shown.shouldShow, true, 'Tiket sesi masih berlaku sesudah penolakan: ' + JSON.stringify(shown));
    assert.ok(readMeta(fx.dir('Novel Baru')).editorState.newNovelOnboarding.shownAt);

    // Novel legacy: index.html tanpa novel-meta.json.
    fs.mkdirSync(fx.dir('Lama'));
    fs.writeFileSync(fx.dir('Lama/index.html'), '<html><head><title>Lama Sekali</title></head></html>');
    const legacy = fx.k.acquireNovel(fx.novelKey('Lama'));
    const deferred = await fx.call('get-hub-details', 'Lama');
    assert.deepEqual([deferred.success, deferred.title, deferred.metaMigrated, deferred.migrationIssue.code],
        [true, 'Lama Sekali', false, 'NOVEL_SEDANG_DIPAKAI'], JSON.stringify(deferred));
    assert.equal(fs.existsSync(fx.dir('Lama/novel-meta.json')), false, 'Pembaca tetap menjawab tanpa menulis.');
    legacy.release();
    const migrated = await fx.call('get-hub-details', 'Lama');
    assert.deepEqual([migrated.success, migrated.metaMigrated], [true, true]);
    assert.equal(readMeta(fx.dir('Lama')).title, 'Lama Sekali');

    // Legacy yang menunjuk ke luar akar tidak dibaca sama sekali.
    const outsideLegacy = path.join(fx.ws.workDir, 'lama-luar');
    fs.mkdirSync(outsideLegacy);
    fs.writeFileSync(path.join(outsideLegacy, 'index.html'), '<title>Luar</title>');
    makeJunction(outsideLegacy, fx.dir('Lama Luar'));
    const outsideBefore = inventory(outsideLegacy);
    await expectRefused(fx, 'get-hub-details', () => fx.call('get-hub-details', 'Lama Luar'), 'NOVEL_DI_LUAR_AKAR');
    assert.deepEqual(inventory(outsideLegacy), outsideBefore);

    const held = fx.k.acquireNovel(fx.novelKey('Novel2'));
    await expectRefused(fx, 'delete-novel-folder', () => fx.call('delete-novel-folder', 'Novel2'), 'NOVEL_SEDANG_DIPAKAI');
    assert.ok(fs.existsSync(fx.dir('Novel2/Bab 1/script.json')));
    held.release();
    await expectWritten(fx, 'delete-novel-folder', () => fx.call('delete-novel-folder', 'Novel2'));
    assert.equal(fs.existsSync(fx.dir('Novel2')), false);
    assert.ok(fs.existsSync(fx.dir('Novel/Bab 1/script.json')), 'Novel berawalan sama tidak ikut terhapus.');
});

// ============================================================================
// Perakitan produk
// ============================================================================

// Terakhir di berkas ini: Module._load diganti sementara supaya index.js bisa dirakit
// di Node tanpa Electron. Pabrik layanan tetap yang asli; test cuma mencatat hasilnya.
test('perakitan index.js: novel-crud, asset-manager, dan writer naskah memakai koordinator yang sama', async (t) => {
    const ws = buatWorkspaceNovel();
    t.after(() => ws.bersihkan());
    seedNovel(ws.akar, 'Novel');
    seedNovel(ws.akar, 'Novel2');
    const handlers = {};
    const ipcMain = {
        handle: (channel, fn) => { handlers[channel] = fn; },
        on: (channel, fn) => { handlers[channel] = fn; },
        removeHandler() {}
    };
    const dialog = heldDialog();
    const indexPath = path.join(engineDir, 'index.js');
    let services = null;
    const originalLoad = Module._load;
    Module._load = function (request, parent) {
        if (request === 'electron') {
            return { ipcMain, dialog, shell: {}, BrowserWindow: function BrowserWindow() {},
                webContents: { getAllWebContents: () => [] } };
        }
        const loaded = originalLoad.apply(this, arguments);
        if (request === './chapter-services' && parent && parent.filename === indexPath) {
            return { createChapterServices: (options) => (services = loaded.createChapterServices(options)) };
        }
        return loaded;
    };
    t.after(() => { Module._load = originalLoad; });

    // Frame utama halaman editor produk di jendela utama. Sesi dokumen (VN-07 C3G) cuma
    // melayani frame ini, jadi simpan Profil di bawah datang dari sana dengan baseline-nya.
    const { editorWindow, editorEvent } = createEditorFrame();
    require(indexPath).initVNEngine({
        getMainWindow: () => editorWindow,
        ipcMain,
        visualNovelsDirectory: ws.akar,
        appDir: path.dirname(engineDir),
        chapterTransactionsRoot: path.join(ws.workDir, 'transaksi-perakitan'),
        scriptDraftsRoot: path.join(ws.workDir, 'draft-perakitan'),
        dialog
    });
    assert.ok(services && services.coordinator, 'Prasyarat: perakitan memanggil chapter-services.');
    const k = services.coordinator;
    const call = (channel, payload) => handlers[channel](null, payload);
    const file = { name: 'x.png', buffer: PNG };
    const script = { storyTitle: 'Novel', chapterName: 'Bab 2', scriptContent: naskahDasar() };
    const saveDescription = async (storyDesc) => handlers['update-story-desc'](editorEvent,
        { novelTitle: 'Novel', storyDesc, baseline: await loadProfileBaseline(handlers, editorEvent, 'Novel') });

    const lease = k.acquireNovel(k.novelKey(path.join(ws.akar, 'Novel')));
    const before = inventory(path.join(ws.akar, 'Novel'));
    const added = await call('add-asset-file', { novelTitle: 'Novel', chapterName: 'Bab 1', file });
    const described = await saveDescription('X');
    const saved = await call('save-script-content', script);
    assert.ok(codes(added).includes('NOVEL_SEDANG_DIPAKAI'), JSON.stringify(added));
    assert.ok(codes(described).includes('NOVEL_SEDANG_DIPAKAI'), JSON.stringify(described));
    assert.ok(codes(saved).includes('CHAPTER_SEDANG_DIPAKAI'), JSON.stringify(saved));
    assert.deepEqual(inventory(path.join(ws.akar, 'Novel')), before);
    const neighbour = await call('add-asset-file', { novelTitle: 'Novel2', chapterName: 'Bab 1', file });
    assert.equal(neighbour.success, true, JSON.stringify(neighbour));

    lease.release();
    assert.equal((await call('add-asset-file', { novelTitle: 'Novel', chapterName: 'Bab 1', file })).success, true);
    assert.equal((await saveDescription('Sesudah')).success, true);
    assert.equal(readMeta(path.join(ws.akar, 'Novel')).storyDesc, 'Sesudah');
});
