// VN-05 C3: pertukaran terjemahan berbasis entryId (export/import/konversi legacy).
//
// Yang dijaga di sini: ekspor memberi bahan yang round-trip-nya mengembalikan
// terjemahan pada entri yang benar sambil field alur tetap milik sumber; impor
// menolak field asing dan bahasa/versi/hash yang salah dengan lokasi, tetapi
// membedakan validitas format dari kesegaran (stale/missing/orphan); dan konversi
// legacy hanya menyusun record atas struktur yang sejajar, selalu berstatus
// unverified, dan menolak id terjemahan yang beda/setengah/duplikat. Modul produk
// dipakai apa adanya, bukan implementasi salinan.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { engineDir } = require('./helpers/paths');
const fixture = require('./helpers/translation-overlay-fixture');

const exchange = require(path.join(engineDir, 'translation-exchange.js'));
const overlay = require(path.join(engineDir, 'translation-overlay.js'));

function codes(result) {
    return result.issues.map(i => i.code);
}
function entryById(entries, id) {
    return entries.find(e => e && e.entryId === id);
}
function recordByEntry(result, id) {
    return result.records.find(r => r.entryId === id);
}

// ============================================================================
// Ekspor
// ============================================================================

test('ekspor menghasilkan overlay C1 ber-entryId + sourceHash hanya untuk entri translatable', () => {
    const src = fixture.sourceChapter();
    const res = exchange.exportTranslationMaterial(src, { lang: 'en' });

    assert.equal(res.ready, true);
    assert.equal(res.lang, 'en');
    assert.equal(res.overlay.overlayFormatVersion, overlay.OVERLAY_FORMAT_VERSION);
    // phase (hanya name) dan jump (hanya target) tidak translatable: tidak jadi record.
    assert.deepEqual(res.overlay.records.map(r => r.entryId).sort(), ['e_choice1', 'e_dlg1', 'e_dlg2']);
    assert.equal(res.stats.exported, 3);
    assert.equal(res.stats.skippedNoTranslatable, 2);
    // sourceHash tiap record memakai hash C1, bukan perhitungan lain.
    const recDlg1 = res.overlay.records.find(r => r.entryId === 'e_dlg1');
    assert.equal(recDlg1.sourceHash, overlay.sourceEntryHash(src[1]));
    assert.match(recDlg1.sourceHash, /^sha256-[0-9a-f]{64}$/);
    // Record choice menyimpan slot pilihan seurut sumber (pemetaan posisinya sama).
    const recChoice = res.overlay.records.find(r => r.entryId === 'e_choice1');
    assert.deepEqual(recChoice.choices.map(c => c.text), ['Kiri', 'Kanan']);
    // Field alur tidak ikut ke bahan: tidak ada jump/target pada record.
    assert.equal('jump' in recChoice.choices[0], false);
});

test('ekspor menolak siap bila ada entri translatable tanpa entryId sah', () => {
    const src = fixture.sourceChapter();
    delete src[1].entryId;                // dialog translatable kehilangan id
    const res = exchange.exportTranslationMaterial(src, { lang: 'en' });
    assert.equal(res.ready, false);
    assert.ok(codes(res).includes('EXPORT_ENTRI_TANPA_ID'));
    assert.equal(res.stats.blockedNoId, 1);
    // Tidak ada id yang diterbitkan otomatis: entri itu tidak jadi record.
    assert.equal(res.overlay.records.some(r => r.entryId === undefined), false);
});

test('ekspor menolak siap bila entryId sumber ambigu, dan tidak menerbitkan record ambigu', () => {
    const src = [
        { type: 'dialogue', text: 'a', entryId: 'e_dup' },
        { type: 'dialogue', text: 'b', entryId: 'e_dup' },
        { type: 'dialogue', text: 'c', entryId: 'e_unik' }
    ];
    const res = exchange.exportTranslationMaterial(src, { lang: 'en' });
    assert.equal(res.ready, false);
    assert.ok(codes(res).includes('EXPORT_ENTRI_ID_AMBIGU'));
    assert.deepEqual(res.overlay.records.map(r => r.entryId), ['e_unik']);
});

test('ekspor dengan kode bahasa tidak sah tidak dinyatakan siap', () => {
    const src = fixture.sourceChapter();
    assert.equal(exchange.exportTranslationMaterial(src, { lang: 'English' }).ready, false);
    assert.equal(exchange.exportTranslationMaterial(src, {}).ready, false);
    assert.ok(codes(exchange.exportTranslationMaterial(src, { lang: 'X' })).includes('EXPORT_LANG_TIDAK_SAH'));
});

test('ekspor tidak memutasi sumber dan tidak berbagi referensi nested', () => {
    const src = fixture.sourceChapter();
    const snapshot = JSON.stringify(src);
    const res = exchange.exportTranslationMaterial(src, { lang: 'en' });
    // Mengubah bahan hasil tidak boleh menyentuh sumber.
    res.overlay.records.find(r => r.entryId === 'e_choice1').choices[0].text = 'MUTASI';
    assert.equal(src[3].choices[0].text, 'Kiri');
    assert.equal(JSON.stringify(src), snapshot);
});

// ============================================================================
// Round-trip: ekspor -> edit teks -> impor -> komposisi
// ============================================================================

test('round-trip: edit teks bahan lalu impor+komposisi, alur sumber tetap sama', () => {
    const src = fixture.sourceChapter();
    const exported = exchange.exportTranslationMaterial(src, { lang: 'en' });

    // Penerjemah menyunting HANYA teks pada bahan.
    const edited = JSON.parse(JSON.stringify(exported.overlay));
    edited.records.find(r => r.entryId === 'e_dlg1').text = 'Hello world.';
    edited.records.find(r => r.entryId === 'e_dlg2').text = 'Hi there.';
    const ch = edited.records.find(r => r.entryId === 'e_choice1');
    ch.text = 'Where to?';
    ch.choices[0].text = 'Left';
    ch.choices[1].text = 'Right';

    const imported = exchange.importTranslation(src, edited, { lang: 'en' });
    assert.equal(imported.ready, true);
    assert.equal(imported.langMatch, true);
    assert.equal(imported.stats.valid, 3);
    assert.equal(imported.stats.stale, 0);
    assert.equal(imported.stats.invalid, 0);

    const composed = overlay.composeTranslation(src, edited);
    assert.equal(entryById(composed.entries, 'e_dlg1').text, 'Hello world.');
    assert.equal(entryById(composed.entries, 'e_dlg2').text, 'Hi there.');
    const outChoice = entryById(composed.entries, 'e_choice1');
    assert.deepEqual(outChoice.choices.map(c => c.text), ['Left', 'Right']);
    // Field alur sumber tetap sama: target jump, urutan, phase name.
    assert.deepEqual(outChoice.choices.map(c => c.jump), ['kiri', 'kanan']);
    assert.equal(entryById(composed.entries, 'e_jump1').target, 'kiri');
    assert.equal(entryById(composed.entries, 'e_phase1').name, 'Pembuka');
    assert.deepEqual(composed.entries.map(e => e.entryId), src.map(e => e.entryId));
});

test('round-trip: bahan yang tidak disunting valid dan komposisinya sama dengan sumber', () => {
    const src = fixture.sourceChapter();
    const exported = exchange.exportTranslationMaterial(src, { lang: 'en' });
    const imported = exchange.importTranslation(src, exported.overlay, { lang: 'en' });
    assert.equal(imported.ready, true);
    assert.equal(imported.stats.valid, 3);
    const composed = overlay.composeTranslation(src, exported.overlay);
    assert.equal(entryById(composed.entries, 'e_dlg1').text, 'Halo dunia.');
});

test('round-trip tahan reorder sumber: terjemahan menempel pada entryId, bukan posisi', () => {
    const src = fixture.sourceChapter();
    const exported = exchange.exportTranslationMaterial(src, { lang: 'en' });
    exported.overlay.records.find(r => r.entryId === 'e_dlg1').text = 'Hello world.';
    exported.overlay.records.find(r => r.entryId === 'e_dlg2').text = 'Hi there.';

    const reordered = [src[0], src[2], src[1], src[3], src[4]];
    const imported = exchange.importTranslation(reordered, exported.overlay, { lang: 'en' });
    assert.equal(imported.ready, true);
    const composed = overlay.composeTranslation(reordered, exported.overlay);
    assert.equal(entryById(composed.entries, 'e_dlg1').text, 'Hello world.');
    assert.equal(entryById(composed.entries, 'e_dlg2').text, 'Hi there.');
});

// ============================================================================
// Impor: format vs kesegaran
// ============================================================================

test('impor: entri sumber disisipkan tanpa record jadi missing, bukan menggagalkan format', () => {
    const src = fixture.sourceChapter();
    const exported = exchange.exportTranslationMaterial(src, { lang: 'en' });
    const srcPlus = fixture.sourceChapter();
    srcPlus.splice(2, 0, { type: 'dialogue', text: 'Baru.', entryId: 'e_baru' });

    const imported = exchange.importTranslation(srcPlus, exported.overlay, { lang: 'en' });
    assert.equal(imported.ready, true, 'Format tetap sah walau ada yang belum diterjemahkan.');
    assert.equal(recordByEntry(imported, 'e_baru').status, 'missing');
    assert.ok(imported.stats.missing >= 1);
    assert.ok(codes(imported).includes('TERJEMAHAN_HILANG'));
});

test('impor: teks sumber berubah membuat record stale tanpa hash dihitung ulang', () => {
    const src = fixture.sourceChapter();
    const exported = exchange.exportTranslationMaterial(src, { lang: 'en' });
    exported.overlay.records.find(r => r.entryId === 'e_dlg1').text = 'Hello world.';

    const srcEdited = fixture.sourceChapter();
    srcEdited[1].text = 'Halo dunia yang sudah diedit.';
    const imported = exchange.importTranslation(srcEdited, exported.overlay, { lang: 'en' });

    // Format sah, tapi kesegaran bilang stale: dua boolean yang berbeda.
    assert.equal(imported.formatValid, true);
    assert.equal(recordByEntry(imported, 'e_dlg1').status, 'stale');
    assert.ok(imported.stats.stale >= 1);
    assert.ok(codes(imported).includes('TERJEMAHAN_STALE'));
    // Hash kiriman dibiarkan apa adanya: record masih memegang hash lama.
    assert.equal(exported.overlay.records.find(r => r.entryId === 'e_dlg1').sourceHash,
        overlay.sourceEntryHash(src[1]));
});

test('impor: pilihan diurutkan ulang di sumber menandai stale, bukan salah pasang', () => {
    const src = fixture.sourceChapter();
    const exported = exchange.exportTranslationMaterial(src, { lang: 'en' });
    exported.overlay.records.find(r => r.entryId === 'e_choice1').choices.forEach((c, i) => {
        c.text = ['Left', 'Right'][i];
    });
    const srcEdited = fixture.sourceChapter();
    srcEdited[3].choices.reverse();
    const imported = exchange.importTranslation(srcEdited, exported.overlay, { lang: 'en' });
    assert.equal(recordByEntry(imported, 'e_choice1').status, 'stale');
});

test('impor menolak field asing (jump/condition/command/extension) pada record dengan lokasi', () => {
    const src = [
        { type: 'dialogue', text: 'a', entryId: 'e_a' },
        { type: 'choice', text: 'q', choices: [{ text: 'x', jump: 'L' }], entryId: 'e_b' }
    ];
    const ov = { overlayFormatVersion: 1, lang: 'en', records: [
        { entryId: 'e_a', sourceHash: overlay.sourceEntryHash(src[0]), text: 'A',
            jump: 'lain', condition: { var: 'x' }, command: 'do', muatanExtension: { v: 1 } },
        { entryId: 'e_b', sourceHash: overlay.sourceEntryHash(src[1]), text: 'Q',
            choices: [{ text: 'X', jump: 'LAIN' }] }
    ] };
    const imported = exchange.importTranslation(src, ov, { lang: 'en' });

    assert.equal(imported.ready, false);
    assert.equal(imported.formatValid, false);
    const asing = imported.issues.filter(i => i.code === 'RECORD_FIELD_ASING');
    assert.deepEqual(asing.map(i => i.field).sort(), ['command', 'condition', 'jump', 'muatanExtension']);
    assert.ok(asing.every(i => i.entryId === 'e_a'), 'Diagnosis field asing membawa entryId.');
    assert.ok(codes(imported).includes('RECORD_OPSI_FIELD_ASING'));
    const opsiAsing = imported.issues.find(i => i.code === 'RECORD_OPSI_FIELD_ASING');
    assert.equal(opsiAsing.field, 'choices[0].jump');
});

test('impor: own key __proto__ pada record terlihat sebagai field asing, tanpa polusi prototype', () => {
    const src = [{ type: 'dialogue', text: 'a', entryId: 'e_pp' }];
    const ov = JSON.parse('{"overlayFormatVersion":1,"lang":"en","records":[' +
        '{"entryId":"e_pp","sourceHash":"' + overlay.sourceEntryHash(src[0]) + '","text":"A","__proto__":{"polusi":true}}]}');
    const imported = exchange.importTranslation(src, ov, { lang: 'en' });
    assert.equal(({}).polusi, undefined, 'Tidak boleh ada polusi prototype.');
    assert.ok(imported.issues.some(i => i.code === 'RECORD_FIELD_ASING' && i.field === '__proto__'),
        '__proto__ sebagai data harus terlihat di validasi, bukan lenyap.');
    assert.equal(imported.ready, false);
});

test('impor menolak bahasa yang diminta tidak cocok dengan envelope', () => {
    const src = fixture.sourceChapter();
    const exported = exchange.exportTranslationMaterial(src, { lang: 'en' });
    const imported = exchange.importTranslation(src, exported.overlay, { lang: 'fr' });
    assert.equal(imported.ready, false);
    assert.equal(imported.langMatch, false);
    assert.ok(codes(imported).includes('IMPORT_LANG_TIDAK_COCOK'));
});

test('impor menolak versi format asing dan bahasa yang diminta tidak sah', () => {
    const src = fixture.sourceChapter();
    const ov = fixture.validOverlay();
    ov.overlayFormatVersion = 999;
    const imported = exchange.importTranslation(src, ov, { lang: 'en' });
    assert.equal(imported.ready, false);
    assert.ok(codes(imported).includes('OVERLAY_VERSI_ASING'));

    assert.equal(exchange.importTranslation(src, fixture.validOverlay(), { lang: 'English' }).ready, false);
});

test('impor: string kosong yang disengaja dibedakan dari field absen', () => {
    const src = [{ type: 'dialogue', speaker: 'Rin', text: 'Diam.', entryId: 'e_empty' },
        { type: 'dialogue', speaker: 'Rin', text: 'Halo.', entryId: 'e_absent' }];
    const ov = fixture.overlayFor(src, [{ text: '' }, { speaker: 'R' }]);
    const imported = exchange.importTranslation(src, ov, { lang: 'en' });
    assert.equal(imported.ready, true);
    const composed = overlay.composeTranslation(src, ov);
    assert.equal(entryById(composed.entries, 'e_empty').text, '');
    assert.equal(entryById(composed.entries, 'e_absent').text, 'Halo.');
});

test('impor tidak memutasi input overlay maupun sumber', () => {
    const src = fixture.sourceChapter();
    const ov = fixture.validOverlay();
    const srcSnap = JSON.stringify(src);
    const ovSnap = JSON.stringify(ov);
    exchange.importTranslation(src, ov, { lang: 'en' });
    assert.equal(JSON.stringify(src), srcSnap);
    assert.equal(JSON.stringify(ov), ovSnap);
});

test('impor: input rusak ditolak sebagai format tidak sah, bukan lempar', () => {
    const src = fixture.sourceChapter();
    for (const bad of [null, [], 'bukan objek', { overlayFormatVersion: 1, lang: 'en', records: {} }]) {
        const imported = exchange.importTranslation(src, bad, { lang: 'en' });
        assert.equal(imported.ready, false);
        assert.equal(imported.formatValid, false);
    }
    // Sumber bukan array: tetap tidak siap, tanpa lempar.
    assert.equal(exchange.importTranslation('bukan array', fixture.validOverlay(), { lang: 'en' }).ready, false);
});

test('impor: duplikat entryId di overlay tidak dianggap siap', () => {
    const src = [{ type: 'dialogue', text: 'a', entryId: 'e_one' }];
    const ov = fixture.overlayFor(src, [{ text: 'A' }]);
    ov.records.push({ entryId: 'e_one', sourceHash: overlay.sourceEntryHash(src[0]), text: 'A lagi' });
    const imported = exchange.importTranslation(src, ov, { lang: 'en' });
    assert.equal(imported.ready, false);
    assert.ok(codes(imported).includes('RECORD_ENTRY_ID_BENTROK'));
});

test('impor: entryId record rusak atau sourceHash hilang membuat format tidak sah', () => {
    const src = [{ type: 'dialogue', text: 'a', entryId: 'e_ok1' },
        { type: 'dialogue', text: 'b', entryId: 'e_hash' }];
    const ov = { overlayFormatVersion: 1, lang: 'en', records: [
        { entryId: 'spasi di sini', sourceHash: overlay.sourceEntryHash(src[0]), text: 'A' },  // id rusak
        { entryId: 'e_hash', text: 'B' }                                                        // hash hilang
    ] };
    const imported = exchange.importTranslation(src, ov, { lang: 'en' });
    assert.equal(imported.ready, false);
    assert.equal(imported.formatValid, false);
    assert.ok(codes(imported).includes('RECORD_ENTRY_ID_RUSAK'));
    assert.ok(codes(imported).includes('RECORD_HASH_HILANG'));
});

test('impor: record orphan dilaporkan dan fallback C1 tetap', () => {
    const src = [{ type: 'dialogue', text: 'a', entryId: 'e_live' }];
    const ov = fixture.overlayFor(src, [{ text: 'A' }]);
    ov.records.push({ entryId: 'e_ghost', sourceHash: 'sha256-' + '0'.repeat(64), text: 'hantu' });
    const imported = exchange.importTranslation(src, ov, { lang: 'en' });
    assert.deepEqual(imported.orphans, [{ entryId: 'e_ghost' }]);
    assert.ok(imported.stats.orphan >= 1);
});

// ============================================================================
// Konversi legacy
// ============================================================================

const BASE_SRC = [
    { type: 'choice', text: 'Menyapa duluan?',
        choices: [{ text: 'Sapa', jump: 'akrab' }, { text: 'Diam', jump: 'kaku' }], entryId: 'e_c1' },
    { type: 'set_var', name: 'kepercayaan', op: '=', value: 1, entryId: 'e_sv1' },
    { type: 'dialogue', speaker: 'Rin', text: 'Selamat datang.', background: 'aman.png', entryId: 'e_d1' }
];
function legacyPositional() {
    return [
        { type: 'choice', text: 'Greet first?',
            choices: [{ text: 'Greet', jump: 'akrab' }, { text: 'Stay quiet', jump: 'kaku' }] },
        { type: 'set_var', name: 'kepercayaan', op: '=', value: 1 },
        { type: 'dialogue', speaker: 'Rin', text: 'Welcome.', background: 'aman.png' }
    ];
}

test('konversi legacy posisional sejajar: ok tetapi unverified dan wajib ditinjau', () => {
    const plan = exchange.planLegacyConversion(BASE_SRC, legacyPositional(), { lang: 'en' });
    assert.equal(plan.ok, true);
    assert.equal(plan.status, 'unverified');
    assert.equal(plan.requiresHumanReview, true);
    assert.equal(plan.matching, 'positional');
    assert.ok(codes(plan).includes('KONVERSI_UNVERIFIED'));
    // Hanya entri translatable jadi record (set_var dilewati).
    assert.deepEqual(plan.overlay.records.map(r => r.entryId), ['e_c1', 'e_d1']);
    assert.equal(plan.stats.skippedNoTranslatable, 1);

    // Overlay hasil memang C1 yang valid: komposisinya memasang teks legacy pada id
    // yang benar, alur tetap milik sumber.
    const composed = overlay.composeTranslation(BASE_SRC, plan.overlay);
    assert.equal(entryById(composed.entries, 'e_c1').text, 'Greet first?');
    assert.deepEqual(entryById(composed.entries, 'e_c1').choices.map(c => c.text), ['Greet', 'Stay quiet']);
    assert.deepEqual(entryById(composed.entries, 'e_c1').choices.map(c => c.jump), ['akrab', 'kaku']);
    assert.equal(entryById(composed.entries, 'e_d1').text, 'Welcome.');
});

test('konversi legacy tidak pernah menyatakan verified meski jumlah entri sama', () => {
    const plan = exchange.planLegacyConversion(BASE_SRC, legacyPositional(), { lang: 'en' });
    assert.notEqual(plan.status, 'verified');
    assert.equal(plan.status, 'unverified');
});

test('konversi legacy dengan id terjemahan yang cocok: matching explicit-id, tetap unverified', () => {
    const legacy = legacyPositional();
    legacy[0].entryId = 'e_c1';
    legacy[1].entryId = 'e_sv1';
    legacy[2].entryId = 'e_d1';
    const plan = exchange.planLegacyConversion(BASE_SRC, legacy, { lang: 'en' });
    assert.equal(plan.ok, true);
    assert.equal(plan.matching, 'explicit-id');
    assert.equal(plan.status, 'unverified');
});

test('konversi legacy menolak perubahan target pilihan (allowlist cerita)', () => {
    const legacy = legacyPositional();
    legacy[0].choices[0].jump = 'kaku';     // target diubah terjemahan
    const plan = exchange.planLegacyConversion(BASE_SRC, legacy, { lang: 'en' });
    assert.equal(plan.ok, false);
    assert.equal(plan.status, 'rejected');
    assert.equal(plan.overlay, null);
    assert.ok(codes(plan).includes('KONVERSI_ALLOWLIST'));
});

test('konversi legacy menolak perubahan nilai variabel dan aset', () => {
    const legacyVar = legacyPositional();
    legacyVar[1].value = 999;
    assert.equal(exchange.planLegacyConversion(BASE_SRC, legacyVar, { lang: 'en' }).ok, false);

    const legacyAset = legacyPositional();
    legacyAset[2].background = 'salah.png';
    const plan = exchange.planLegacyConversion(BASE_SRC, legacyAset, { lang: 'en' });
    assert.equal(plan.ok, false);
    assert.ok(codes(plan).includes('KONVERSI_ALLOWLIST'));
});

test('konversi legacy menolak id terjemahan yang berbeda dari sumber', () => {
    const legacy = legacyPositional();
    legacy[0].entryId = 'e_lain';
    legacy[1].entryId = 'e_sv1';
    legacy[2].entryId = 'e_d1';
    const plan = exchange.planLegacyConversion(BASE_SRC, legacy, { lang: 'en' });
    assert.equal(plan.ok, false);
    assert.ok(codes(plan).includes('KONVERSI_ID_TERJEMAHAN_BERBEDA'));
});

test('konversi legacy menolak dokumen setengah ber-id', () => {
    const legacy = legacyPositional();
    legacy[0].entryId = 'e_c1';              // hanya satu entri yang ber-id
    const plan = exchange.planLegacyConversion(BASE_SRC, legacy, { lang: 'en' });
    assert.equal(plan.ok, false);
    assert.ok(codes(plan).includes('KONVERSI_TERJEMAHAN_SETENGAH_BER_ID'));
});

test('konversi legacy menolak id terjemahan duplikat', () => {
    const legacy = legacyPositional();
    legacy[0].entryId = 'e_c1';
    legacy[1].entryId = 'e_c1';              // duplikat
    legacy[2].entryId = 'e_c1';
    const plan = exchange.planLegacyConversion(BASE_SRC, legacy, { lang: 'en' });
    assert.equal(plan.ok, false);
    assert.ok(codes(plan).includes('KONVERSI_ID_TERJEMAHAN_DUPLIKAT'));
});

test('konversi legacy menolak sumber yang entri translatable-nya tanpa id', () => {
    const src = JSON.parse(JSON.stringify(BASE_SRC));
    delete src[2].entryId;                   // dialog translatable kehilangan id
    const plan = exchange.planLegacyConversion(src, legacyPositional(), { lang: 'en' });
    assert.equal(plan.ok, false);
    assert.ok(codes(plan).includes('KONVERSI_SUMBER_TANPA_ID'));
});

test('konversi legacy menolak sumber dengan entryId duplikat', () => {
    const src = JSON.parse(JSON.stringify(BASE_SRC));
    src[2].entryId = 'e_c1';                 // bentrok identitas sumber
    const plan = exchange.planLegacyConversion(src, legacyPositional(), { lang: 'en' });
    assert.equal(plan.ok, false);
    assert.ok(codes(plan).includes('ENTRY_ID_BENTROK'));
});

test('konversi legacy menolak struktur yang tidak sejajar', () => {
    const legacyPendek = legacyPositional().slice(0, 2);
    const planPendek = exchange.planLegacyConversion(BASE_SRC, legacyPendek, { lang: 'en' });
    assert.equal(planPendek.ok, false);
    assert.ok(codes(planPendek).includes('KONVERSI_PARITY'));

    const legacyBedaTipe = legacyPositional();
    legacyBedaTipe[2].type = 'choice';
    const planTipe = exchange.planLegacyConversion(BASE_SRC, legacyBedaTipe, { lang: 'en' });
    assert.equal(planTipe.ok, false);
    assert.ok(codes(planTipe).includes('KONVERSI_PARITY'));
});

test('konversi legacy menolak kode bahasa tidak sah', () => {
    assert.equal(exchange.planLegacyConversion(BASE_SRC, legacyPositional(), { lang: 'English' }).ok, false);
    assert.ok(codes(exchange.planLegacyConversion(BASE_SRC, legacyPositional(), {})).includes('KONVERSI_LANG_TIDAK_SAH'));
});

test('konversi legacy tidak memutasi sumber maupun dokumen legacy', () => {
    const legacy = legacyPositional();
    const srcSnap = JSON.stringify(BASE_SRC);
    const legacySnap = JSON.stringify(legacy);
    const plan = exchange.planLegacyConversion(BASE_SRC, legacy, { lang: 'en' });
    plan.overlay.records[0].text = 'MUTASI';
    plan.overlay.records[0].choices[0].text = 'MUTASI';
    assert.equal(JSON.stringify(BASE_SRC), srcSnap);
    assert.equal(JSON.stringify(legacy), legacySnap);
});

// ============================================================================
// Regresi koreksi review C3
// R1 bentuk dokumen bukan sekadar parity, R2 null bukan identitas absen, dan
// R3 allowlist impor sampai ke envelope. Parity/allowlist cuma membandingkan
// sebagian field, jadi bentuk sumber/legacy divalidasi tersendiri sebelum
// menyusun kandidat; nilai entryId bukan-string milik data lain, bukan "belum
// ber-id" yang boleh ditimpa; dan key envelope di luar format C1 didiagnosis
// berlokasi, tidak diterima diam-diam lalu dibuang.
// ============================================================================

// Sumber satu entri choice, dipakai agar jumlah opsi tetap sejajar sehingga yang
// gagal benar-benar bentuk opsinya, bukan parity jumlah.
const R1_SRC = [{ type: 'choice', text: 'Pilih', choices: [{ text: 'Kiri', jump: 'kiri' }], entryId: 'e_c1' }];

test('R1 konversi menolak opsi [null] pada legacy sebagai bentuk rusak, bukan lolos parity', () => {
    const plan = exchange.planLegacyConversion(
        R1_SRC, [{ type: 'choice', text: 'Choose', choices: [null] }], { lang: 'en' });
    assert.equal(plan.ok, false);
    assert.equal(plan.status, 'rejected');
    // Tidak dinormalkan jadi slot kosong lalu diklaim siap: overlay tidak disusun.
    assert.equal(plan.overlay, null);
    const opsi = plan.issues.find(i => i.code === 'OPSI_BUKAN_OBJEK');
    assert.ok(opsi, 'Bentuk opsi rusak harus dilaporkan oleh validator produk.');
    assert.equal(opsi.doc, 'translation');
});

test('R1 konversi menolak opsi [null] pada sumber dengan lokasi dokumen', () => {
    const plan = exchange.planLegacyConversion(
        [{ type: 'choice', text: 'P', choices: [null], entryId: 'e_c1' }],
        [{ type: 'choice', text: 'C', choices: [{ text: 'L', jump: 'kiri' }] }], { lang: 'en' });
    assert.equal(plan.ok, false);
    const opsi = plan.issues.find(i => i.code === 'OPSI_BUKAN_OBJEK');
    assert.equal(opsi.doc, 'source');
});

test('R1 konversi menolak teks bukan string, tidak membuangnya diam-diam', () => {
    // Sumber: text angka. validateScript tidak memeriksa tipe teks, jadi ini yang
    // membuktikan pemeriksaan field terjemahan tambahan bekerja.
    const planSrc = exchange.planLegacyConversion(
        [{ type: 'dialogue', text: 42, entryId: 'e_d1' }],
        [{ type: 'dialogue', text: 'Hi' }], { lang: 'en' });
    assert.equal(planSrc.ok, false);
    assert.ok(codes(planSrc).includes('KONVERSI_FIELD_SUMBER_SALAH_BENTUK'));

    // Legacy: text angka pada sumber yang sah.
    const planLeg = exchange.planLegacyConversion(
        [{ type: 'dialogue', text: 'Halo', entryId: 'e_d1' }],
        [{ type: 'dialogue', text: 42 }], { lang: 'en' });
    assert.equal(planLeg.ok, false);
    assert.ok(codes(planLeg).includes('KONVERSI_FIELD_TERJEMAHAN_SALAH_BENTUK'));
});

test('R1 kontrol: dokumen yang sama dengan opsi sah tetap terkonversi (unverified)', () => {
    const plan = exchange.planLegacyConversion(
        R1_SRC, [{ type: 'choice', text: 'Choose', choices: [{ text: 'L', jump: 'kiri' }] }], { lang: 'en' });
    assert.equal(plan.ok, true);
    assert.equal(plan.status, 'unverified');
});

test('R1 ekspor tidak menyatakan siap bila field teks sumber rusak akan dibuang', () => {
    const res = exchange.exportTranslationMaterial(
        [{ type: 'dialogue', speaker: 'Rin', text: 42, entryId: 'e_d1' }], { lang: 'en' });
    assert.equal(res.ready, false);
    assert.equal(res.stats.blockedBadField, 1);
    assert.ok(codes(res).includes('EXPORT_FIELD_SUMBER_SALAH_BENTUK'));
    // _buildRecord memang membuang nilai bukan-string; yang dijaga di sini adalah
    // ekspor TIDAK menyatakan ready sambil teks itu hilang diam-diam.
    const rec = res.overlay.records.find(r => r.entryId === 'e_d1');
    assert.equal('text' in rec, false);
});

test('R2 konversi: entryId null milik legacy, bukan identitas absen yang boleh ditimpa', () => {
    const plan = exchange.planLegacyConversion(
        R1_SRC,
        [{ type: 'choice', entryId: null, text: 'Choose', choices: [{ text: 'L', jump: 'kiri' }] }], { lang: 'en' });
    assert.equal(plan.ok, false);
    const milikLain = plan.issues.find(i => i.code === 'KONVERSI_ID_TERJEMAHAN_MILIK_LAIN');
    assert.ok(milikLain, 'null tidak boleh dilewati seperti undefined.');
    assert.equal(milikLain.field, 'entryId');
    assert.equal(milikLain.index, 0);
});

test('R2 kontrol: entryId undefined pada API in-memory setara absen (posisional)', () => {
    // JSON tidak pernah menghasilkan undefined; ini kebijakan khusus objek in-memory
    // yang own key-nya bernilai undefined. Berbeda dari null di atas.
    const legacy = [{ type: 'choice', text: 'Choose', choices: [{ text: 'L', jump: 'kiri' }] }];
    Object.defineProperty(legacy[0], 'entryId',
        { value: undefined, enumerable: true, writable: true, configurable: true });
    const plan = exchange.planLegacyConversion(R1_SRC, legacy, { lang: 'en' });
    assert.equal(plan.ok, true);
    assert.equal(plan.matching, 'positional');
    assert.equal(plan.status, 'unverified');
});

test('R3 impor menolak field asing pada envelope (command) dengan lokasi envelope', () => {
    const src = fixture.sourceChapter();
    const env = Object.assign({ command: 'do' }, fixture.validOverlay());
    const imported = exchange.importTranslation(src, env, { lang: 'en' });
    assert.equal(imported.ready, false);
    assert.equal(imported.formatValid, false);
    const asing = imported.issues.find(i => i.code === 'ENVELOPE_FIELD_ASING');
    assert.ok(asing, 'Allowlist impor harus sampai ke key envelope, bukan berhenti di record.');
    assert.equal(asing.field, 'command');
});

test('R3 impor: own key __proto__ pada envelope terlihat asing, tanpa polusi prototype', () => {
    const src = fixture.sourceChapter();
    const env = JSON.parse(JSON.stringify(fixture.validOverlay()).replace('{', '{"__proto__":{"polusi":true},'));
    assert.ok(Object.hasOwn(env, '__proto__'), 'Own key __proto__ lahir dari JSON.parse sebagai data.');
    const imported = exchange.importTranslation(src, env, { lang: 'en' });
    assert.equal(({}).polusi, undefined, 'Tidak boleh ada polusi prototype.');
    assert.equal(imported.ready, false);
    assert.equal(imported.formatValid, false);
    assert.ok(imported.issues.some(i => i.code === 'ENVELOPE_FIELD_ASING' && i.field === '__proto__'));
});
