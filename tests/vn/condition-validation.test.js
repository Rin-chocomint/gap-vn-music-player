// VN-01 (R1/R4): syarat diperiksa dari bentuk MENTAHNYA, bukan dari sisa normalisasi.
//
// Gerbang tulis versi pertama cuma menanyai `normalizeCondition()` apakah hasilnya
// kosong. Itu pertanyaan yang salah. Normalizer memang bertugas membuang anak yang
// tidak terbaca lalu mengembalikan sisanya, jadi `{all:[sah, rusak]}` keluar sebagai
// `{all:[sah]}` yang tampak sehat sempurna. Yang hilang justru separuh syaratnya.
//
// Operator salah ketik lebih berbahaya lagi: `evaluateCondition()` di core.js
// menutup switch-nya dengan `default: return true`, jadi syarat yang tidak dikenal
// bukan gagal melainkan SELALU LOLOS. Entri rahasia yang dijaga `op: "typo"`
// tampil kepada semua pemain.
//
// R4 di berkas yang sama: pemeriksaan tidak boleh menolak bentuk lama yang masih
// ditangani normalizer, karena itu berarti naskah yang dulu tersimpan baik-baik
// saja mendadak tidak bisa disimpan lagi.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { buatWorkspaceNovel } = require('./helpers/novel-crud-sandbox');
const { engineDir } = require('./helpers/paths');

const { validateScript } = require(path.join(engineDir, 'schema-validator.js'));
const core = require(path.join(engineDir, 'core.js'));

function kode(hasil) {
    return hasil.issues.map(masalah => masalah.code);
}

function periksa(entri) {
    return validateScript([{ type: 'phase', name: 'p' }, entri]);
}

test('anak kombinator yang tidak terbaca ditolak, bukan diam-diam dibuang', () => {
    const hasil = periksa({
        type: 'jump', target: 'rahasia',
        condition: { all: [{ var: 'kunci', op: '==', value: 1 }, 'syarat rusak'] }
    });

    assert.equal(hasil.valid, false);
    assert.ok(kode(hasil).includes('KONDISI_TIDAK_TERBACA'));
    const masalah = hasil.issues.find(m => m.code === 'KONDISI_TIDAK_TERBACA');
    assert.equal(masalah.index, 1);
    assert.match(masalah.field, /condition\.all\[1\]/,
        'Kreator harus tahu anak keberapa yang rusak, bukan cuma "ada yang salah".');
});

test('operator kondisi asing ditolak, karena runtime justru meloloskannya', () => {
    const hasil = periksa({ type: 'jump', target: 'rahasia', condition: { var: 'kunci', op: 'typo', value: 1 } });

    assert.equal(hasil.valid, false);
    assert.ok(kode(hasil).includes('OPERATOR_KONDISI_TIDAK_DIKENAL'));

    // Bukti kenapa ini error dan bukan sekadar peringatan.
    assert.equal(core.evaluateCondition({ var: 'kunci', op: 'typo', value: 1 }, { kunci: 0 }), true,
        'Operator asing dijawab default:true, jadi syaratnya hilang sama sekali.');
});

test('string AND yang cuma sebagian terbaca ditolak', () => {
    const hasil = periksa({ type: 'jump', target: 'rahasia', condition: 'kunci > 1 AND syarat rusak' });

    assert.equal(hasil.valid, false);
    assert.ok(kode(hasil).includes('KONDISI_TIDAK_TERBACA'));
});

test('operand in/between yang bukan array ditolak', () => {
    const bukanArray = periksa({ type: 'jump', target: 'x', condition: { var: 'rute', op: 'in', value: 'a' } });
    assert.ok(kode(bukanArray).includes('OPERAND_KONDISI_TIDAK_SESUAI'));

    const kurangBatas = periksa({ type: 'jump', target: 'x', condition: { var: 'poin', op: 'between', value: [1] } });
    assert.ok(kode(kurangBatas).includes('OPERAND_KONDISI_TIDAK_SESUAI'),
        'between dengan satu batas dijawab core sebagai true, jadi syaratnya lenyap.');
});

test('kombinator kosong dan daun tanpa variabel ditolak', () => {
    assert.ok(kode(periksa({ type: 'jump', target: 'x', condition: { all: [] } })).includes('KOMBINATOR_KOSONG'));
    assert.ok(kode(periksa({ type: 'jump', target: 'x', condition: { op: '==', value: 1 } })).includes('KONDISI_TANPA_VARIABEL'));
});

// Tidak punya syarat sama sekali memang sah, dan itulah kenapa `null` dilewatkan
// begitu saja di tingkat entri. Tapi arti `null` berubah total begitu ia jadi ANAK:
// `{not: null}` bukan "tidak ada syarat", melainkan negasi dari sesuatu yang tidak
// ada. Normalizer membuang seluruh guard-nya, dan entri yang tadinya dijaga berubah
// jadi tanpa syarat.
test('anak kondisi yang null ditolak, walau kondisi tingkat entri boleh tidak ada', () => {
    const bersarang = [
        { not: null },
        { all: [{ var: 'k', op: '==', value: 1 }, null] },
        { any: [null] },
        [{ var: 'k', op: '==', value: 1 }, null],
        { not: undefined }
    ];

    for (const condition of bersarang) {
        const hasil = periksa({ type: 'dialogue', text: 'Rahasia', condition });
        assert.equal(hasil.valid, false,
            JSON.stringify(condition) + ' seharusnya ditolak: ' + JSON.stringify(hasil.issues));
    }

    // Sebaliknya, entri tanpa syarat sama sekali tetap normal.
    assert.equal(periksa({ type: 'dialogue', text: 'Biasa' }).valid, true);
    assert.equal(periksa({ type: 'dialogue', text: 'Biasa', condition: null }).valid, true);
    assert.equal(periksa({ type: 'dialogue', text: 'Biasa', condition: undefined }).valid, true);
});

test('guard yang hilang karena anak null benar-benar mengubah arti', () => {
    // Mentah: `not` dari sesuatu yang tak terbaca. Sesudah normalisasi: tak ada guard.
    // Dua jawaban yang berbeda, dan yang kedua yang akan dijalankan pemain.
    const mentah = core.evaluateCondition({ not: null }, {});
    const { normalizeScript } = require(path.join(engineDir, 'schema-validator.js'));
    const sesudah = normalizeScript([{ type: 'dialogue', text: 'x', condition: { not: null } }])[0];

    assert.equal(mentah, false);
    assert.equal(sesudah.condition, undefined);
    assert.equal(core.evaluateCondition(sesudah.condition, {}), true,
        'Entri yang tadinya tersembunyi jadi tampil untuk semua pemain.');
});

test('bentuk kondisi yang sah tetap lolos', () => {
    const bentukSah = [
        { var: 'poin', op: '>=', value: 3 },
        { var: 'nama', op: '==', value: 'Rin' },
        { all: [{ var: 'a', op: '==', value: 1 }, { any: [{ var: 'b', op: '!=', value: 2 }] }] },
        { not: { var: 'sudah', op: '==', value: true } },
        [{ var: 'a', op: '>', value: 0 }, { var: 'b', op: '<', value: 9 }],
        { var: 'rute', op: 'in', value: ['baik', 'buruk'] },
        { var: 'poin', op: 'between', value: [1, 5] },
        { var: 'rute', index: 0, op: '==', value: 'x' },
        'poin > 50',
        'poin > 50 AND nama == Rin'
    ];

    for (const condition of bentukSah) {
        const hasil = periksa({ type: 'jump', target: 'x', condition });
        assert.equal(hasil.valid, true, JSON.stringify(condition) + ' seharusnya sah: ' + JSON.stringify(hasil.issues));
    }
});

test('bentuk set_var lama masih bisa disimpan', async (t) => {
    const ws = buatWorkspaceNovel();
    t.after(() => ws.bersihkan());
    ws.siapkanChapter('Novel Uji', 'Chapter 1', [{ type: 'dialogue', text: 'Halo.' }]);

    // varName/varOp/varValue masih ditangani normalizeScriptEntry, jadi menolaknya
    // berarti naskah lama tidak bisa disimpan lagi lewat editor.
    const legacy = await ws.simpan('Novel Uji', 'Chapter 1', [
        { type: 'set_var', varName: 'skor', varOp: '+', varValue: '1' }
    ]);
    assert.equal(legacy.success, true, legacy.message);

    // Alias operator pada field modern juga masih didukung normalizeSetVarOp().
    const alias = await ws.simpan('Novel Uji', 'Chapter 1', [
        { type: 'set_var', name: 'skor', op: '+', value: 1 }
    ]);
    assert.equal(alias.success, true, alias.message);

    // Yang benar-benar tidak dikenal tetap ditolak.
    const asing = await ws.simpan('Novel Uji', 'Chapter 1', [
        { type: 'set_var', name: 'skor', op: 'kalikan_saja', value: 1 }
    ]);
    assert.equal(asing.success, false);
});

test('kondisi rusak ditolak lewat handler simpan dan berkas lama tetap utuh', async (t) => {
    const ws = buatWorkspaceNovel();
    t.after(() => ws.bersihkan());
    ws.siapkanChapter('Novel Uji', 'Chapter 1', [{ type: 'dialogue', text: 'Halo.' }]);
    const sebelum = ws.bacaMentah('Novel Uji', 'Chapter 1');

    const hasil = await ws.simpan('Novel Uji', 'Chapter 1', [
        { type: 'jump', target: 'rahasia', condition: { all: [{ var: 'k', op: '==', value: 1 }, 'rusak'] } }
    ]);

    assert.equal(hasil.success, false);
    assert.equal(ws.bacaMentah('Novel Uji', 'Chapter 1'), sebelum);
});
