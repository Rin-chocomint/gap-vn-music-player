// VN-05 B tahap 2A: planner rename simbol.
//
// Yang diuji di sini bukan "apakah namanya ikut berganti". Mengganti nama
// deklarasi beserta semua referensi yang menyebutnya adalah bagian yang gampang,
// dan sebuah find-and-replace pun lulus. Yang mahal kalau salah ada di tiga
// tempat lain: referensi milik simbol LAIN yang ikut berpindah gara-gara nama
// baru itu, aturan batas blok di handleJump() yang membaca bentuk nama alih-alih
// hasil resolusi, dan dokumen yang dinyatakan siap padahal gerbang tulis produk
// akan menolaknya. Karena itu sebagian besar test di bawah memeriksa penolakan.
//
// Perbandingan perilaku lewat interpreter produk ada di rename-behaviour-parity.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { engineDir, fixturesDir } = require('./helpers/paths');

const { planSymbolRename, checkRenamePreconditions } =
    require(path.join(engineDir, 'rename-planner.js'));
const { contentRevision, ENTRY_ID_FIELD } = require(path.join(engineDir, 'story-identity.js'));
const { validateScript } = require(path.join(engineDir, 'schema-validator.js'));
const { lintScriptParity, lintTranslationFields } =
    require(path.join(engineDir, 'translation-parity.js'));
const { collectSymbols, collectReferences } = require(path.join(engineDir, 'story-navigation.js'));

function readFixture(name) {
    return JSON.parse(fs.readFileSync(path.join(fixturesDir, name), 'utf8'));
}

function issueCodes(plan) {
    return plan.issues.map(issue => issue.code);
}

function errorCodes(plan) {
    return plan.issues.filter(issue => issue.severity === 'error').map(issue => issue.code);
}

function deepFreeze(value) {
    if (value && typeof value === 'object') {
        Object.getOwnPropertyNames(value).forEach(key => deepFreeze(value[key]));
        Object.freeze(value);
    }
    return value;
}

// Ringkasan "referensi ini mendarat di mana" untuk seluruh dokumen. Dipakai
// sebagai pembanding sebelum/sesudah pada tingkat modul; pembuktian lewat
// interpreter ada di berkas parity.
function destinationMap(script) {
    const symbols = collectSymbols(script);
    return collectReferences(script, symbols).references.map(reference =>
        reference.entryIndex + '|' + reference.field + ' -> ' +
        reference.resolution.status + '@' + reference.resolution.index);
}

// ============================================================================
// 1. Kasus dasar: label, sub-label, phase, kedua prefix, nama phase telanjang
// ============================================================================

test('rename label biasa mengganti deklarasi dan referensi yang terikat saja', () => {
    const script = readFixture('rename-simbol.json');
    const plan = planSymbolRename({
        script,
        selection: { kind: 'label', index: 4, name: 'Kota' },
        newName: 'Ibukota'
    });

    assert.equal(plan.status, 'siap');
    assert.equal(plan.safeToApply, true);
    assert.deepEqual(errorCodes(plan), []);

    assert.equal(plan.candidate.script[4].name, 'Ibukota');
    assert.equal(plan.candidate.script[2].target, 'Ibukota',
        'Jump yang terikat ke label itu harus ikut.');
    assert.equal(plan.candidate.script[13].name, 'KotaBesar',
        'Label lain yang cuma berawalan mirip tidak boleh tersentuh.');
    assert.equal(plan.candidate.script[6].choices[2].jump, 'KotaBesar',
        'Referensi ke label berawalan mirip juga tidak boleh tersentuh.');
});

test('rename phase ikut lewat kedua prefix dan lewat nama telanjang', () => {
    // Tiga bentuk penyebutan yang semuanya sah bagi resolver, dan semuanya harus
    // ikut. Yang berprefix WAJIB tetap membawa prefiksnya masing-masing: cuma
    // `fase:` yang dibaca handleJump() sebagai jump penutup blok, jadi
    // menyeragamkannya menjadi satu bentuk menggeser batas blok label.
    const script = [
        { type: 'phase', name: 'Awal' },
        { type: 'dialogue', text: 'mulai' },
        { type: 'choice', text: 'ke mana', choices: [
            { text: 'a', jump: 'fase:Penutup' },
            { text: 'b', jump: 'phase:Penutup' },
            { text: 'c', jump: 'Penutup' }
        ] },
        { type: 'phase', name: 'Penutup' },
        { type: 'dialogue', text: 'selesai' }
    ];
    const plan = planSymbolRename({
        script,
        selection: { kind: 'phase', index: 3, name: 'Penutup' },
        newName: 'Akhir'
    });

    assert.equal(plan.status, 'siap');
    assert.deepEqual(plan.candidate.script[2].choices.map(o => o.jump),
        ['fase:Akhir', 'phase:Akhir', 'Akhir']);
    assert.equal(plan.verification, 'terverifikasi-penuh');
});

test('rename sub-label tidak menyentuh induk maupun saudaranya', () => {
    const script = readFixture('rename-simbol.json');
    const plan = planSymbolRename({
        script,
        selection: { kind: 'label', index: 8, name: 'Kota.Pasar' },
        newName: 'Kota.Alun'
    });

    assert.equal(plan.status, 'siap');
    assert.deepEqual(plan.declarationMap.map(d => d.from + '>' + d.to),
        ['Kota.Pasar>Kota.Alun', 'Kota.Pasar.Los>Kota.Alun.Los']);
    assert.equal(plan.candidate.script[4].name, 'Kota', 'Induknya tidak ikut berganti nama.');
    assert.equal(plan.candidate.script[6].choices[0].jump, 'Kota.Alun');
    assert.equal(plan.candidate.script[6].choices[1].jump, 'Kota.Alun.Los');
});

test('memindahkan sub-label ke induk lain ditolak sebagai pemindahan struktur', () => {
    const script = readFixture('rename-simbol.json');
    const plan = planSymbolRename({
        script,
        selection: { kind: 'label', index: 8, name: 'Kota.Pasar' },
        newName: 'KotaBesar.Pasar'
    });

    assert.equal(plan.status, 'tidak-aman');
    assert.equal(plan.candidate, null);
    assert.deepEqual(errorCodes(plan), ['INDUK_BERPINDAH']);
});

test('label biasa tidak boleh dijadikan sub-label lewat rename', () => {
    const script = readFixture('rename-simbol.json');
    const plan = planSymbolRename({
        script,
        selection: { kind: 'label', index: 13, name: 'KotaBesar' },
        newName: 'Kota.Besar'
    });

    assert.equal(plan.status, 'tidak-aman');
    assert.deepEqual(errorCodes(plan), ['STRUKTUR_BERUBAH']);
});

// ============================================================================
// 2. Keturunan bertingkat
// ============================================================================

test('rename induk membawa seluruh keturunan bertingkat sebagai satu unit', () => {
    const script = [
        { type: 'label', name: 'A' },
        { type: 'dialogue', text: 'a' },
        { type: 'label', name: 'A.X' },
        { type: 'dialogue', text: 'ax' },
        { type: 'label', name: 'A.X.Y' },
        { type: 'dialogue', text: 'axy' },
        { type: 'label', name: 'AB' },
        { type: 'dialogue', text: 'ab' },
        { type: 'label', name: 'AB.X' },
        { type: 'dialogue', text: 'abx' },
        { type: 'choice', text: 'p', choices: [
            { text: '1', jump: 'A' }, { text: '2', jump: 'A.X' },
            { text: '3', jump: 'A.X.Y' }, { text: '4', jump: 'AB' },
            { text: '5', jump: 'AB.X' }
        ] }
    ];
    const plan = planSymbolRename({
        script, selection: { kind: 'label', index: 0, name: 'A' }, newName: 'Z'
    });

    assert.equal(plan.status, 'siap');
    assert.deepEqual(plan.declarationMap.map(d => d.from + '>' + d.to),
        ['A>Z', 'A.X>Z.X', 'A.X.Y>Z.X.Y']);
    assert.deepEqual(plan.candidate.script[10].choices.map(o => o.jump),
        ['Z', 'Z.X', 'Z.X.Y', 'AB', 'AB.X'],
        '`AB` dan `AB.X` bukan keturunan `A`, jadi keduanya harus utuh.');
});

test('bentrok pada salah satu keturunan membatalkan seluruh rencana', () => {
    // `A` menjadi `B` membuat `A.X` menjadi `B.X`, dan `B.X` sudah ada. Yang
    // dibatalkan seluruh rencananya, bukan cuma keturunan yang bentrok: menerapkan
    // sisanya meninggalkan induk bernama baru dengan keturunan bernama lama.
    const script = [
        { type: 'label', name: 'A' }, { type: 'dialogue', text: 'a' },
        { type: 'label', name: 'A.X' }, { type: 'dialogue', text: 'ax' },
        { type: 'label', name: 'B.X' }, { type: 'dialogue', text: 'bx' }
    ];
    const plan = planSymbolRename({
        script, selection: { kind: 'label', index: 0, name: 'A' }, newName: 'B'
    });

    assert.equal(plan.status, 'tidak-aman');
    assert.equal(plan.candidate, null);
    assert.ok(errorCodes(plan).includes('HIERARKI_BERGESER'),
        'Nama baru itu membuat `B.X` menjadi keturunan blok yang di-rename.');
});

// ============================================================================
// 3. Bentrok dan pembajakan referensi
// ============================================================================

test('rename yang membajak referensi ke phase ditolak, termasuk yang tidak diedit', () => {
    // Contoh wajib dari instruksi. Semua referensi ke `Lama` memang diperbarui
    // dengan benar, dan justru pilihan yang menuju `Baru` sejak semula itulah yang
    // diam-diam berpindah dari phase ke label. Membuktikan target yang diedit
    // masih berstatus `found` tidak akan pernah menangkap ini.
    const script = [
        { type: 'phase', name: 'Awal' },
        { type: 'label', name: 'Lama' },
        { type: 'dialogue', text: 'di label lama' },
        { type: 'choice', text: 'pilih', choices: [
            { text: 'a', jump: 'Lama' },
            { text: 'b', jump: 'Baru' }
        ] },
        { type: 'phase', name: 'Baru' },
        { type: 'dialogue', text: 'di phase baru' }
    ];
    const plan = planSymbolRename({
        script, selection: { kind: 'label', index: 1, name: 'Lama' }, newName: 'Baru'
    });

    assert.equal(plan.status, 'tidak-aman');
    assert.equal(plan.candidate, null);

    const moved = plan.issues.find(issue => issue.code === 'REFERENSI_BERPINDAH');
    assert.ok(moved, 'Pembajakannya harus disebut, bukan cuma ditolak.');
    assert.equal(moved.field, 'choices[1].jump',
        'Yang berpindah adalah referensi yang tidak ikut diedit sama sekali.');
    assert.match(moved.message, /entri nomor 4 sebelum rename, tetapi entri nomor 1 sesudahnya/);
});

test('nama baru yang menduplikasi label lain ditolak', () => {
    const script = [
        { type: 'label', name: 'A' }, { type: 'dialogue', text: 'a' },
        { type: 'label', name: 'B' }, { type: 'dialogue', text: 'b' },
        { type: 'jump', target: 'B' }
    ];
    const plan = planSymbolRename({
        script, selection: { kind: 'label', index: 0, name: 'A' }, newName: 'B'
    });

    assert.equal(plan.status, 'tidak-aman');
    assert.ok(errorCodes(plan).includes('NAMA_BARU_TIDAK_DAPAT_DITUJU'));
    assert.ok(errorCodes(plan).includes('REFERENSI_BERPINDAH'));
});

test('rename tidak boleh menghidupkan referensi yang sebelumnya hilang', () => {
    const script = [
        { type: 'label', name: 'A' }, { type: 'dialogue', text: 'a' },
        { type: 'jump', target: 'C' }
    ];
    const plan = planSymbolRename({
        script, selection: { kind: 'label', index: 0, name: 'A' }, newName: 'C'
    });

    assert.equal(plan.status, 'tidak-aman');
    const moved = plan.issues.find(issue => issue.code === 'REFERENSI_BERPINDAH');
    assert.match(moved.message, /tempat yang tidak ada sebelum rename/);
});

test('label yang menutupi phase bernama sama tetap dilaporkan walau rencananya sah', () => {
    // Nama telanjang selalu memilih label. Selama tidak ada referensi telanjang
    // ke phase itu, tidak ada yang berpindah, jadi rencananya sah. Yang tidak
    // boleh adalah membiarkannya lewat tanpa sepatah kata pun.
    const script = [
        { type: 'phase', name: 'Awal' },
        { type: 'label', name: 'Lama' },
        { type: 'dialogue', text: 'x' },
        { type: 'jump', target: 'Lama' },
        { type: 'phase', name: 'Baru' },
        { type: 'dialogue', text: 'y' }
    ];
    const plan = planSymbolRename({
        script, selection: { kind: 'label', index: 1, name: 'Lama' }, newName: 'Baru'
    });

    assert.equal(plan.status, 'siap');
    assert.deepEqual(issueCodes(plan), ['NAMA_BARU_MENUTUPI_PHASE']);
    assert.equal(plan.issues[0].severity, 'warning');
});

// ============================================================================
// 4. Pilihan yang tidak dapat dipercaya
// ============================================================================

test('lokasi pilihan yang tidak cocok lagi menolak rencana', () => {
    const script = readFixture('rename-simbol.json');
    const plan = planSymbolRename({
        script,
        selection: { kind: 'label', index: 13, name: 'Kota' },
        newName: 'Ibukota'
    });

    assert.equal(plan.status, 'tidak-aman');
    assert.deepEqual(errorCodes(plan), ['SIMBOL_ASAL_TIDAK_COCOK']);
});

test('memilih satu dari dua label bernama sama memakai lokasinya, bukan namanya', () => {
    // Naskah dengan label duplikat memang sudah bermasalah, tetapi planner tidak
    // boleh menambah masalah baru dengan memilih sendiri yang mana. Rename satu
    // di antaranya menggeser tujuan referensi yang menyebut nama itu, karena
    // runtime memakai kandidat PERTAMA, jadi jawabannya penolakan.
    const script = [
        { type: 'label', name: 'A' }, { type: 'dialogue', text: 'pertama' },
        { type: 'label', name: 'A' }, { type: 'dialogue', text: 'kedua' },
        { type: 'jump', target: 'A' }
    ];
    const first = planSymbolRename({
        script, selection: { kind: 'label', index: 0, name: 'A' }, newName: 'Z'
    });
    assert.equal(first.status, 'tidak-aman');
    assert.ok(errorCodes(first).includes('REFERENSI_BERPINDAH'),
        'Menghilangkan duplikat pertama memindahkan tujuan ke duplikat kedua.');

    const second = planSymbolRename({
        script, selection: { kind: 'label', index: 2, name: 'A' }, newName: 'Z'
    });
    assert.equal(second.status, 'tidak-aman');
    assert.ok(errorCodes(second).includes('REFERENSI_BERPINDAH'),
        'Duplikat kedua pun begitu: statusnya berubah dari ambigu menjadi pasti.');
});

test('revisi dasar yang sudah bergeser menolak rencana sebelum apa pun disusun', () => {
    const script = readFixture('rename-simbol.json');
    const plan = planSymbolRename({
        script,
        selection: { kind: 'label', index: 4, name: 'Kota' },
        newName: 'Ibukota',
        expectedSourceRevision: 'sha256-bukan-revisi-naskah-ini'
    });

    assert.equal(plan.status, 'tidak-aman');
    assert.deepEqual(errorCodes(plan), ['RENCANA_DASAR_BASI']);
    assert.equal(plan.candidate, null);
});

test('revisi dasar yang cocok diterima, dan revisi konten mengabaikan format berkas', () => {
    const script = readFixture('rename-simbol.json');
    const revision = contentRevision(script);
    const plan = planSymbolRename({
        script,
        selection: { kind: 'label', index: 4, name: 'Kota' },
        newName: 'Ibukota',
        expectedSourceRevision: revision
    });

    assert.equal(plan.status, 'siap');
    assert.equal(plan.revisions.source, revision);
    assert.notEqual(plan.revisions.candidate, revision, 'Kandidatnya memang isi yang berbeda.');
    assert.equal(plan.preconditions.contentOnly, true,
        'Revisi konten bukan revisi byte, dan rencana ini harus mengatakannya sendiri.');
});

test('prasyarat menolak dokumen yang berubah dan daftar bahasa yang bergeser', () => {
    const script = readFixture('rename-simbol.json');
    const en = readFixture('rename-simbol.en.json');
    const plan = planSymbolRename({
        script, translations: { en },
        selection: { kind: 'label', index: 4, name: 'Kota' },
        newName: 'Ibukota'
    });
    assert.equal(plan.safeToApply, true);

    assert.equal(checkRenamePreconditions(plan, { script, translations: { en } }).ok, true,
        'Kontrolnya: keadaan yang tidak berubah harus lolos.');

    const shiftedScript = readFixture('rename-simbol.json');
    shiftedScript[1].text = 'MULAI, disunting orang lain';
    const changed = checkRenamePreconditions(plan, { script: shiftedScript, translations: { en } });
    assert.equal(changed.ok, false);
    assert.deepEqual(changed.issues.map(i => i.code), ['DOKUMEN_BERUBAH']);

    const missingLanguage = checkRenamePreconditions(plan, { script, translations: {} });
    assert.equal(missingLanguage.ok, false);
    assert.deepEqual(missingLanguage.issues.map(i => i.code),
        ['DOKUMEN_TIDAK_DIBACA', 'DAFTAR_BAHASA_BERUBAH']);

    const addedLanguage = checkRenamePreconditions(plan,
        { script, translations: { en, ja: readFixture('rename-simbol.en.json') } });
    assert.equal(addedLanguage.ok, false, 'Bahasa BARU sama berbahayanya dengan bahasa hilang: ' +
        'berkasnya tidak ikut rencana ini, jadi ia akan tertinggal memakai nama lama.');
    assert.deepEqual(addedLanguage.issues.map(i => i.code), ['DAFTAR_BAHASA_BERUBAH']);
});

test('rencana yang belum aman tidak pernah lolos pemeriksaan prasyarat', () => {
    const script = readFixture('rename-simbol.json');
    const rejected = planSymbolRename({
        script, selection: { kind: 'label', index: 4, name: 'Kota' }, newName: '##EXIT_LABEL##'
    });
    const result = checkRenamePreconditions(rejected, { script });
    assert.equal(result.ok, false);
    assert.deepEqual(result.issues.map(i => i.code), ['RENCANA_BELUM_AMAN']);
});

// ============================================================================
// 5. `##CUSTOM##` versus enam perintah resmi
// ============================================================================

test('nama baru yang berupa perintah resmi ditolak karena tidak akan pernah dituju', () => {
    const script = readFixture('rename-simbol.json');
    const officialCommands = ['##CONTINUE_PARENT##', '##EXIT_SUB_LABEL##',
        '##CONTINUE_PARENT_FLOW##', '##FINISH_PARENT##', '##EXIT_LABEL##', '##SKIP_ALL_LABEL##'];

    officialCommands.forEach((command) => {
        const plan = planSymbolRename({
            script, selection: { kind: 'label', index: 13, name: 'KotaBesar' }, newName: command
        });
        assert.equal(plan.status, 'tidak-aman', command + ' harus ditolak.');
        assert.ok(errorCodes(plan).includes('NAMA_BARU_PERINTAH_RESMI'), command);
    });
});

test('label bernama ##CUSTOM## tetap nama biasa dan boleh diganti namanya', () => {
    // Ia bukan perintah, jadi ia memang dapat dituju. Yang tidak boleh adalah
    // rename yang menukar bentuknya: tujuan berbentuk `##...##` di dalam entri
    // jump dibaca sebagai penutup blok oleh tiga perintah batas blok.
    const script = readFixture('rename-simbol.json');
    const plan = planSymbolRename({
        script, selection: { kind: 'label', index: 16, name: '##CUSTOM##' }, newName: 'Kustom'
    });

    assert.equal(plan.status, 'tidak-aman');
    const shapeIssue = plan.issues.find(issue => issue.code === 'BENTUK_PERINTAH_BERUBAH');
    assert.ok(shapeIssue, 'Penukaran bentuk harus punya diagnosisnya sendiri.');
    assert.equal(shapeIssue.field, 'choices[5].jump');
});

test('nama biasa tidak boleh diubah menjadi berbentuk perintah', () => {
    const script = [
        { type: 'phase', name: 'Awal' },
        { type: 'label', name: 'Lama' },
        { type: 'dialogue', text: 'x' },
        { type: 'jump', target: 'Lama' }
    ];
    const plan = planSymbolRename({
        script, selection: { kind: 'label', index: 1, name: 'Lama' }, newName: '##KUSTOM##'
    });

    assert.equal(plan.status, 'tidak-aman');
    assert.ok(errorCodes(plan).includes('BENTUK_PERINTAH_BERUBAH'));
    assert.ok(errorCodes(plan).includes('BATAS_BLOK_BERGESER'),
        'Jump itu kini terbaca sebagai penutup blok, dan itu mengubah ke mana ' +
        '##FINISH_PARENT## membawa cerita.');
});

test('label bernama ##CUSTOM## tanpa referensi mana pun boleh diganti namanya', () => {
    // Kontrol untuk test di atas: yang menolak bukan bentuk namanya sendiri,
    // melainkan referensi yang ikut berubah bentuk.
    const script = [
        { type: 'phase', name: 'Awal' },
        { type: 'dialogue', text: 'x' },
        { type: 'label', name: '##CUSTOM##' },
        { type: 'dialogue', text: 'y' }
    ];
    const plan = planSymbolRename({
        script, selection: { kind: 'label', index: 2, name: '##CUSTOM##' }, newName: 'Kustom'
    });

    assert.equal(plan.status, 'siap');
    assert.equal(plan.candidate.script[2].name, 'Kustom');
});

test('rename tidak menyentuh referensi yang nilainya perintah resmi', () => {
    const script = readFixture('rename-simbol.json');
    const plan = planSymbolRename({
        script, selection: { kind: 'label', index: 4, name: 'Kota' }, newName: 'Ibukota'
    });

    assert.equal(plan.candidate.script[6].choices[6].jump, '##EXIT_LABEL##');
    const command = plan.references.preserved
        .find(r => r.entryIndex === 6 && r.field === 'choices[6].jump');
    assert.equal(command.status, 'special');
});

// ============================================================================
// 6. Target dinamis
// ============================================================================

test('fallback statis di balik targetVar ikut rencana, bagian dinamisnya tidak', () => {
    const script = readFixture('rename-simbol.json');
    const plan = planSymbolRename({
        script, selection: { kind: 'label', index: 4, name: 'Kota' }, newName: 'Ibukota'
    });

    assert.equal(plan.candidate.script[15].target, 'Ibukota',
        'Core memakai `target` begitu variabelnya kosong, jadi fallback yang terikat ikut.');
    assert.equal(plan.candidate.script[15].targetVar, 'tujuanDinamis',
        'Nama variabelnya bukan nama simbol dan tidak boleh disentuh.');
    assert.deepEqual(plan.candidate.script[18].targetConcat, ['Kota', '.Pasar'],
        'Potongan concat tidak boleh diubah lewat pencarian teks.');
});

test('rencana dengan target dinamis tidak pernah mengaku terverifikasi penuh', () => {
    const script = readFixture('rename-simbol.json');
    const plan = planSymbolRename({
        script, selection: { kind: 'label', index: 4, name: 'Kota' }, newName: 'Ibukota'
    });

    assert.equal(plan.status, 'siap');
    assert.equal(plan.verification, 'ada-yang-tidak-dapat-dipastikan');
    assert.deepEqual(
        plan.references.unverifiable.map(r => r.entryIndex + '|' + r.field),
        ['15|targetVar', '18|targetConcat']);
    assert.ok(plan.references.unverifiable.every(r => typeof r.reason === 'string' && r.reason));
    assert.ok(plan.limits.some(limit => /extension/.test(limit)),
        'Batas yang tidak dapat dihitung sama sekali tetap harus disebut.');
});

test('potongan concat yang berbunyi persis nama lama dihitung sebagai kandidat, bukan bukti', () => {
    const script = readFixture('rename-simbol.json');
    const plan = planSymbolRename({
        script, selection: { kind: 'label', index: 4, name: 'Kota' }, newName: 'Ibukota'
    });

    const concat = plan.references.unverifiable.find(r => r.field === 'targetConcat');
    assert.deepEqual(concat.literalMatches, ['Kota']);
    assert.deepEqual(plan.candidate.script[18].targetConcat, ['Kota', '.Pasar'],
        'Dihitung bukan berarti diubah.');
});

test('penyebutan nama di data extension tidak dihitung sebagai referensi', () => {
    // Batasnya harus ditulis sesuai kenyataan. Data extension TIDAK dipindai,
    // tidak muncul di `unverifiable`, dan tidak menurunkan `verification`. Yang
    // ada cuma satu catatan tetap di `limits`, dan itu memang sengaja: memindai
    // seluruh string lalu menyebutnya referensi akan membuat rename mengganti
    // kalimat cerita yang kebetulan sama dengan nama label.
    const script = [
        { type: 'label', name: 'A' },
        { type: 'dialogue', text: 'A', extensionData: { tujuanFavorit: 'A' } },
        { type: 'jump', target: 'A' }
    ];
    const plan = planSymbolRename({
        script, selection: { kind: 'label', index: 0, name: 'A' }, newName: 'Z'
    });

    assert.equal(plan.verification, 'terverifikasi-penuh',
        'Tanpa target dinamis, tidak ada yang menurunkan tingkat verifikasi.');
    assert.deepEqual(plan.references.unverifiable, []);
    assert.deepEqual(plan.candidate.script[1].extensionData, { tujuanFavorit: 'A' },
        'Data extension tidak disentuh sama sekali.');
    assert.equal(plan.candidate.script[1].text, 'A', 'Teks cerita juga tidak.');
    assert.ok(plan.limits.some(limit => /extension/.test(limit)),
        'Yang tersisa cuma catatan tetap bahwa jangkauannya memang tidak sampai ke sana.');
});

test('naskah tanpa target dinamis sama sekali dinyatakan terverifikasi penuh', () => {
    const script = [
        { type: 'label', name: 'A' }, { type: 'dialogue', text: 'a' },
        { type: 'jump', target: 'A' }
    ];
    const plan = planSymbolRename({
        script, selection: { kind: 'label', index: 0, name: 'A' }, newName: 'Z'
    });

    assert.equal(plan.verification, 'terverifikasi-penuh');
    assert.deepEqual(plan.references.unverifiable, []);
});

// ============================================================================
// 7. Terjemahan
// ============================================================================

test('seluruh dokumen bahasa ikut satu rencana yang sama', () => {
    const script = readFixture('rename-simbol.json');
    const en = readFixture('rename-simbol.en.json');
    const plan = planSymbolRename({
        script, translations: { en },
        selection: { kind: 'label', index: 4, name: 'Kota' },
        newName: 'Ibukota'
    });

    assert.equal(plan.status, 'siap');
    assert.equal(plan.candidate.translations.en[4].name, 'Ibukota');
    assert.equal(plan.candidate.translations.en[2].target, 'Ibukota');
    assert.equal(plan.candidate.translations.en[6].choices[0].jump, 'Ibukota.Pasar');
    assert.equal(plan.candidate.translations.en[9].text, '[EN] DI-PASAR',
        'Teks terjemahan tidak boleh ikut tergeser.');
    assert.equal(plan.candidate.translations.en[9].speaker, 'Narrator');

    // Tujuan yang sama persis di kedua dokumen. Kalau bukan, pemain bahasa itu
    // pergi ke cabang cerita yang lain tanpa satu pun tanda di editor.
    assert.deepEqual(destinationMap(plan.candidate.translations.en),
        destinationMap(plan.candidate.script));
});

test('terjemahan yang tidak sejajar menolak seluruh rencana, bukan cuma bahasanya', () => {
    const script = readFixture('rename-simbol.json');
    const en = readFixture('rename-simbol.en.json');
    en.splice(3, 1);

    const plan = planSymbolRename({
        script, translations: { en },
        selection: { kind: 'label', index: 4, name: 'Kota' },
        newName: 'Ibukota'
    });

    assert.equal(plan.status, 'tidak-aman');
    assert.equal(plan.candidate, null, 'Kandidat naskah dasarnya pun tidak boleh ditawarkan: ' +
        'menerapkan sebagian berarti dua bahasa berakhir dengan tujuan yang berbeda.');
    assert.deepEqual(errorCodes(plan), ['TERJEMAHAN_TIDAK_SEJAJAR']);
});

test('terjemahan yang jump-nya sudah menyimpang ditolak, tidak disamakan diam-diam', () => {
    // Ini yang paling berbahaya kalau lolos: penyimpangan yang tadinya masih bisa
    // dilihat lint akan disamakan oleh rename, lalu berubah menjadi keadaan yang
    // tampak sudah disahkan.
    const script = readFixture('rename-simbol.json');
    const en = readFixture('rename-simbol.en.json');
    en[2].target = 'KotaBesar';

    const plan = planSymbolRename({
        script, translations: { en },
        selection: { kind: 'label', index: 4, name: 'Kota' },
        newName: 'Ibukota'
    });

    assert.equal(plan.status, 'tidak-aman');
    assert.deepEqual(errorCodes(plan), ['TERJEMAHAN_MENGUBAH_ALUR']);
});

test('parity dan allowlist diperiksa lagi sesudah rename', () => {
    const script = readFixture('rename-simbol.json');
    const en = readFixture('rename-simbol.en.json');
    const plan = planSymbolRename({
        script, translations: { en },
        selection: { kind: 'label', index: 4, name: 'Kota' },
        newName: 'Ibukota'
    });

    assert.deepEqual(
        lintScriptParity(plan.candidate.script, plan.candidate.translations.en), []);
    assert.deepEqual(
        lintTranslationFields(plan.candidate.script, plan.candidate.translations.en), []);
});

test('terjemahan yang bukan array menolak rencana', () => {
    const script = readFixture('rename-simbol.json');
    const plan = planSymbolRename({
        script, translations: { en: { bukan: 'array' } },
        selection: { kind: 'label', index: 4, name: 'Kota' },
        newName: 'Ibukota'
    });

    assert.equal(plan.status, 'tidak-aman');
    assert.deepEqual(errorCodes(plan), ['TERJEMAHAN_BUKAN_ARRAY']);
});

// ============================================================================
// 8. Keutuhan data
// ============================================================================

test('input tidak pernah dimutasi, bahkan yang dibekukan', () => {
    const script = deepFreeze(readFixture('rename-simbol.json'));
    const en = deepFreeze(readFixture('rename-simbol.en.json'));
    const before = JSON.stringify(script);

    const plan = planSymbolRename({
        script, translations: { en },
        selection: { kind: 'label', index: 4, name: 'Kota' },
        newName: 'Ibukota'
    });

    assert.equal(plan.status, 'siap');
    assert.equal(JSON.stringify(script), before);
    assert.equal(script[4].name, 'Kota');
    assert.equal(en[4].name, 'Kota');
});

test('kandidat tidak berbagi satu pun objek bersarang dengan input', () => {
    const script = readFixture('rename-simbol.json');
    const en = readFixture('rename-simbol.en.json');
    const plan = planSymbolRename({
        script, translations: { en },
        selection: { kind: 'label', index: 4, name: 'Kota' },
        newName: 'Ibukota'
    });

    assert.notEqual(plan.candidate.script, script);
    assert.notEqual(plan.candidate.script[9], script[9]);
    assert.notEqual(plan.candidate.script[9].muatanExtension, script[9].muatanExtension);
    assert.notEqual(plan.candidate.script[9].muatanExtension.data, script[9].muatanExtension.data);
    assert.notEqual(plan.candidate.script[6].choices[0], script[6].choices[0]);
    assert.notEqual(plan.candidate.translations.en[6].choices, en[6].choices);

    // Menyunting kandidat tidak boleh terasa di sumbernya.
    plan.candidate.script[9].muatanExtension.data.push(99);
    assert.deepEqual(script[9].muatanExtension.data, [1, 2, 3]);
});

test('field asing, ID yang sudah ada, dan own property JSON __proto__ tetap utuh', () => {
    // `__proto__` bukan sekadar keanehan. Ia satu-satunya kunci yang hilang begitu
    // sebuah entri dirakit ulang dengan Object.assign, dan entri extension boleh
    // menyimpan datanya di situ. Kandidat di modul ini karena itu disunting DI
    // TEMPAT pada salinan JSON, tidak pernah dirakit ulang.
    const script = JSON.parse(`[
        { "type": "label", "name": "A", "entryId": "e_0000000000000001" },
        { "type": "dialogue", "text": "a", "entryId": "e_0000000000000002",
          "__proto__": { "milik": "extension" }, "medanAsing": { "dalam": [1, 2] } },
        { "type": "jump", "target": "A", "entryId": "e_0000000000000003" }
    ]`);
    assert.ok(Object.prototype.hasOwnProperty.call(script[1], '__proto__'),
        'Prasyarat: fixture ini memang membawa own property __proto__.');

    const plan = planSymbolRename({
        script, selection: { kind: 'label', index: 0, name: 'A', entryId: 'e_0000000000000001' },
        newName: 'Z'
    });

    assert.equal(plan.status, 'siap');
    const entry = plan.candidate.script[1];
    assert.ok(Object.prototype.hasOwnProperty.call(entry, '__proto__'),
        'Kunci __proto__ milik extension harus selamat di kandidat.');
    assert.deepEqual(Object.getOwnPropertyDescriptor(entry, '__proto__').value,
        { milik: 'extension' });
    assert.deepEqual(entry.medanAsing, { dalam: [1, 2] });

    assert.deepEqual(plan.candidate.script.map(e => e[ENTRY_ID_FIELD]),
        ['e_0000000000000001', 'e_0000000000000002', 'e_0000000000000003'],
        'Identitas yang sudah ada dipertahankan apa adanya.');
    assert.equal(plan.declarationMap[0].entryId, 'e_0000000000000001');
});

test('planner tidak membuat identitas pada naskah legacy', () => {
    const script = readFixture('rename-simbol.json');
    assert.ok(script.every(entry => entry[ENTRY_ID_FIELD] === undefined),
        'Prasyarat: fixture ini memang legacy tanpa satu pun ID.');

    const plan = planSymbolRename({
        script, selection: { kind: 'label', index: 4, name: 'Kota' }, newName: 'Ibukota'
    });

    assert.equal(plan.status, 'siap');
    assert.ok(plan.candidate.script.every(entry => entry[ENTRY_ID_FIELD] === undefined),
        'Rename bukan alasan memasang identitas. Itu paket A dan C, dan keduanya ' +
        'punya kebijakannya sendiri.');
    assert.equal(plan.declarationMap[0].entryId, null);
});

test('identitas yang dipilih harus cocok, bukan sekadar namanya', () => {
    const script = JSON.parse(`[
        { "type": "label", "name": "A", "entryId": "e_0000000000000001" },
        { "type": "dialogue", "text": "a" }
    ]`);
    const plan = planSymbolRename({
        script,
        selection: { kind: 'label', index: 0, name: 'A', entryId: 'e_0000000000000009' },
        newName: 'Z'
    });

    assert.equal(plan.status, 'tidak-aman');
    assert.deepEqual(errorCodes(plan), ['SIMBOL_ASAL_ID_BERBEDA']);
});

test('nama yang sama persis menghasilkan nol perubahan dan tidak mengaku siap diterapkan', () => {
    const script = readFixture('rename-simbol.json');
    const en = readFixture('rename-simbol.en.json');
    const plan = planSymbolRename({
        script, translations: { en },
        selection: { kind: 'label', index: 4, name: 'Kota' },
        newName: 'Kota'
    });

    assert.equal(plan.status, 'tidak-perlu');
    assert.equal(plan.safeToApply, false);
    assert.deepEqual(plan.changes, []);
    assert.deepEqual(plan.issues, []);
    assert.deepEqual(plan.candidate.script, script);
    assert.deepEqual(plan.candidate.translations.en, en);
    assert.notEqual(plan.candidate.script, script, 'Tetap salinan, bukan objek yang sama.');
});

test('nama pengganti kosong dan pilihan tidak lengkap ditolak sebelum apa pun disusun', () => {
    const script = readFixture('rename-simbol.json');

    assert.deepEqual(errorCodes(planSymbolRename({
        script, selection: { kind: 'label', index: 4, name: 'Kota' }, newName: ''
    })), ['NAMA_BARU_KOSONG']);

    assert.deepEqual(errorCodes(planSymbolRename({
        script, selection: { kind: 'label', name: 'Kota' }, newName: 'Ibukota'
    })), ['PILIHAN_TIDAK_LENGKAP']);

    assert.deepEqual(errorCodes(planSymbolRename({
        script: { bukan: 'array' }, selection: { kind: 'label', index: 4, name: 'Kota' },
        newName: 'Ibukota'
    })), ['ROOT_BUKAN_ARRAY']);
});

test('perencanaan berulang atas input yang sama selalu menghasilkan rencana yang sama', () => {
    const script = readFixture('rename-simbol.json');
    const en = readFixture('rename-simbol.en.json');
    const buildRequest = () => ({
        script: readFixture('rename-simbol.json'),
        translations: { en: readFixture('rename-simbol.en.json') },
        selection: { kind: 'label', index: 4, name: 'Kota' },
        newName: 'Ibukota'
    });

    const first = planSymbolRename(buildRequest());
    const second = planSymbolRename(buildRequest());
    assert.deepEqual(JSON.parse(JSON.stringify(second)), JSON.parse(JSON.stringify(first)));

    // Sekaligus membuktikan planner tidak menyimpan state antar-panggilan.
    const third = planSymbolRename({ script, translations: { en },
        selection: { kind: 'label', index: 4, name: 'Kota' }, newName: 'Ibukota' });
    assert.equal(third.revisions.candidate, first.revisions.candidate);
});

// ============================================================================
// 9. Kandidat harus dapat diterima gerbang tulis produk
//
// Perbandingan navigasi yang rapi tidak ada artinya kalau dokumennya sendiri
// ditolak saat disimpan. Lint parity dan allowlist memeriksa KESETARAAN
// antardokumen; keduanya menelusuri entri dan opsi sebagai objek, jadi keduanya
// melewati begitu saja entri `null` dan `choices: [null]`. Handler
// `i18n:save-translation` memanggil validateScript() lebih dulu persis karena
// itu, dan planner ini sekarang ikut memanggilnya.
// ============================================================================

test('naskah sumber yang ditolak validator produk tidak diberi kandidat aman', () => {
    const script = [
        { type: 'label', name: 'Lama' },
        { type: 'dialogue', text: 'Di sini' },
        { type: 'jump', target: 'Lama' },
        null
    ];
    assert.ok(validateScript(script).issues.some(i => i.code === 'ENTRI_BUKAN_OBJEK'),
        'Prasyarat: validator produk memang menolak naskah ini.');

    const plan = planSymbolRename({
        script, selection: { kind: 'label', index: 0, name: 'Lama' }, newName: 'Baru'
    });

    assert.equal(plan.status, 'tidak-aman');
    assert.equal(plan.candidate, null);
    assert.ok(errorCodes(plan).includes('ENTRI_BUKAN_OBJEK'),
        'Diagnosis validator dibawa apa adanya, bukan diterjemahkan menjadi kode baru.');
    assert.equal(plan.issues.find(i => i.code === 'ENTRI_BUKAN_OBJEK').index, 3,
        'Lokasinya ikut, supaya kreator tahu entri mana.');
});

test('kondisi rusak yang lolos kedua lint tetap ditolak validator', () => {
    // `{ not: null }` bukan sekadar kotor. Normalisasi kondisi semacam ini dapat
    // menghilangkan pembatas tampilan yang dimaksud kreator, dan tidak satu pun
    // pemeriksaan kesetaraan antardokumen bisa melihatnya.
    const script = [
        { type: 'label', name: 'Lama' },
        { type: 'dialogue', text: 'Di sini', condition: { not: null } },
        { type: 'jump', target: 'Lama' }
    ];
    assert.ok(validateScript(script).issues.some(i => i.code === 'ANAK_KONDISI_KOSONG'));

    const plan = planSymbolRename({
        script, selection: { kind: 'label', index: 0, name: 'Lama' }, newName: 'Baru'
    });
    assert.equal(plan.status, 'tidak-aman');
    assert.ok(errorCodes(plan).includes('ANAK_KONDISI_KOSONG'));
});

test('opsi null pada terjemahan tetap ditolak walau tidak ikut di-rename', () => {
    // Sengaja memakai pilihan yang menuju label LAIN. Kalau opsinya menuju label
    // yang sedang di-rename, pemeriksaan nilai lama menolaknya secara kebetulan,
    // dan ketiadaan validasi tetap tersembunyi.
    const script = [
        { type: 'label', name: 'Lama' },
        { type: 'choice', choices: [{ text: 'Pilih', jump: 'Lain' }] },
        { type: 'label', name: 'Lain' },
        { type: 'dialogue', text: 'Tujuan' }
    ];
    const en = JSON.parse(JSON.stringify(script));
    en[1].choices = [null];

    assert.equal(validateScript(script).valid, true);
    assert.ok(validateScript(en).issues.some(i => i.code === 'OPSI_BUKAN_OBJEK'));
    assert.deepEqual(lintScriptParity(script, en), [],
        'Prasyarat: parity memang melewati opsi null.');
    assert.deepEqual(lintTranslationFields(script, en), [],
        'Prasyarat: allowlist juga melewatinya.');

    const plan = planSymbolRename({
        script, translations: { en },
        selection: { kind: 'label', index: 0, name: 'Lama' }, newName: 'Baru'
    });
    assert.equal(plan.status, 'tidak-aman');
    assert.equal(plan.candidate, null);
    const issue = plan.issues.find(i => i.code === 'OPSI_BUKAN_OBJEK');
    assert.ok(issue, 'Validator harus dijalankan atas dokumen terjemahan juga.');
    assert.equal(issue.lang, 'en', 'Diagnosisnya menyebut bahasa mana.');
});

test('cabang nama sama ikut divalidasi, nol perubahan bukan bukti dokumen sah', () => {
    const script = [
        { type: 'label', name: 'Lama' },
        { type: 'dialogue', text: 'Di sini' },
        null
    ];
    const plan = planSymbolRename({
        script, selection: { kind: 'label', index: 0, name: 'Lama' }, newName: 'Lama'
    });

    assert.equal(plan.status, 'tidak-aman');
    assert.equal(plan.candidate, null);
    assert.ok(errorCodes(plan).includes('ENTRI_BUKAN_OBJEK'));
});

test('cabang nama sama ikut memvalidasi terjemahannya, bukan cuma naskah dasar', () => {
    // Pemeriksaan dokumen MASUK punya satu tugas yang tidak bisa diambil alih
    // pemeriksaan kandidat: cabang nama sama pulang sebelum kandidat dibangun.
    // Tanpa pemeriksaan itu, chapter dengan terjemahan rusak dijawab "tidak perlu
    // diubah" lengkap dengan kandidatnya, dan jawaban itu terbaca seperti
    // pernyataan bahwa dokumennya sudah beres.
    const script = [
        { type: 'label', name: 'Lama' },
        { type: 'choice', choices: [{ text: 'Pilih', jump: 'Lain' }] },
        { type: 'label', name: 'Lain' },
        { type: 'dialogue', text: 'Tujuan' }
    ];
    const en = JSON.parse(JSON.stringify(script));
    en[1].choices = [null];

    const plan = planSymbolRename({
        script, translations: { en },
        selection: { kind: 'label', index: 0, name: 'Lama' }, newName: 'Lama'
    });

    assert.equal(plan.status, 'tidak-aman');
    assert.equal(plan.candidate, null);
    const issue = plan.issues.find(i => i.code === 'OPSI_BUKAN_OBJEK');
    assert.ok(issue, 'Terjemahannya harus ikut diperiksa walau tidak ada yang berubah.');
    assert.equal(issue.lang, 'en');
});

test('peringatan validator tetap peringatan, dan muncul sekali saja', () => {
    // Tipe yang belum dikenal versi ini adalah keadaan normal naskah ber-extension.
    // Menaikkannya menjadi larangan rename berarti menolak naskah yang selama ini
    // tersimpan baik-baik saja.
    const script = [
        { type: 'label', name: 'Lama' },
        { type: 'dialogue', text: 'x' },
        { type: 'jump', target: 'Lama' },
        { type: 'custom_extension', data: { apa: 'pun' } }
    ];
    assert.equal(validateScript(script).valid, true);

    const plan = planSymbolRename({
        script, selection: { kind: 'label', index: 0, name: 'Lama' }, newName: 'Baru'
    });

    assert.equal(plan.status, 'siap');
    assert.deepEqual(plan.candidate.script[3], script[3], 'Isinya dipertahankan apa adanya.');
    assert.deepEqual(issueCodes(plan), ['TIPE_TIDAK_DIKENAL'],
        'Sekali, bukan dua kali. Peringatan dibawa dari kandidat saja, karena dokumen ' +
        'itulah yang kelak benar-benar ditulis.');
});

test('identitas entri yang tidak sejajar ditolak, bukan disembunyikan dari lint', () => {
    // Rename memang TIDAK menyelaraskan identitas, jadi ketidaksamaan ini akan
    // tetap ada pada hasilnya. Membuang entryId sebelum lint cuma menyembunyikan
    // sesuatu yang tetap akan ditolak gerbang simpan produk.
    const script = [
        { type: 'label', name: 'Lama', entryId: 'entry-0' },
        { type: 'dialogue', text: 'Di sini', entryId: 'entry-1' },
        { type: 'jump', target: 'Lama', entryId: 'entry-2' }
    ];
    const en = JSON.parse(JSON.stringify(script));
    en[1].entryId = 'entry-from-another-document';
    assert.ok(lintTranslationFields(script, en).some(m => m.includes('entryId')),
        'Prasyarat: gerbang produk memang mengeluhkannya.');

    const plan = planSymbolRename({
        script, translations: { en },
        selection: { kind: 'label', index: 0, name: 'Lama' }, newName: 'Baru'
    });

    assert.equal(plan.status, 'tidak-aman');
    assert.equal(plan.candidate, null);
    assert.deepEqual(errorCodes(plan), ['TERJEMAHAN_ID_TIDAK_SEJAJAR'],
        'Sebabnya disebut dengan namanya sendiri: yang dibutuhkan langkah penyelarasan ' +
        'identitas, bukan menyunting tujuan jump.');
});

test('dokumen setengah ber-ID juga ditolak', () => {
    const script = [
        { type: 'label', name: 'Lama', entryId: 'entry-0' },
        { type: 'dialogue', text: 'Di sini', entryId: 'entry-1' },
        { type: 'jump', target: 'Lama', entryId: 'entry-2' }
    ];
    const en = JSON.parse(JSON.stringify(script));
    delete en[1].entryId;

    const plan = planSymbolRename({
        script, translations: { en },
        selection: { kind: 'label', index: 0, name: 'Lama' }, newName: 'Baru'
    });
    assert.equal(plan.status, 'tidak-aman');
    assert.deepEqual(errorCodes(plan), ['TERJEMAHAN_ID_TIDAK_SEJAJAR']);
});

test('kedua dokumen tanpa ID tetap sah, dan ID yang sejajar tidak menghalangi', () => {
    // Kontrol untuk dua test di atas. Yang ditolak ketidaksamaannya, bukan
    // keberadaan atau ketiadaan ID itu sendiri. Naskah legacy harus tetap bisa
    // di-rename tanpa memasang ID satu pun.
    const legacy = [
        { type: 'label', name: 'Lama' },
        { type: 'dialogue', text: 'Di sini' },
        { type: 'jump', target: 'Lama' }
    ];
    const legacyEn = JSON.parse(JSON.stringify(legacy));
    legacyEn[1].text = 'Here';
    const withoutIds = planSymbolRename({
        script: legacy, translations: { en: legacyEn },
        selection: { kind: 'label', index: 0, name: 'Lama' }, newName: 'Baru'
    });
    assert.equal(withoutIds.status, 'siap');

    const withIds = legacy.map((entry, index) => Object.assign({}, entry, { entryId: 'e-' + index }));
    const withIdsEn = JSON.parse(JSON.stringify(withIds));
    withIdsEn[1].text = 'Here';
    const aligned = planSymbolRename({
        script: withIds, translations: { en: withIdsEn },
        selection: { kind: 'label', index: 0, name: 'Lama' }, newName: 'Baru'
    });
    assert.equal(aligned.status, 'siap');
    assert.deepEqual(
        lintTranslationFields(aligned.candidate.script, aligned.candidate.translations.en), [],
        'Kandidatnya harus lolos gerbang produk apa adanya, tanpa field dibuang lebih dulu.');
});

// ============================================================================
// 10. Wadah terjemahan dan kode bahasa
// ============================================================================

test('wadah terjemahan yang salah bentuk tidak sama dengan chapter tanpa terjemahan', () => {
    // Menyamakan keduanya mengubah daftar bahasa yang TIDAK DIKETAHUI menjadi
    // pernyataan pasti bahwa tidak ada bahasa lain yang perlu ikut rename, dan
    // pernyataan itu tidak pernah diperiksa siapa pun.
    const script = [
        { type: 'label', name: 'Lama' },
        { type: 'dialogue', text: 'x' },
        { type: 'jump', target: 'Lama' }
    ];
    const selection = { kind: 'label', index: 0, name: 'Lama' };

    [[script], 'belum-di-parse', null, 7].forEach((malformed) => {
        const plan = planSymbolRename({ script, translations: malformed, selection, newName: 'Baru' });
        assert.equal(plan.status, 'tidak-aman', JSON.stringify(malformed) + ' harus ditolak.');
        assert.equal(plan.candidate, null);
        assert.deepEqual(errorCodes(plan), ['TERJEMAHAN_WADAH_TIDAK_TERBACA']);
    });

    // Kontrol: yang benar-benar tidak ada tetap sah.
    const absent = planSymbolRename({ script, selection, newName: 'Baru' });
    assert.equal(absent.status, 'siap');
    assert.deepEqual(absent.preconditions.languages, []);
});

test('kode bahasa di luar kontrak berkas ditolak sebelum kandidat dibangun', () => {
    const script = [
        { type: 'label', name: 'Lama' },
        { type: 'dialogue', text: 'x' },
        { type: 'jump', target: 'Lama' }
    ];
    const selection = { kind: 'label', index: 0, name: 'Lama' };

    ['__proto__', '../en', 'EN', 'terlalupanjang', 'e', 'en-US'].forEach((lang) => {
        const translations = JSON.parse('{"' + lang + '":' + JSON.stringify(script) + '}');
        assert.equal(Object.hasOwn(translations, lang), true,
            'Prasyarat: kuncinya memang own property, termasuk untuk __proto__.');
        const plan = planSymbolRename({ script, translations, selection, newName: 'Baru' });
        assert.equal(plan.status, 'tidak-aman', 'Kode "' + lang + '" harus ditolak.');
        assert.deepEqual(errorCodes(plan), ['KODE_BAHASA_TIDAK_SAH']);
        assert.equal(plan.issues[0].lang, lang,
            'Namanya dilaporkan apa adanya, tidak disanitasi menjadi nama lain.');
    });
});

test('kunci bahasa __proto__ tidak pernah menjadi bahasa yang hilang diam-diam', () => {
    // Kalau ia lolos, `candidateTranslations['__proto__'] = copy` mengubah prototype
    // tabelnya alih-alih membuat own property: `changes` mencatat bahasa itu ikut
    // di-rename sementara Object.keys() dan daftar prasyaratnya kosong. Rencananya
    // jadi mengaku lengkap padahal satu dokumen tidak ada di dalamnya.
    const script = [
        { type: 'label', name: 'Lama' },
        { type: 'dialogue', text: 'x' },
        { type: 'jump', target: 'Lama' }
    ];
    const translations = JSON.parse('{"__proto__":' + JSON.stringify(script) + '}');
    const plan = planSymbolRename({
        script, translations,
        selection: { kind: 'label', index: 0, name: 'Lama' }, newName: 'Baru'
    });

    assert.equal(plan.status, 'tidak-aman');
    assert.equal(plan.candidate, null);
    assert.deepEqual(plan.changes, [], 'Tidak ada perubahan yang dicatat untuk bahasa fiktif.');
});

test('kandidat terjemahan memakai tabel tanpa prototype', () => {
    const script = [
        { type: 'label', name: 'Lama' },
        { type: 'dialogue', text: 'x' },
        { type: 'jump', target: 'Lama' }
    ];
    const en = JSON.parse(JSON.stringify(script));
    const plan = planSymbolRename({
        script, translations: { en },
        selection: { kind: 'label', index: 0, name: 'Lama' }, newName: 'Baru'
    });

    assert.equal(Object.getPrototypeOf(plan.candidate.translations), null,
        'Kunci tabel ini berasal dari input, jadi keamanannya tidak boleh bergantung ' +
        'pada satu penjaga saja.');
    assert.deepEqual(Object.keys(plan.candidate.translations), ['en']);
});

test('pemeriksa prasyarat memakai aturan penerimaan wadah yang sama', () => {
    const script = [
        { type: 'label', name: 'Lama' },
        { type: 'dialogue', text: 'x' },
        { type: 'jump', target: 'Lama' }
    ];
    const plan = planSymbolRename({
        script, selection: { kind: 'label', index: 0, name: 'Lama' }, newName: 'Baru'
    });
    assert.equal(plan.safeToApply, true);

    assert.equal(checkRenamePreconditions(plan, { script }).ok, true,
        'Kontrol: tanpa terjemahan, dan memang tidak ada yang direncanakan.');

    [[], 'belum-di-parse', null].forEach((malformed) => {
        const result = checkRenamePreconditions(plan, { script, translations: malformed });
        assert.equal(result.ok, false, JSON.stringify(malformed) + ' harus menggugurkan prasyarat.');
        assert.deepEqual(result.issues.map(i => i.code), ['TERJEMAHAN_WADAH_TIDAK_TERBACA'],
            'Keadaan yang tidak terbaca bukan izin menulis, dan bukan pula daftar kosong.');
    });

    assert.equal(checkRenamePreconditions(plan, { script, translations: { '../en': [] } }).ok, false,
        'Kode bahasa juga diperiksa di sini, bukan cuma saat perencanaan.');
});
