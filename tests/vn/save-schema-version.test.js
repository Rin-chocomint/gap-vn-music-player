// VN-02 (C): versi FORMAT save, kompatibilitas, dan jalur legacy.
//
// Tiga angka yang gampang tertukar dan fungsinya berbeda:
//
//   saveSchemaVersion  bentuk envelope-nya. Milik berkas ini, naik hanya kalau
//                      reader lama akan salah membaca bentuk barunya.
//   runtimeVersion     versi aplikasi yang menulis. Untuk diagnosis, bukan gerbang.
//   contentRevision    versi naskahnya. Belum ada, milik VN-05.
//
// Sebelum ini save membawa `engineVersion: '0.0.9'` yang di-hardcode padahal
// aplikasinya sudah 0.0.0.10, dan tidak ada satu pun pembaca yang memakainya. Angka
// yang salah dan tak terpakai lebih buruk daripada tidak ada: ia menyesatkan orang
// yang membuka berkas save untuk mendiagnosis sesuatu.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { muatCore, muatSaveSystem } = require('./helpers/engine-sandbox');
const { engineDir, productRoot } = require('./helpers/paths');

const storyCarry = require(path.join(engineDir, 'story-carry.js'));

const NASKAH = [
    { type: 'dialogue', text: 'Baris nol.' },
    { type: 'dialogue', text: 'Baris satu.' }
];

function buatRoot(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vn-uji-versi-'));
    t.after(() => {
        assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir())));
        fs.rmSync(root, { recursive: true, force: true });
    });
    const dir = path.join(root, 'aset', 'game', 'visual_novels', 'Novel Uji', 'Chapter 1');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'script.json'), JSON.stringify(NASKAH, null, 2), 'utf8');
    return root;
}

function sesiCerita(core) {
    core.setState({
        currentStoryTitle: 'Novel Uji',
        currentChapter: 'Chapter 1',
        currentVNIndex: 1,
        vnDialogueHistory: [],
        currentVNState: Object.assign({}, storyCarry.stateAwal(), { variables: { skor: 1 } }),
        currentVNScript: NASKAH
    });
}

const pengirim = { sender: { send() {} } };
const tungguAntrean = () => new Promise(lanjut => setImmediate(lanjut));

/** Envelope seperti yang ditulis versi sebelum ada penanda format. */
function saveLegacy(tambahan) {
    return Object.assign({
        engineVersion: '0.0.9',
        storyTitle: 'Novel Uji', chapter: 'Chapter 1', index: 1,
        history: [], state: { variables: { skor: 3 } },
        timestamp: '2026-01-01T00:00:00.000Z'
    }, tambahan);
}

test('save baru membawa versi format dan versi aplikasi yang sebenarnya', async () => {
    const { core } = muatCore();
    const { save, tulisan, handlers } = muatSaveSystem({ core });
    sesiCerita(core);

    handlers['vn-engine:save-game'](pengirim, { slotId: 1 });
    await tungguAntrean();

    const ditulis = tulisan[0];
    assert.equal(ditulis.saveSchemaVersion, save.SAVE_SCHEMA_VERSION);
    assert.equal(typeof ditulis.runtimeVersion, 'string');
    assert.ok(ditulis.runtimeVersion.length > 0);

    // Angkanya harus benar-benar versi aplikasi ini, bukan konstanta yang dikarang.
    const manifest = JSON.parse(fs.readFileSync(path.join(productRoot, 'versions.json'), 'utf8'));
    assert.equal(ditulis.runtimeVersion, manifest.app.version);

    assert.equal('engineVersion' in ditulis, false,
        'Field lama yang isinya salah dan tidak dibaca siapa pun tidak ikut ditulis lagi.');
});

test('save legacy tanpa penanda versi tetap dapat dimuat, dan migrasinya dilaporkan', (t) => {
    const root = buatRoot(t);
    const { core } = muatCore();
    const { save } = muatSaveSystem({ core, naskahJson: null });
    sesiCerita(core);

    const hasil = save.restoreEngineStateFromSave(saveLegacy(), { root });

    assert.equal(hasil.state.currentVNState.variables.skor, 3);
    assert.equal(hasil.migrasi.dariVersi, 0, 'Save tanpa penanda dianggap format 0, bukan format sekarang.');
    assert.ok(Array.isArray(hasil.migrasi.perubahan));
    assert.ok(hasil.migrasi.perubahan.length > 0, 'Migrasi yang diam sama saja dengan tidak ada migrasi.');
});

test('save yang sudah membawa versi sekarang tidak dilaporkan sebagai migrasi', (t) => {
    const root = buatRoot(t);
    const { core } = muatCore();
    const { save } = muatSaveSystem({ core, naskahJson: null });
    sesiCerita(core);

    const hasil = save.restoreEngineStateFromSave(
        saveLegacy({ saveSchemaVersion: save.SAVE_SCHEMA_VERSION }), { root });

    assert.equal(hasil.migrasi.dariVersi, save.SAVE_SCHEMA_VERSION);
    assert.deepEqual(hasil.migrasi.perubahan, []);
});

test('save dari aplikasi yang lebih baru ditolak, bukan ditebak-tebak', (t) => {
    const root = buatRoot(t);
    const { core } = muatCore();
    const { save } = muatSaveSystem({ core, naskahJson: null });
    sesiCerita(core);
    const sebelum = core.getState().currentVNIndex;

    try {
        save.restoreEngineStateFromSave(
            saveLegacy({ saveSchemaVersion: save.SAVE_SCHEMA_VERSION + 1, runtimeVersion: '9.9.9' }),
            { root });
        assert.fail('Format yang lebih baru seharusnya ditolak.');
    } catch (error) {
        assert.equal(error.code, save.SAVE_DITOLAK.VERSI);
        assert.match(error.message, /lebih baru/i,
            'Pemain harus tahu ini soal versi, bukan berkas rusak.');
        assert.match(error.message, /9\.9\.9/,
            'Sebutkan versi yang menulisnya supaya pemain tahu harus memperbarui ke mana.');
    }
    assert.equal(core.getState().currentVNIndex, sebelum, 'Sesi berjalan tidak boleh tersentuh.');
});

test('penanda versi yang bentuknya salah ditolak sebagai envelope rusak', (t) => {
    const root = buatRoot(t);
    const { core } = muatCore();
    const { save } = muatSaveSystem({ core, naskahJson: null });

    for (const saveSchemaVersion of ['1', 1.5, -1, {}, true]) {
        sesiCerita(core);
        try {
            save.restoreEngineStateFromSave(saveLegacy({ saveSchemaVersion }), { root });
            assert.fail('Penanda ' + JSON.stringify(saveSchemaVersion) + ' seharusnya ditolak.');
        } catch (error) {
            assert.equal(error.code, save.SAVE_DITOLAK.ENVELOPE, error.message);
        }
    }
});

test('migrasi tidak memutasi berkas save yang dibacanya', (t) => {
    const root = buatRoot(t);
    const { core } = muatCore();
    const { save } = muatSaveSystem({ core, naskahJson: null });
    sesiCerita(core);

    const saveData = saveLegacy();
    const salinan = JSON.stringify(saveData);
    save.restoreEngineStateFromSave(saveData, { root });

    assert.equal(JSON.stringify(saveData), salinan,
        'Berkas save di disk tidak boleh ikut berubah hanya karena dibaca.');
});

test('save legacy yang membawa bgmState lama tetap mendapatkan musiknya', (t) => {
    const root = buatRoot(t);
    const { core } = muatCore();
    const { save } = muatSaveSystem({ core, naskahJson: null });
    sesiCerita(core);

    // Format awal memakai `bgmState`; carry canonical sekarang `lastBgmState`.
    const hasil = save.restoreEngineStateFromSave(
        saveLegacy({ state: { variables: {}, bgmState: { src: 'tema.ogg', time: 12 } } }), { root });

    assert.deepEqual(hasil.state.currentVNState.lastBgmState, { src: 'tema.ogg', time: 12 });
    assert.deepEqual(hasil.state.currentVNState.bgmState, { src: 'tema.ogg', time: 12 },
        'Bentuk lamanya dipertahankan supaya pembaca lama tidak kehilangan apa pun.');
    assert.ok(hasil.migrasi.perubahan.some(catatan => /bgm/i.test(catatan)),
        'Perubahan yang benar-benar terjadi harus disebut, bukan cuma penanda versinya.');
});

test('save yang dimuat lalu disimpan lagi naik ke format sekarang', async (t) => {
    const root = buatRoot(t);
    const { core } = muatCore();
    const { save, tulisan, handlers } = muatSaveSystem({ core, naskahJson: null });

    save.restoreEngineStateFromSave(saveLegacy(), { root });
    handlers['vn-engine:save-game'](pengirim, { slotId: 1 });
    await tungguAntrean();

    assert.equal(tulisan[0].saveSchemaVersion, save.SAVE_SCHEMA_VERSION);
    assert.equal(tulisan[0].state.variables.skor, 3, 'Isinya tetap milik save legacy tadi.');
});
