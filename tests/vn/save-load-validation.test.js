// VN-02 (B): envelope save divalidasi SEBELUM sesi hidup diganti.
//
// `restoreEngineStateFromSave()` memanggil `engineCore.setState()` dengan isi save
// apa adanya. Indeks tidak diperiksa sama sekali, jadi `-1`, `"1"`, `1.5` dan angka
// jauh di luar naskah semuanya terpasang begitu saja ke sesi yang sedang berjalan.
//
// Yang membuatnya buruk bukan cuma save rusak yang gagal dimuat. Kegagalannya
// terjadi SESUDAH sesi lama ditimpa, jadi pemain kehilangan posisi yang sedang ia
// mainkan untuk menukarnya dengan posisi yang tidak sah. Urutan yang benar adalah
// sebaliknya: periksa dulu semuanya, baru ganti.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { muatCore, muatSaveSystem } = require('./helpers/engine-sandbox');
const { engineDir } = require('./helpers/paths');

const storyCarry = require(path.join(engineDir, 'story-carry.js'));

// Penolakan diperiksa lewat KODE, bukan lewat pesan atau sekadar "melempar sesuatu".
// Tanpa itu sebagian test di sini lolos karena alasan yang salah: identitas berisi
// `..` menunjuk folder yang memang tidak ada, jadi readFileSync melempar ENOENT dan
// asersi "harus melempar" terpenuhi tanpa satu pun pemeriksaan identitas berjalan.
function tolakDengan(kode, jalankan, catatan) {
    try {
        jalankan();
    } catch (error) {
        assert.equal(error.code, kode, catatan + ' (pesan: ' + error.message + ')');
        return;
    }
    assert.fail(catatan + ' tidak ditolak sama sekali.');
}

const NASKAH = [
    { type: 'dialogue', text: 'Baris nol.' },
    { type: 'dialogue', text: 'Baris satu.' },
    { type: 'dialogue', text: 'Baris dua.' }
];

/** Root uji berisi satu novel dengan satu chapter biasa dan satu side story. */
function buatRoot(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vn-uji-save-'));
    t.after(() => {
        assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir())));
        fs.rmSync(root, { recursive: true, force: true });
    });
    const tulisNaskah = (novel, chapter, isi) => {
        const dir = path.join(root, 'aset', 'game', 'visual_novels', novel, chapter);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'script.json'), JSON.stringify(isi, null, 2), 'utf8');
    };
    tulisNaskah('Novel Uji', 'Chapter 1', NASKAH);
    tulisNaskah('Novel Uji', path.join('SideStories', 'Malam Terakhir'), NASKAH);
    tulisNaskah('Novel Lain', 'Chapter 1', NASKAH);
    tulisNaskah('Novel 夜明け', 'Bab Satu Dengan Spasi', NASKAH);
    return root;
}

/** Sesi yang sedang dimainkan pemain, yang tidak boleh rusak oleh load yang gagal. */
function sesiBerjalan(core) {
    core.setState({
        currentStoryTitle: 'Novel Uji',
        currentChapter: 'Chapter 1',
        currentVNIndex: 2,
        vnDialogueHistory: [{ speaker: 'Rin', text: 'Sedang dimainkan.' }],
        currentVNState: Object.assign({}, storyCarry.stateAwal(), { variables: { skor: 7 } }),
        currentVNScript: NASKAH
    });
    return {
        chapter: 'Chapter 1',
        index: 2,
        skor: 7
    };
}

function sesiSekarang(core) {
    const s = core.getState();
    return { chapter: s.currentChapter, index: s.currentVNIndex, skor: s.currentVNState.variables.skor };
}

function saveSah(tambahan) {
    return Object.assign({
        storyTitle: 'Novel Uji', chapter: 'Chapter 1', index: 1,
        history: [], state: { variables: { skor: 1 } }
    }, tambahan);
}

test('save yang sah tetap dimuat seperti biasa', (t) => {
    const root = buatRoot(t);
    const { core } = muatCore();
    const { save } = muatSaveSystem({ core, naskahJson: null });
    sesiBerjalan(core);

    const hasil = save.restoreEngineStateFromSave(saveSah(), { root });

    assert.equal(hasil.state.currentVNIndex, 1);
    assert.equal(hasil.state.currentVNState.variables.skor, 1);
    assert.equal(hasil.state.currentVNScript.length, 3);
});

test('indeks yang tidak sah ditolak tanpa menyentuh sesi yang sedang berjalan', (t) => {
    const root = buatRoot(t);
    const { core } = muatCore();
    const { save } = muatSaveSystem({ core, naskahJson: null });

    // Bukan cuma angka aneh: string "1" akan membuat aritmetika indeks jadi
    // penggabungan teks, dan pecahan tidak pernah cocok dengan entri mana pun.
    for (const index of [-1, '1', 1.5, 999, null, undefined, NaN, {}, [1]]) {
        const sebelum = sesiBerjalan(core);
        tolakDengan(save.SAVE_DITOLAK.INDEKS,
            () => save.restoreEngineStateFromSave(saveSah({ index }), { root }),
            'Index ' + JSON.stringify(index));
        assert.deepEqual(sesiSekarang(core), sebelum,
            'Sesi pemain harus utuh sesudah load ditolak.');
    }
});

test('indeks di ujung naskah diterima sebagai chapter yang sudah tamat', (t) => {
    const root = buatRoot(t);
    const { core } = muatCore();
    const { save } = muatSaveSystem({ core, naskahJson: null });
    sesiBerjalan(core);

    // Autosave sesudah baris terakhir memang menghasilkan indeks == panjang naskah,
    // dan core membacanya sebagai "chapter selesai". Satu di atas itu tidak punya
    // arti apa pun dan harus ditolak.
    const hasil = save.restoreEngineStateFromSave(saveSah({ index: NASKAH.length }), { root });
    assert.equal(hasil.state.currentVNIndex, NASKAH.length);

    sesiBerjalan(core);
    tolakDengan(save.SAVE_DITOLAK.INDEKS,
        () => save.restoreEngineStateFromSave(saveSah({ index: NASKAH.length + 1 }), { root }),
        'Indeks satu di atas panjang naskah');
});

test('save milik novel lain ditolak saat pemiliknya diketahui', (t) => {
    const root = buatRoot(t);
    const { core } = muatCore();
    const { save } = muatSaveSystem({ core, naskahJson: null });
    const sebelum = sesiBerjalan(core);

    tolakDengan(save.SAVE_DITOLAK.PEMILIK,
        () => save.restoreEngineStateFromSave(saveSah({ storyTitle: 'Novel Lain' }), {
            root, expectedStoryTitle: 'Novel Uji'
        }),
        'Save milik novel lain');
    assert.deepEqual(sesiSekarang(core), sebelum);

    // Tanpa pemilik yang diketahui, muat tetap boleh: hub memang memuat novel lain.
    const hasil = save.restoreEngineStateFromSave(saveSah({ storyTitle: 'Novel Lain' }), { root });
    assert.equal(hasil.state.currentStoryTitle, 'Novel Lain');
});

test('identitas yang mengandung traversal ditolak sebelum menyentuh disk', (t) => {
    const root = buatRoot(t);
    const { core } = muatCore();
    const { save } = muatSaveSystem({ core, naskahJson: null });

    const jahat = [
        { storyTitle: '../OutsideNovel', chapter: 'Chapter 1' },
        { storyTitle: 'Novel Uji', chapter: '../../OutsideChapter' },
        { storyTitle: 'Novel Uji', chapter: 'Sub/Folder/Lagi' },
        { storyTitle: 'Novel Uji', chapter: '/absolut' },
        { storyTitle: '', chapter: 'Chapter 1' },
        { storyTitle: 'Novel Uji', chapter: '' }
    ];

    for (const identitas of jahat) {
        const sebelum = sesiBerjalan(core);
        tolakDengan(save.SAVE_DITOLAK.IDENTITAS,
            () => save.restoreEngineStateFromSave(saveSah(identitas), { root }),
            'Identitas ' + JSON.stringify(identitas));
        assert.deepEqual(sesiSekarang(core), sebelum);
    }
});

test('side story, judul Unicode, dan folder berspasi tetap bisa dimuat', (t) => {
    const root = buatRoot(t);
    const { core } = muatCore();
    const { save } = muatSaveSystem({ core, naskahJson: null });

    const sideStory = save.restoreEngineStateFromSave(
        saveSah({ chapter: 'SideStories/Malam Terakhir' }), { root });
    assert.equal(sideStory.state.currentChapter, 'SideStories/Malam Terakhir');
    assert.equal(sideStory.state.currentVNScript.length, 3);

    const unicode = save.restoreEngineStateFromSave(
        saveSah({ storyTitle: 'Novel 夜明け', chapter: 'Bab Satu Dengan Spasi' }), { root });
    assert.equal(unicode.state.currentVNScript.length, 3);
});

test('chapter yang naskahnya hilang ditolak tanpa merusak sesi', (t) => {
    const root = buatRoot(t);
    const { core } = muatCore();
    const { save } = muatSaveSystem({ core, naskahJson: null });
    const sebelum = sesiBerjalan(core);

    tolakDengan(save.SAVE_DITOLAK.NASKAH,
        () => save.restoreEngineStateFromSave(saveSah({ chapter: 'Chapter Tak Ada' }), { root }),
        'Chapter tanpa naskah');
    assert.deepEqual(sesiSekarang(core), sebelum);
});

test('naskah yang isinya bukan array ditolak, bukan dimuat sebagai chapter kosong', (t) => {
    const root = buatRoot(t);
    const { core } = muatCore();
    const { save } = muatSaveSystem({ core, naskahJson: null });
    fs.writeFileSync(
        path.join(root, 'aset', 'game', 'visual_novels', 'Novel Uji', 'Chapter 1', 'script.json'),
        '{"oops":"rusak"}', 'utf8');
    const sebelum = sesiBerjalan(core);

    tolakDengan(save.SAVE_DITOLAK.NASKAH,
        () => save.restoreEngineStateFromSave(saveSah(), { root }),
        'Naskah yang root-nya bukan array');
    assert.deepEqual(sesiSekarang(core), sebelum);
});

test('history dan callStack yang bentuknya salah ditolak, bukan diam-diam dikosongkan', (t) => {
    const root = buatRoot(t);
    const { core } = muatCore();
    const { save } = muatSaveSystem({ core, naskahJson: null });

    for (const rusak of [
        { history: 'bukan array' },
        { history: [{ text: 'a' }, null] },
        { state: { variables: 'bukan objek' } },
        { state: { callStack: 'bukan array' } },
        { state: { callStack: [{ tanpaIndeks: true }] } },
        { state: 'bukan objek' }
    ]) {
        const sebelum = sesiBerjalan(core);
        tolakDengan(save.SAVE_DITOLAK.ENVELOPE,
            () => save.restoreEngineStateFromSave(saveSah(rusak), { root }),
            'Envelope ' + JSON.stringify(rusak));
        assert.deepEqual(sesiSekarang(core), sebelum);
    }
});

test('validasi tidak memutasi isi save yang diperiksanya', (t) => {
    const root = buatRoot(t);
    const { core } = muatCore();
    const { save } = muatSaveSystem({ core, naskahJson: null });
    sesiBerjalan(core);

    const saveData = saveSah({ history: [{ speaker: 'Rin', text: 'a' }] });
    const salinan = JSON.stringify(saveData);
    save.restoreEngineStateFromSave(saveData, { root });

    assert.equal(JSON.stringify(saveData), salinan);
});

test('state yang dipulihkan tidak berbagi referensi dengan isi berkas save', (t) => {
    const root = buatRoot(t);
    const { core } = muatCore();
    const { save } = muatSaveSystem({ core, naskahJson: null });
    sesiBerjalan(core);

    const saveData = saveSah({ state: { variables: { inventaris: ['kunci'] } } });
    save.restoreEngineStateFromSave(saveData, { root });

    // Kalau referensinya dibagi, cerita yang berjalan sesudah load akan diam-diam
    // ikut mengubah objek yang dianggap "isi berkas" oleh pemanggil lain.
    core.getState().currentVNState.variables.inventaris.push('peta');
    assert.deepEqual(saveData.state.variables.inventaris, ['kunci']);
});
