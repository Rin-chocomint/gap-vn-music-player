// VN-05 B tahap 1: layanan simbol dan penyelesaian target.
//
// Yang dijaga di sini bukan "resolver bisa menemukan label", melainkan hal-hal yang
// gampang hilang begitu ada orang membuat resolver kedelapan:
//
// 1. Enam keadaan target yang berbeda tidak boleh diringkas jadi index=-1. Salah
//    ketik, tujuan yang baru ada saat dijalankan, dan "memang tidak ke mana-mana"
//    menuntut jawaban yang berbeda dari kreator.
// 2. Nama simbol tidak boleh dinormalisasi. Dua nama yang tampak sama di layar tapi
//    beda byte adalah dua simbol, dan menyeragamkannya bikin lint diam justru pada
//    kasus yang paling membingungkan.
// 3. Yang dibaca sebagai referensi hanya field yang benar-benar dipakai runtime.
//    Memindai seluruh string akan membuat rename tahap dua mengganti kalimat cerita.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { engineDir, fixturesDir } = require('./helpers/paths');

const nav = require(path.join(engineDir, 'story-navigation.js'));
const core = require(path.join(engineDir, 'core.js'));

function readFixture(name) {
    return JSON.parse(fs.readFileSync(path.join(fixturesDir, name), 'utf8'));
}

function codes(issues) {
    return issues.map(issue => issue.code);
}

// --- Inventaris simbol ---

test('label, sub-label, dan phase dikumpulkan beserta lokasinya', () => {
    const symbols = nav.collectSymbols(readFixture('navigasi-simbol.json'));

    assert.deepEqual(symbols.labels.map(s => s.name),
        ['Rumah', 'Rumah.Dapur', '凛のへや', 'Bantuan']);
    assert.deepEqual(symbols.phases.map(s => s.name), ['Awal', 'Penutup']);

    const sub = symbols.labels.find(s => s.name === 'Rumah.Dapur');
    assert.equal(sub.isSub, true);
    assert.equal(sub.parent, 'Rumah');

    const biasa = symbols.labels.find(s => s.name === 'Rumah');
    assert.equal(biasa.isSub, false);
    assert.equal(biasa.parent, null);
});

test('sub-label bertingkat memakai bagian sebelum titik TERAKHIR sebagai induk', () => {
    const symbols = nav.collectSymbols([{ type: 'label', name: 'A.B.C' }]);
    assert.equal(symbols.labels[0].parent, 'A.B');
});

test('entryId ikut kalau naskahnya membawanya, dan null kalau tidak', () => {
    const symbols = nav.collectSymbols([
        { type: 'label', name: 'Ber', entryId: 'e_0000000000000001' },
        { type: 'label', name: 'Tanpa' }
    ]);
    assert.equal(symbols.labels[0].entryId, 'e_0000000000000001');
    assert.equal(symbols.labels[1].entryId, null);
});

test('entri rusak dan label tanpa nama dilewati tanpa melempar', () => {
    const symbols = nav.collectSymbols([
        null, 'bukan objek', [], { type: 'label' }, { type: 'label', name: '' },
        { type: 'label', name: 'Sah' }
    ]);
    assert.deepEqual(symbols.labels.map(s => s.name), ['Sah']);
    assert.equal(symbols.valid, true);
});

test('naskah yang bukan array dijawab tidak valid, bukan dengan melempar', () => {
    const symbols = nav.collectSymbols({ type: 'label', name: 'x' });
    assert.equal(symbols.valid, false);
    assert.deepEqual(symbols.labels, []);
});

test('duplicate dilaporkan per jenis beserta semua lokasinya', () => {
    const symbols = nav.collectSymbols([
        { type: 'label', name: 'Kembar' },
        { type: 'phase', name: 'Kembar' },
        { type: 'label', name: 'Kembar' },
        { type: 'phase', name: 'Beda' }
    ]);

    // Label dan phase bernama sama BUKAN duplicate: itu aturan prioritas.
    assert.equal(symbols.duplicates.length, 1);
    assert.deepEqual(symbols.duplicates[0], { kind: 'label', name: 'Kembar', indexes: [0, 2] });
});

// --- Resolusi ---

function resolve(target, script) {
    return nav.resolveTarget(target, script || readFixture('navigasi-simbol.json'));
}

test('label biasa dan sub-label ditemukan', () => {
    assert.equal(resolve('Rumah').status, 'found');
    assert.equal(resolve('Rumah').kind, 'label');
    assert.equal(resolve('Rumah.Dapur').status, 'found');
    assert.equal(resolve('凛のへや').status, 'found');
});

test('kedua prefix phase menunjuk phase', () => {
    for (const target of ['fase:Penutup', 'phase:Penutup']) {
        const hasil = resolve(target);
        assert.equal(hasil.status, 'found', target);
        assert.equal(hasil.kind, 'phase', target);
        assert.equal(hasil.name, 'Penutup', target);
    }
});

test('nama phase tanpa prefix tetap ditemukan lewat fallback', () => {
    // Fallback ini mempertahankan naskah lama yang choice-nya menyimpan nama phase
    // mentah. Membuangnya akan memutus cerita yang selama ini jalan.
    const hasil = resolve('Penutup');
    assert.equal(hasil.status, 'found');
    assert.equal(hasil.kind, 'phase');
});

test('label menang atas phase bernama sama, dan phase-nya dilaporkan tertutup', () => {
    const naskah = [
        { type: 'label', name: 'Akhir' },
        { type: 'phase', name: 'Akhir' }
    ];
    const hasil = resolve('Akhir', naskah);

    assert.equal(hasil.status, 'found');
    assert.equal(hasil.kind, 'label');
    assert.equal(hasil.index, 0);
    assert.deepEqual(hasil.shadowed.map(s => s.index), [1],
        'Kreator perlu tahu phase itu tidak akan pernah tercapai lewat nama telanjang.');

    // Dengan prefix, phase-nya baru tercapai.
    assert.equal(resolve('fase:Akhir', naskah).index, 1);
});

test('prefix phase yang menunjuk label dijawab hilang, bukan diarahkan ke labelnya', () => {
    const hasil = resolve('fase:Rumah');
    assert.equal(hasil.status, 'missing');
    assert.equal(hasil.kind, 'phase');
    assert.equal(hasil.index, -1);
});

test('target hilang membedakan bentuk berprefix dari nama telanjang', () => {
    assert.equal(resolve('Rumaah').kind, 'label');
    assert.equal(resolve('fase:Entah').kind, 'phase');
    assert.equal(resolve('fase:Entah').name, 'Entah');
});

test('nama simbol tidak di-trim dan tidak dinormalisasi', () => {
    const naskah = [{ type: 'phase', name: ' Penutup' }, { type: 'label', name: 'Rumah ' }];

    // Prefix dikupas persis sepanjang prefiksnya. Spasi sesudahnya milik namanya.
    assert.equal(resolve('fase: Penutup', naskah).status, 'found');
    assert.equal(resolve('fase:Penutup', naskah).status, 'missing');
    assert.equal(resolve('Rumah', naskah).status, 'missing');
    assert.equal(resolve('Rumah ', naskah).status, 'found');
});

test('nama yang sekilas berprefix tetap dibaca apa adanya', () => {
    const naskah = [{ type: 'phase', name: 'fase:Aneh' }];
    const hasil = resolve('fase:fase:Aneh', naskah);
    assert.equal(hasil.status, 'found');
    assert.equal(hasil.name, 'fase:Aneh');
});

test('target ambigu menyebut semua lokasi dan tetap membawa kandidat pertama', () => {
    const naskah = [
        { type: 'label', name: 'Kembar' }, { type: 'dialogue', text: 'a' },
        { type: 'label', name: 'Kembar' }, { type: 'dialogue', text: 'b' }
    ];
    const hasil = resolve('Kembar', naskah);

    assert.equal(hasil.status, 'ambiguous');
    assert.deepEqual(hasil.matches.map(m => m.index), [0, 2]);
    assert.equal(hasil.index, 0,
        'Kandidat pertama adalah yang benar-benar dijalankan runtime hari ini.');
});

test('perintah khusus yang dikenal dijawab special tanpa indeks', () => {
    for (const perintah of nav.SPECIAL_TARGETS) {
        const hasil = resolve(perintah);
        assert.equal(hasil.status, 'special', perintah);
        assert.equal(hasil.recognized, true, perintah);
        assert.equal(hasil.index, -1, perintah);
    }
    assert.equal(nav.SPECIAL_TARGETS.length, 6, 'Daftar perintah handleJump berubah tanpa test ikut diperbarui.');
});

// Bentuk `##...##` TIDAK otomatis berarti perintah, dan menganggapnya begitu adalah
// regresi runtime: handleJump() cuma menyaring enam nama yang dikenalnya, sisanya
// jatuh ke lookup simbol biasa. Sebuah label yang memang dinamai `##CUSTOM##` karena
// itu bisa dituju, dan cabang cerita yang selama ini berjalan tidak boleh dilewati.
test('nama berbentuk perintah yang bukan perintah resmi tetap dicari sebagai simbol', () => {
    const denganLabel = [
        { type: 'phase', name: 'Awal' },
        { type: 'label', name: '##CUSTOM##' },
        { type: 'dialogue', text: 'tujuan benar' }
    ];
    const hasilLabel = resolve('##CUSTOM##', denganLabel);
    assert.equal(hasilLabel.status, 'found');
    assert.equal(hasilLabel.kind, 'label');
    assert.equal(hasilLabel.index, 1);

    // Prioritas label lalu phase tetap berlaku untuk nama semacam ini.
    const denganPhase = [
        { type: 'phase', name: 'Awal' },
        { type: 'phase', name: '##CUSTOM##' },
        { type: 'dialogue', text: 'tujuan benar' }
    ];
    const hasilPhase = resolve('##CUSTOM##', denganPhase);
    assert.equal(hasilPhase.status, 'found');
    assert.equal(hasilPhase.kind, 'phase');
    assert.equal(hasilPhase.index, 1);
});

test('nama berbentuk perintah tanpa simbol tetap hilang, dan ditandai bentuknya', () => {
    const asing = resolve('##NGACO##');
    assert.equal(asing.status, 'missing');
    assert.equal(asing.recognized, false);
    assert.equal(asing.specialShape, true,
        'Bentuknya tetap dilaporkan supaya lint bisa membedakannya dari salah ketik biasa.');
});

test('perintah resmi tetap membawa lookup simbolnya untuk adapter runtime', () => {
    // Fungsi lama sama sekali tidak mengenal konsep perintah: handleJump() yang
    // menyaringnya lebih dulu, jadi apa pun yang sampai ke resolver diperlakukan
    // sebagai nama biasa. Adapter harus tetap bisa menjawab begitu.
    const naskah = [
        { type: 'phase', name: 'Awal' },
        { type: 'label', name: '##EXIT_LABEL##' }
    ];
    const hasil = resolve('##EXIT_LABEL##', naskah);
    assert.equal(hasil.status, 'special');
    assert.equal(hasil.symbol.index, 1);
    assert.equal(core.resolveNavigationTarget('##EXIT_LABEL##', naskah).index, 1);
});

test('diagnosis nama berbentuk perintah adalah peringatan, bukan error', () => {
    // Sebelum paket ini bentuk `##...##` lolos lint tanpa keluhan apa pun, jadi
    // menaikkannya jadi error akan menolak naskah yang selama ini tersimpan aman.
    const hasil = nav.collectReferences([
        { type: 'phase', name: 'Awal' },
        { type: 'jump', target: '##NGACO##' }
    ]);
    assert.deepEqual(hasil.issues.map(i => i.severity + ':' + i.code),
        ['warning:PERINTAH_KHUSUS_TIDAK_DIKENAL']);

    // Dan begitu simbolnya memang ada, tidak ada keluhan sama sekali.
    const adaSimbol = nav.collectReferences([
        { type: 'phase', name: 'Awal' },
        { type: 'jump', target: '##CUSTOM##' },
        { type: 'label', name: '##CUSTOM##' }
    ]);
    assert.deepEqual(adaSimbol.issues, []);
});

test('target kosong berarti kelanjutan linear, bukan kesalahan', () => {
    for (const target of ['', null, undefined]) {
        assert.equal(resolve(target).status, 'linear', JSON.stringify(target));
    }
});

test('target yang ada tapi bukan teks dibedakan dari kosong yang disengaja', () => {
    for (const target of [42, {}, [], true]) {
        assert.equal(resolve(target).status, 'invalid', JSON.stringify(target));
    }
});

// --- Target dinamis ---

test('targetVar dijawab dinamis, dan fallback statisnya tetap diperiksa', () => {
    const naskah = [{ type: 'label', name: 'Rumah' }];
    const hasil = nav.resolveEntryTarget({ type: 'jump', targetVar: 'tujuan', target: 'Hilang' }, naskah);

    assert.equal(hasil.status, 'dynamic');
    assert.equal(hasil.via, 'targetVar');
    assert.equal(hasil.fallback.status, 'missing',
        'Core memakai target statis begitu variabelnya kosong, jadi fallback yang salah tetap layak dilaporkan.');
});

test('targetVar menang atas targetConcat, mengikuti urutan core', () => {
    const hasil = nav.resolveEntryTarget(
        { type: 'jump', targetVar: 'a', targetConcat: ['fase:', { var: 'b' }] }, []);
    assert.equal(hasil.via, 'targetVar');
});

test('targetConcat dijawab dinamis dan tidak punya fallback', () => {
    const hasil = nav.resolveEntryTarget({ type: 'jump', targetConcat: ['fase:', { var: 'x' }] }, []);
    assert.equal(hasil.status, 'dynamic');
    assert.equal(hasil.via, 'targetConcat');
    assert.equal(hasil.fallback, null);
});

test('dengan variabel sesi, targetVar dievaluasi seperti core', () => {
    const naskah = readFixture('navigasi-simbol.json');
    const entry = { type: 'jump', targetVar: 'tujuan', target: 'Rumaah' };

    const terisi = nav.resolveEntryTarget(entry, naskah, { variables: { tujuan: 'Rumah' } });
    assert.equal(terisi.status, 'found');
    assert.equal(terisi.via, 'targetVar');

    // Kosong dan tidak ada sama-sama jatuh ke fallback statis, sama seperti core.
    for (const variables of [{ tujuan: '' }, { tujuan: null }, {}]) {
        const jatuh = nav.resolveEntryTarget(entry, naskah, { variables });
        assert.equal(jatuh.via, 'targetVar-fallback', JSON.stringify(variables));
        assert.equal(jatuh.status, 'missing', JSON.stringify(variables));
    }
});

test('targetConcat dievaluasi hanya bila resolveOperand core disuntikkan', () => {
    const naskah = readFixture('navigasi-simbol.json');
    const entry = { type: 'jump', targetConcat: ['fase:', { var: 'namaFase' }] };
    const variables = { namaFase: 'Penutup' };

    // Tanpa resolveOperand ia tetap dinamis: merangkai operand milik core, dan
    // layanan tidak boleh menariknya balik ke dalam dirinya.
    assert.equal(nav.resolveEntryTarget(entry, naskah, { variables }).status, 'dynamic');

    const hasil = nav.resolveEntryTarget(entry, naskah,
        { variables, resolveOperand: core.resolveOperand });
    assert.equal(hasil.status, 'found');
    assert.equal(hasil.kind, 'phase');
    assert.equal(hasil.name, 'Penutup');
});

// --- Daftar referensi ---

test('referensi menyebut entri, field, bentuk, dan hasil resolusinya', () => {
    const naskah = readFixture('navigasi-simbol.json');
    const hasil = nav.collectReferences(naskah);

    const pilihan = hasil.references.filter(r => r.entryType === 'choice');
    assert.deepEqual(pilihan.map(r => r.field), [
        'choices[0].jump', 'choices[1].jump', 'choices[2].jump',
        'choices[3].jump', 'choices[4].jump', 'choices[5].jump'
    ]);
    assert.deepEqual(pilihan.map(r => r.resolution.status),
        ['found', 'found', 'found', 'linear', 'missing', 'linear']);
    assert.equal(pilihan[0].optionIndex, 0);
});

test('choices[].target bukan kontrak navigasi, jadi ia dibaca sebagai linear', () => {
    // Seluruh jalur runtime membaca choice.jump. Opsi yang cuma punya `target`
    // melanjutkan linear saat dimainkan, jadi menyebutnya referensi akan membuat
    // rename tahap dua mengubah field yang tak pernah dipakai.
    const hasil = nav.collectReferences([
        { type: 'label', name: 'Rumah' },
        { type: 'choice', choices: [{ text: 'x', target: 'Rumah' }] }
    ]);
    assert.equal(hasil.references.length, 1);
    assert.equal(hasil.references[0].resolution.status, 'linear');
    assert.equal(hasil.references[0].renameSafe, false);
});

test('return masuk pemakaian call stack, bukan daftar referensi', () => {
    const hasil = nav.collectReferences(readFixture('navigasi-simbol.json'));
    assert.equal(hasil.callStackUses.length, 1);
    assert.equal(hasil.references.some(r => r.entryType === 'return'), false);
});

// "Bisa ditulis ulang" dan "aman ikut rename" adalah dua pertanyaan berbeda, dan
// menggabungkannya jadi satu boolean adalah cara paling gampang membuat rename
// tahap dua merusak naskah: target hilang tidak terikat ke simbol mana pun, dan
// target ambigu terikat ke lebih dari satu.
test('staticField dan renameSafe menjawab dua pertanyaan yang berbeda', () => {
    const hasil = nav.collectReferences(readFixture('navigasi-simbol.json'));

    hasil.references.forEach(r => {
        assert.equal(r.staticField, r.form === 'static', r.field);
        assert.equal(r.renameSafe, r.form === 'static' && r.resolution.status === 'found',
            r.field + ' -> ' + r.resolution.status);
        if (r.renameSafe) {
            assert.ok(r.boundSymbol, 'Yang aman di-rename wajib menyebut simbolnya: ' + r.field);
            assert.equal(r.boundSymbol.name, r.resolution.name);
        } else {
            assert.equal(r.boundSymbol, null, r.field);
        }
    });
});

test('target hilang dan ambigu tetap field statis, tapi tidak aman ikut rename', () => {
    const naskah = [
        { type: 'label', name: 'Kembar' }, { type: 'dialogue', text: 'a' },
        { type: 'label', name: 'Kembar' }, { type: 'dialogue', text: 'b' },
        { type: 'jump', target: 'Kembar' },
        { type: 'jump', target: 'Hilang' }
    ];
    const hasil = nav.collectReferences(naskah);
    const ambigu = hasil.references.find(r => r.resolution.status === 'ambiguous');
    const hilang = hasil.references.find(r => r.resolution.status === 'missing');

    for (const r of [ambigu, hilang]) {
        assert.equal(r.staticField, true, r.resolution.status);
        assert.equal(r.renameSafe, false, r.resolution.status);
        assert.equal(r.boundSymbol, null, r.resolution.status);
    }
});

test('fallback statis di balik targetVar terdaftar sebagai referensi tersendiri', () => {
    const hasil = nav.collectReferences([
        { type: 'jump', targetVar: 'tujuan', target: 'Hilang' }
    ]);

    assert.deepEqual(hasil.references.map(r => r.field + ':' + r.form),
        ['targetVar:dynamic-var', 'target:static']);
    assert.equal(hasil.references[1].staticField, true,
        'Fallback itu nilainya sendiri, dan tahap dua harus bisa ikut mengubahnya.');
});

test('diagnosis dokumen menyebut duplicate, tujuan hilang, dan perintah asing', () => {
    const hasil = nav.collectReferences([
        { type: 'label', name: 'Kembar' }, { type: 'dialogue', text: 'a' },
        { type: 'label', name: 'Kembar' }, { type: 'dialogue', text: 'b' },
        { type: 'jump', target: 'Kembar' },
        { type: 'jump', target: 'Entah' },
        { type: 'jump', target: '##NGACO##' },
        { type: 'jump', target: 42 }
    ]);

    assert.ok(codes(hasil.issues).includes('SIMBOL_DUPLIKAT'));
    assert.ok(codes(hasil.issues).includes('TUJUAN_AMBIGU'));
    assert.ok(codes(hasil.issues).includes('TUJUAN_HILANG'));
    assert.ok(codes(hasil.issues).includes('PERINTAH_KHUSUS_TIDAK_DIKENAL'));
    assert.ok(codes(hasil.issues).includes('TUJUAN_BUKAN_TEKS'));
});

test('target dinamis tidak pernah menghasilkan diagnosis tujuan hilang', () => {
    const hasil = nav.collectReferences([
        { type: 'phase', name: 'Awal' },
        { type: 'jump', targetVar: 'tujuan' },
        { type: 'jump', targetConcat: ['fase:', { var: 'x' }] },
        { type: 'call', targetVar: 'blok' }
    ]);
    assert.deepEqual(hasil.issues, []);
});

test('sumber tidak termutasi oleh pembacaan simbol maupun referensi', () => {
    const naskah = readFixture('navigasi-simbol.json');
    const sebelum = JSON.stringify(naskah);

    nav.collectSymbols(naskah);
    nav.collectReferences(naskah);
    nav.resolveEntryTarget(naskah[15], naskah, { variables: { tujuanAkhir: 'Rumah' } });

    assert.equal(JSON.stringify(naskah), sebelum);
});

// --- Kesamaan dengan runtime ---

test('core memakai layanan yang sama untuk setiap referensi statis fixture', () => {
    const naskah = readFixture('navigasi-simbol.json');
    const hasil = nav.collectReferences(naskah);

    hasil.references
        .filter(r => r.form === 'static' && typeof r.value === 'string' && r.value)
        .forEach(r => {
            const lewatCore = core.resolveNavigationTarget(r.value, naskah);
            const lewatLayanan = r.resolution;
            if (lewatLayanan.status === 'special') {
                assert.equal(lewatCore.index, -1, r.value);
                return;
            }
            assert.equal(lewatCore.index, lewatLayanan.index, r.value);
            assert.equal(lewatCore.kind, lewatLayanan.kind, r.value);
            assert.equal(lewatCore.name, lewatLayanan.name, r.value);
        });
});

test('describeNavigationTarget membawa status penuh yang tidak muat di bentuk lama', () => {
    const naskah = [
        { type: 'label', name: 'Kembar' }, { type: 'label', name: 'Kembar' }
    ];
    const lengkap = core.describeNavigationTarget('Kembar', naskah);
    assert.equal(lengkap.status, 'ambiguous');
    assert.deepEqual(lengkap.matches.map(m => m.index), [0, 1]);

    // Bentuk lama tetap menjawab kandidat pertama, tanpa tahu ada bentrok.
    assert.deepEqual(core.resolveNavigationTarget('Kembar', naskah),
        { index: 0, kind: 'label', name: 'Kembar' });
});
