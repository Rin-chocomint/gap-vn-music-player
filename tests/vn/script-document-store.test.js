// VN-07 B: dokumen naskah tanpa DOM dan tanpa IPC (scriptDocumentStore.js).
//
// Modulnya classic script untuk vnManager.html, jadi dimuat apa adanya di realm
// test ini (vm.runInThisContext): objek yang keluar dari store lahir di realm yang
// sama dengan fixture, dan deepStrictEqual membandingkan isi, bukan asal realm.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { editorModulesDir } = require('./helpers/paths');

const berkas = path.join(editorModulesDir, 'scriptDocumentStore.js');
vm.runInThisContext(fs.readFileSync(berkas, 'utf8'), { filename: berkas });
const { createScriptDocumentStore, cloneScriptContent } = globalThis.VNScriptDocumentStore;

const SUMBER = [
    { type: 'phase', name: 'Pembuka', entryId: 'e_0000000000000001' },
    { type: 'dialogue', speaker: 'Rin', text: 'Halo.', entryId: 'e_0000000000000002',
        muatanExtension: { versi: 2, data: [1, 2, 3] } }
];

function naskah(teks) {
    const isi = JSON.parse(JSON.stringify(SUMBER));
    isi[1].text = teks;
    return isi;
}

function teksDari(potret) {
    return potret.content[1].text;
}

/** Satu ketikan yang jadi langkah Undo sendiri (jeda history sudah lewat). */
function ketikSelangkah(store, teks) {
    store.commit(naskah(teks));
    store.closeGroup();
}

test('potret keluar adalah salinan lepas: input, potret, dan hasil Undo yang diubah pemanggil tidak menyentuh dokumen maupun history', () => {
    const store = createScriptDocumentStore();
    const input = naskah('Halo.');
    store.open('kunci', input);
    input[1].text = 'diubah pemanggil sesudah open';
    input[1].muatanExtension.data.push(99);
    assert.equal(teksDari(store.snapshot()), 'Halo.');

    const potret = store.snapshot();
    potret.content[1].muatanExtension.data.length = 0;
    assert.deepEqual(store.snapshot().content[1].muatanExtension.data, [1, 2, 3]);

    const dikirim = naskah('Satu.');
    store.commit(dikirim);
    dikirim[1].text = 'diubah sesudah commit';
    store.closeGroup();
    const mundur = store.undo();
    mundur.content[1].text = 'merusak hasil Undo';
    assert.equal(teksDari(store.redo()), 'Satu.');
    assert.equal(teksDari(store.undo()), 'Halo.', 'Entri history tidak ikut berubah lewat potret yang dipegang pemanggil.');
});

test('revision naik hanya saat isi berubah, termasuk Undo dan Redo; isi yang sama tidak menerbitkan revision', () => {
    const store = createScriptDocumentStore();
    store.open('kunci', naskah('Halo.'));
    const r0 = store.revision();
    assert.equal(store.commit(naskah('Halo.')), false);
    assert.equal(store.revision(), r0);

    store.commit(naskah('Satu.'));
    const r1 = store.revision();
    assert.ok(r1 > r0);
    store.commit(naskah('Satu.'));
    assert.equal(store.revision(), r1);
    store.closeGroup();

    const rUndo = store.undo().revision;
    assert.ok(rUndo > r1, 'Undo mengganti isi, jadi revision naik walau isinya pernah ada.');
    const rRedo = store.redo().revision;
    assert.ok(rRedo > rUndo);
    assert.notEqual(rRedo, r1, 'Revision tidak dipakai ulang untuk isi yang sama.');
});

test('kotor dihitung dari hash terhadap baseline: Undo sampai isi tersimpan bersih, Redo kotor lagi, mengetik kembali ke isi tersimpan juga bersih', () => {
    const store = createScriptDocumentStore();
    store.open('kunci', naskah('Halo.'));
    assert.equal(store.isDirty(), false);
    ketikSelangkah(store, 'Satu.');
    ketikSelangkah(store, 'Dua.');
    assert.equal(store.isDirty(), true);
    store.undo();
    assert.equal(store.isDirty(), true);
    store.undo();
    assert.equal(store.isDirty(), false, 'Undo sampai isi tersimpan.');
    store.redo();
    assert.equal(store.isDirty(), true);
    store.commit(naskah('Halo.'));
    assert.equal(store.isDirty(), false, 'Isi sama dengan baseline lewat ketikan biasa juga bersih.');
});

test('ketikan dalam satu kelompok satu langkah Undo; closeGroup memisahkan langkah; edit baru memotong Redo', () => {
    const store = createScriptDocumentStore();
    store.open('kunci', naskah('Halo.'));
    store.commit(naskah('H'));
    store.commit(naskah('Ha'));
    store.commit(naskah('Hai'));
    store.closeGroup();
    assert.equal(store.undoDepth(), 1, 'Tiga ketikan sebelum jeda = satu langkah.');
    ketikSelangkah(store, 'Hai juga.');
    assert.equal(store.undoDepth(), 2);

    assert.equal(teksDari(store.undo()), 'Hai');
    assert.equal(store.redoDepth(), 1);
    store.commit(naskah('Cabang baru.'));
    assert.equal(store.redoDepth(), 0, 'Edit sesudah Undo memotong Redo.');
    assert.equal(store.redo(), null);
    assert.equal(teksDari(store.undo()), 'Hai');
    assert.equal(teksDari(store.undo()), 'Halo.');
    assert.equal(store.undo(), null, 'Tidak ada langkah sebelum isi saat dibuka.');
});

test('amend menempelkan perbedaan ke langkah yang sedang berjalan tanpa langkah baru, dan isi yang berubah tetap memotong Redo', () => {
    const store = createScriptDocumentStore();
    store.open('kunci', naskah('Halo.'));
    ketikSelangkah(store, 'Satu.');
    ketikSelangkah(store, 'Dua.');
    store.undo();
    const sebelum = store.revision();
    assert.equal(store.commit(naskah('Satu, diset kode.'), { amend: true }), true);
    assert.ok(store.revision() > sebelum, 'Isi berubah, revision tetap naik.');
    assert.equal(store.undoDepth(), 1, 'Tidak ada langkah Undo baru.');
    assert.equal(store.redoDepth(), 0, 'Cabang Redo lama dibangun di atas isi yang sudah tidak ada.');
    assert.equal(store.redo(), null);
    assert.equal(teksDari(store.undo()), 'Halo.', 'Undo melompati perbedaan itu bersama langkah tempat ia menempel.');
    assert.equal(teksDari(store.redo()), 'Satu, diset kode.', 'Redo membawa kembali isi yang di-amend, bukan versi lama.');

    // Isi yang sama persis bukan perubahan: amend tanpa beda tidak menyentuh Redo.
    store.undo();
    assert.equal(store.commit(naskah('Halo.'), { amend: true }), false);
    assert.equal(store.redoDepth(), 1);
});

test('amend dengan preserveRedo (bentuk ekstraksi kartu berganti) tidak membuka langkah dan tidak memotong Redo; tanpa amend opsi itu diabaikan', () => {
    const store = createScriptDocumentStore();
    store.open('kunci', naskah('Halo.'));
    ketikSelangkah(store, 'Satu.');
    ketikSelangkah(store, 'Dua.');
    store.undo();
    assert.equal(store.commit(naskah('Satu, bentuk kartu penuh.'), { amend: true, preserveRedo: true }), true);
    assert.deepEqual([store.undoDepth(), store.redoDepth()], [1, 1]);
    assert.equal(teksDari(store.redo()), 'Dua.');
    assert.equal(teksDari(store.undo()), 'Satu, bentuk kartu penuh.');

    // Suntingan bersinyal tetap edit baru walau pemanggil keliru menyertakan opsi itu.
    assert.equal(store.commit(naskah('Suntingan.'), { preserveRedo: true }), true);
    assert.deepEqual([store.undoDepth(), store.redoDepth()], [2, 0]);
});

test('batas 40 potret: 39 langkah Undo dan langkah tertua dibuang; batas mode chapter besar memangkas history yang ada', () => {
    const store = createScriptDocumentStore({ historyLimit: 40 });
    store.open('kunci', naskah('Langkah 0'));
    for (let i = 1; i <= 50; i++) ketikSelangkah(store, 'Langkah ' + i);
    assert.equal(store.undoDepth(), 39);
    let terakhir = null;
    for (let potret = store.undo(); potret; potret = store.undo()) terakhir = potret;
    assert.equal(teksDari(terakhir), 'Langkah 11', 'Potret paling tua yang tersisa.');
    assert.equal(store.redoDepth(), 39);

    store.setHistoryLimit(8);
    assert.equal(store.undoDepth(), 0);
    assert.equal(store.redoDepth(), 7, 'Redo yang paling jauh dibuang lebih dulu.');
    assert.equal(teksDari(store.redo()), 'Langkah 12', 'Langkah Redo terdekat tetap ada.');
    for (let i = 0; i < 20; i++) ketikSelangkah(store, 'Besar ' + i);
    assert.equal(store.undoDepth(), 7);
});

test('membuka dokumen mereset history dan baseline; generasi berbeda walau kuncinya sama; potret generasi lain ditolak', () => {
    const store = createScriptDocumentStore();
    store.open('["Novel A","Bab 1"]', naskah('Halo.'));
    ketikSelangkah(store, 'Ketikan dokumen lama.');
    const lama = store.snapshot();
    assert.equal(lama.dirty, true);

    store.close();
    assert.equal(store.isOpen(), false);
    assert.equal(store.markSaved(lama), false, 'Dokumen tertutup tidak menerima baseline.');
    assert.equal(store.commit(naskah('x')), false);
    assert.equal(store.undo(), null);

    store.open('["Novel A","Bab 1"]', naskah('Halo.'));
    const baru = store.describe();
    assert.ok(baru.generation > lama.generation, 'Chapter yang sama dibuka ulang = dokumen lain.');
    assert.equal(baru.undoDepth, 0);
    assert.equal(baru.redoDepth, 0);
    assert.equal(baru.dirty, false);

    store.commit(lama.content);
    assert.equal(store.isDirty(), true);
    assert.equal(store.markSaved(lama), false, 'Jawaban save milik pemuatan lama ditolak walau isinya sama persis.');
    assert.equal(store.isDirty(), true);
});

test('save tertahan: potret yang dikirim jadi baseline walau isi sudah lebih baru; save gagal tidak menyentuh baseline maupun history', () => {
    const store = createScriptDocumentStore();
    store.open('kunci', naskah('Halo.'));
    ketikSelangkah(store, 'Dikirim.');
    const dikirim = store.snapshot();
    store.commit(naskah('Diketik selama save.'));

    // Save gagal: pemanggil tidak menandai apa pun.
    assert.equal(store.isDirty(), true);
    assert.equal(store.describe().savedRevision < dikirim.revision, true);
    assert.equal(store.undoDepth(), 2);

    assert.equal(store.markSaved(dikirim), true);
    assert.equal(store.describe().savedRevision, dikirim.revision);
    assert.equal(store.isDirty(), true, 'Ketikan sesudah potret tetap kotor.');
    assert.equal(store.undoDepth(), 2, 'Save bukan alasan menghapus history.');
    store.closeGroup();
    assert.equal(teksDari(store.undo()), 'Dikirim.');
    assert.equal(store.isDirty(), false, 'Undo ke isi yang tersimpan bersih.');
    assert.equal(teksDari(store.undo()), 'Halo.');
    assert.equal(store.isDirty(), true, 'Isi saat dibuka bukan lagi isi di disk.');
});

test('salinan setia: NaN, -0, field extension bersarang, dan kunci __proto__ milik data tetap utuh', () => {
    const isi = JSON.parse('[{"type":"dialogue","text":"x","__proto__":{"milik":"data"},"bgmVolume":1}]');
    isi[0].sfxVolume = NaN;
    isi[0].offset = -0;
    isi[0].ext = { lapis: [{ dalam: [null, true, 'a'] }] };
    const salinan = cloneScriptContent(isi);
    assert.ok(Object.prototype.hasOwnProperty.call(salinan[0], '__proto__'));
    assert.deepEqual(salinan[0]['__proto__'], { milik: 'data' });
    assert.equal(Object.getPrototypeOf(salinan[0]), Object.prototype);
    assert.ok(Number.isNaN(salinan[0].sfxVolume), 'NaN tidak berubah jadi null sebelum gerbang tulis.');
    assert.ok(Object.is(salinan[0].offset, -0));
    assert.deepEqual(salinan[0].ext, isi[0].ext);
    assert.notEqual(salinan[0].ext.lapis, isi[0].ext.lapis);

    const store = createScriptDocumentStore();
    store.open('kunci', isi);
    assert.equal(JSON.stringify(store.snapshot().content), JSON.stringify(isi));
    assert.ok(Number.isNaN(store.snapshot().content[0].sfxVolume));
});
