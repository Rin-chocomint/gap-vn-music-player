// VN-07 C2: rencana rename/replace-reference lewat adapter baca-saja
// (vn-engine/asset-reference-snapshot.js) di disk sementara.
//
// Novel fixture dibuat di bawah direktori temp sistem, tidak pernah di folder proyek.
// Yang dijaga: cuma field yang didukung C1 yang berubah dan nilainya relatif dokumen
// masing-masing, aset global dan chapter bernama sama tidak tertukar, yang tidak bisa
// dipastikan menahan rencana atau tampil sebagai pekerjaan manual, alias dan akar
// fisik dihormati, rencana basi sesudah disk berubah (bukan cuma mtime), dan tidak
// ada satu byte pun yang ditulis atau media yang dibaca.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { engineDir } = require('./helpers/paths');

const snapshotModule = require(path.join(engineDir, 'asset-reference-snapshot.js'));
const assetUsage = require(path.join(engineDir, 'asset-usage.js'));
const planModule = require(path.join(engineDir, 'asset-reference-plan.js'));

const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
const MEDIA = /\.(png|jpe?g|webp|gif|mp3|ogg|wav|m4a|mp4|webm|ogv|mov|m4v)$/i;

function workspace(t) {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'vn-uji-rencana-'));
    const root = path.join(parent, 'visual_novels');
    fs.mkdirSync(root);
    t.after(() => {
        const real = fs.realpathSync(parent);
        if (path.dirname(real) !== fs.realpathSync(os.tmpdir()) || !path.basename(real).startsWith('vn-uji-rencana-')) {
            throw new Error('Lokasi workspace berubah; menolak penghapusan: ' + real);
        }
        fs.rmSync(real, { recursive: true, force: true });
    });
    const file = (relative) => path.join(root, ...relative.split('/'));
    function write(relative, content) {
        const target = file(relative);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, Buffer.isBuffer(content) || typeof content === 'string'
            ? content : JSON.stringify(content, null, 2));
        return target;
    }
    const service = snapshotModule.createAssetReferencePlanService({ visualNovelsRoot: root });
    const plan = (novelTitle, operation, source, target) => service.preview({ novelTitle, operation, source, target });
    return { parent, root, file, write, service, plan };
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

function changesOf(plan) {
    return plan.changes.map(c => [c.document, c.fieldPath, c.before, c.after]);
}

function codesOf(plan) {
    return plan.blockers.map(b => b.code);
}

function docOf(plan, document) {
    return plan.documents.find(d => d.document === document);
}

function candidateOf(plan, document) {
    const doc = docOf(plan, document);
    return doc && doc.candidate ? JSON.parse(doc.candidate.text) : null;
}

/** Novel dengan aset global dan aset chapter bernama sama, terjemahan legacy, metadata, manifest, dan hub. */
function novelA(ws) {
    ws.write('Novel A/novel-meta.json', { title: 'Novel A', cover: 'cover.png', promotionalVideo: '' });
    ws.write('Novel A/cover.png', PNG);
    ws.write('Novel A/bg.png', PNG);
    ws.write('Novel A/Bab 1/bg.png', PNG);
    ws.write('Novel A/Bab 2/hutan.png', PNG);
    ws.write('Novel A/chapters.json', [{ folder: 'Bab 1', cover: 'bg.png', title: 'bg.png' }, { folder: 'Bab 2', title: 'Dua' }]);
    ws.write('Novel A/hub-config.json', { menu: { bgm: 'bg.png' } });
    ws.write('Novel A/Bab 1/script.json', [
        { type: 'phase', name: 'Pembuka', background: 'bg.png', entryId: 'e_0000000000000001' },
        { type: 'dialogue', speaker: 'Rin', text: 'bg.png', sprite: ['../bg.png', 'bg.png'], entryId: 'e_0000000000000002',
            x_efek: { gambar: '../bg.png' } },
        { type: 'scene', background: '../bg.png', choices: [{ text: '../bg.png', target: 'akhir' }] }
    ]);
    ws.write('Novel A/Bab 1/script.en.json', [{ type: 'phase', name: 'Opening', background: '../bg.png' }]);
    ws.write('Novel A/Bab 1/locales/en.overlay.json', { overlayFormatVersion: 1, lang: 'en', records: [] });
    ws.write('Novel A/Bab 2/script.json', [
        { type: 'scene', sceneType: 'image', background: '..\\bg.png' },
        { type: 'dialogue', speaker: 'Rin', text: 'Ini bg.png, bukan rujukan.' }
    ]);
    ws.write('Novel A/SideStories/Bonus/script.json', [{ type: 'scene', background: '../../bg.png' }]);
}

test('rename aset global cuma mengubah rujukan aset global di dua chapter, terjemahan legacy, SideStories, dan manifest', async (t) => {
    const ws = workspace(t);
    novelA(ws);
    const before = inventory(ws.parent);

    const plan = await ws.plan('Novel A', 'rename', 'bg.png', 'latar.png');
    assert.equal(plan.success, true, JSON.stringify(plan));
    assert.equal(plan.status, 'reviewable', JSON.stringify(plan.blockers));
    assert.equal(plan.authorizesWrite, false);
    assert.deepEqual(plan.move, { from: 'bg.png', to: 'latar.png', executed: false });
    assert.deepEqual(changesOf(plan), [
        ['chapters.json', '[0].cover', 'bg.png', 'latar.png'],
        ['Bab 1/script.json', 'sprite[0]', '../bg.png', '../latar.png'],
        ['Bab 1/script.json', 'background', '../bg.png', '../latar.png'],
        ['Bab 1/script.en.json', 'background', '../bg.png', '../latar.png'],
        ['Bab 2/script.json', 'background', '..\\bg.png', '../latar.png'],
        ['SideStories/Bonus/script.json', 'background', '../../bg.png', '../../latar.png']
    ]);
    assert.deepEqual(plan.changes[1].pointer, [1, 'sprite', 0]);
    assert.equal(plan.changes[1].entryId, 'e_0000000000000002');
    assert.match(docOf(plan, 'Bab 1/script.en.json').note, /overlay/);

    // Semua dokumen yang dianalisis tampil, termasuk yang tidak berubah.
    assert.deepEqual(plan.documents.map(d => [d.document, d.status]), [
        ['novel-meta.json', 'unchanged'],
        ['chapters.json', 'changed'],
        ['Bab 1/script.json', 'changed'],
        ['Bab 1/script.en.json', 'changed'],
        ['Bab 2/script.json', 'changed'],
        ['SideStories/Bonus/script.json', 'changed']
    ]);

    // Kandidat = dokumen asli dengan tepat field itu yang berganti. Rujukan aset chapter
    // bernama sama, teks dialog, opsi, dan field extension tidak tersentuh.
    const bab1 = JSON.parse(fs.readFileSync(ws.file('Novel A/Bab 1/script.json'), 'utf8'));
    bab1[1].sprite[0] = '../latar.png';
    bab1[2].background = '../latar.png';
    assert.deepEqual(candidateOf(plan, 'Bab 1/script.json'), bab1);
    assert.equal(bab1[0].background, 'bg.png');
    assert.equal(bab1[1].x_efek.gambar, '../bg.png');
    const manifest = candidateOf(plan, 'chapters.json');
    assert.deepEqual(manifest[0], { folder: 'Bab 1', cover: 'latar.png', title: 'bg.png' });
    assert.deepEqual(candidateOf(plan, 'Bab 2/script.json')[1].text, 'Ini bg.png, bukan rujukan.');

    // Hub tidak dianalisis: dicatat sebagai pekerjaan manual, bukan dianggap aman.
    assert.deepEqual(plan.unknowns.map(u => [u.code, u.document]), [['SUMBER_TIDAK_DIANALISIS', 'hub-config.json']]);
    assert.ok(plan.notices.some(n => /tidak menjamin semua rujukan/.test(n)));

    const local = await ws.plan('Novel A', 'rename', 'Bab 1/bg.png', 'Bab 1/latar.png');
    assert.equal(local.status, 'reviewable');
    assert.deepEqual(changesOf(local), [
        ['Bab 1/script.json', 'background', 'bg.png', 'latar.png'],
        ['Bab 1/script.json', 'sprite[1]', 'bg.png', 'latar.png']
    ]);
    assert.deepEqual(local.target, { path: 'Bab 1/latar.png', kind: 'image', exists: false, scope: 'chapter', folder: 'Bab 1' });

    // Pindah lintas folder: nilai baru relatif folder tiap dokumen.
    const moved = await ws.plan('Novel A', 'rename', 'bg.png', 'Bab 2/bg.png');
    assert.deepEqual(changesOf(moved).map(c => c[3]), ['Bab 2/bg.png', '../Bab 2/bg.png', '../Bab 2/bg.png',
        '../Bab 2/bg.png', 'bg.png', '../../Bab 2/bg.png']);

    assert.deepEqual(inventory(ws.parent), before, 'Rencana tidak menulis, memindah, atau menyentuh mtime apa pun.');
    assert.ok(fs.existsSync(ws.file('Novel A/bg.png')) && !fs.existsSync(ws.file('Novel A/latar.png')));
});

test('replace-reference mengalihkan rujukan ke aset lain yang sudah ada; jenis berbeda, aset sama, dan tanpa rujukan ditolak', async (t) => {
    const ws = workspace(t);
    novelA(ws);
    ws.write('Novel A/tema.ogg', 'x');
    const before = inventory(ws.parent);

    const plan = await ws.plan('Novel A', 'replace-reference', 'Bab 1/bg.png', 'Bab 2/hutan.png');
    assert.equal(plan.status, 'reviewable', JSON.stringify(plan.blockers));
    assert.equal(plan.move, null);
    assert.equal(plan.target.exists, true);
    assert.deepEqual(changesOf(plan), [
        ['Bab 1/script.json', 'background', 'bg.png', '../Bab 2/hutan.png'],
        ['Bab 1/script.json', 'sprite[1]', 'bg.png', '../Bab 2/hutan.png']
    ]);
    assert.ok(plan.notices.some(n => /Kedua berkas tidak berubah/.test(n)));

    assert.deepEqual(codesOf(await ws.plan('Novel A', 'replace-reference', 'bg.png', 'tema.ogg')), ['JENIS_ASET_BERBEDA']);
    const same = await ws.plan('Novel A', 'replace-reference', 'bg.png', 'BG.png');
    assert.equal(same.status, 'blocked');
    assert.ok(codesOf(same).includes(process.platform === 'win32' ? 'TIDAK_ADA_PERUBAHAN' : 'TARGET_TIDAK_ADA'));
    const unused = await ws.plan('Novel A', 'replace-reference', 'Bab 2/hutan.png', 'bg.png');
    assert.deepEqual(codesOf(unused), ['TIDAK_ADA_PERUBAHAN']);
    assert.deepEqual(codesOf(await ws.plan('Novel A', 'replace-reference', 'bg.png', 'tidak-ada.png')), ['TARGET_TIDAK_ADA']);
    assert.deepEqual(inventory(ws.parent), before);
});

test('layer sprite, charSprites, antrean audioChannels, dan specialEvent ikut; nilai berhenti "none" dan layer lain tetap', async (t) => {
    const ws = workspace(t);
    ws.write('Novel M/Bab 1/tema.ogg', 'x');
    ws.write('Novel M/Bab 1/rin.png', PNG);
    ws.write('Novel M/Bab 1/script.json', [
        { type: 'scene', bgm: 'tema.ogg', ambient: 'none', sfx: 'tema.ogg', sfxIn: 'lain.ogg',
            audioChannels: [{ id: 'a', src: 'none', queue: ['lain.ogg', 'tema.ogg', 'tema.ogg'] }, { id: 'b', src: 'tema.ogg' }],
            specialEvent: { sfx: 'tema.ogg', label: 'tema.ogg' } },
        { type: 'dialogue', text: 'Halo', sprite2: ['rin.png', 'senyum.png'], spriteCenter: 'rin.png',
            charSprites: [{ src: 'rin.png', id: 'rin' }, { src: 'mei.png' }] }
    ]);

    const audio = await ws.plan('Novel M', 'rename', 'Bab 1/tema.ogg', 'Bab 1/tema baru.ogg');
    assert.equal(audio.status, 'reviewable', JSON.stringify(audio.blockers));
    assert.deepEqual(changesOf(audio).map(c => c[1]), ['bgm', 'sfx', 'audioChannels[0].queue[1]', 'audioChannels[0].queue[2]',
        'audioChannels[1].src', 'specialEvent.sfx']);
    assert.ok(audio.changes.every(c => c.after === 'tema baru.ogg'));
    const script = candidateOf(audio, 'Bab 1/script.json');
    assert.equal(script[0].ambient, 'none');
    assert.equal(script[0].audioChannels[0].src, 'none');
    assert.deepEqual(script[0].audioChannels[0].queue, ['lain.ogg', 'tema baru.ogg', 'tema baru.ogg']);
    assert.equal(script[0].specialEvent.label, 'tema.ogg', 'Field di luar tabel tidak berubah walau nilainya sama.');

    const sprite = await ws.plan('Novel M', 'rename', 'Bab 1/rin.png', 'Bab 1/rin-2.png');
    assert.deepEqual(changesOf(sprite).map(c => c[1]), ['sprite2[0]', 'spriteCenter', 'charSprites[0].src']);
    const after = candidateOf(sprite, 'Bab 1/script.json')[1];
    assert.deepEqual(after.sprite2, ['rin-2.png', 'senyum.png']);
    assert.deepEqual(after.charSprites, [{ src: 'rin-2.png', id: 'rin' }, { src: 'mei.png' }]);
});

test('metadata dan manifest ikut; cover bawaan menurut nama berkas, nama cover./video. di akar, dan theme.css menahan rencana', async (t) => {
    const ws = workspace(t);
    novelA(ws);
    const meta = await ws.plan('Novel A', 'rename', 'cover.png', 'sampul.png');
    assert.equal(meta.status, 'reviewable', JSON.stringify(meta.blockers));
    assert.deepEqual(changesOf(meta), [['novel-meta.json', 'cover', 'cover.png', 'sampul.png']]);
    assert.deepEqual(candidateOf(meta, 'novel-meta.json'), { title: 'Novel A', cover: 'sampul.png', promotionalVideo: '' });

    assert.ok(codesOf(await ws.plan('Novel A', 'rename', 'bg.png', 'cover.png')).includes('TUJUAN_NAMA_CADANGAN'));
    assert.ok(codesOf(await ws.plan('Novel A', 'rename', 'Bab 1/bg.png', 'Bab 1/cover.png')).every(c => c !== 'TUJUAN_NAMA_CADANGAN'));

    ws.write('Novel B/novel-meta.json', { title: 'Novel B', cover: 'hilang.png' });
    ws.write('Novel B/cover.jpg', PNG);
    ws.write('Novel B/video.webm', 'x');
    ws.write('Novel B/Bab 1/script.json', []);
    const fallback = await ws.plan('Novel B', 'rename', 'cover.jpg', 'sampul.jpg');
    assert.equal(fallback.status, 'blocked');
    assert.deepEqual(fallback.blockers.map(b => [b.code, b.document, b.fieldPath]), [['COVER_FALLBACK', 'novel-meta.json', 'cover']]);
    assert.deepEqual(codesOf(await ws.plan('Novel B', 'rename', 'video.webm', 'promo.webm')), ['COVER_FALLBACK']);

    ws.write('Novel A/theme.css', '.vn-dialogue {\n  background: url("bg.png");\n}\n');
    const css = await ws.plan('Novel A', 'rename', 'bg.png', 'latar.png');
    assert.equal(css.status, 'blocked');
    assert.deepEqual(css.blockers.map(b => [b.code, b.document, b.line]), [['REFERENSI_CSS', 'theme.css', 2]]);
    assert.equal(docOf(css, 'theme.css').candidate, null, 'CSS tidak pernah punya kandidat.');
    assert.equal(docOf(css, 'Bab 1/script.json').status, 'changed', 'Field lain tetap direncanakan dan tampil.');
});

test('Unicode, spasi, dan escape persen: nilai baru dibaca balik resolver ke path yang sama; bentuk tidak pasti menahan', async (t) => {
    const ws = workspace(t);
    const nfc = 'café.png';
    const nfd = 'café.png';
    ws.write('Novel U/Bab Ünïcode/latar senja.png', PNG);
    ws.write('Novel U/Bab Ünïcode/' + nfc, PNG);
    ws.write('Novel U/Bab Ünïcode/script.json', [
        { type: 'scene', background: 'latar%20senja.png' },
        { type: 'scene', background: 'LATAR SENJA.PNG' },
        { type: 'scene', background: '.\\latar senja.png' },
        { type: 'scene', background: nfd },
        { type: 'scene', background: nfc }
    ]);

    const plan = await ws.plan('Novel U', 'rename', 'Bab Ünïcode/latar senja.png', 'Bab Ünïcode/latar 100%.png');
    assert.equal(plan.status, 'reviewable', JSON.stringify(plan.blockers));
    const expected = process.platform === 'win32' ? [0, 1, 2] : [0, 2];
    assert.deepEqual(plan.changes.map(c => c.entryIndex), expected);
    assert.ok(plan.changes.every(c => c.after === 'latar 100%25.png'), JSON.stringify(plan.changes));

    const hash = await ws.plan('Novel U', 'rename', 'Bab Ünïcode/latar senja.png', 'Bab Ünïcode/#1 senja.png');
    assert.ok(hash.changes.every(c => c.after === '%231 senja.png'), JSON.stringify(hash.changes));
    const edge = await ws.plan('Novel U', 'rename', 'Bab Ünïcode/latar senja.png', 'Bab Ünïcode/ awal.png');
    assert.ok(edge.changes.every(c => c.after === '%20awal.png'), 'Spasi di tepi di-escape supaya tidak terbuang trim.');

    // NFC dan NFD dua berkas berbeda di NTFS: rujukan NFD tidak ikut.
    const accent = await ws.plan('Novel U', 'rename', 'Bab Ünïcode/' + nfc, 'Bab Ünïcode/kafe.png');
    assert.deepEqual(accent.changes.map(c => [c.entryIndex, c.before]), [[4, nfc]]);

    ws.write('Novel U/Bab Ünïcode/script.json', [
        { type: 'scene', background: 'latar senja.png ' },
        { type: 'scene', background: 'latar senja.png?v=2' },
        { type: 'scene', background: 'senja lain.png?v=2' }
    ]);
    const uncertain = await ws.plan('Novel U', 'rename', 'Bab Ünïcode/latar senja.png', 'Bab Ünïcode/latar pagi.png');
    assert.equal(uncertain.status, 'blocked');
    assert.deepEqual(uncertain.blockers.map(b => [b.code, b.entryIndex]), [['REFERENSI_TIDAK_PASTI', 0], ['REFERENSI_TIDAK_PASTI', 1]]);
    assert.deepEqual(uncertain.unknowns.map(u => [u.code, u.entryIndex]), [['URL_TIDAK_PASTI', 2]]);
});

test('konflik dan no-op ditolak; dokumen yang formatnya tidak dapat dipertahankan, rusak, atau custom tampil apa adanya', async (t) => {
    const ws = workspace(t);
    novelA(ws);
    const block = async (source, target) => codesOf(await ws.plan('Novel A', 'rename', source, target));

    assert.deepEqual(await block('bg.png', 'Bab 2/hutan.png'), ['TUJUAN_SUDAH_ADA']);
    assert.deepEqual(await block('bg.png', 'bg.png'), ['TIDAK_ADA_PERUBAHAN']);
    if (process.platform === 'win32') assert.deepEqual(await block('bg.png', 'BG.png'), ['TIDAK_ADA_PERUBAHAN']);
    assert.deepEqual(await block('bg.png', 'Folder Baru/bg.png'), ['FOLDER_TUJUAN_TIDAK_ADA']);
    assert.deepEqual(await block('bg.png', 'latar.jpg'), ['EKSTENSI_BERUBAH']);
    assert.deepEqual(await block('tidak-ada.png', 'latar.png'), ['SUMBER_TIDAK_ADA']);

    ws.write('Novel A/Bab 2/script.json', [{ type: 'scene', background: '../latar.png' }, { type: 'scene', background: '../bg.png' }]);
    const dangling = await ws.plan('Novel A', 'rename', 'bg.png', 'latar.png');
    assert.deepEqual(dangling.blockers.map(b => [b.code, b.document, b.entryIndex]), [['TUJUAN_SUDAH_DIRUJUK', 'Bab 2/script.json', 0]]);
    assert.equal(dangling.status, 'blocked', 'Rencana sebagian tidak boleh berstatus dapat ditinjau.');
    assert.equal(dangling.changes.length, 6, 'Perubahan lain tetap tampil di preview walau rencana tertahan.');

    // CRLF dan baris baru di akhir bukan keluaran serializer produk: ditahan, tidak dinormalkan.
    ws.write('Novel A/Bab 2/script.json', JSON.stringify([{ type: 'scene', background: '../bg.png' }], null, 2).replace(/\n/g, '\r\n'));
    ws.write('Novel A/SideStories/Bonus/script.json', JSON.stringify([{ type: 'scene', background: '../../bg.png' }], null, 2) + '\n');
    // chapters.json yang ditulis produk dengan indentasi 4 tetap bisa dipertahankan utuh.
    const manifest4 = JSON.stringify([{ folder: 'Bab 1', cover: 'bg.png' }], null, 4);
    ws.write('Novel A/chapters.json', manifest4);
    const format = await ws.plan('Novel A', 'rename', 'bg.png', 'latar.png');
    assert.deepEqual(format.blockers.map(b => [b.code, b.document]), [
        ['FORMAT_TIDAK_DIPERTAHANKAN', 'Bab 2/script.json'],
        ['FORMAT_TIDAK_DIPERTAHANKAN', 'SideStories/Bonus/script.json']
    ]);
    assert.match(format.blockers[0].message, /CRLF/);
    assert.equal(docOf(format, 'Bab 2/script.json').candidate, null);
    assert.equal(docOf(format, 'chapters.json').candidate.indent, 4);
    assert.equal(docOf(format, 'chapters.json').candidate.text, manifest4.replace('"cover": "bg.png"', '"cover": "latar.png"'));

    ws.write('Novel A/Bab 2/script.json', '[{"type":"scene","background":"../bg.png"');
    ws.write('Novel A/SideStories/Bonus/script.json', [{ type: 'custom', command: 'efek', params: { gambar: '../../bg.png' } }]);
    fs.mkdirSync(ws.file('Novel A/Bab 1/extensions'));
    const partial = await ws.plan('Novel A', 'rename', 'bg.png', 'latar.png');
    assert.deepEqual(partial.blockers.map(b => [b.code, b.document]), [['JSON_RUSAK', 'Bab 2/script.json']]);
    assert.equal(docOf(partial, 'Bab 2/script.json').status, 'blocked');
    assert.deepEqual(partial.unknowns.map(u => [u.code, u.document]), [
        ['ENTRI_CUSTOM', 'SideStories/Bonus/script.json'],
        ['SUMBER_TIDAK_DIANALISIS', 'hub-config.json'],
        ['SUMBER_TIDAK_DIANALISIS', 'Bab 1/extensions']
    ]);
});

test('alias: rujukan lewat junction internal dan dokumen di chapter junction menahan; aset atau tujuan lewat alias dan aset di luar novel ditolak', async (t) => {
    const ws = workspace(t);
    ws.write('Novel D/Bab 1/bg.png', PNG);
    ws.write('Novel D/Bab 1/script.json', [{ type: 'scene', background: 'bg.png' }]);
    ws.write('Novel D/Bab 2/script.json', [{ type: 'scene', background: '../Bab Cermin/bg.png' }]);
    fs.symlinkSync(ws.file('Novel D/Bab 1'), ws.file('Novel D/Bab Cermin'), 'junction');
    const outside = path.join(ws.parent, 'luar');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'luar.png'), PNG);
    fs.symlinkSync(outside, ws.file('Novel D/Folder Luar'), 'junction');
    const before = inventory(ws.parent);

    const plan = await ws.plan('Novel D', 'rename', 'Bab 1/bg.png', 'Bab 1/latar.png');
    assert.equal(plan.status, 'blocked');
    assert.deepEqual(plan.blockers.map(b => [b.code, b.document]), [
        ['REFERENSI_ALIAS', 'Bab 2/script.json'],
        ['REFERENSI_ALIAS', 'Bab Cermin/script.json']
    ]);
    assert.deepEqual(changesOf(plan), [['Bab 1/script.json', 'background', 'bg.png', 'latar.png']]);

    assert.deepEqual(codesOf(await ws.plan('Novel D', 'rename', 'Bab Cermin/bg.png', 'Bab Cermin/x.png')).slice(0, 1), ['SUMBER_LEWAT_ALIAS']);
    assert.ok(codesOf(await ws.plan('Novel D', 'rename', 'Bab 1/bg.png', 'Bab Cermin/x.png')).includes('TUJUAN_LEWAT_ALIAS'));
    assert.ok(codesOf(await ws.plan('Novel D', 'replace-reference', 'Bab 1/bg.png', 'Bab Cermin/bg.png')).includes('TARGET_LEWAT_ALIAS'));
    assert.ok(codesOf(await ws.plan('Novel D', 'replace-reference', 'Bab 1/bg.png', 'Folder Luar/luar.png')).includes('ASET_DI_LUAR_NOVEL'));
    assert.ok(codesOf(await ws.plan('Novel D', 'rename', 'Bab 1/bg.png', 'Folder Luar/x.png')).includes('ASET_DI_LUAR_NOVEL'));
    assert.deepEqual(inventory(ws.parent), before);

    // Naskah di chapter junction adalah berkas fisik yang sama dengan naskah aslinya:
    // dua kandidat untuk satu berkas tidak boleh lahir.
    ws.write('Novel D/Bab 2/script.json', [{ type: 'scene', background: '../Bab 1/bg.png' }]);
    fs.unlinkSync(ws.file('Novel D/Bab Cermin'));
    fs.symlinkSync(ws.file('Novel D/Bab 2'), ws.file('Novel D/Bab Kembar'), 'junction');
    const twin = await ws.plan('Novel D', 'rename', 'Bab 1/bg.png', 'Bab 1/latar.png');
    assert.deepEqual(twin.blockers.map(b => [b.code, b.document]), [['DOKUMEN_LEWAT_ALIAS', 'Bab Kembar/script.json']]);
    assert.equal(docOf(twin, 'Bab 2/script.json').status, 'changed');
    assert.equal(docOf(twin, 'Bab Kembar/script.json').candidate, null);
});

/** Catat path yang disentuh fs.promises (readFile/readdir/stat/lstat/access/opendir/open). */
function watchFsAccess(t) {
    const touched = [];
    for (const name of ['readFile', 'readdir', 'stat', 'lstat', 'access', 'opendir', 'open']) {
        const original = fs.promises[name];
        if (typeof original !== 'function') continue;
        t.mock.method(fs.promises, name, function (target, ...rest) {
            touched.push({ op: name, target: String(target) });
            return original.call(this, target, ...rest);
        });
    }
    return touched;
}

function within(dir) {
    const forms = [dir, fs.realpathSync.native(dir)];
    return (file) => forms.some(base => {
        const relative = path.relative(base, file);
        return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
    });
}

test('akar fisik: novel alias ke luar visual_novels ditolak sebelum isinya disentuh; alias internal dan akar alias sah; media tidak pernah dibaca', async (t) => {
    const ws = workspace(t);
    ws.write('Novel/bg.png', PNG);
    ws.write('Novel/Bab/script.json', [{ type: 'scene', background: '../bg.png' }]);
    const outside = path.join(ws.parent, 'outside');
    fs.mkdirSync(path.join(outside, 'Bab'), { recursive: true });
    fs.writeFileSync(path.join(outside, 'bg.png'), PNG);
    fs.writeFileSync(path.join(outside, 'Bab', 'script.json'), JSON.stringify([{ type: 'scene', background: '../bg.png' }]));
    fs.symlinkSync(outside, ws.file('Alias Luar'), 'junction');
    fs.symlinkSync(ws.root, ws.file('Alias Akar'), 'junction');
    fs.symlinkSync(ws.file('Novel'), ws.file('Alias Dalam'), 'junction');
    const before = inventory(ws.parent);

    const touched = watchFsAccess(t);
    for (const novel of ['Alias Luar', 'Alias Akar']) {
        const result = await ws.plan(novel, 'rename', 'bg.png', 'latar.png');
        assert.deepEqual([result.success, result.code], [false, 'NOVEL_DI_LUAR_AKAR'], novel + ': ' + JSON.stringify(result));
    }
    assert.deepEqual(touched.map(x => x.target).filter(within(outside)), [], 'Folder luar tidak di-stat, didaftar, atau dibaca.');

    const internal = await ws.plan('Alias Dalam', 'rename', 'bg.png', 'latar.png');
    assert.equal(internal.status, 'reviewable', JSON.stringify(internal));
    assert.deepEqual(changesOf(internal), [['Bab/script.json', 'background', '../bg.png', '../latar.png']]);
    assert.ok(touched.some(x => within(ws.file('Novel'))(x.target)), 'Kontrol: pengawas memang mencatat pembacaan novel sah.');
    assert.deepEqual(touched.filter(x => x.op === 'readFile' || x.op === 'open').map(x => x.target).filter(f => MEDIA.test(f)), [],
        'Berkas media tidak dibaca.');

    const rootAlias = path.join(ws.parent, 'akar-alias');
    fs.symlinkSync(ws.root, rootAlias, 'junction');
    const aliased = snapshotModule.createAssetReferencePlanService({ visualNovelsRoot: rootAlias });
    const viaRoot = await aliased.preview({ novelTitle: 'Novel', operation: 'rename', source: 'bg.png', target: 'latar.png' });
    const direct = await ws.plan('Novel', 'rename', 'bg.png', 'latar.png');
    assert.equal(viaRoot.planId, direct.planId, 'Akar perakitan lewat alias = novel fisik dan rencana yang sama.');
    assert.equal(internal.basis.novel.identity.realPath, direct.basis.novel.identity.realPath);
    fs.unlinkSync(rootAlias);
    assert.deepEqual(inventory(ws.parent), before);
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

test('izin/I/O yang gagal saat inventaris menahan rencana dengan lokasinya; yang memang tidak ada tetap opsional', async (t) => {
    const ws = workspace(t);
    ws.write('Novel I/novel-meta.json', { title: 'Novel I', cover: 'cover.png' });
    ws.write('Novel I/cover.png', PNG);
    ws.write('Novel I/bg.png', PNG);
    ws.write('Novel I/hub.html', '<html></html>');
    ws.write('Novel I/Bab 1/script.json', [{ type: 'scene', background: '../bg.png' }]);
    ws.write('Novel I/Bab 1/script.en.json', [{ type: 'scene', background: '../bg.png' }]);
    ws.write('Novel I/Bab 1/locales/en.overlay.json', { overlayFormatVersion: 1, lang: 'en', records: [] });
    ws.write('Novel I/Bab 2/script.json', [{ type: 'scene', background: '../bg.png' }, { type: 'scene', background: 'bg.png' }]);
    const before = inventory(ws.parent);
    const preview = () => ws.plan('Novel I', 'rename', 'bg.png', 'latar.png');
    const at = (relative) => ws.file('Novel I/' + relative);

    await t.test('kontrol: semua dokumen tercakup', async () => {
        const plan = await preview();
        assert.equal(plan.status, 'reviewable', JSON.stringify(plan.blockers));
        assert.deepEqual(changesOf(plan).map(c => c[0]), ['Bab 1/script.json', 'Bab 1/script.en.json', 'Bab 2/script.json']);
        assert.match(docOf(plan, 'Bab 1/script.en.json').note, /overlay/);
        assert.deepEqual(plan.unknowns.map(u => u.document), ['hub.html']);
    });

    const cases = [
        ['readdir', 'Bab 1', 'FOLDER_TIDAK_TERBACA', { document: 'Bab 1' }],
        ['access', 'Bab 1/locales/en.overlay.json', 'DOKUMEN_TIDAK_TERBACA', { document: 'Bab 1/locales/en.overlay.json' }],
        ['stat', 'hub.html', 'DOKUMEN_TIDAK_TERBACA', { document: 'hub.html' }],
        ['stat', 'Bab 2', 'FOLDER_TIDAK_TERBACA', { document: 'Bab 2' }],
        ['access', 'Bab 2/script.json', 'DOKUMEN_TIDAK_TERBACA', { document: 'Bab 2/script.json' }],
        ['realpath', 'Bab 2/bg.png', 'ASET_TIDAK_TERPERIKSA', { path: 'Bab 2/bg.png' }],
        ['access', 'cover.png', 'ASET_TIDAK_TERPERIKSA', { path: 'cover.png' }]
    ];
    for (const [method, relative, code, where] of cases) {
        await t.test('EACCES ' + method + ' ' + relative, async (st) => {
            const hits = failOn(st, method, at(relative), 'EACCES');
            const plan = await preview();
            assert.ok(hits.length > 0, 'Injeksi harus benar-benar mengenai ' + relative);
            assert.equal(plan.success, true);
            assert.equal(plan.status, 'blocked', JSON.stringify(plan.blockers));
            const found = plan.blockers.filter(b => b.code === code);
            assert.equal(found.length, 1, JSON.stringify(plan.blockers));
            for (const [key, value] of Object.entries(where)) assert.equal(found[0][key], value);
            assert.match(found[0].message, /EACCES|tidak dapat diperiksa/);
        });
    }

    await t.test('EACCES readdir chapter: terjemahan yang belum diperiksa tidak hilang diam-diam', async (st) => {
        failOn(st, 'readdir', at('Bab 1'), 'EACCES');
        const plan = await preview();
        assert.equal(docOf(plan, 'Bab 1/script.en.json'), undefined);
        assert.ok(plan.documents.some(d => d.document === 'Bab 1' && d.status === 'unreadable'));
        assert.equal(planModule.previewPlan(plan).blockers.find(b => b.code === 'FOLDER_TIDAK_TERBACA').document, 'Bab 1',
            'Preview menyebut chapter yang tidak tercakup.');
    });

    await t.test('ENOENT tetap berarti tidak ada: overlay opsional tanpa blocker', async (st) => {
        const hits = failOn(st, 'access', at('Bab 1/locales/en.overlay.json'), 'ENOENT');
        const plan = await preview();
        assert.ok(hits.length > 0);
        assert.equal(plan.status, 'reviewable', JSON.stringify(plan.blockers));
        assert.equal(docOf(plan, 'Bab 1/script.en.json').note, undefined);
    });

    assert.deepEqual(inventory(ws.parent), before, 'Tidak ada yang ditulis, termasuk saat pemeriksaan gagal.');
});

test('masukan yang tidak sah ditolak sebelum disk dibaca, dan hasil C2 selaras dengan pemakaian C1', async (t) => {
    const ws = workspace(t);
    novelA(ws);
    ws.write('Novel B/rahasia.png', PNG);
    const before = inventory(ws.parent);
    const cases = [
        null, 'bukan objek',
        { novelTitle: 'Novel A', operation: 'hapus', source: 'bg.png', target: 'x.png' },
        { novelTitle: 'Novel A', operation: 'rename', source: '../Novel B/rahasia.png', target: 'x.png' },
        { novelTitle: 'Novel A', operation: 'replace-reference', source: 'bg.png', target: '..\\Novel B\\rahasia.png' },
        { novelTitle: 'Novel A', operation: 'rename', source: 'bg.png', target: path.join(ws.root, 'x.png') },
        { novelTitle: 'Novel A', operation: 'rename', source: 'bg.png', target: 'catatan.txt' },
        { novelTitle: 'Novel A', operation: 'rename', source: 'bg.png', target: 'Bab 1/./x.png' },
        { novelTitle: '..', operation: 'rename', source: 'bg.png', target: 'x.png' },
        { novelTitle: 'Novel Hilang', operation: 'rename', source: 'bg.png', target: 'x.png' }
    ];
    for (const request of cases) {
        const result = await ws.service.preview(request);
        assert.equal(result.success, false, 'Seharusnya ditolak: ' + JSON.stringify(request));
        assert.equal(typeof result.message, 'string');
    }
    assert.equal((await ws.service.recheck({ success: true })).code, 'RENCANA_TIDAK_SAH');

    // Setiap pemakaian berbasis path yang ditemukan C1 punya baris di rencana C2.
    const scanner = assetUsage.createAssetUsageScanner({ visualNovelsRoot: ws.root });
    for (const asset of ['bg.png', 'Bab 1/bg.png', 'cover.png']) {
        const usage = await scanner.scan('Novel A', asset);
        const plan = await ws.plan('Novel A', 'rename', asset, asset.replace(/\.png$/, '-baru.png'));
        assert.deepEqual(plan.changes.map(c => [c.document, c.fieldPath, c.entryIndex]),
            usage.usages.filter(u => u.match === 'path').map(u => [u.document, u.fieldPath, u.entryIndex]), asset);
    }
    assert.deepEqual(inventory(ws.parent), before);
});

test('rencana deterministik dan basi sesudah dokumen diedit (walau mtime dikembalikan), dokumen atau terjemahan baru, dan perubahan aset', async (t) => {
    const ws = workspace(t);
    novelA(ws);
    const request = { novelTitle: 'Novel A', operation: 'rename', source: 'bg.png', target: 'latar.png' };
    const plan = await ws.service.preview(request);
    const again = await ws.service.preview(request);
    assert.equal(again.planId, plan.planId);
    assert.deepEqual(again, plan);
    assert.match(plan.planId, /^[0-9a-f]{64}$/);
    assert.notEqual(plan.planId, plan.basis.fingerprint, 'planId bukan sidik jari basis dan bukan revisi dokumen.');
    assert.ok(plan.documents.every(d => d.revision !== plan.planId));

    const fresh = await ws.service.recheck(plan);
    assert.deepEqual([fresh.stale, fresh.reasons], [false, []]);

    // mtime saja bukan perubahan; isi yang berubah dengan mtime dikembalikan tetap basi.
    const script = ws.file('Novel A/Bab 2/script.json');
    const stat = fs.statSync(script);
    fs.utimesSync(script, new Date(), new Date(Date.now() + 5000));
    assert.equal((await ws.service.recheck(plan)).stale, false, 'Revisi dokumen dari isi, bukan mtime.');
    const original = fs.readFileSync(script, 'utf8');
    fs.writeFileSync(script, original.replace('bukan rujukan', 'bukan rujukanX'));
    fs.utimesSync(script, stat.atime, stat.mtime);
    const edited = await ws.service.recheck(plan);
    assert.equal(edited.stale, true);
    assert.deepEqual(edited.reasons.map(r => [r.code, r.document]), [['DOKUMEN_BERUBAH', 'Bab 2/script.json']]);
    fs.writeFileSync(script, original);
    assert.equal((await ws.service.recheck(plan)).stale, false);

    // Terjemahan dan chapter yang baru muncul tidak luput walau tidak ada di daftar awal.
    ws.write('Novel A/Bab 2/script.fr.json', [{ type: 'scene', background: '../bg.png' }]);
    ws.write('Novel A/Bab 3/script.json', [{ type: 'scene', background: '../bg.png' }]);
    const added = await ws.service.recheck(plan);
    assert.equal(added.stale, true);
    assert.deepEqual(added.reasons.map(r => [r.code, r.document]), [
        ['DOKUMEN_BARU', 'Bab 2/script.fr.json'], ['DOKUMEN_BARU', 'Bab 3/script.json']]);
    assert.deepEqual(changesOf(added.plan).filter(c => /fr|Bab 3/.test(c[0])), [
        ['Bab 2/script.fr.json', 'background', '../bg.png', '../latar.png'],
        ['Bab 3/script.json', 'background', '../bg.png', '../latar.png']
    ]);
    fs.rmSync(ws.file('Novel A/Bab 3'), { recursive: true });
    fs.unlinkSync(ws.file('Novel A/Bab 2/script.fr.json'));

    // Tujuan muncul sesudah preview: basi, dan rencana segarnya tertahan.
    ws.write('Novel A/latar.png', PNG);
    const conflict = await ws.service.recheck(plan);
    assert.equal(conflict.stale, true);
    assert.ok(conflict.reasons.some(r => r.code === 'ASET_BERUBAH' && r.path === 'latar.png'));
    assert.ok(codesOf(conflict.plan).includes('TUJUAN_SUDAH_ADA'));
    fs.unlinkSync(ws.file('Novel A/latar.png'));

    // Aset pengganti dihapus sesudah preview replace-reference.
    const replace = await ws.plan('Novel A', 'replace-reference', 'Bab 1/bg.png', 'Bab 2/hutan.png');
    fs.unlinkSync(ws.file('Novel A/Bab 2/hutan.png'));
    const gone = await ws.service.recheck(replace);
    assert.equal(gone.stale, true);
    assert.ok(codesOf(gone.plan).includes('TARGET_TIDAK_ADA'));

    // Rencana yang isinya diubah tanpa planId baru dinilai tidak utuh.
    const forged = JSON.parse(JSON.stringify(plan));
    forged.changes[0].after = '../lain.png';
    const tampered = await ws.service.recheck(forged);
    assert.equal(tampered.stale, true);
    assert.equal(tampered.reasons[0].code, 'RENCANA_TIDAK_UTUH');
    assert.equal(tampered.plan.changes[0].after, 'latar.png', 'Yang dikembalikan rencana segar, bukan salinan pemanggil.');

    // Salinan novel di folder lain: perubahan sama, identitas fisik dan planId berbeda.
    fs.cpSync(ws.file('Novel A'), ws.file('Novel A Salinan'), { recursive: true });
    const copy = await ws.plan('Novel A Salinan', 'rename', 'bg.png', 'latar.png');
    assert.deepEqual(changesOf(copy), changesOf(plan));
    assert.notEqual(copy.planId, plan.planId);
});
