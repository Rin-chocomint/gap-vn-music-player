// VN-07 C1: adapter pemakaian aset (vn-engine/asset-usage.js) di disk sementara.
//
// Novel fixture dibuat di bawah direktori temp sistem, tidak pernah di folder proyek.
// Yang dijaga: dokumen yang dibaca hanya yang dibutuhkan, tidak ada yang ditulis,
// dokumen rusak/tak terbaca membuat hasil tidak lengkap, symlink/junction tidak
// membawa pembacaan keluar akar novel, path dari renderer tidak bisa jadi akses
// bebas, dan pintu IPC hanya menjawab frame utama editor.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { engineDir } = require('./helpers/paths');

const assetUsage = require(path.join(engineDir, 'asset-usage.js'));
const renamePreview = require(path.join(engineDir, 'rename-preview.js'));

const PNG = Buffer.from('89504e470d0a1a0a', 'hex');

function workspace(t) {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'vn-uji-aset-'));
    const root = path.join(parent, 'visual_novels');
    fs.mkdirSync(root);
    t.after(() => {
        const real = fs.realpathSync(parent);
        if (path.dirname(real) !== fs.realpathSync(os.tmpdir()) || !path.basename(real).startsWith('vn-uji-aset-')) {
            throw new Error('Lokasi workspace berubah; menolak penghapusan: ' + real);
        }
        fs.rmSync(real, { recursive: true, force: true });
    });
    function write(relative, content) {
        const file = path.join(root, ...relative.split('/'));
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, Buffer.isBuffer(content) || typeof content === 'string'
            ? content : JSON.stringify(content, null, 2));
        return file;
    }
    const scanner = assetUsage.createAssetUsageScanner({ visualNovelsRoot: root });
    return { parent, root, write, scan: scanner.scan };
}

function inventory(dir) {
    const out = {};
    const walk = (current) => {
        for (const name of fs.readdirSync(current).sort()) {
            const full = path.join(current, name);
            const key = path.relative(dir, full).split(path.sep).join('/');
            const stat = fs.lstatSync(full);
            if (stat.isSymbolicLink()) { out[key] = 'link:' + fs.readlinkSync(full); continue; }
            if (stat.isDirectory()) { out[key + '/'] = 'folder:' + stat.mtimeMs; walk(full); continue; }
            out[key] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex') + ':' + stat.mtimeMs;
        }
    };
    walk(dir);
    return out;
}

function places(result) {
    return result.usages.map(u => [u.document, u.fieldPath, u.match]);
}

/** Novel dengan aset global dan aset chapter bernama sama, terjemahan, metadata, theme, dan kode. */
function novelA(ws) {
    ws.write('Novel A/novel-meta.json', { title: 'Novel A', cover: 'cover.png', promotionalVideo: '' });
    ws.write('Novel A/cover.png', PNG);
    ws.write('Novel A/bg.png', PNG);
    ws.write('Novel A/Bab 1/bg.png', PNG);
    ws.write('Novel A/chapters.json', [{ folder: 'Bab 1', cover: 'bg.png' }, { folder: 'Bab 2', title: 'bg.png' }]);
    ws.write('Novel A/theme.css', '.vn-dialogue { background: url("bg.png"); }\n');
    ws.write('Novel A/hub-config.json', { menu: { bgm: 'bg.png' } });
    ws.write('Novel A/extensions/efek.js', 'VNPlayerAPI.on("x", () => "bg.png");');
    ws.write('Novel A/Bab 1/script.json', [
        { type: 'phase', name: 'Pembuka', background: 'bg.png', entryId: 'e_0000000000000001' },
        { type: 'dialogue', speaker: 'Rin', text: 'bg.png', sprite: ['../bg.png', 'bg.png'], entryId: 'e_0000000000000002' }
    ]);
    ws.write('Novel A/Bab 1/script.en.json', [{ type: 'phase', name: 'Opening', background: 'bg.png' }]);
    ws.write('Novel A/Bab 1/locales/en.overlay.json', { overlayFormatVersion: 1, lang: 'en', records: [] });
    ws.write('Novel A/Bab 1/theme.css', '/* url(bg.png) */\n.vn-name { background: url(../bg.png); }\n');
    ws.write('Novel A/Bab 2/script.json', [
        { type: 'scene', sceneType: 'image', background: '..\\bg.png' },
        { type: 'dialogue', speaker: 'Rin', text: 'Ini bg.png, bukan rujukan.' }
    ]);
    ws.write('Novel A/Bab 2/player.html', '<script>new Image().src = "../bg.png";</script>');
    ws.write('Novel A/SideStories/Bonus/script.json', [{ type: 'scene', background: '../../bg.png' }]);
    ws.write('Novel A/audio/bukan-chapter.ogg', 'x');
}

test('aset global dan aset chapter bernama sama dilaporkan terpisah, dari naskah, terjemahan legacy, metadata, manifest, dan theme', async (t) => {
    const ws = workspace(t);
    novelA(ws);

    const global = await ws.scan('Novel A', 'bg.png');
    assert.equal(global.success, true, JSON.stringify(global));
    assert.deepEqual(global.asset, { path: 'bg.png', scope: 'global', folder: null });
    assert.deepEqual(places(global), [
        ['chapters.json', '[0].cover', 'path'],
        ['theme.css', 'url()', 'path'],
        ['Bab 1/script.json', 'sprite[0]', 'path'],
        ['Bab 1/theme.css', 'url()', 'path'],
        ['Bab 2/script.json', 'background', 'path'],
        ['SideStories/Bonus/script.json', 'background', 'path']
    ]);
    assert.equal(global.complete, true);
    assert.deepEqual(global.issues, []);
    // Hub dan extension cuma dicek keberadaannya, tidak dibaca.
    assert.deepEqual(global.scanned, { chapters: 3, documents: 8 });
    assert.equal(global.usages[2].entryId, 'e_0000000000000002');
    assert.equal(global.usages[3].line, 2, 'url() di komentar tidak dihitung; nomor baris tetap.');

    const local = await ws.scan('Novel A', 'Bab 1/bg.png');
    assert.deepEqual(local.asset, { path: 'Bab 1/bg.png', scope: 'chapter', folder: 'Bab 1' });
    assert.deepEqual(places(local), [
        ['Bab 1/script.json', 'background', 'path'],
        ['Bab 1/script.json', 'sprite[1]', 'path'],
        ['Bab 1/script.en.json', 'background', 'path']
    ]);
    assert.equal(local.usages[2].language, 'en');
    assert.match(local.usages[2].note, /overlay/, 'Terjemahan legacy yang tertutup overlay diberi catatan.');

    assert.deepEqual(local.limitations.map(l => [l.code, l.document]), [
        ['SUMBER_TIDAK_DIANALISIS', 'hub-config.json'],
        ['SUMBER_TIDAK_DIANALISIS', 'extensions'],
        ['SUMBER_TIDAK_DIANALISIS', 'Bab 2/player.html']
    ], 'Hub, extension, dan player custom tampil sebagai sumber yang tidak dianalisis.');

    const cover = await ws.scan('Novel A', 'cover.png');
    assert.deepEqual(places(cover), [['novel-meta.json', 'cover', 'path']]);
});

test('cover bawaan menurut nama berkas dihitung lewat resolver produk saat novel-meta.json tidak menunjuk cover yang ada', async (t) => {
    const ws = workspace(t);
    ws.write('Novel B/novel-meta.json', { title: 'Novel B', cover: 'hilang.png' });
    ws.write('Novel B/cover.jpg', PNG);
    ws.write('Novel B/video.webm', 'x');
    ws.write('Novel B/Bab 1/script.json', []);
    const cover = await ws.scan('Novel B', 'cover.jpg');
    assert.deepEqual(places(cover), [['novel-meta.json', 'cover', 'path']]);
    assert.match(cover.usages[0].note, /nama berkas/);
    const video = await ws.scan('Novel B', 'video.webm');
    assert.deepEqual(places(video), [['novel-meta.json', 'promotionalVideo', 'path']]);
});

test('folder dan nama berkas Unicode/berspasi, separator Windows, dan escape persen cocok dengan aset di disk', async (t) => {
    const ws = workspace(t);
    ws.write('Novel U/Bab Ünïcode/latar senja.png', PNG);
    ws.write('Novel U/Bab Ünïcode/script.json', [
        { type: 'scene', background: 'latar%20senja.png' },
        { type: 'scene', background: 'LATAR SENJA.PNG' },
        { type: 'scene', background: '.\\latar senja.png' },
        { type: 'scene', background: 'latar senja.png ' }
    ]);
    const result = await ws.scan('Novel U', 'Bab Ünïcode\\latar senja.png');
    assert.equal(result.success, true, JSON.stringify(result));
    assert.equal(result.asset.path, 'Bab Ünïcode/latar senja.png');
    const expected = process.platform === 'win32' ? [0, 1, 2] : [0, 2];
    assert.deepEqual(result.usages.map(u => u.entryIndex), expected);
    assert.deepEqual(result.limitations.map(l => [l.code, l.entryIndex]), [['URL_TIDAK_PASTI', 3]],
        'Spasi di tepi tidak ditebak: tampil sebagai keterbatasan.');
});

test('dokumen rusak, bukan array, atau tidak terbaca membuat hasil tidak lengkap tanpa menyembunyikan pemakaian lain', async (t) => {
    const ws = workspace(t);
    ws.write('Novel C/latar.png', PNG);
    ws.write('Novel C/novel-meta.json', '{ "title": ');
    ws.write('Novel C/Bab 1/script.json', '[{"type":"scene","background":"../latar.png"');
    ws.write('Novel C/Bab 2/script.json', [{ type: 'scene', background: '../latar.png' }]);
    fs.mkdirSync(path.join(ws.root, 'Novel C', 'Bab 2', 'script.en.json'));
    ws.write('Novel C/Bab 3/script.json', { type: 'scene', background: '../latar.png' });

    const result = await ws.scan('Novel C', 'latar.png');
    assert.equal(result.success, true);
    assert.equal(result.complete, false);
    assert.deepEqual(places(result), [['Bab 2/script.json', 'background', 'path']]);
    assert.deepEqual(result.issues.map(i => [i.code, i.document]), [
        ['JSON_RUSAK', 'novel-meta.json'],
        ['JSON_RUSAK', 'Bab 1/script.json'],
        ['DOKUMEN_TIDAK_TERBACA', 'Bab 2/script.en.json'],
        ['BENTUK_TIDAK_DIKENAL', 'Bab 3/script.json']
    ]);
    assert.ok(result.issues.every(i => i.message.includes(i.document)));
});

function samePath(a, b) {
    const norm = (p) => {
        try { return fs.realpathSync.native(String(p)).toLowerCase(); } catch (_) { return path.resolve(String(p)).toLowerCase(); }
    };
    return norm(a) === norm(b);
}

/** Satu metode fs.promises gagal untuk satu path saja; `hits` membuktikan injeksinya kena. */
function failOn(t, method, target, code) {
    const original = fs.promises[method];
    const hits = [];
    t.mock.method(fs.promises, method, function (p, ...rest) {
        if (samePath(p, target)) {
            hits.push(String(p));
            return Promise.reject(Object.assign(new Error('Fixture ' + code), { code }));
        }
        return original.call(this, p, ...rest);
    });
    return hits;
}

test('izin/I/O yang gagal saat penemuan membuat hasil tidak lengkap dengan lokasinya; yang memang tidak ada tetap opsional', async (t) => {
    const ws = workspace(t);
    ws.write('Novel I/novel-meta.json', { title: 'Novel I', cover: 'cover.png' });
    ws.write('Novel I/cover.png', PNG);
    ws.write('Novel I/bg.png', PNG);
    ws.write('Novel I/Bab 1/teks-en.png', PNG);
    ws.write('Novel I/hub.html', '<html></html>');
    ws.write('Novel I/Bab 1/script.json', [{ type: 'scene', background: '../bg.png' }]);
    ws.write('Novel I/Bab 1/script.en.json', [{ type: 'scene', background: '../bg.png' }, { type: 'scene', background: 'teks-en.png' }]);
    ws.write('Novel I/Bab 1/locales/en.overlay.json', { overlayFormatVersion: 1, lang: 'en', records: [] });
    ws.write('Novel I/Bab 2/script.json', [{ type: 'scene', background: '../bg.png' }, { type: 'scene', background: 'bg.png' }]);
    const before = inventory(ws.parent);
    const at = (relative) => path.join(ws.root, 'Novel I', ...relative.split('/'));

    await t.test('kontrol: semua dokumen tercakup dan lengkap', async () => {
        const result = await ws.scan('Novel I', 'bg.png');
        assert.equal(result.success, true, JSON.stringify(result));
        assert.equal(result.complete, true, JSON.stringify(result.issues));
        assert.deepEqual(places(result), [
            ['Bab 1/script.json', 'background', 'path'],
            ['Bab 1/script.en.json', 'background', 'path'],
            ['Bab 2/script.json', 'background', 'path']
        ]);
        assert.match(result.usages[1].note, /overlay/);
        assert.deepEqual(result.limitations.map(l => l.document), ['hub.html']);
        const onlyTranslated = await ws.scan('Novel I', 'Bab 1/teks-en.png');
        assert.deepEqual([onlyTranslated.complete, places(onlyTranslated)],
            [true, [['Bab 1/script.en.json', 'background', 'path']]]);
    });

    const cases = [
        ['readdir', 'Bab 1', 'FOLDER_TIDAK_TERBACA', 'Bab 1'],
        ['access', 'Bab 1/locales/en.overlay.json', 'DOKUMEN_TIDAK_TERBACA', 'Bab 1/locales/en.overlay.json'],
        ['stat', 'hub.html', 'DOKUMEN_TIDAK_TERBACA', 'hub.html'],
        ['stat', 'Bab 2', 'FOLDER_TIDAK_TERBACA', 'Bab 2'],
        ['access', 'Bab 2/script.json', 'DOKUMEN_TIDAK_TERBACA', 'Bab 2/script.json'],
        ['realpath', 'Bab 2/bg.png', 'ASET_TIDAK_TERPERIKSA', 'Bab 2/script.json'],
        ['access', 'cover.png', 'ASET_TIDAK_TERPERIKSA', 'novel-meta.json']
    ];
    for (const [method, relative, code, document] of cases) {
        await t.test('EACCES ' + method + ' ' + relative, async (st) => {
            const hits = failOn(st, method, at(relative), 'EACCES');
            const result = await ws.scan('Novel I', 'bg.png');
            assert.ok(hits.length > 0, 'Injeksi harus benar-benar mengenai ' + relative);
            assert.equal(result.success, true, JSON.stringify(result));
            assert.equal(result.complete, false, 'Kegagalan izin bukan kelengkapan.');
            const found = result.issues.filter(i => i.code === code);
            assert.equal(found.length, 1, JSON.stringify(result.issues));
            assert.equal(found[0].document, document);
            assert.match(found[0].message, /EACCES/);
            assert.ok(found[0].message.includes(relative), 'Pesannya menyebut lokasi yang gagal: ' + found[0].message);
        });
    }

    await t.test('EACCES readdir chapter: aset yang cuma dipakai terjemahan tidak tampil "tidak dipakai"', async (st) => {
        const hits = failOn(st, 'readdir', at('Bab 1'), 'EACCES');
        const result = await ws.scan('Novel I', 'Bab 1/teks-en.png');
        assert.ok(hits.length > 0);
        assert.deepEqual(result.usages, []);
        assert.equal(result.complete, false);
        assert.deepEqual(result.issues.map(i => [i.code, i.document]), [['FOLDER_TIDAK_TERBACA', 'Bab 1']]);
        assert.match(result.issues[0].message, /terjemahannya tidak diperiksa/);
    });

    await t.test('ENOENT tetap berarti tidak ada: overlay opsional tanpa issue', async (st) => {
        const hits = failOn(st, 'access', at('Bab 1/locales/en.overlay.json'), 'ENOENT');
        const result = await ws.scan('Novel I', 'bg.png');
        assert.ok(hits.length > 0);
        assert.equal(result.complete, true, JSON.stringify(result.issues));
        assert.equal(result.usages[1].document, 'Bab 1/script.en.json');
        assert.equal(result.usages[1].note, undefined);
    });

    assert.deepEqual(inventory(ws.parent), before, 'Tidak ada yang ditulis, termasuk saat pemeriksaan gagal.');
});

test('junction ke luar akar novel tidak dibaca; junction di dalam novel dikenali sebagai alias berkas yang sama', async (t) => {
    const ws = workspace(t);
    ws.write('Novel D/Bab 1/bg.png', PNG);
    ws.write('Novel D/Bab 1/script.json', [{ type: 'scene', background: 'bg.png' }]);
    ws.write('Novel D/Bab 2/script.json', [{ type: 'scene', background: '../Bab Cermin/bg.png' }]);
    const outside = path.join(ws.parent, 'luar', 'Bab Luar');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'script.json'), JSON.stringify([{ type: 'scene', background: '../Bab 1/bg.png' }]));
    fs.writeFileSync(path.join(outside, 'luar.png'), PNG);
    fs.symlinkSync(outside, path.join(ws.root, 'Novel D', 'Bab Alias'), 'junction');
    fs.symlinkSync(path.join(ws.root, 'Novel D', 'Bab 1'), path.join(ws.root, 'Novel D', 'Bab Cermin'), 'junction');

    const before = inventory(ws.parent);
    const result = await ws.scan('Novel D', 'Bab 1/bg.png');
    assert.equal(result.success, true, JSON.stringify(result));
    assert.deepEqual(places(result), [
        ['Bab 1/script.json', 'background', 'path'],
        ['Bab 2/script.json', 'background', 'alias'],
        ['Bab Cermin/script.json', 'background', 'alias']
    ]);
    assert.equal(result.complete, false);
    assert.deepEqual(result.issues.map(i => [i.code, i.document]), [['CHAPTER_DI_LUAR_NOVEL', 'Bab Alias']]);

    const escaped = await ws.scan('Novel D', 'Bab Alias/luar.png');
    assert.equal(escaped.success, false);
    assert.equal(escaped.code, 'ASET_DI_LUAR_NOVEL');
    assert.deepEqual(inventory(ws.parent), before, 'Analisis tidak menulis, memindah, atau menyentuh mtime apa pun.');
});

/** Catat path yang disentuh fs.promises selain realpath (realpath dibutuhkan untuk mengenali alias). */
function watchFsAccess(t) {
    const touched = [];
    for (const name of ['readFile', 'readdir', 'stat', 'lstat', 'access', 'opendir', 'open']) {
        const original = fs.promises[name];
        if (typeof original !== 'function') continue;
        t.mock.method(fs.promises, name, function (target, ...rest) {
            touched.push(String(target));
            return original.call(this, target, ...rest);
        });
    }
    return touched;
}

// Adapter memakai realpath native (nama panjang), sedangkan os.tmpdir() bisa nama
// pendek 8.3. Dua bentuk dicek supaya asersi "tidak disentuh" tidak lulus kosong.
function within(dir) {
    const forms = [dir, fs.realpathSync.native(dir)];
    return (file) => forms.some(base => {
        const relative = path.relative(base, file);
        return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
    });
}

test('akar novel fisik dibatasi realpath akar perakitan: alias ke luar ditolak sebelum isinya disentuh, alias internal dan akar alias tetap sah', async (t) => {
    const ws = workspace(t);
    ws.write('Novel/bg.png', PNG);
    ws.write('Novel/Bab/script.json', [{ type: 'dialogue', text: 'Dalam', background: '../bg.png' }]);
    const outside = path.join(ws.parent, 'outside');
    fs.mkdirSync(path.join(outside, 'Bab'), { recursive: true });
    fs.writeFileSync(path.join(outside, 'bg.png'), PNG);
    fs.writeFileSync(path.join(outside, 'Bab', 'script.json'), JSON.stringify([{ type: 'dialogue', text: 'Luar', background: '../bg.png' }]));
    // Bersaudara dengan akar dan berawalan sama: penjaga prefix tidak boleh meloloskannya.
    const prefixed = path.join(ws.parent, 'visual_novels-lain');
    fs.mkdirSync(prefixed);
    fs.writeFileSync(path.join(prefixed, 'bg.png'), PNG);
    fs.symlinkSync(outside, path.join(ws.root, 'Alias Luar'), 'junction');
    fs.symlinkSync(prefixed, path.join(ws.root, 'Alias Prefix'), 'junction');
    fs.symlinkSync(ws.root, path.join(ws.root, 'Alias Akar'), 'junction');
    fs.symlinkSync(path.join(ws.root, 'Novel'), path.join(ws.root, 'Alias Dalam'), 'junction');
    const before = inventory(ws.parent);

    const touched = watchFsAccess(t);
    for (const novel of ['Alias Luar', 'Alias Prefix', 'Alias Akar']) {
        const result = await ws.scan(novel, 'bg.png');
        assert.deepEqual([result.success, result.code], [false, 'NOVEL_DI_LUAR_AKAR'], novel + ': ' + JSON.stringify(result));
        assert.equal(result.usages, undefined);
    }
    assert.deepEqual(touched.filter(within(outside)).concat(touched.filter(within(prefixed))), [],
        'Folder luar tidak di-stat, didaftar, atau dibaca sama sekali.');
    assert.deepEqual(touched.filter(within(ws.root)), [], 'Akar perakitan tidak disentuh sebagai novel.');

    const internal = await ws.scan('Alias Dalam', 'bg.png');
    assert.equal(internal.success, true, JSON.stringify(internal));
    assert.deepEqual(places(internal), [['Bab/script.json', 'background', 'path']]);
    assert.ok(touched.some(within(path.join(ws.root, 'Novel'))), 'Kontrol: pengawas fs memang mencatat pembacaan novel sah.');

    // Akar perakitan sendiri berupa junction: yang dibandingkan dua realpath.
    const rootAlias = path.join(ws.parent, 'akar-alias');
    fs.symlinkSync(ws.root, rootAlias, 'junction');
    const aliased = assetUsage.createAssetUsageScanner({ visualNovelsRoot: rootAlias });
    assert.deepEqual(places(await aliased.scan('Novel', 'bg.png')), [['Bab/script.json', 'background', 'path']]);
    assert.deepEqual(places(await aliased.scan('Alias Dalam', 'bg.png')), [['Bab/script.json', 'background', 'path']]);
    assert.equal((await aliased.scan('Alias Luar', 'bg.png')).code, 'NOVEL_DI_LUAR_AKAR');
    fs.unlinkSync(rootAlias);
    assert.deepEqual(inventory(ws.parent), before);
});

test('path dari renderer tidak bisa menjadi akses bebas: traversal, absolut, folder novel lain, dan format bukan media ditolak', async (t) => {
    const ws = workspace(t);
    novelA(ws);
    ws.write('Novel B/rahasia.png', PNG);
    ws.write('Novel A/catatan.txt', 'x');
    const before = inventory(ws.parent);
    const cases = [
        ['Novel A', '../Novel B/rahasia.png'],
        ['Novel A', '..\\Novel B\\rahasia.png'],
        ['Novel A', path.join(ws.root, 'Novel B', 'rahasia.png')],
        ['Novel A', '/rahasia.png'],
        ['Novel A', 'Bab 1/./bg.png'],
        ['Novel A', 'catatan.txt'],
        ['Novel A', 'tidak-ada.png'],
        ['Novel A', 'Bab 1'],
        ['..', 'Novel B/rahasia.png'],
        ['Novel Hilang', 'bg.png'],
        ['Novel A', null],
        [{ toString: () => 'Novel A' }, 'bg.png']
    ];
    for (const [novel, asset] of cases) {
        const result = await ws.scan(novel, asset);
        assert.equal(result.success, false, 'Seharusnya ditolak: ' + JSON.stringify([String(novel), asset]));
        assert.equal(typeof result.message, 'string');
        assert.equal(result.usages, undefined);
    }
    assert.deepEqual(inventory(ws.parent), before);
});

test('pintu IPC hanya menjawab frame utama editor; pemanggil lain ditolak tanpa memanggil pemindai', async (t) => {
    const ws = workspace(t);
    novelA(ws);
    const handlers = {};
    const calls = [];
    const real = assetUsage.createAssetUsageScanner({ visualNovelsRoot: ws.root });
    const editorWindow = { isDestroyed: () => false, webContents: { id: 7 } };
    assetUsage.registerHandlers({
        ipcMain: { handle: (channel, fn) => { handlers[channel] = fn; } },
        isEditorSender: renamePreview.createEditorSenderGuard({ getMainWindow: () => editorWindow }),
        scanner: { scan: (...args) => { calls.push(args); return real.scan(...args); } }
    });
    const handler = handlers[assetUsage.SCAN_CHANNEL];
    assert.equal(assetUsage.SCAN_CHANNEL, 'asset-usage:scan');
    const editorUrl = pathToFileURL(renamePreview.EDITOR_PAGE_PATH).href;
    const event = (id, parent, url) => ({
        sender: { id, isDestroyed: () => false, getURL: () => url || editorUrl },
        senderFrame: { parent: parent || null, routingId: 1 }
    });

    for (const foreign of [event(8), event(7, {}), event(7, null, 'file:///lain/halaman.html'), {}]) {
        const result = await handler(foreign, { novelTitle: 'Novel A', assetPath: 'bg.png' });
        assert.equal(result.code, 'PEMANGGIL_BUKAN_EDITOR');
    }
    assert.equal(calls.length, 0);

    const ok = await handler(event(7), { novelTitle: 'Novel A', assetPath: 'bg.png', extra: '../x' });
    assert.equal(ok.success, true);
    assert.deepEqual(calls, [['Novel A', 'bg.png']], 'Hanya dua field yang diteruskan ke pemindai.');
    const junk = await handler(event(7), 'bukan objek');
    assert.equal(junk.success, false);

    const broken = {};
    const logged = t.mock.method(console, 'error', () => {});
    assetUsage.registerHandlers({
        ipcMain: { handle: (channel, fn) => { broken[channel] = fn; } },
        isEditorSender: () => true,
        scanner: { scan: async () => { throw new Error('disk lepas'); } }
    });
    const failed = await broken[assetUsage.SCAN_CHANNEL](event(7), { novelTitle: 'Novel A', assetPath: 'bg.png' });
    assert.deepEqual([failed.success, failed.code], [false, 'ANALISIS_GAGAL']);
    assert.match(failed.message, /disk lepas/);
    assert.equal(logged.mock.callCount(), 1);
});
