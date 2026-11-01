// VN-07 C3C: writer authoring berkas berkode/CSS/template player, Hub, dan font novel
// ikut koordinator chapter yang SAMA dengan writer naskah dan writer novel C3B.
//
// Semuanya lewat handler produk (novel-crud.js, hub-config-manager.js, novel-font.js)
// di disk sementara, dengan koordinator dari perakitan chapter-services.js yang juga
// dipakai writer naskah, ditambah satu test lewat vn-engine/index.js. Yang dibuktikan:
// lock novel atau chapter menahan writer yang relevan; alias berbagi lock pemilik
// fisiknya dan target di luar akar fisik ditolak; transaksi tertunda menahan per novel,
// discovery gagal dan owner tak dikenal menahan semua; dependency yang hilang; exception,
// batal, dan penolakan tidak meninggalkan lock; getter yang menulis tetap menjawab tanpa
// menulis saat sibuk; helper bertingkat memakai lease pemanggilnya; jawaban dialog yang
// tertahan tidak menulis ke folder pengganti. Penolakan meninggalkan byte dan inventaris
// fixture utuh. Belum ada transaksi media + JSON; ini cuma partisipasi.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { buatWorkspaceNovel, createEditorFrame, loadProfileBaseline } = require('./helpers/novel-crud-sandbox');
const { naskahDasar } = require('./helpers/rename-fixture');
const { engineDir } = require('./helpers/paths');

const hubConfigManager = require(path.join(engineDir, 'hub-config-manager.js'));
const novelFont = require(path.join(engineDir, 'novel-font.js'));
const { createChapterCoordinator } = require(path.join(engineDir, 'chapter-coordinator.js'));
const { createNovelWriteScope } = require(path.join(engineDir, 'novel-write-scope.js'));

const FONT = Buffer.from('00010000000b0080000300304f532f32', 'hex');
const HUB_CONFIG = {
    hubType: 'custom', hubModeConfirmed: true, codeScenes: true, hubPartials: true,
    scenes: [{ id: 'scene_menu', name: 'Menu', type: 'main_menu', enabled: true, order: 30, render: 'code' }]
};
const PARTIAL = '<section data-scene-id="scene_menu" data-scene-name="Menu" data-scene-type="main_menu">Menu</section>\n';
// player.html chapter yang BUKAN shim: penerapan template wajib minta konfirmasi dulu.
// Layar cerita sudah dimiliki supaya penanda omit bisa ditulis tanpa bergantung pada
// "Ambil Alih" layar cerita engine.
const CUSTOM_PLAYER = '<!doctype html>\n<html><head><title>Player sendiri</title></head>\n<body>\n' +
    '<section data-player-scene="story" data-scene-mode="base"><div data-player-role="dialogue"></div></section>\n' +
    '</body></html>\n';

function codes(result) {
    return ((result && result.issues) || []).map(item => item.code);
}

function writeTree(base, files) {
    for (const [relative, content] of Object.entries(files)) {
        const file = path.join(base, ...relative.split('/'));
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content);
    }
}

function seedNovel(parent, name) {
    const dir = path.join(parent, name);
    writeTree(dir, {
        'novel-meta.json': JSON.stringify({ id: 'id-' + name, title: name }, null, 2),
        'hub-config.json': JSON.stringify(HUB_CONFIG, null, 2),
        'hub/scenes/scene_menu.html': PARTIAL,
        'hub.html': '<!doctype html><html><body>\n' + PARTIAL + '</body></html>\n',
        'hub.css': 'body { margin: 0; }\n',
        'hub.js': '// hub\n',
        'theme.css': ':root { --a: 1; }\n',
        'fonts/Uji.ttf': FONT,
        'Bab 1/script.json': JSON.stringify(naskahDasar(), null, 2),
        'Bab 1/player.html': CUSTOM_PLAYER,
        'Bab 1/theme.css': ':root { --b: 2; }\n',
        'Bab 1/extensions/a.js': '// a\n',
        'Bab 1/extensions/extension.json': JSON.stringify({ name: 'x', version: '1.0.0', main: 'a.js', files: [] }, null, 4),
        'Bab 2/script.json': JSON.stringify(naskahDasar(), null, 2)
    });
    return dir;
}

// Template hub milik fixture, supaya penerapan template tidak bergantung pada pustaka
// aplikasi yang bisa berubah.
function seedHubTemplate(root) {
    writeTree(path.join(root, 'uji'), {
        'template.json': JSON.stringify({ id: 'uji', label: 'Uji',
            scenes: [{ type: 'main_menu', name: 'Menu Uji', file: 'scenes/menu.html' }] }),
        'scenes/menu.html': '<section data-scene-id="{{SCENE_ID}}" data-scene-name="{{SCENE_NAME}}" ' +
            'data-scene-type="main_menu">Uji</section>',
        'hub.css': 'body { color: red; }\n'
    });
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
    return {
        get open() { return waiting.length; },
        showOpenDialog: () => new Promise(resolve => waiting.push(resolve)),
        showErrorBox: () => {},
        answer(filePaths) {
            assert.equal(waiting.length, 1, 'Prasyarat: tepat satu dialog terbuka.');
            waiting.shift()(filePaths ? { canceled: false, filePaths } : { canceled: true, filePaths: [] });
        }
    };
}

/**
 * Workspace novel-crud produk plus hub-config-manager dan novel-font produk dengan
 * koordinator yang sama, dua novel berawalan sama (Novel, Novel2), dan berkas "pilihan
 * dialog" di luar akar.
 */
function setup(t, options = {}) {
    const ws = buatWorkspaceNovel(options.workspace || {});
    t.after(() => ws.bersihkan());
    seedNovel(ws.akar, 'Novel');
    seedNovel(ws.akar, 'Novel2');
    const templates = path.join(ws.workDir, 'hub-templates');
    seedHubTemplate(templates);
    const k = options.chapterCoordinator || ws.koordinator;
    const dialog = heldDialog();
    const ipcMain = {
        handle: (channel, fn) => { ws.handlers[channel] = fn; },
        on: (channel, fn) => { ws.handlers[channel] = fn; }
    };
    hubConfigManager.registerHandlers({ ipcMain, visualNovelsDirectory: ws.akar, getMainWindow: () => null,
        chapterCoordinator: k, dialog, hubTemplatesDirectory: templates });
    novelFont.registerHandlers({ ipcMain, visualNovelsDirectory: ws.akar, getMainWindow: () => null,
        chapterCoordinator: k, dialog });
    const picked = path.join(ws.workDir, 'pilihan', 'musik.ogg');
    const pickedFont = path.join(ws.workDir, 'pilihan', 'Baru.ttf');
    writeTree(path.join(ws.workDir, 'pilihan'), { 'musik.ogg': 'OggS', 'Baru.ttf': FONT });
    const dir = (relative) => path.join(ws.akar, ...relative.split('/'));
    const fx = {
        ws, k, dialog, picked, pickedFont, dir,
        novelKey: (name) => k.novelKey(dir(name)),
        chapterKey: (relative) => k.chapterKey(dir(relative)),
        call: (channel, payload) => ws.handlers[channel](null, payload),
        startPick: (novel) => ws.handlers['hub:pick-asset'](null,
            { novelTitle: novel, subdir: 'audio/bgm', prefix: 'menu_bgm', filters: [] }),
        startFont: (novel) => ws.handlers['novel-font:add-file'](null, { novelTitle: novel }),
        // Dialog cuma dijawab kalau handler memang membukanya: penolakan sebelum dialog
        // tidak boleh membuka apa pun.
        async pick(novel, answer = [picked]) {
            const pending = fx.startPick(novel);
            if (dialog.open === 1) dialog.answer(answer);
            return pending;
        },
        async addFont(novel, answer = [pickedFont]) {
            const pending = fx.startFont(novel);
            if (dialog.open === 1) dialog.answer(answer);
            return pending;
        }
    };
    return fx;
}

// Satu panggilan untuk tiap writer C3C, dalam urutan yang bisa sukses berurutan di
// novel yang sama.
function writers(fx, novel) {
    const call = (channel, payload) => () => fx.call(channel, payload);
    const code = (payload) => Object.assign({ storyTitle: novel }, payload);
    return [
        ['chapter-player:scaffold', call('chapter-player:scaffold', code({ chapter: 'Bab 2', template: 'engine' }))],
        ['chapter-player:remove', call('chapter-player:remove', code({ chapter: 'Bab 2' }))],
        ['player-code:scaffold-theme', call('player-code:scaffold-theme', code({ chapter: 'Bab 2' }))],
        ['player-code:write-theme', call('player-code:write-theme', code({ chapter: '', content: ':root { --c: 3; }' }))],
        ['player-code:set-file-enabled', call('player-code:set-file-enabled',
            code({ chapter: 'Bab 1', file: 'theme.css', enabled: false }))],
        ['player-code:write-file', call('player-code:write-file',
            code({ chapter: 'Bab 1', file: 'extensions/baru.js', content: '// baru' }))],
        ['player-code:take-over-scene', call('player-code:take-over-scene', code({ chapter: 'Bab 1', scene: 'galeri' }))],
        ['player-code:take-over-role', call('player-code:take-over-role',
            code({ chapter: 'Bab 1', role: 'toast', force: true }))],
        ['player-code:take-over-story', call('player-code:take-over-story', code({ chapter: 'Bab 1' }))],
        ['player-code:set-role-omit', call('player-code:set-role-omit',
            code({ chapter: 'Bab 1', role: 'bgm', omit: true }))],
        ['player-code:scaffold-extension', call('player-code:scaffold-extension', code({ chapter: '', name: 'efek' }))],
        ['player-code:remove', call('player-code:remove', code({ chapter: 'Bab 1', file: 'extensions/a.js' }))],
        ['player-template:apply', call('player-template:apply', code({ chapter: 'Bab 2', templateId: 'custom-layer' }))],
        ['player-template:restore', call('player-template:restore', { snapshot: {
            storyTitle: novel, chapter: 'Bab 2', playerHtml: null, themeCss: null, vocabUi: null, newExtensions: []
        } })],
        ['save-hub-config', call('save-hub-config',
            { novelTitle: novel, config: Object.assign({}, HUB_CONFIG, { title: 'Judul Baru' }) })],
        ['confirm-hub-mode', call('confirm-hub-mode', { novelTitle: novel, hubType: 'custom' })],
        ['save-hub-custom-file', call('save-hub-custom-file',
            { novelTitle: novel, filename: 'hub.css', content: 'body { padding: 0; }' })],
        ['hub:ensure-partials', call('hub:ensure-partials', { novelTitle: novel })],
        ['hub:save-scene-partial', call('hub:save-scene-partial',
            { novelTitle: novel, sceneId: 'scene_menu', content: PARTIAL.replace('"Menu"', '"Menu Baru"') })],
        ['hub:add-code-scene', call('hub:add-code-scene', { novelTitle: novel, type: 'blank', name: 'Tambahan' })],
        ['hub:remove-code-scene', call('hub:remove-code-scene', { novelTitle: novel, sceneId: 'scene_menu' })],
        ['hub:apply-code-template-folder', call('hub:apply-code-template-folder', { novelTitle: novel, templateId: 'uji' })],
        ['hub:restore-code-state', call('hub:restore-code-state', { novelTitle: novel,
            snapshot: { config: HUB_CONFIG, partials: { scene_menu: PARTIAL }, hubCss: 'body {}', hubJs: '// hub' } })],
        ['hub:pick-asset', () => fx.pick(novel)],
        ['novel-font:set', call('novel-font:set', { novelTitle: novel, sumber: 'kreator', id: 'Uji.ttf' })],
        ['novel-font:add-file', () => fx.addFont(novel)]
    ];
}

async function expectRefused(label, run, code) {
    const result = await run();
    assert.equal(result && result.success, false, label + ': ' + JSON.stringify(result));
    assert.ok(codes(result).includes(code), label + ': ' + JSON.stringify(codes(result)) + ' ' + (result && result.message));
    assert.equal(typeof result.message, 'string', label + ': pesan penolakan tetap ada.');
    return result;
}

// Fixture sudah memiliki layar cerita, jadi take-over-story menjawab penolakan bisnis
// lamanya sendiri. Yang dibuktikan di jalur sukses: ia sampai ke tahap itu di dalam lease.
const BUSINESS_REFUSAL = new Set(['player-code:take-over-story']);

async function expectWritten(label, run) {
    const result = await run();
    if (BUSINESS_REFUSAL.has(label)) {
        assert.deepEqual([result && result.success, codes(result)], [false, []], label + ': ' + JSON.stringify(result));
        return result;
    }
    assert.equal(result && result.success, true, label + ': ' + JSON.stringify(result));
    return result;
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

// ============================================================================
// Lock
// ============================================================================

test('lock novel menahan semua writer kode, hub, dan font novel itu; Novel2 tetap jalan; sesudah lepas semuanya menulis', async (t) => {
    const fx = setup(t);
    const lease = fx.k.acquireNovel(fx.novelKey('Novel'));
    assert.ok(lease);
    const before = inventory(fx.dir('Novel'));

    const list = writers(fx, 'Novel');
    assert.equal(list.length, 26, 'Prasyarat: seluruh writer C3C ada di daftar.');
    for (const [label, run] of list) await expectRefused(label, run, 'NOVEL_SEDANG_DIPAKAI');
    assert.deepEqual(inventory(fx.dir('Novel')), before, 'Tidak ada byte Novel yang berubah selama lock dipegang.');
    assert.equal(fx.dialog.open, 0, 'Dialog yang dibuka sudah dijawab dan ditolak sesudahnya.');

    // Kunci "novel2" diawali teks "novel", tetapi bukan di bawahnya.
    for (const [label, run] of writers(fx, 'Novel2')) await expectWritten(label, run);

    lease.release();
    const results = {};
    for (const [label, run] of writers(fx, 'Novel')) results[label] = await expectWritten(label, run);
    const novel = fx.dir('Novel');
    assert.equal(fs.readFileSync(path.join(novel, 'theme.css'), 'utf8'), ':root { --c: 3; }');
    assert.ok(fs.existsSync(path.join(novel, 'Bab 1', 'theme.css.off')), 'theme.css chapter dinonaktifkan.');
    assert.ok(fs.existsSync(path.join(novel, 'extensions', 'efek.js')));
    assert.deepEqual(readJson(path.join(novel, 'extensions', 'extension.json')).main, 'efek.js');
    assert.equal(fs.existsSync(path.join(novel, 'Bab 1', 'extensions', 'a.js')), false);
    assert.match(fs.readFileSync(path.join(novel, 'Bab 1', 'player.html'), 'utf8'), /data-player-omit="bgm"/);
    assert.equal(fs.existsSync(path.join(novel, 'Bab 2', 'player.html')), false, 'Undo template mencabut player.html.');
    assert.deepEqual(readJson(path.join(novel, 'hub-config.json')).scenes.map(s => s.id), ['scene_menu'], 'Undo hub dipulihkan.');
    assert.ok(fs.existsSync(path.join(novel, 'audio', 'bgm', results['hub:pick-asset'].relativePath.split('/').pop())));
    assert.match(fs.readFileSync(path.join(novel, 'novel-font.css'), 'utf8'), /vn-novel-font/);
    assert.ok(fs.readFileSync(path.join(novel, 'fonts', 'Baru.ttf')).equals(FONT));
    assert.equal(fx.k.isNovelBusy(fx.novelKey('Novel')), false, 'Tidak ada lease yang tertinggal.');
});

test('lock chapter menahan writer kode chapter itu, writer kode novel, hub, dan font novelnya; novel lain jalan', async (t) => {
    const fx = setup(t);
    const lease = fx.k.acquire(fx.chapterKey('Novel/Bab 1'));
    assert.ok(lease);
    const before = inventory(fx.dir('Novel'));
    for (const [label, run] of writers(fx, 'Novel')) await expectRefused(label, run, 'NOVEL_SEDANG_DIPAKAI');
    assert.deepEqual(inventory(fx.dir('Novel')), before);

    // Writer naskah chapter lain cuma memegang chapternya sendiri.
    const saved = await fx.ws.simpan('Novel', 'Bab 2', naskahDasar().concat([{ type: 'dialogue', text: 'Tambahan' }]));
    assert.equal(saved.success, true, JSON.stringify(saved));
    await expectWritten('write-theme Novel2', () => fx.call('player-code:write-theme',
        { storyTitle: 'Novel2', chapter: 'Bab 1', content: 'x' }));
    lease.release();
    await expectWritten('write-theme', () => fx.call('player-code:write-theme',
        { storyTitle: 'Novel', chapter: 'Bab 1', content: 'x' }));
});

// ============================================================================
// Transaksi tertunda dan dependency
// ============================================================================

test('transaksi tertunda menahan writer novel pemiliknya; novel lain jalan; tanpa alamat dan owner tak dikenal menahan semua', async (t) => {
    let failReceipt = true;
    const unlisted = new Set();
    const fsImpl = Object.assign({}, fs, {
        openSync(target, ...rest) {
            if (failReceipt && String(target).includes('.receipt.json.')) {
                throw Object.assign(new Error('Receipt sengaja gagal.'), { code: 'EIO' });
            }
            return fs.openSync(target, ...rest);
        },
        readdirSync(target, ...rest) {
            if (unlisted.has(path.resolve(String(target)))) {
                throw Object.assign(new Error('Folder sengaja tidak dapat dibaca.'), { code: 'EACCES' });
            }
            return fs.readdirSync(target, ...rest);
        }
    });
    const fx = setup(t, { workspace: { fsImpl } });
    const executor = fx.ws.renameExecutor;
    const snapshot = executor.readChapterSnapshot({ storyTitle: 'Novel', chapter: 'Bab 2' });
    const prepared = executor.prepareRenameTransaction({
        snapshot: snapshot.snapshot, selection: { kind: 'label', index: 0, name: 'Lama' }, newName: 'Baru'
    });
    const applied = executor.applyRenameTransaction(prepared.transaction);
    assert.equal(applied.state, 'perlu-recovery', JSON.stringify(applied.issues));
    const pendingId = prepared.transaction.transactionId;
    failReceipt = false;

    // Pending di Bab 2 menahan writer kode Bab 1, hub, dan font: cakupannya novel.
    const before = inventory(fx.dir('Novel'));
    for (const [label, run] of writers(fx, 'Novel')) {
        const refused = await expectRefused(label, run, 'NOVEL_MENUNGGU_RECOVERY');
        assert.ok(refused.message.includes(pendingId), label + ': ' + refused.message);
    }
    assert.deepEqual(inventory(fx.dir('Novel')), before, 'Byte parsial yang akan dipulihkan tetap utuh.');
    assert.equal(fx.k.isNovelBusy(fx.novelKey('Novel')), false, 'Penolakan pending melepas lease-nya.');
    const hubCss = (novel) => () => fx.call('save-hub-custom-file', { novelTitle: novel, filename: 'hub.css', content: 'a {}' });
    await expectWritten('save-hub-custom-file Novel2', hubCss('Novel2'));
    await expectWritten('hub:pick-asset Novel2', () => fx.pick('Novel2'));

    // Jurnal tanpa owner: tidak ada alamat, semua novel tertahan.
    const journal = path.join(fx.ws.akarArtefak, pendingId, 'journal.json');
    const original = fs.readFileSync(journal, 'utf8');
    const stripped = JSON.parse(original);
    delete stripped.chapter.canonicalKey;
    fs.writeFileSync(journal, JSON.stringify(stripped));
    await expectRefused('save-hub-custom-file', hubCss('Novel2'), 'ARTEFAK_TIDAK_DAPAT_DIPERIKSA');
    await expectRefused('novel-font:set', () => fx.call('novel-font:set',
        { novelTitle: 'Novel2', sumber: 'kreator', id: 'Uji.ttf' }), 'ARTEFAK_TIDAK_DAPAT_DIPERIKSA');
    await expectRefused('player-code:write-theme', () => fx.call('player-code:write-theme',
        { storyTitle: 'Novel2', chapter: '', content: 'x' }), 'ARTEFAK_TIDAK_DAPAT_DIPERIKSA');
    fs.writeFileSync(journal, original);

    // Enumerasi akar artefak gagal: semua novel tertahan, termasuk dialog yang sudah dijawab.
    unlisted.add(path.resolve(fx.ws.akarArtefak));
    await expectRefused('novel-font:add-file', () => fx.addFont('Novel2'), 'ARTEFAK_TIDAK_DAPAT_DIPERIKSA');
    await expectRefused('hub:ensure-partials', () => fx.call('hub:ensure-partials', { novelTitle: 'Novel2' }),
        'ARTEFAK_TIDAK_DAPAT_DIPERIKSA');
    unlisted.clear();

    const recovered = executor.recoverTransaction(pendingId);
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    await expectWritten('save-hub-custom-file sesudah pulih', hubCss('Novel'));
});

test('dependency hilang: hub dan font tanpa koordinator, bentuk lama, atau tanpa isHeld gagal dirakit; koordinator tanpa layanan transaksi menahan semua writer', async (t) => {
    const bare = createChapterCoordinator({});
    const fx = setup(t, { workspace: { chapterCoordinator: bare }, chapterCoordinator: bare });

    const registered = {};
    const ipcMain = { handle: (channel, fn) => { registered[channel] = fn; }, on: (channel, fn) => { registered[channel] = fn; } };
    const base = { ipcMain, visualNovelsDirectory: fx.ws.akar, getMainWindow: () => null, dialog: fx.dialog };
    const old = createChapterCoordinator({});
    const oldShape = { chapterKey: old.chapterKey, acquire: old.acquire, isBusy: old.isBusy, pendingFor: old.pendingFor };
    const withoutIsHeld = { chapterKey: old.chapterKey, novelKey: old.novelKey, acquireGroup: old.acquireGroup,
        pendingForNovel: old.pendingForNovel };
    for (const module of [hubConfigManager, novelFont]) {
        assert.throws(() => module.registerHandlers(base), /chapterCoordinator wajib/);
        assert.throws(() => module.registerHandlers(Object.assign({ chapterCoordinator: oldShape }, base)),
            /novelKey, acquireGroup, pendingForNovel/);
        assert.throws(() => module.registerHandlers(Object.assign({ chapterCoordinator: withoutIsHeld }, base)), /isHeld/);
    }
    assert.deepEqual(Object.keys(registered), [], 'Tidak ada handler yang terpasang setengah, termasuk handler state pemain.');

    // Koordinator cadangan index.js saat layanan transaksi gagal dirakit.
    const before = inventory(fx.ws.akar);
    for (const [label, run] of writers(fx, 'Novel')) {
        const refused = await expectRefused(label, run, 'ARTEFAK_TIDAK_DAPAT_DIPERIKSA');
        assert.ok(codes(refused).includes('LAYANAN_TRANSAKSI_TIDAK_TERPASANG'), label + ': ' + JSON.stringify(codes(refused)));
    }
    assert.deepEqual(inventory(fx.ws.akar), before);

    // Pembaca tetap menjawab tanpa lock.
    assert.equal((await fx.call('get-hub-config', 'Novel')).success, true);
    assert.equal((await fx.call('novel-font:list', { novelTitle: 'Novel' })).success, true);
    assert.equal((await fx.call('player-code:status', { storyTitle: 'Novel' })).success, true);
    assert.equal((await fx.call('hub:read-scene-partial', { novelTitle: 'Novel', sceneId: 'scene_menu' })).content, PARTIAL);
});

// ============================================================================
// Identitas fisik
// ============================================================================

test('alias dan batas akar fisik: alias internal berbagi lock pemiliknya, target di luar akar ditolak sebelum dibaca atau dialog dibuka', async (t) => {
    const fx = setup(t);
    const work = fx.ws.workDir;
    const outsideNovel = seedNovel(work, 'novel-luar');
    const outsideDir = path.join(work, 'folder-luar');
    writeTree(outsideDir, { 'scenes/scene_menu.html': PARTIAL, 'a.js': '// luar\n', 'theme.css': 'luar' });
    makeJunction(fx.dir('Novel'), fx.dir('Novel Alias'));
    makeJunction(outsideNovel, fx.dir('Luar'));
    makeJunction(outsideDir, fx.dir('Novel/Bab Luar'));
    makeJunction(fx.dir('Novel2/Bab 1'), fx.dir('Novel/Bab Pinjam'));
    assert.equal(fx.novelKey('Novel Alias'), fx.novelKey('Novel'), 'Prasyarat: alias internal satu kunci dengan pemiliknya.');

    const lease = fx.k.acquireNovel(fx.novelKey('Novel'));
    for (const [label, run] of writers(fx, 'Novel Alias')) await expectRefused(label, run, 'NOVEL_SEDANG_DIPAKAI');
    lease.release();
    await expectWritten('write-theme lewat alias', () => fx.call('player-code:write-theme',
        { storyTitle: 'Novel Alias', chapter: '', content: 'lewat alias' }));
    assert.equal(fs.readFileSync(fx.dir('Novel/theme.css'), 'utf8'), 'lewat alias');

    const outsideBefore = inventory(outsideNovel);
    for (const [label, run] of writers(fx, 'Luar')) await expectRefused(label, run, 'NOVEL_DI_LUAR_AKAR');
    assert.equal(fx.dialog.open, 0, 'Novel luar ditolak sebelum dialog dibuka.');
    assert.deepEqual(inventory(outsideNovel), outsideBefore);

    // Chapter junction ke luar akar.
    const outsideDirBefore = inventory(outsideDir);
    const luar = (channel, payload) => () => fx.call(channel, Object.assign({ storyTitle: 'Novel', chapter: 'Bab Luar' }, payload));
    for (const [label, run] of [
        ['write-theme', luar('player-code:write-theme', { content: 'x' })],
        ['scaffold player', luar('chapter-player:scaffold', { template: 'engine' })],
        ['template', luar('player-template:apply', { templateId: 'custom-layer', force: true })],
        ['write-file', luar('player-code:write-file', { file: 'extensions/b.js', content: 'x' })],
        ['set-file-enabled', luar('player-code:set-file-enabled', { file: 'theme.css', enabled: false })]
    ]) await expectRefused(label, run, 'LOKASI_DI_LUAR_AKAR');
    assert.deepEqual(inventory(outsideDir), outsideDirBefore);

    // extensions/ chapter, folder partial hub, dan fonts/ yang menunjuk ke luar akar.
    makeJunction(outsideDir, fx.dir('Novel2/Bab 2/extensions'));
    fs.rmSync(fx.dir('Novel2/hub'), { recursive: true });
    makeJunction(outsideDir, fx.dir('Novel2/hub'));
    fs.rmSync(fx.dir('Novel2/fonts'), { recursive: true });
    makeJunction(outsideDir, fx.dir('Novel2/fonts'));
    for (const [label, run] of [
        ['write-file', () => fx.call('player-code:write-file',
            { storyTitle: 'Novel2', chapter: 'Bab 2', file: 'extensions/b.js', content: 'x' })],
        ['scaffold-extension', () => fx.call('player-code:scaffold-extension',
            { storyTitle: 'Novel2', chapter: 'Bab 2', name: 'b' })],
        ['remove', () => fx.call('player-code:remove', { storyTitle: 'Novel2', chapter: 'Bab 2', file: 'extensions/a.js' })],
        ['save-hub-custom-file', () => fx.call('save-hub-custom-file', { novelTitle: 'Novel2', filename: 'hub.css', content: 'x' })],
        ['hub:restore-code-state', () => fx.call('hub:restore-code-state',
            { novelTitle: 'Novel2', snapshot: { config: HUB_CONFIG, partials: { scene_menu: 'x' } } })],
        ['hub:apply-code-template-folder', () => fx.call('hub:apply-code-template-folder', { novelTitle: 'Novel2', templateId: 'uji' })],
        ['novel-font:set', () => fx.call('novel-font:set', { novelTitle: 'Novel2', sumber: '', id: '' })],
        ['novel-font:add-file', () => fx.addFont('Novel2')]
    ]) await expectRefused(label, run, 'LOKASI_DI_LUAR_AKAR');
    assert.equal(fx.dialog.open, 0, 'fonts/ luar ditolak sebelum dialog dibuka.');
    assert.deepEqual(inventory(outsideDir), outsideDirBefore, 'Folder luar tidak tersentuh, termasuk rm folder partial.');

    // Chapter junction ke novel lain di dalam akar: kuncinya milik Novel2.
    const borrowed = fx.k.acquireNovel(fx.novelKey('Novel2'));
    await expectRefused('write-theme Bab Pinjam', () => fx.call('player-code:write-theme',
        { storyTitle: 'Novel', chapter: 'Bab Pinjam', content: 'pinjam' }), 'NOVEL_SEDANG_DIPAKAI');
    await expectWritten('write-theme Bab 1', () => fx.call('player-code:write-theme',
        { storyTitle: 'Novel', chapter: 'Bab 1', content: 'sendiri' }));
    borrowed.release();
    await expectWritten('write-theme Bab Pinjam', () => fx.call('player-code:write-theme',
        { storyTitle: 'Novel', chapter: 'Bab Pinjam', content: 'pinjam' }));
    assert.equal(fs.readFileSync(fx.dir('Novel2/Bab 1/theme.css'), 'utf8'), 'pinjam');
});

test('folder partial hub yang junction ke novel lain bentrok dengan lock pemiliknya', async (t) => {
    const fx = setup(t);
    fs.rmSync(fx.dir('Novel/hub'), { recursive: true });
    makeJunction(fx.dir('Novel2/hub'), fx.dir('Novel/hub'));
    const lease = fx.k.acquireNovel(fx.novelKey('Novel2'));
    await expectRefused('save-scene-partial', () => fx.call('hub:save-scene-partial',
        { novelTitle: 'Novel', sceneId: 'scene_menu', content: PARTIAL }), 'NOVEL_SEDANG_DIPAKAI');
    await expectRefused('novel-font:set', () => fx.call('novel-font:set',
        { novelTitle: 'Novel', sumber: 'kreator', id: 'Uji.ttf' }), 'NOVEL_SEDANG_DIPAKAI');
    // Writer yang tidak menyentuh hub/ tetap jalan.
    await expectWritten('write-theme', () => fx.call('player-code:write-theme', { storyTitle: 'Novel', chapter: '', content: 'x' }));
    lease.release();
    await expectWritten('save-scene-partial', () => fx.call('hub:save-scene-partial',
        { novelTitle: 'Novel', sceneId: 'scene_menu', content: PARTIAL.replace('>Menu<', '>Pinjam<') }));
    assert.match(fs.readFileSync(fx.dir('Novel2/hub/scenes/scene_menu.html'), 'utf8'), />Pinjam</);
});

// ============================================================================
// Pelepasan
// ============================================================================

test('exception, batal, dan penolakan di dalam lease tidak meninggalkan lock; byte utuh', async (t) => {
    const fx = setup(t);
    const novel = fx.novelKey('Novel');
    const free = (label) => assert.equal(fx.k.isNovelBusy(novel), false, label + ': lock Novel tidak tertinggal.');
    fs.writeFileSync(fx.dir('Novel/hub-config.json'), '{rusak');
    fs.mkdirSync(fx.dir('Novel/novel-font.css'));
    fs.rmSync(fx.dir('Novel/Bab 1/player.html'));
    fs.mkdirSync(fx.dir('Novel/Bab 1/player.html'));
    const before = inventory(fx.dir('Novel'));

    for (const [label, channel, payload] of [
        // JSON.parse hub-config.json melempar sesudah lease diambil.
        ['add-code-scene', 'hub:add-code-scene', { novelTitle: 'Novel', type: 'blank' }],
        ['save-scene-partial', 'hub:save-scene-partial', { novelTitle: 'Novel', sceneId: 'scene_menu', content: PARTIAL }],
        ['apply-template', 'hub:apply-code-template-folder', { novelTitle: 'Novel', templateId: 'uji' }],
        ['confirm-hub-mode', 'confirm-hub-mode', { novelTitle: 'Novel', hubType: 'default' }],
        // Membaca player.html yang berupa folder melempar di dalam lease.
        ['take-over-scene', 'player-code:take-over-scene', { storyTitle: 'Novel', chapter: 'Bab 1', scene: 'galeri' }],
        ['take-over-role', 'player-code:take-over-role', { storyTitle: 'Novel', chapter: 'Bab 1', role: 'toast', force: true }],
        ['set-role-omit', 'player-code:set-role-omit', { storyTitle: 'Novel', chapter: 'Bab 1', role: 'bgm', omit: true }],
        // rename atomic ke novel-font.css yang berupa folder gagal di dalam lease.
        ['novel-font:set', 'novel-font:set', { novelTitle: 'Novel', sumber: 'kreator', id: 'Uji.ttf' }]
    ]) {
        const result = await fx.call(channel, payload);
        assert.equal(result.success, false, label + ': ' + JSON.stringify(result));
        assert.equal(codes(result).length, 0, label + ': kegagalan IO bukan penolakan lock.');
        free(label);
    }

    // Dialog batal: tidak ada lock, bentuk jawaban lama.
    assert.equal(await fx.pick('Novel', null), null);
    assert.deepEqual(await fx.addFont('Novel', null), { success: false, canceled: true });
    free('dialog batal');
    assert.deepEqual(inventory(fx.dir('Novel')), before, 'Jalur batal dan gagal tidak menulis apa pun.');

    // Sumber yang hilang sesudah dialog: salin melempar di dalam lease. mkdir tujuan
    // sebelum salin memang perilaku lama, jadi yang diperiksa cuma tidak ada berkas.
    const missing = await fx.pick('Novel', [path.join(fx.ws.workDir, 'pilihan', 'hilang.ogg')]);
    assert.equal(missing.success, false, JSON.stringify(missing));
    assert.deepEqual(fs.readdirSync(fx.dir('Novel/audio/bgm')), []);
    free('sumber hilang');

    // Konfirmasi engine custom: needsConfirm lahir di bawah lease, lalu lease lepas.
    fs.rmdirSync(fx.dir('Novel/Bab 1/player.html'));
    fs.writeFileSync(fx.dir('Novel/Bab 1/player.html'), CUSTOM_PLAYER);
    const playerBefore = inventory(fx.dir('Novel'));
    const confirm = await fx.call('player-template:apply', { storyTitle: 'Novel', chapter: 'Bab 1', templateId: 'default' });
    assert.deepEqual([confirm.success, confirm.needsConfirm, confirm.reason], [false, true, 'custom-player']);
    free('needsConfirm');
    assert.deepEqual(inventory(fx.dir('Novel')), playerBefore, 'Konfirmasi tidak menulis apa pun.');
});

// ============================================================================
// Getter yang menulis
// ============================================================================

test('getter yang menulis: mode hub dan partial saat novel dibuka dijawab tanpa menulis selagi sibuk, lalu menulis sesudah lepas', async (t) => {
    const fx = setup(t);
    const lama = fx.dir('Lama');
    writeTree(lama, { 'hub-config.json': JSON.stringify({ hubType: 'default', hubModeConfirmed: false }) });
    const custom = fx.dir('Custom Lama');
    writeTree(custom, { 'hub-config.json': JSON.stringify({ hubModeConfirmed: false }), 'hub.html': '<p>milik kreator</p>' });

    const lease = fx.k.acquireGroup({ novels: [fx.novelKey('Lama'), fx.novelKey('Novel'), fx.novelKey('Custom Lama')] });
    const lamaBefore = inventory(lama);
    const deferred = await fx.call('get-hub-mode-status', 'Lama');
    assert.deepEqual([deferred.success, deferred.needsConfirmation, deferred.migrated, deferred.migrationIssue.code],
        [true, false, false, 'NOVEL_SEDANG_DIPAKAI'], JSON.stringify(deferred));
    assert.equal(deferred.config.hubModeConfirmed, false, 'Yang dijawab keadaan disk, bukan yang belum ditulis.');
    assert.deepEqual(inventory(lama), lamaBefore, 'Getter tidak menulis selagi novel dipegang.');
    // Jalur baca murni tidak meminta lock.
    const confirmed = await fx.call('get-hub-mode-status', 'Novel');
    assert.deepEqual([confirmed.success, confirmed.needsConfirmation, confirmed.migrationIssue], [true, false, undefined]);
    const asks = await fx.call('get-hub-mode-status', 'Custom Lama');
    assert.deepEqual([asks.success, asks.needsConfirmation], [true, true]);
    assert.equal((await fx.call('get-hub-config', 'Novel')).success, true);

    // Partial saat novel code-first dibuka: penolakan apa adanya, tidak ada yang ditulis.
    const novelBefore = inventory(fx.dir('Novel'));
    await expectRefused('hub:ensure-partials', () => fx.call('hub:ensure-partials', { novelTitle: 'Novel' }),
        'NOVEL_SEDANG_DIPAKAI');
    const notCodeFirst = await fx.call('hub:ensure-partials', { novelTitle: 'Lama' });
    assert.deepEqual([notCodeFirst.success, notCodeFirst.migrated], [true, false], 'Hub non-code-first tanpa lock.');
    assert.deepEqual(inventory(fx.dir('Novel')), novelBefore);
    lease.release();

    const migrated = await fx.call('get-hub-mode-status', 'Lama');
    assert.deepEqual([migrated.success, migrated.migrated], [true, true]);
    assert.equal(readJson(path.join(lama, 'hub-config.json')).hubModeConfirmed, true);
    const ensured = await expectWritten('hub:ensure-partials', () => fx.call('hub:ensure-partials', { novelTitle: 'Novel' }));
    assert.equal(ensured.config.hubPartials, true);
    assert.notDeepEqual(inventory(fx.dir('Novel')), novelBefore, 'Sesudah lepas, normalisasi saat buka menulis seperti dulu.');

    // Novel lama yang menunjuk ke luar akar ditolak, isinya tidak tersentuh.
    const outside = path.join(fx.ws.workDir, 'lama-luar');
    writeTree(outside, { 'hub-config.json': JSON.stringify({ hubModeConfirmed: false }) });
    makeJunction(outside, fx.dir('Lama Luar'));
    const outsideBefore = inventory(outside);
    await expectRefused('get-hub-mode-status', () => fx.call('get-hub-mode-status', 'Lama Luar'), 'NOVEL_DI_LUAR_AKAR');
    assert.deepEqual(inventory(outside), outsideBefore);
    assert.equal(fx.k.isNovelBusy(fx.novelKey('Lama')), false);
});

// ============================================================================
// Helper bertingkat
// ============================================================================

test('helper bertingkat menulis di bawah lease pemanggilnya; applySelection yang diekspor menolak tanpa lease tervalidasi', async (t) => {
    const fx = setup(t);

    // _ensureExtensionManifest di dalam penerapan template, satu lease.
    const applied = await expectWritten('player-template:apply', () => fx.call('player-template:apply',
        { storyTitle: 'Novel', chapter: 'Bab 2', templateId: 'custom-layer' }));
    assert.deepEqual(applied.snapshot.newExtensions.sort(), ['showcase-effect.js', 'showcase-transition.js']);
    const manifest = readJson(fx.dir('Novel/Bab 2/extensions/extension.json'));
    assert.deepEqual([manifest.main].concat(manifest.files).sort(), ['showcase-effect.js', 'showcase-transition.js']);
    await expectWritten('player-template:restore', () => fx.call('player-template:restore', { snapshot: applied.snapshot }));
    assert.equal(fs.existsSync(fx.dir('Novel/Bab 2/player.html')), false);

    // Konfirmasi overwrite engine custom tetap ada, force melanjutkan.
    const confirm = await fx.call('player-template:apply', { storyTitle: 'Novel', chapter: 'Bab 1', templateId: 'default' });
    assert.equal(confirm.needsConfirm, true);
    await expectWritten('player-template:apply force', () => fx.call('player-template:apply',
        { storyTitle: 'Novel', chapter: 'Bab 1', templateId: 'default', force: true }));

    // Komposit ulang hub di dalam novel-font:set, dan berkas starter di dalam confirm-hub-mode.
    const font = await expectWritten('novel-font:set', () => fx.call('novel-font:set',
        { novelTitle: 'Novel', sumber: 'kreator', id: 'Uji.ttf' }));
    assert.equal(font.hubDiperbarui, true);
    assert.match(fs.readFileSync(fx.dir('Novel/hub.html'), 'utf8'), /novel-font\.css/);
    fs.mkdirSync(fx.dir('Kosong'));
    const starter = await expectWritten('confirm-hub-mode', () => fx.call('confirm-hub-mode', { novelTitle: 'Kosong', hubType: 'custom' }));
    assert.equal(starter.starterCreated, true);
    assert.ok(fs.existsSync(fx.dir('Kosong/hub.html')));
    assert.equal(fx.k.isNovelBusy(fx.novelKey('Novel')), false);

    // Fungsi yang diekspor bukan jalur tulis bebas.
    const dir = fx.dir('Novel2');
    const scope = createNovelWriteScope({ coordinator: fx.k, visualNovelsRoot: fx.ws.akar });
    const before = inventory(dir);
    assert.throws(() => novelFont.applySelection(dir, 'kreator', 'Uji.ttf'), /lease penulis novel wajib/);
    assert.throws(() => novelFont.applySelection(dir, 'kreator', 'Uji.ttf', { lease: {} }), /lease penulis novel wajib/);
    const released = fx.k.acquireNovel(fx.novelKey('Novel2'));
    released.release();
    const other = createChapterCoordinator({});
    const foreign = other.acquireNovel(other.novelKey(dir));
    const wrongNovel = fx.k.acquireNovel(fx.novelKey('Novel'));
    for (const [label, lease, code] of [
        ['lease dilepas', released, 'LEASE_TIDAK_BERLAKU'],
        ['lease koordinator lain', foreign, 'LEASE_TIDAK_BERLAKU'],
        ['lease novel lain', wrongNovel, 'LEASE_TIDAK_MENCAKUP']
    ]) {
        const result = novelFont.applySelection(dir, 'kreator', 'Uji.ttf', { scope, lease });
        assert.equal(result.success, false, label);
        assert.ok(codes(result).includes(code), label + ': ' + JSON.stringify(codes(result)));
    }
    wrongNovel.release();
    foreign.release();
    assert.deepEqual(inventory(dir), before, 'Penolakan lease titipan tidak menulis apa pun.');
    const own = fx.k.acquireNovel(fx.novelKey('Novel2'));
    const written = novelFont.applySelection(dir, 'kreator', 'Uji.ttf', { scope, lease: own });
    own.release();
    assert.equal(written.success, true, JSON.stringify(written));
    assert.ok(fs.existsSync(path.join(dir, 'novel-font.css')));
});

// ============================================================================
// Dialog native
// ============================================================================

test('dialog tertahan: pemilih aset hub dan font tidak memegang lock, dan owner yang berubah sesudahnya tidak ditulisi', async (t) => {
    const fx = setup(t);
    const cover = { name: 'cover.png', buffer: Buffer.from('89504e47', 'hex') };

    // Novel dipindah lalu dibuat ulang dengan judul yang sama selama dialog terbuka.
    let pending = fx.startPick('Novel');
    assert.equal(fx.dialog.open, 1);
    assert.equal(fx.k.isNovelBusy(fx.novelKey('Novel')), false, 'Dialog tidak memegang lock.');
    await expectWritten('save-hub-custom-file selama dialog', () => fx.call('save-hub-custom-file',
        { novelTitle: 'Novel', filename: 'hub.css', content: 'selama dialog' }));
    await expectWritten('novel:rename', () => fx.call('novel:rename', { originalTitle: 'Novel', newTitle: 'Novel Pindah' }));
    await expectWritten('create-new-novel', () => fx.call('create-new-novel', { title: 'Novel', storyDesc: '', cover }));
    const replacement = inventory(fx.dir('Novel'));
    fx.dialog.answer([fx.picked]);
    await expectRefused('hub:pick-asset', () => pending, 'LOKASI_BERUBAH_SELAMA_DIALOG');
    assert.deepEqual(inventory(fx.dir('Novel')), replacement, 'Novel pengganti tidak ditulisi.');
    assert.equal(fs.existsSync(fx.dir('Novel Pindah/audio')), false);

    // fonts/ diganti folder lain bernama sama selama dialog.
    pending = fx.startFont('Novel2');
    fs.renameSync(fx.dir('Novel2/fonts'), fx.dir('Novel2/fonts-lama'));
    fs.mkdirSync(fx.dir('Novel2/fonts'));
    fx.dialog.answer([fx.pickedFont]);
    await expectRefused('novel-font:add-file', () => pending, 'LOKASI_BERUBAH_SELAMA_DIALOG');
    assert.deepEqual(fs.readdirSync(fx.dir('Novel2/fonts')), []);
    assert.equal(fs.existsSync(fx.dir('Novel2/fonts-lama/Baru.ttf')), false);

    // Novel dipindah tanpa pengganti: folder lamanya tidak dibuat ulang.
    pending = fx.startFont('Novel2');
    await expectWritten('novel:rename', () => fx.call('novel:rename', { originalTitle: 'Novel2', newTitle: 'Novel2 Akhir' }));
    fx.dialog.answer([fx.pickedFont]);
    await expectRefused('novel-font:add-file', () => pending, 'LOKASI_BERUBAH_SELAMA_DIALOG');
    assert.equal(fs.existsSync(fx.dir('Novel2')), false, 'mkdir rekursif tidak menghidupkan folder lama.');

    // Novel yang sudah tidak ada sebelum dialog: tidak ada dialog sama sekali.
    const gone = await fx.addFont('Novel2');
    assert.deepEqual([gone.success, fx.dialog.open], [false, 0]);
    assert.match(gone.message, /folder novel tidak ditemukan/);
    assert.equal(fs.existsSync(fx.dir('Novel2')), false);

    // Lock diambil operasi lain selama dialog: ditolak sesudah dialog.
    pending = fx.startPick('Novel Pindah');
    const lease = fx.k.acquireNovel(fx.novelKey('Novel Pindah'));
    fx.dialog.answer([fx.picked]);
    await expectRefused('hub:pick-asset', () => pending, 'NOVEL_SEDANG_DIPAKAI');
    lease.release();
    assert.equal(fs.existsSync(fx.dir('Novel Pindah/audio')), false);

    // Kontrol: folder fisiknya sama, tulisan lain selama dialog tidak menggugurkan jawaban.
    pending = fx.startPick('Novel Pindah');
    await expectWritten('novel-font:set selama dialog', () => fx.call('novel-font:set',
        { novelTitle: 'Novel Pindah', sumber: 'kreator', id: 'Uji.ttf' }));
    fx.dialog.answer([fx.picked]);
    const copied = await expectWritten('hub:pick-asset', () => pending);
    assert.match(copied.relativePath, /^audio\/bgm\/menu_bgm_\d+\.ogg$/);
    assert.equal(fs.readFileSync(fx.dir('Novel Pindah/' + copied.relativePath), 'utf8'), 'OggS');
    pending = fx.startFont('Novel Pindah');
    fx.dialog.answer([fx.pickedFont]);
    const font = await expectWritten('novel-font:add-file', () => pending);
    assert.ok(font.options.some(o => o.sumber === 'kreator' && o.id === 'Baru.ttf'));
    assert.equal(fx.k.isNovelBusy(fx.novelKey('Novel Pindah')), false);
});

// ============================================================================
// Perakitan produk
// ============================================================================

// Terakhir di berkas ini: Module._load diganti sementara supaya index.js bisa dirakit
// di Node tanpa Electron. Pabrik layanan tetap yang asli; test cuma mencatat hasilnya.
test('perakitan index.js: writer kode, hub, font, novel C3B, dan naskah memakai koordinator yang sama', async (t) => {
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

    // Simpan Profil (VN-07 C3G) cuma dilayani dari frame editor produk dengan baseline
    // terbitan sesi dokumennya; writer lain tetap dipanggil seperti sebelumnya.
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
    const run = {
        code: (novel) => call('player-code:write-theme', { storyTitle: novel, chapter: 'Bab 1', content: 'x' }),
        hub: (novel) => call('save-hub-custom-file', { novelTitle: novel, filename: 'hub.css', content: 'x' }),
        font: (novel) => call('novel-font:set', { novelTitle: novel, sumber: 'kreator', id: 'Uji.ttf' }),
        meta: async (novel) => handlers['update-story-desc'](editorEvent, { novelTitle: novel, storyDesc: 'x',
            baseline: await loadProfileBaseline(handlers, editorEvent, novel) }),
        script: (novel) => call('save-script-content', { storyTitle: novel, chapterName: 'Bab 2', scriptContent: naskahDasar() })
    };

    const lease = k.acquireNovel(k.novelKey(path.join(ws.akar, 'Novel')));
    const before = inventory(path.join(ws.akar, 'Novel'));
    for (const name of ['code', 'hub', 'font', 'meta']) {
        const result = await run[name]('Novel');
        assert.ok(codes(result).includes('NOVEL_SEDANG_DIPAKAI'), name + ': ' + JSON.stringify(result));
    }
    assert.ok(codes(await run.script('Novel')).includes('CHAPTER_SEDANG_DIPAKAI'));
    // Pemilih aset hub memakai dialog yang disuntik perakitan, lalu ditolak sesudahnya.
    const pending = call('hub:pick-asset', { novelTitle: 'Novel', filters: [], prefix: 'bg' });
    assert.equal(dialog.open, 1, 'hub:pick-asset memakai dialog perakitan.');
    dialog.answer([path.join(ws.akar, 'Novel', 'hub.css')]);
    assert.ok(codes(await pending).includes('NOVEL_SEDANG_DIPAKAI'));
    assert.deepEqual(inventory(path.join(ws.akar, 'Novel')), before);
    for (const name of ['code', 'hub', 'font']) {
        assert.equal((await run[name]('Novel2')).success, true, name + ' Novel2');
    }

    lease.release();
    for (const name of ['code', 'hub', 'font', 'meta']) {
        assert.equal((await run[name]('Novel')).success, true, name + ' sesudah lepas');
    }
    assert.ok(fs.existsSync(path.join(ws.akar, 'Novel', 'novel-font.css')));
});
