// VN-07 C1: analisis referensi aset (vn-engine/asset-references.js), tanpa disk.
//
// Yang dijaga: hanya field aset produk yang dihitung rujukan, path diselesaikan
// relatif dokumennya seperti player, aset global dan aset chapter bernama sama tidak
// pernah digabung, yang tidak bisa dipastikan muncul sebagai keterbatasan, dan
// masukan tidak diubah.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { engineDir } = require('./helpers/paths');

const refs = require(path.join(engineDir, 'asset-references.js'));

function doc(chapter, extra) {
    return Object.assign({ source: 'script', document: chapter + '/script.json', chapter, baseDir: chapter }, extra || {});
}

function deepFreeze(value) {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
        Object.freeze(value);
        Object.values(value).forEach(deepFreeze);
    }
    return value;
}

function where(items) {
    return items.map(item => [item.document, item.entryIndex === undefined ? null : item.entryIndex, item.fieldPath, item.path]);
}

test('aset global dan aset chapter bernama sama tidak digabung, lintas chapter dan bahasa', () => {
    const bab1 = refs.collectScriptReferences([
        { type: 'phase', name: 'Pembuka', background: 'bg.png' },
        { type: 'dialogue', speaker: 'Rin', text: 'Halo', sprite: '../bg.png' }
    ], doc('Bab 1'));
    const bab2 = refs.collectScriptReferences([
        { type: 'scene', sceneType: 'image', background: 'bg.png' }
    ], doc('Bab 2'));
    const en = refs.collectScriptReferences([
        { type: 'phase', name: 'Opening', background: 'bg.png' }
    ], doc('Bab 1', { source: 'translation', document: 'Bab 1/script.en.json', language: 'en' }));
    const all = [...bab1.references, ...bab2.references, ...en.references];

    assert.deepEqual(where(refs.findUsages(all, 'Bab 1/bg.png', { platform: 'linux' })), [
        ['Bab 1/script.json', 0, 'background', 'Bab 1/bg.png'],
        ['Bab 1/script.en.json', 0, 'background', 'Bab 1/bg.png']
    ]);
    assert.deepEqual(where(refs.findUsages(all, 'bg.png', { platform: 'linux' })), [
        ['Bab 1/script.json', 1, 'sprite', 'bg.png']
    ]);
    assert.deepEqual(where(refs.findUsages(all, 'Bab 2/bg.png', { platform: 'linux' })), [
        ['Bab 2/script.json', 0, 'background', 'Bab 2/bg.png']
    ]);
    const translated = refs.findUsages(all, 'Bab 1/bg.png', { platform: 'linux' })[1];
    assert.equal(translated.language, 'en');
    assert.equal(translated.source, 'translation');
});

test('subfolder, spasi, Unicode, separator Windows, dan escape persen diselesaikan seperti player; NFC dan NFD tetap dua berkas', () => {
    const nfc = 'Caf\u00e9.ogg';
    const nfd = 'Cafe\u0301.ogg';
    const { references } = refs.collectScriptReferences([
        { type: 'dialogue', text: 'a', voice: 'Suara Rin\\\u30d1\u30f3 1.ogg' },
        { type: 'dialogue', text: 'b', voice: 'Suara%20Rin/%E3%83%91%E3%83%B3%201.ogg' },
        { type: 'dialogue', text: 'c', voice: 'suara rin/\u30d1\u30f3 1.OGG' },
        { type: 'dialogue', text: 'd', voice: nfc },
        { type: 'dialogue', text: 'e', voice: nfd }
    ], doc('SideStories/Bonus'));

    assert.deepEqual(references.map(r => r.path), [
        'SideStories/Bonus/Suara Rin/\u30d1\u30f3 1.ogg',
        'SideStories/Bonus/Suara Rin/\u30d1\u30f3 1.ogg',
        'SideStories/Bonus/suara rin/\u30d1\u30f3 1.OGG',
        'SideStories/Bonus/' + nfc,
        'SideStories/Bonus/' + nfd
    ]);
    const target = 'SideStories/Bonus/Suara Rin/\u30d1\u30f3 1.ogg';
    assert.deepEqual(refs.findUsages(references, target, { platform: 'win32' }).map(u => u.entryIndex), [0, 1, 2],
        'Windows tidak membedakan huruf besar-kecil.');
    assert.deepEqual(refs.findUsages(references, target, { platform: 'linux' }).map(u => u.entryIndex), [0, 1]);
    assert.deepEqual(refs.findUsages(references, 'SideStories/Bonus/' + nfc, { platform: 'win32' }).map(u => u.entryIndex), [3],
        'NFC dan NFD adalah dua nama berkas berbeda di NTFS.');
});

test('semua field aset naskah yang didukung terbaca, termasuk layer sprite, sprite custom, channel audio, dan SFX efek; sentinel none bukan berkas', () => {
    const { references, limitations } = refs.collectScriptReferences([
        {
            type: 'scene', sceneType: 'image', background: 'latar.png', video: 'klip.webm', bgm: 'musik.ogg',
            ambient: 'hujan.ogg', sfxIn: 'masuk.wav', sfxOut: 'keluar.wav',
            audioChannels: [
                { channel: 'music2', src: 'kanal.ogg' },
                { channel: 'music3', queue: ['satu.ogg', 'dua.ogg'] },
                { channel: 'music4', src: 'none', stop: true }
            ]
        },
        {
            type: 'dialogue', speaker: 'Rin', text: 'Hai', voice: 'suara.ogg', sfx: 'klik.wav',
            sprite: ['dasar.png', 'mata.png'], sprite2: 'kiri.webm', spriteCenter: 'tengah.png',
            charSprites: [{ id: 'custom-sprite-0', src: 'ekstra.png', slot: 'custom' }],
            specialEvent: { type: 'shake', sfx: 'gempa.wav' }
        },
        { type: 'scene', bgm: 'none', ambient: 'none', bgmStop: true }
    ], doc('Bab 1'));

    assert.deepEqual(references.map(r => [r.entryIndex, r.fieldPath, r.path.replace('Bab 1/', '')]), [
        [0, 'background', 'latar.png'],
        [0, 'video', 'klip.webm'],
        [0, 'bgm', 'musik.ogg'],
        [0, 'ambient', 'hujan.ogg'],
        [0, 'sfxIn', 'masuk.wav'],
        [0, 'sfxOut', 'keluar.wav'],
        [0, 'audioChannels[0].src', 'kanal.ogg'],
        [0, 'audioChannels[1].queue[0]', 'satu.ogg'],
        [0, 'audioChannels[1].queue[1]', 'dua.ogg'],
        [1, 'sprite[0]', 'dasar.png'],
        [1, 'sprite[1]', 'mata.png'],
        [1, 'sprite2', 'kiri.webm'],
        [1, 'spriteCenter', 'tengah.png'],
        [1, 'voice', 'suara.ogg'],
        [1, 'sfx', 'klik.wav'],
        [1, 'charSprites[0].src', 'ekstra.png'],
        [1, 'specialEvent.sfx', 'gempa.wav']
    ]);
    assert.deepEqual(limitations, []);
    assert.equal(references[9].field, 'sprite');
    assert.equal(references[9].entryType, 'dialogue');
});

test('metadata novel, manifest chapter, dan url() theme.css relatif lokasinya; komentar dan URL luar diabaikan', () => {
    const meta = refs.collectNovelMetaReferences({ title: 'Novel', cover: 'cover.png', promotionalVideo: 'promo/video.webm', genre: 'bg.png' },
        { source: 'metadata', document: 'novel-meta.json', baseDir: '' });
    assert.deepEqual(meta.references.map(r => [r.fieldPath, r.path]), [['cover', 'cover.png'], ['promotionalVideo', 'promo/video.webm']]);

    const manifest = refs.collectChapterManifestReferences([
        { folder: 'Bab 1', title: 'Satu', cover: 'Bab 1/sampul.png' },
        { folder: 'Bab 2', title: 'cover.png' }
    ], { source: 'chapter-manifest', document: 'chapters.json', baseDir: '' });
    assert.deepEqual(manifest.references.map(r => [r.entryIndex, r.manifestFolder, r.path]), [[0, 'Bab 1', 'Bab 1/sampul.png']]);

    const css = [
        '/* url(lama.png) di komentar bukan rujukan */',
        ':root { --vn-dialogue-bg: url("panel.png"); }',
        '.vn-name { background: url( \'../ornamen.png\' ) no-repeat; }',
        '.x { background-image: url(https://contoh.test/a.png), url(data:image/png;base64,AAAA), url(#gradien); }',
        '.y { background: url(sub/pola%20halus.png); }'
    ].join('\n');
    const theme = refs.collectThemeReferences(css, { source: 'theme', document: 'Bab 1/theme.css', chapter: 'Bab 1', baseDir: 'Bab 1' });
    assert.deepEqual(theme.references.map(r => [r.line, r.path]), [
        [2, 'Bab 1/panel.png'],
        [3, 'ornamen.png'],
        [5, 'Bab 1/sub/pola halus.png']
    ]);
    assert.deepEqual(theme.limitations, []);
});

test('string yang cuma mirip path bukan rujukan: teks, nama, field extension, opsi pilihan, dan parameter custom', () => {
    const { references, limitations } = refs.collectScriptReferences([
        { type: 'dialogue', speaker: 'bg.png', text: 'Lihat bg.png di folder.', muatanExtension: { src: 'bg.png', background: 'bg.png' } },
        { type: 'label', name: 'bg.png' },
        { type: 'choice', text: 'Pilih', choices: [{ text: 'bg.png', jump: 'bg.png', sfx: 'bg.png' }] },
        { type: 'set_var', name: 'latar', op: '=', value: 'bg.png' },
        { type: 'custom', command: 'tampilkanGambar', params: '{"src":"bg.png"}' }
    ], doc('Bab 1'));
    assert.deepEqual(references, []);
    assert.deepEqual(limitations.map(l => [l.code, l.entryIndex, l.value]), [['ENTRI_CUSTOM', 4, 'tampilkanGambar']],
        'Entri custom bukan rujukan, tapi aset yang mungkin dipakainya tampil sebagai keterbatasan.');
});

test('masukan tidak diubah dan hasilnya deterministik', () => {
    const script = deepFreeze([
        { type: 'dialogue', text: 'a', sprite: ['a.png', 'b.png'], charSprites: [{ src: 'c.png' }], entryId: 'e_1' },
        { type: 'scene', audioChannels: [{ channel: 'x', queue: ['d.ogg'] }], specialEvent: { sfx: 'e.wav' } }
    ]);
    const snapshot = JSON.stringify(script);
    const first = refs.collectScriptReferences(script, doc('Bab 1'));
    const second = refs.collectScriptReferences(script, doc('Bab 1'));
    assert.equal(JSON.stringify(script), snapshot);
    assert.deepEqual(first, second);
    assert.equal(first.references[0].entryId, 'e_1');

    const references = deepFreeze(first.references);
    const usages = refs.findUsages(references, 'Bab 1/a.png', { platform: 'win32' });
    assert.equal(usages.length, 1);
    assert.equal(usages[0].match, 'path');
    assert.equal(references[0].match, undefined, 'Hasil pencocokan salinan, rujukan asal tidak disentuh.');
    deepFreeze(refs.collectThemeReferences('a { background: url(x.png) }', { source: 'theme', document: 'theme.css', baseDir: '' }));
});

test('nilai rusak, tipe tak dikenal, custom, path absolut, keluar novel, dan bentuk URL yang tidak pasti jadi keterbatasan, bukan rujukan', () => {
    const { references, limitations } = refs.collectScriptReferences([
        { type: 'dialogue', text: 'a', sprite: 42, sprite2: ['ok.png', { src: 'x.png' }], bgm: { file: 'm.ogg' } },
        'bukan-objek',
        { type: 'kartuExtensionBaru', background: 'latar-ext.png' },
        { type: 'custom', command: 'putar' },
        { type: 'scene', background: 'file:///C:/novel/bg.png', video: 'C:\\video.mp4', bgm: '/abs.ogg' },
        { type: 'scene', background: '../../Novel Lain/bg.png', video: 'a.mp4?v=2', bgm: 'lagu#1.ogg', sfxIn: '100%.wav', sfxOut: ' tepi.wav' },
        { type: 'scene', background: 'https://contoh.test/bg.png', video: 'data:video/mp4;base64,AAAA', bgm: '', sfxIn: './' },
        { type: 'dialogue', text: 'b', charSprites: 'rusak', audioChannels: [{ channel: 'k', queue: 'satu.ogg' }] }
    ], doc('Bab 1'));

    assert.deepEqual(references.map(r => [r.entryIndex, r.fieldPath, r.path]), [
        [0, 'sprite2[0]', 'Bab 1/ok.png'],
        [2, 'background', 'Bab 1/latar-ext.png']
    ]);
    assert.deepEqual(limitations.map(l => [l.code, l.entryIndex, l.fieldPath || null]), [
        ['NILAI_TIDAK_DIKENAL', 0, 'sprite'],
        ['NILAI_TIDAK_DIKENAL', 0, 'sprite2[1]'],
        ['NILAI_TIDAK_DIKENAL', 0, 'bgm'],
        ['ENTRI_TIDAK_SAH', 1, null],
        ['TIPE_ENTRI_TIDAK_DIKENAL', 2, null],
        ['ENTRI_CUSTOM', 3, null],
        ['PATH_ABSOLUT', 4, 'background'],
        ['PATH_ABSOLUT', 4, 'video'],
        ['PATH_ABSOLUT', 4, 'bgm'],
        ['DI_LUAR_NOVEL', 5, 'background'],
        ['URL_TIDAK_PASTI', 5, 'video'],
        ['URL_TIDAK_PASTI', 5, 'bgm'],
        ['URL_TIDAK_PASTI', 5, 'sfxIn'],
        ['URL_TIDAK_PASTI', 5, 'sfxOut'],
        ['BUKAN_BERKAS', 6, 'sfxIn'],
        ['NILAI_TIDAK_DIKENAL', 7, 'charSprites'],
        ['NILAI_TIDAK_DIKENAL', 7, 'audioChannels[0].queue']
    ]);
    assert.ok(limitations.every(l => typeof l.message === 'string' && l.message.length > 0 && l.document === 'Bab 1/script.json'));
    assert.equal(limitations[4].entryType, 'kartuExtensionBaru');

    const css = refs.collectThemeReferences([
        '@import url("lain.css");',
        '.a { background: image-set("a.png" 1x, "a@2x.png" 2x); }',
        '.b { background: url(var(--latar)); }',
        '.c { background: url("pola\\20 halus.png"); }'
    ].join('\n'), { source: 'theme', document: 'theme.css', baseDir: '' });
    assert.deepEqual(css.limitations.map(l => [l.code, l.line]), [
        ['CSS_IMPORT', 1], ['CSS_IMAGE_SET', 2], ['CSS_ESCAPE', 4], ['CSS_URL_DINAMIS', 3]
    ]);
    assert.deepEqual(css.references.map(r => r.path), ['lain.css']);
});

test('traversal yang naik dari SideStories berhenti di akar novel, tidak lebih', () => {
    assert.deepEqual(refs.resolveReference('../../bg.png', 'SideStories/Bonus'), { status: 'resolved', path: 'bg.png' });
    assert.deepEqual(refs.resolveReference('../bg.png', 'SideStories/Bonus'), { status: 'resolved', path: 'SideStories/bg.png' });
    assert.equal(refs.resolveReference('../../../bg.png', 'SideStories/Bonus').code, 'DI_LUAR_NOVEL');
    assert.equal(refs.resolveReference('%2e%2e/%2e%2e/x.png', 'Bab 1').code, 'DI_LUAR_NOVEL', 'Escape persen tidak meloloskan traversal.');
    assert.equal(refs.resolveReference('..\\..\\x.png', 'Bab 1').code, 'DI_LUAR_NOVEL');
});
