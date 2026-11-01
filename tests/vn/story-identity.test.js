// VN-05 A: bentuk identitas, pemeriksaannya, dan revisi konten.
//
// Yang dijaga di sini bukan "validator bisa bilang valid", melainkan tiga hal yang
// gampang hilang begitu seseorang merapikan modulnya:
//
// 1. Naskah legacy tanpa identitas BUKAN naskah rusak. Kalau ia dijawab error,
//    setiap novel yang dibuat sebelum kontrak ini ada langsung tidak bisa dibuka.
// 2. entryId yang sudah dipakai pihak lain tidak boleh dianggap milik kita. Yang
//    diperiksa di sini cuma pelaporannya; penolakan menimpanya diuji di planner.
// 3. Revisi konten tidak boleh ikut berubah gara-gara indentasi. Kalau ia ikut,
//    save pemain dinyatakan basi setiap kali berkasnya dilewati formatter.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { engineDir } = require('./helpers/paths');

const identity = require(path.join(engineDir, 'story-identity.js'));

function codes(result) {
    return result.issues.map(issue => issue.code);
}

// --- Bentuk id ---

test('id buatan modul ini lolos pemeriksaannya sendiri', () => {
    assert.equal(identity.isValidEntryId(identity.createEntryId()), true);
    assert.equal(identity.isValidChapterId(identity.createChapterId()), true);
    assert.equal(identity.isValidProjectId(identity.createProjectId()), true);
});

test('UUID novel yang sudah tersimpan di disk tetap dianggap sah', () => {
    // Nilai ini bentuk yang benar-benar ada di aset/game/visual_novels.
    assert.equal(identity.isValidProjectId('aa217256-8da4-4da7-a6fd-34b525ff1653'), true);
    // Bentuk cadangan createNovelInstanceId() saat crypto.randomUUID tidak ada.
    assert.equal(identity.isValidProjectId('1788521435125-9f2a41d0c7b35e68'), true);
});

test('id yang mengandung spasi, slash, atau kosong ditolak', () => {
    for (const value of ['', '   ', 'e_ 123456', 'e/123456', 'a', null, 12345678]) {
        assert.equal(identity.isValidEntryId(value), false,
            'Harus ditolak: ' + JSON.stringify(value));
    }
});

// --- Pemeriksaan naskah ---

test('naskah legacy tanpa identitas dilaporkan legacy, bukan rusak', () => {
    const result = identity.validateScriptIdentity([
        { type: 'phase', name: 'p' },
        { type: 'dialogue', text: 'halo' }
    ]);

    assert.equal(result.status, 'legacy');
    assert.equal(result.valid, true, 'Novel lama harus tetap bisa dibuka.');
    assert.deepEqual(codes(result), ['ENTRI_TANPA_ID', 'ENTRI_TANPA_ID']);
    assert.equal(result.issues.every(m => m.severity === 'warning'), true);
});

test('naskah yang sudah lengkap identitasnya berstatus stable tanpa keluhan', () => {
    const result = identity.validateScriptIdentity([
        { type: 'phase', name: 'p', entryId: 'e_0000000000000001' },
        { type: 'dialogue', text: 'halo', entryId: 'e_0000000000000002' }
    ]);

    assert.equal(result.status, 'stable');
    assert.deepEqual(result.issues, []);
    assert.equal(result.identified, 2);
});

test('naskah setengah bermigrasi berstatus mixed, bukan legacy', () => {
    const result = identity.validateScriptIdentity([
        { type: 'phase', name: 'p', entryId: 'e_0000000000000001' },
        { type: 'dialogue', text: 'halo' }
    ]);

    assert.equal(result.status, 'mixed');
    assert.equal(result.valid, true);
});

test('dua entri dengan identitas sama dilaporkan bentrok beserta lawannya', () => {
    const result = identity.validateScriptIdentity([
        { type: 'dialogue', text: 'a', entryId: 'e_0000000000000001' },
        { type: 'dialogue', text: 'b', entryId: 'e_0000000000000001' }
    ]);

    assert.equal(result.valid, false);
    assert.equal(result.status, 'invalid');
    const issue = result.issues.find(m => m.code === 'ENTRY_ID_BENTROK');
    assert.equal(issue.index, 1);
    assert.match(issue.message, /entri nomor 0/,
        'Kreator harus tahu entri mana lawannya, bukan cuma bahwa ada bentrok.');
});

test('entryId milik pihak lain dibedakan dari entryId yang rusak', () => {
    const ownedByOther = identity.validateScriptIdentity([{ type: 'custom', entryId: { versi: 2 } }]);
    assert.ok(codes(ownedByOther).includes('ENTRY_ID_MILIK_LAIN'));

    const malformed = identity.validateScriptIdentity([{ type: 'dialogue', entryId: 'ada spasi' }]);
    assert.ok(codes(malformed).includes('ENTRY_ID_RUSAK'));

    // Bedanya bukan kosmetik: yang pertama berarti ada pemilik lain yang datanya
    // tidak boleh dibuang, yang kedua berarti identitas kita sendiri yang cacat.
    assert.equal(ownedByOther.valid, false);
    assert.equal(malformed.valid, false);
});

test('entryId kosong tidak dianggap identitas yang sah', () => {
    const result = identity.validateScriptIdentity([{ type: 'dialogue', entryId: '' }]);
    assert.equal(result.valid, false);
    assert.ok(codes(result).includes('ENTRY_ID_RUSAK'));
});

test('root yang bukan array dijawab sebagai dokumen tidak sah', () => {
    const result = identity.validateScriptIdentity({ type: 'dialogue' });
    assert.equal(result.valid, false);
    assert.deepEqual(codes(result), ['ROOT_BUKAN_ARRAY']);
});

// --- Identitas proyek ---

test('novel legacy tanpa id dilaporkan legacy, bukan gagal', () => {
    // Bentuk asli Demo visual novel (Legacy v0.0.0.8)/novel-meta.json.
    const result = identity.validateProjectIdentity({ storyDesc: 'Contoh pembuatan alur cerita' });
    assert.equal(result.status, 'legacy');
    assert.equal(result.valid, true);
    assert.equal(result.projectId, null);
    assert.deepEqual(codes(result), ['PROYEK_TANPA_ID']);
});

test('dua folder novel dengan id sama dilaporkan bentrok, tidak diperbaiki sendiri', () => {
    const shared = 'aa217256-8da4-4da7-a6fd-34b525ff1653';
    const result = identity.validateProjectIdentitySet([
        { title: 'Demo Novel', meta: { id: shared, title: 'Demo Novel' } },
        { title: 'Demo Novel (backup)', meta: { id: shared, title: 'Demo Novel' } }
    ]);

    assert.equal(result.valid, false);
    const issue = result.issues.find(m => m.code === 'PROYEK_ID_BENTROK');
    assert.equal(issue.novel, 'Demo Novel (backup)');
    assert.match(issue.message, /Demo Novel/);
});

test('novel legacy dalam satu workspace tidak dianggap bentrok satu sama lain', () => {
    // Keduanya tanpa id. Kalau ketiadaan id diperlakukan sebagai nilai yang sama,
    // seluruh koleksi novel lama akan dilaporkan bentrok massal.
    const result = identity.validateProjectIdentitySet([
        { title: 'Lama A', meta: { storyDesc: '' } },
        { title: 'Lama B', meta: { storyDesc: '' } }
    ]);

    assert.equal(result.valid, true);
    assert.equal(result.issues.some(m => m.code === 'PROYEK_ID_BENTROK'), false);
});

// --- Identitas chapter ---

test('chapter tanpa chapter-meta.json dilaporkan legacy', () => {
    const result = identity.validateChapterIdentity(null);
    assert.equal(result.status, 'legacy');
    assert.equal(result.valid, true);
    assert.deepEqual(codes(result), ['CHAPTER_TANPA_ID']);
});

// Review R1: izin membaca id dan izin menulis dokumen adalah dua hal berbeda.
// Selama keduanya dijawab satu boolean, berkas dari versi asing yang KEBETULAN
// sudah punya chapterId lolos begitu saja ke rencana tulis.
test('chapter-meta.json dari versi lebih baru boleh dibaca tapi tidak boleh ditulis', () => {
    const result = identity.validateChapterIdentity({
        identityFormatVersion: 99,
        chapterId: 'c_0000000000000001',
        sesuatuYangBelumAda: true
    });

    assert.equal(result.chapterId, 'c_0000000000000001', 'Identitasnya tetap boleh dibaca.');
    assert.equal(result.valid, true);
    assert.equal(result.writable, false,
        'Menulis ulang berkas ini akan membuang field yang belum dimengerti versi ini.');
    assert.ok(codes(result).includes('CHAPTER_META_VERSI_BARU'));
});

test('versi lebih baru yang belum punya chapterId juga tidak boleh ditulis', () => {
    const result = identity.validateChapterIdentity({ identityFormatVersion: 99, kebijakanBaru: true });
    assert.equal(result.writable, false);
    assert.ok(codes(result).includes('CHAPTER_META_VERSI_BARU'));
});

test('bentuk identityFormatVersion yang tidak sah ditolak, bukan dianggap versi lama', () => {
    // Selama pemeriksaannya cuma "angka dan lebih besar dari versi kita", nilai
    // "99" berupa string atau 1.5 berupa pecahan lolos sebagai bukan-versi-baru.
    // Itu jalan pintas melewati seluruh kebijakan kompatibilitas.
    for (const version of ['99', 1.5, 0, -1, true, {}]) {
        const result = identity.validateChapterIdentity({
            identityFormatVersion: version, chapterId: 'c_0000000000000001'
        });
        assert.equal(result.writable, false, 'Harus ditolak: ' + JSON.stringify(version));
        assert.equal(result.valid, false, 'Harus ditolak: ' + JSON.stringify(version));
        assert.ok(codes(result).includes('CHAPTER_META_VERSI_TIDAK_SAH'));
    }
});

test('kontrol: chapter-meta.json format 1 dan tanpa versi tetap boleh ditulis', () => {
    const versioned = identity.validateChapterIdentity({
        identityFormatVersion: 1, chapterId: 'c_0000000000000001'
    });
    assert.equal(versioned.writable, true);
    assert.deepEqual(versioned.issues, []);

    const withoutVersion = identity.validateChapterIdentity({ chapterId: 'c_0000000000000001' });
    assert.equal(withoutVersion.writable, true);

    // Chapter yang belum punya berkasnya sama sekali adalah keadaan setiap chapter
    // hari ini, dan itu justru kasus yang paling sering dimigrasikan.
    assert.equal(identity.validateChapterIdentity(null).writable, true);
});

test('chapterId bentrok diperiksa dalam satu novel', () => {
    const result = identity.validateChapterIdentitySet([
        { chapter: 'Bab 1', meta: { chapterId: 'c_0000000000000001' } },
        { chapter: 'SideStories/Ekstra', meta: { chapterId: 'c_0000000000000001' } }
    ]);

    assert.equal(result.valid, false);
    const issue = result.issues.find(m => m.code === 'CHAPTER_ID_BENTROK');
    assert.equal(issue.chapter, 'SideStories/Ekstra');
});

// --- Revisi konten ---

test('revisi konten tidak berubah karena urutan kunci atau format berkas', () => {
    const a = [{ type: 'dialogue', speaker: 'Rin', text: 'halo' }];
    const b = [{ text: 'halo', type: 'dialogue', speaker: 'Rin' }];

    assert.equal(identity.contentRevision(a), identity.contentRevision(b));

    // Sekaligus bukti bahwa ia berbeda dari revisi disk: dua berkas ini beda byte.
    assert.notEqual(JSON.stringify(a, null, 2), JSON.stringify(b, null, 4));
});

test('revisi konten berubah begitu isi cerita berubah', () => {
    const base = [{ type: 'dialogue', text: 'halo' }];
    assert.notEqual(identity.contentRevision(base),
        identity.contentRevision([{ type: 'dialogue', text: 'halo.' }]));
    assert.notEqual(identity.contentRevision(base),
        identity.contentRevision([{ type: 'dialogue', text: 'halo' }, { type: 'return' }]));
});

test('urutan entri ikut dihitung, karena urutan adalah bagian dari cerita', () => {
    const a = [{ type: 'dialogue', text: 'satu' }, { type: 'dialogue', text: 'dua' }];
    const b = [{ type: 'dialogue', text: 'dua' }, { type: 'dialogue', text: 'satu' }];
    assert.notEqual(identity.contentRevision(a), identity.contentRevision(b));
});

test('memasang identitas mengubah revisi konten', () => {
    // Kalau entryId disembunyikan dari hash, mapping tidak bisa membedakan naskah
    // sebelum dan sesudah migrasi, dan seluruh gunanya sourceRevision hilang.
    const before = [{ type: 'dialogue', text: 'halo' }];
    const after = [{ type: 'dialogue', text: 'halo', entryId: 'e_0000000000000001' }];
    assert.notEqual(identity.contentRevision(before), identity.contentRevision(after));
});

test('revisi konten menyebut algoritmanya sendiri', () => {
    assert.match(identity.contentRevision([]), /^sha256-[0-9a-f]{64}$/);
});

// Review R5: kunci JSON bernama __proto__ adalah properti data biasa, bukan
// sintaks. Canonicalizer yang membangun `{}` lalu menyalin lewat assignment
// memanggil setter prototype alih-alih membuat properti, dan JSON.stringify
// tidak pernah melihatnya lagi. Akibatnya isi extension bisa berubah tanpa
// mengubah revisi sama sekali.
test('revisi konten ikut menghitung kunci JSON bernama __proto__', () => {
    const before = JSON.parse('[{"type":"custom","command":"x","params":{"__proto__":{"route":"a"}}}]');
    const after = JSON.parse('[{"type":"custom","command":"x","params":{"__proto__":{"route":"b"}}}]');

    assert.deepEqual(Object.keys(before[0].params), ['__proto__'],
        'Prasyarat: JSON.parse memang membuatnya jadi own property.');
    assert.notEqual(identity.contentRevision(before), identity.contentRevision(after));
});

test('kunci __proto__ yang bersarang dalam pun tetap terhitung', () => {
    const before = JSON.parse('[{"type":"custom","params":{"a":{"__proto__":{"b":1}}}}]');
    const after = JSON.parse('[{"type":"custom","params":{"a":{"__proto__":{"b":2}}}}]');
    assert.notEqual(identity.contentRevision(before), identity.contentRevision(after));
});

test('kontrol: kunci biasa di sebelah __proto__ tetap berperilaku normal', () => {
    const a = JSON.parse('[{"type":"custom","params":{"__proto__":{"r":1},"z":2}}]');
    const b = JSON.parse('[{"type":"custom","params":{"z":2,"__proto__":{"r":1}}}]');
    assert.equal(identity.contentRevision(a), identity.contentRevision(b),
        'Urutan kunci tetap tidak boleh berpengaruh.');
});

test('dokumen yang bukan array tidak punya revisi konten', () => {
    assert.equal(identity.contentRevision({ type: 'dialogue' }), null);
    assert.equal(identity.contentRevision(null), null);
});

// --- Duplicate yang disengaja ---

test('duplicate memberi identitas baru dan tidak menyentuh sumbernya', () => {
    const original = { type: 'dialogue', text: 'halo', entryId: 'e_0000000000000001',
        muatanExtension: { versi: 2 } };
    const copy = identity.duplicateEntry(original, { generateEntryId: () => 'e_0000000000000002' });

    assert.equal(copy.entryId, 'e_0000000000000002');
    assert.equal(original.entryId, 'e_0000000000000001', 'Sumbernya tidak boleh ikut berubah.');
    assert.deepEqual(copy.muatanExtension, { versi: 2 });

    copy.muatanExtension.versi = 3;
    assert.equal(original.muatanExtension.versi, 2, 'Salinan harus lepas, bukan berbagi referensi.');
});

test('duplicate entri legacy tanpa identitas tetap menghasilkan identitas baru', () => {
    const copy = identity.duplicateEntry({ type: 'dialogue', text: 'halo' },
        { generateEntryId: () => 'e_0000000000000009' });
    assert.equal(copy.entryId, 'e_0000000000000009');
});
