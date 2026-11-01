// VN-07 C2: planner rencana referensi aset (vn-engine/asset-reference-plan.js), tanpa disk.
//
// Yang dijaga: nilai baru selalu dibaca balik resolver C1 ke path yang dimaksud,
// snapshot masukan tidak berubah, kandidat lepas dan cuma berbeda di field yang
// dirujuk, rencana deterministik dan planId mencakup seluruh isinya, preview tidak
// membawa isi dokumen maupun path absolut.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const crypto = require('node:crypto');
const { engineDir } = require('./helpers/paths');

const planner = require(path.join(engineDir, 'asset-reference-plan.js'));
const refs = require(path.join(engineDir, 'asset-references.js'));

function deepFreeze(value) {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
        Object.freeze(value);
        Object.values(value).forEach(deepFreeze);
    }
    return value;
}

const sha = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');

function script(chapter, name, content, extra) {
    const text = typeof content === 'string' ? content : JSON.stringify(content, null, 2);
    return Object.assign({ document: chapter + '/' + (name || 'script.json'), source: 'script', chapter, language: null,
        baseDir: chapter, kind: 'json', physical: chapter + '/' + (name || 'script.json'),
        revision: sha(text), exactText: true, text }, extra || {});
}

function snapshotOf(documents, paths, extra) {
    return deepFreeze(Object.assign({
        success: true, formatVersion: 1, platform: 'win32',
        mediaExtensions: { image: ['.png'], audio: ['.ogg'], video: ['.webm'] },
        novel: { title: 'Novel', identity: { realPath: 'X:\\vn\\Novel', dev: '1', ino: '2' } },
        documents, issues: [], codeSources: [], effectiveMedia: null, paths
    }, extra || {}));
}

const FILE = (physical) => ({ status: 'file', physical, dev: '1', ino: '9', size: '8', mtimeNs: '1' });
const MISSING = (folder) => ({ status: 'missing', parent: { status: 'directory', physical: folder } });

test('nilai baru relatif folder dokumen, dibaca balik resolver C1 ke path yang sama; escape persen seperlunya', () => {
    const cases = [
        ['latar.png', '', 'latar.png'],
        ['latar.png', 'Bab 1', '../latar.png'],
        ['Bab 1/x.png', 'Bab 1', 'x.png'],
        ['Bab 2/x.png', 'Bab 1', '../Bab 2/x.png'],
        ['Bab 1/x.png', 'SideStories/Bonus', '../../Bab 1/x.png'],
        ['SideStories/Bonus/x.png', 'SideStories/Bonus', 'x.png'],
        ['Bab 1/50%20off.png', 'Bab 1', '50%2520off.png'],
        ['Bab 1/a?b.png', 'Bab 1', 'a%3Fb.png'],
        ['Bab Ünïcode/senja pagi.png', 'Bab Ünïcode', 'senja pagi.png'],
        ['Bab 1/ awal.png', 'Bab 1', '%20awal.png']
    ];
    for (const [target, base, expected] of cases) {
        const value = planner.referenceValue(target, base, 'win32');
        assert.equal(value, expected, target + ' dari ' + base);
        assert.equal(refs.resolveReference(value, base).path, target);
    }
    // Windows tidak peka huruf: folder dokumen yang sama walau ejaannya beda.
    assert.equal(planner.referenceValue('bab 1/x.png', 'Bab 1', 'win32'), 'x.png');
    assert.equal(planner.referenceValue('bab 1/x.png', 'Bab 1', 'linux'), '../bab 1/x.png');
});

test('snapshot beku tidak diubah, rencana beku dan deterministik, kandidat cuma berbeda di field yang dirujuk', () => {
    const content = [
        { type: 'dialogue', speaker: 'Rin', text: 'Lihat bg.png, "kutip" dan \u00e9\u4e2d', sprite: ['bg.png', 'senyum.png'],
            entryId: 'e_0000000000000001', x_data: { bg: 'bg.png', angka: 1.5, nol: -0, besar: 12345678901234567890 } },
        { type: 'scene', background: 'bg.png', choices: [{ text: 'bg.png', target: 'bg.png' }] }
    ];
    const snapshot = snapshotOf([script('Bab 1', 'script.json', content)], {
        'Bab 1/bg.png': FILE('Bab 1/bg.png'), 'Bab 1/latar.png': MISSING('Bab 1')
    });
    const before = JSON.stringify(snapshot);
    const request = { operation: 'rename', source: 'Bab 1/bg.png', target: 'Bab 1/latar.png' };

    const plan = planner.planAssetReferenceChange(snapshot, request);
    assert.equal(JSON.stringify(snapshot), before);
    assert.equal(plan.status, 'reviewable', JSON.stringify(plan.blockers));
    assert.ok(Object.isFrozen(plan) && Object.isFrozen(plan.changes[0]) && Object.isFrozen(plan.documents[0].candidate));
    assert.equal(Reflect.set(plan.changes[0], 'after', 'lain.png'), false);
    assert.equal(plan.changes[0].after, 'latar.png');
    assert.deepEqual(planner.planAssetReferenceChange(snapshot, request), plan);
    assert.equal(planner.computePlanId(plan), plan.planId);

    const original = snapshot.documents[0].text;
    const candidate = plan.documents[0].candidate.text;
    const a = original.split('\n');
    const b = candidate.split('\n');
    assert.equal(a.length, b.length);
    const differing = a.map((line, i) => [line, b[i]]).filter(([x, y]) => x !== y);
    assert.deepEqual(differing, [
        ['      "bg.png",', '      "latar.png",'],
        ['    "background": "bg.png",', '    "background": "latar.png",']
    ], 'Teks, field extension, opsi, ID, angka, dan Unicode tidak berubah.');
    assert.equal(plan.documents[0].candidate.revision, sha(candidate));
    assert.notEqual(plan.documents[0].candidate.revision, plan.documents[0].revision);

    // Satu byte dokumen berbeda = basis dan planId berbeda.
    const edited = snapshotOf([script('Bab 1', 'script.json', original.replace('kutip', 'kutiq'))], snapshot.paths);
    const other = planner.planAssetReferenceChange(edited, request);
    assert.notEqual(other.basis.fingerprint, plan.basis.fingerprint);
    assert.notEqual(other.planId, plan.planId);
    assert.deepEqual(planner.compareBasis(plan, other).map(r => [r.code, r.document]), [['DOKUMEN_BERUBAH', 'Bab 1/script.json']]);
});

test('preview ringkas tanpa isi dokumen dan path absolut; blocker dan keterbatasan tetap tampil', () => {
    const snapshot = snapshotOf([
        script('Bab 1', 'script.json', [{ type: 'custom', command: 'efek' }, { type: 'scene', background: 'bg.png' }]),
        Object.assign(script('Bab 1', 'theme.css', '.a { background: url(bg.png); }'), { source: 'theme', kind: 'css' })
    ], { 'Bab 1/bg.png': FILE('Bab 1/bg.png'), 'Bab 1/x.png': MISSING('Bab 1') }, {
        codeSources: [{ document: 'hub-config.json', chapter: null, label: 'Konfigurasi hub dibaca oleh kode hub.' }]
    });
    const plan = planner.planAssetReferenceChange(snapshot, { operation: 'rename', source: 'Bab 1/bg.png', target: 'Bab 1/x.png' });
    assert.equal(plan.status, 'blocked');
    const preview = planner.previewPlan(plan);
    const text = JSON.stringify(preview);
    assert.ok(!text.includes('X:\\\\vn') && !text.includes('"text"'), text);
    assert.deepEqual(preview.documents, [
        { document: 'Bab 1/script.json', status: 'changed', changes: [{ fieldPath: 'background', before: 'bg.png', after: 'x.png', entryIndex: 1 }] },
        { document: 'Bab 1/theme.css', status: 'blocked', changes: [] }
    ]);
    assert.deepEqual(preview.blockers.map(b => [b.code, b.document]), [['REFERENSI_CSS', 'Bab 1/theme.css']]);
    assert.deepEqual(preview.unknowns.map(u => [u.code, u.count, u.documents]), [
        ['ENTRI_CUSTOM', 1, ['Bab 1/script.json']], ['SUMBER_TIDAK_DIANALISIS', 1, ['hub-config.json']]]);
    assert.equal(preview.authorizesWrite, false);
    assert.ok(preview.notices.some(n => /bukan izin menulis/.test(n)));
});

test('snapshot, operasi, dan path yang tidak sah ditolak tanpa rencana', () => {
    const snapshot = snapshotOf([], { 'bg.png': FILE('bg.png') });
    const reject = (s, r) => planner.planAssetReferenceChange(s, r).code;
    assert.equal(reject(null, { operation: 'rename', source: 'bg.png', target: 'x.png' }), 'SNAPSHOT_TIDAK_SAH');
    assert.equal(reject({ success: false }, { operation: 'rename', source: 'bg.png', target: 'x.png' }), 'SNAPSHOT_TIDAK_SAH');
    assert.equal(reject(snapshot, { operation: 'replace', source: 'bg.png', target: 'x.png' }), 'OPERASI_TIDAK_DIKENAL');
    for (const target of ['../x.png', '/x.png', 'C:/x.png', 'a//x.png', 'x.txt', '', null]) {
        assert.equal(reject(snapshot, { operation: 'rename', source: 'bg.png', target }), 'PATH_ASET_TIDAK_SAH', String(target));
    }
    // Path yang tidak diperiksa adapter tidak dianggap ada maupun tidak ada.
    const unchecked = planner.planAssetReferenceChange(snapshot, { operation: 'rename', source: 'bg.png', target: 'x.png' });
    assert.deepEqual(unchecked.blockers.map(b => b.code), ['ASET_TIDAK_DAPAT_DIPERIKSA']);
});
