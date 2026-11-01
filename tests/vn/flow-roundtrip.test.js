// VN-00: naskah tidak boleh berubah cuma karena lewat editor.
//
// Model alur di editorCanvas.js adalah pipa yang dilewati SETIAP naskah yang dibuka
// di editor grouping. Kalau ia menjatuhkan satu field saja, kerugiannya baru terlihat
// setelah kreator menekan Simpan, dan yang hilang tidak pernah diberitahukan.
// Audit 2026-07-31 sudah pernah kena persis begitu: spriteSticky, audioChannels dan
// bgmLoopStart lenyap begitu tombol Simpan ditekan.
//
// Test ini menyapu dua sumber sekaligus. Fixture memastikan kasus yang memang mau
// dijaga selalu ada walau folder novel kosong, dan novel bawaan memastikan naskah
// nyata yang sedang dipakai ikut terjaga.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { muatFlowModel } = require('./helpers/flow-model');
const { novelsDir, fixturesDir, productRoot } = require('./helpers/paths');

const flowModel = muatFlowModel();

function cariNaskah(direktori) {
    const hasil = [];
    if (!fs.existsSync(direktori)) return hasil;
    for (const entri of fs.readdirSync(direktori, { withFileTypes: true })) {
        const kandidat = path.join(direktori, entri.name);
        if (entri.isDirectory()) hasil.push(...cariNaskah(kandidat));
        else if (entri.name === 'script.json') hasil.push(kandidat);
    }
    return hasil.sort();
}

function periksaLossless(berkas) {
    const asli = JSON.parse(fs.readFileSync(berkas, 'utf8'));
    const kembali = flowModel.roundTripScriptData(asli);
    assert.equal(
        JSON.stringify(kembali),
        JSON.stringify(asli),
        `Model alur mengubah isi ${path.relative(productRoot, berkas)}`
    );
    return Array.isArray(asli) ? asli.length : 0;
}

test('fixture naskah bercabang lewat model alur tanpa berubah', () => {
    const entri = periksaLossless(path.join(fixturesDir, 'naskah-bercabang.json'));
    assert.ok(entri > 0);
});

test('field yang tidak dimodel UI tetap utuh lewat model alur', () => {
    // spriteSticky, audioChannels, bgmLoopStart dan entri bertipe asing sekaligus.
    // Tipe asing sengaja dipertahankan supaya naskah dari versi lebih baru tidak
    // rusak hanya karena dibuka di editor yang belum mengerti tipenya.
    periksaLossless(path.join(fixturesDir, 'naskah-field-asing.json'));
});

test('semua script.json novel bawaan lewat model alur tanpa berubah', (t) => {
    const naskah = cariNaskah(novelsDir);
    if (naskah.length === 0) {
        t.skip('Tidak ada novel bawaan di aset/game/visual_novels pada salinan ini.');
        return;
    }
    let totalEntri = 0;
    for (const berkas of naskah) totalEntri += periksaLossless(berkas);
    t.diagnostic(`${naskah.length} naskah, ${totalEntri} entri, semuanya lossless.`);
});
