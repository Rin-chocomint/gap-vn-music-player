// VN-02 (A): potret save diambil saat permintaan, bukan saat antrean sampai giliran.
//
// `bangunSaveData()` dipanggil begitu permintaan simpan tiba, tapi `JSON.stringify`
// atas hasilnya baru jalan ketika antrean Promise sampai ke penulisannya. Di antara
// dua titik itu cerita terus berjalan. Karena objeknya memegang REFERENSI ke
// `currentVNState` dan `vnDialogueHistory` yang hidup, yang tertulis ke berkas
// adalah state saat antrean jalan.
//
// Yang membuatnya berbahaya bukan cuma "isinya agak baru". Indeks dan timestamp
// diambil saat permintaan, sementara variabel dan riwayat ikut bergerak, jadi
// hasilnya save yang isinya tidak konsisten dengan posisinya sendiri: pemain
// memuatnya dan mendapat variabel dari masa depan pada baris dialog yang lama.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { muatCore, muatSaveSystem } = require('./helpers/engine-sandbox');
const { engineDir } = require('./helpers/paths');

const storyCarry = require(path.join(engineDir, 'story-carry.js'));

function sesiCerita(core, variabel, riwayat) {
    core.setState({
        currentStoryTitle: 'Novel Uji',
        currentChapter: 'Chapter 1',
        currentVNIndex: 4,
        vnDialogueHistory: riwayat || [],
        currentVNState: Object.assign({}, storyCarry.stateAwal(), { variables: variabel || {} }),
        currentVNScript: [{ type: 'dialogue', text: 'A' }]
    });
}

/** Biarkan antrean save menyelesaikan gilirannya. */
function tungguAntrean() {
    return new Promise(lanjut => setImmediate(lanjut));
}

const pengirim = { sender: { send() {} } };

test('variabel yang berubah sebelum antrean menulis tidak ikut tersimpan', async () => {
    const { core } = muatCore();
    const { tulisan, handlers } = muatSaveSystem({ core });
    sesiCerita(core, { skor: 1 });

    handlers['vn-engine:save-game'](pengirim, { slotId: 1 });
    core.getState().currentVNState.variables.skor = 9;
    await tungguAntrean();

    assert.equal(tulisan.length, 1);
    assert.equal(tulisan[0].state.variables.skor, 1,
        'Yang tersimpan adalah state saat Simpan ditekan, bukan saat antrean sempat jalan.');
});

test('riwayat dialog yang bertambah sebelum antrean menulis tidak ikut tersimpan', async () => {
    const { core } = muatCore();
    const { tulisan, handlers } = muatSaveSystem({ core });
    sesiCerita(core, {}, [{ speaker: 'Rin', text: 'Baris pertama.' }]);

    handlers['vn-engine:save-game'](pengirim, { slotId: 1 });
    core.getState().vnDialogueHistory.push({ speaker: 'Rin', text: 'Baris sesudah Simpan.' });
    await tungguAntrean();

    assert.equal(tulisan[0].history.length, 1);
    assert.equal(tulisan[0].history[0].text, 'Baris pertama.');
});

test('salinan lepas sampai ke dalam, bukan cuma satu lapis', async () => {
    const { core } = muatCore();
    const { tulisan, handlers } = muatSaveSystem({ core });
    sesiCerita(core, { inventaris: { kantong: ['kunci'] }, rute: ['baik'] });

    handlers['vn-engine:save-game'](pengirim, { slotId: 1 });
    // Salinan dangkal akan lolos test sebelumnya tapi bocor di sini: objek dan
    // array bersarang masih dibagi dengan state hidup.
    const hidup = core.getState().currentVNState.variables;
    hidup.inventaris.kantong.push('peta');
    hidup.rute.push('rahasia');
    await tungguAntrean();

    assert.deepEqual(tulisan[0].state.variables.inventaris.kantong, ['kunci']);
    assert.deepEqual(tulisan[0].state.variables.rute, ['baik']);
});

test('data extension di dalam state ikut terlepas', async () => {
    const { core } = muatCore();
    const { tulisan, handlers } = muatSaveSystem({ core });
    const { currentVNState } = core.getState();
    sesiCerita(core, {});
    core.getState().currentVNState.extensions = { 'galeri.chocomint': { versi: 1, dibuka: ['a'] } };

    handlers['vn-engine:save-game'](pengirim, { slotId: 1 });
    core.getState().currentVNState.extensions['galeri.chocomint'].dibuka.push('b');
    await tungguAntrean();

    assert.deepEqual(tulisan[0].state.extensions['galeri.chocomint'].dibuka, ['a'],
        'State extension tidak boleh berbagi referensi dengan sesi hidup.');
    assert.ok(currentVNState !== undefined || true);
});

test('autosave memakai kontrak potret yang sama', async () => {
    const { core } = muatCore();
    const { save, tulisan } = muatSaveSystem({ core });
    sesiCerita(core, { skor: 1 });

    save.autoSave('uji');
    core.getState().currentVNState.variables.skor = 9;
    await tungguAntrean();

    assert.equal(tulisan.length, 1);
    assert.equal(tulisan[0].state.variables.skor, 1);
    assert.equal(tulisan[0].savedBy, 'auto');
});

test('dua permintaan berturut-turut menyimpan dua potret yang berbeda', async () => {
    const { core } = muatCore();
    const { tulisan, handlers } = muatSaveSystem({ core });
    sesiCerita(core, { skor: 1 });

    handlers['vn-engine:save-game'](pengirim, { slotId: 1 });
    core.getState().currentVNState.variables.skor = 2;
    core.setState({ currentVNIndex: 7 });
    handlers['vn-engine:save-game'](pengirim, { slotId: 2 });
    core.getState().currentVNState.variables.skor = 3;
    await tungguAntrean();
    await tungguAntrean();

    assert.equal(tulisan.length, 2);
    assert.equal(tulisan[0].state.variables.skor, 1);
    assert.equal(tulisan[0].index, 4);
    assert.equal(tulisan[1].state.variables.skor, 2);
    assert.equal(tulisan[1].index, 7,
        'Indeks dan isi harus berasal dari permintaan yang sama, bukan bercampur.');
});

// Mengambil potret di titik permintaan memang benar, tapi pengambilannya sendiri
// bisa gagal: data extension dengan referensi melingkar membuat penyalinan JSON
// melempar. Tanpa penangkap di batas handler, exception-nya keluar dari handler IPC
// dan pemain tidak menerima save-error MAUPUN save-success. Dari kursi pemain,
// tombol Simpan seolah tidak melakukan apa-apa.
test('kegagalan memotret state mengirim satu save-error dan tidak menulis apa pun', async () => {
    const { core } = muatCore();
    const { tulisan, handlers } = muatSaveSystem({ core });
    sesiCerita(core, { skor: 1 });

    const melingkar = { versi: 1 };
    melingkar.diriSendiri = melingkar;
    core.getState().currentVNState.extensions = { 'nakal.chocomint': melingkar };

    const pesan = [];
    const penerima = { sender: { send(channel, muatan) { pesan.push({ channel, muatan }); } } };

    assert.doesNotThrow(() => handlers['vn-engine:save-game'](penerima, { slotId: 1 }),
        'Exception tidak boleh keluar dari handler IPC.');
    await tungguAntrean();

    assert.equal(tulisan.length, 0, 'Slot lama tidak boleh tersentuh.');
    const error = pesan.filter(p => p.channel === 'vn-engine:save-error');
    assert.equal(error.length, 1);
    assert.equal(pesan.some(p => p.channel === 'vn-engine:save-success'), false);
    assert.match(error[0].muatan.error, /tidak dapat disimpan/i);
});

test('permintaan berikutnya dengan data yang wajar tetap berhasil', async () => {
    const { core } = muatCore();
    const { tulisan, handlers } = muatSaveSystem({ core });
    sesiCerita(core, { skor: 1 });

    const melingkar = { versi: 1 };
    melingkar.diriSendiri = melingkar;
    core.getState().currentVNState.extensions = { 'nakal.chocomint': melingkar };
    handlers['vn-engine:save-game'](pengirim, { slotId: 1 });
    await tungguAntrean();

    // Extension membereskan dirinya, lalu pemain menyimpan lagi.
    core.getState().currentVNState.extensions = { 'nakal.chocomint': { versi: 1 } };
    handlers['vn-engine:save-game'](pengirim, { slotId: 1 });
    await tungguAntrean();

    assert.equal(tulisan.length, 1, 'Antrean harus tetap bisa dipakai sesudah satu kegagalan capture.');
    assert.deepEqual(tulisan[0].state.extensions['nakal.chocomint'], { versi: 1 });
});

test('autosave yang gagal memotret tidak menghentikan cerita', async () => {
    const { core } = muatCore();
    const { save, tulisan } = muatSaveSystem({ core });
    sesiCerita(core, { skor: 1 });

    const melingkar = { versi: 1 };
    melingkar.diriSendiri = melingkar;
    core.getState().currentVNState.extensions = { 'nakal.chocomint': melingkar };

    // Jaring pengaman yang menjatuhkan cerita bukan jaring pengaman. autoSave()
    // menangkap kegagalan potretnya sendiri, bukan menitipkannya ke penangkap milik
    // core: janji yang bergantung pada pemanggil akan lepas begitu ada pemanggil kedua.
    assert.doesNotThrow(() => save.autoSave('uji'));
    await tungguAntrean();
    assert.equal(tulisan.length, 0, 'Slot otomatis tidak boleh ditimpa oleh potret yang gagal.');
});

test('potret tidak ikut berubah walau state hidup diganti seluruhnya', async () => {
    const { core } = muatCore();
    const { tulisan, handlers } = muatSaveSystem({ core });
    sesiCerita(core, { skor: 1 });

    handlers['vn-engine:save-game'](pengirim, { slotId: 1 });
    // Pemain memuat save lain, atau pindah chapter, sebelum antreannya jalan.
    sesiCerita(core, { skor: 99 });
    core.setState({ currentChapter: 'Chapter 9' });
    await tungguAntrean();

    assert.equal(tulisan[0].state.variables.skor, 1);
    assert.equal(tulisan[0].chapter, 'Chapter 1');
});
