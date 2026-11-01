// VN-02 (B): call stack di dalam save memakai kontrak runtime, bukan kontrak baru.
//
// `core.js` menyimpannya sebagai ARRAY ANGKA: `callStack.push(currentVNIndex + 1)`
// saat `call`, lalu `currentVNIndex = callStack.pop()` saat `return`. Tidak ada
// pembungkus objek di mana pun, dan tidak ada migrasi yang mengubahnya.
//
// Validator envelope sempat menuntut bentuk `{returnIndex}`. Akibatnya bukan
// pemeriksaan yang terlalu ketat, melainkan regresi pada jalur paling normal:
// setiap save yang dibuat sesudah `call` menjadi tidak bisa dimuat sama sekali.
// Sisi sebaliknya sama buruknya, karena bingkai objek yang diterima akan dipasang
// apa adanya lalu `return` memindahkan `currentVNIndex` ke sebuah objek.
//
// Fixture di berkas ini karena itu DIHASILKAN interpreter, bukan ditulis tangan.
// Envelope buatan tangan cuma membuktikan validator setuju dengan dirinya sendiri.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { muatCore, muatSaveSystem } = require('./helpers/engine-sandbox');
const { engineDir } = require('./helpers/paths');

const storyCarry = require(path.join(engineDir, 'story-carry.js'));

const NASKAH = [
    { type: 'dialogue', text: 'Sebelum call' },
    { type: 'call', target: 'sisipan' },
    { type: 'dialogue', text: 'Sesudah return' },
    { type: 'label', name: 'sisipan' },
    { type: 'dialogue', text: 'Di dalam label' },
    { type: 'return' }
];

function buatRoot(t, naskah) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vn-uji-callstack-'));
    t.after(() => {
        assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir())));
        fs.rmSync(root, { recursive: true, force: true });
    });
    const dir = path.join(root, 'aset', 'game', 'visual_novels', 'Novel Uji', 'Chapter 1');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'script.json'), JSON.stringify(naskah || NASKAH, null, 2), 'utf8');
    return root;
}

function mulaiCerita(core, naskah) {
    core.setState({
        currentStoryTitle: 'Novel Uji',
        currentChapter: 'Chapter 1',
        currentVNIndex: 0,
        vnDialogueHistory: [],
        currentVNState: Object.assign({}, storyCarry.stateAwal(), { variables: {}, callStack: [] }),
        currentVNScript: naskah || NASKAH
    });
    core.processAndSendVNUpdate();
}

function majuSatuBaris(core) {
    core.incrementIndex();
    core.processAndSendVNUpdate();
}

const pengirim = { sender: { send() {} } };
const tungguAntrean = () => new Promise(lanjut => setImmediate(lanjut));

test('save yang dibuat di dalam call bisa dimuat, lalu return kembali ke pemanggilnya', async (t) => {
    const root = buatRoot(t);
    const { core } = muatCore();
    const { tulisan, handlers } = muatSaveSystem({ core, naskahJson: null });

    mulaiCerita(core);
    majuSatuBaris(core); // masuk lewat `call`, berhenti pada dialog di dalam label
    assert.equal(core.getState().currentVNIndex, 4);
    assert.deepEqual(core.getState().currentVNState.callStack, [2],
        'Ini bentuk yang benar-benar dibuat runtime.');

    handlers['vn-engine:save-game'](pengirim, { slotId: 1 });
    await tungguAntrean();
    const berkasSave = tulisan[0];
    assert.deepEqual(berkasSave.state.callStack, [2]);

    // Pemain menutup permainan, lalu memuat save itu di sesi baru.
    const sesiBaru = muatCore();
    const saveBaru = muatSaveSystem({ core: sesiBaru.core, naskahJson: null });
    saveBaru.save.restoreEngineStateFromSave(berkasSave, { root });
    assert.equal(sesiBaru.core.getState().currentVNIndex, 4);
    assert.deepEqual(sesiBaru.core.getState().currentVNState.callStack, [2]);

    // Lanjutkan sampai `return`: ceritanya harus kembali ke baris sesudah call.
    majuSatuBaris(sesiBaru.core);
    assert.equal(sesiBaru.core.getState().currentVNIndex, 2);
    assert.equal(NASKAH[sesiBaru.core.getState().currentVNIndex].text, 'Sesudah return');
    assert.deepEqual(sesiBaru.core.getState().currentVNState.callStack, []);
});

test('call bersarang juga bertahan lewat save dan load', async (t) => {
    const naskah = [
        { type: 'dialogue', text: 'Mulai' },
        { type: 'call', target: 'luar' },
        { type: 'dialogue', text: 'Kembali ke utama' },
        { type: 'label', name: 'luar' },
        { type: 'call', target: 'dalam' },
        { type: 'dialogue', text: 'Kembali ke luar' },
        { type: 'return' },
        { type: 'label', name: 'dalam' },
        { type: 'dialogue', text: 'Paling dalam' },
        { type: 'return' }
    ];
    const root = buatRoot(t, naskah);
    const { core } = muatCore();
    const { tulisan, handlers } = muatSaveSystem({ core, naskahJson: null });

    mulaiCerita(core, naskah);
    majuSatuBaris(core); // masuk dua call sekaligus, berhenti di "Paling dalam"
    assert.equal(naskah[core.getState().currentVNIndex].text, 'Paling dalam');
    assert.equal(core.getState().currentVNState.callStack.length, 2);

    handlers['vn-engine:save-game'](pengirim, { slotId: 1 });
    await tungguAntrean();

    const sesiBaru = muatCore();
    const saveBaru = muatSaveSystem({ core: sesiBaru.core, naskahJson: null });
    saveBaru.save.restoreEngineStateFromSave(tulisan[0], { root });

    majuSatuBaris(sesiBaru.core);
    assert.equal(naskah[sesiBaru.core.getState().currentVNIndex].text, 'Kembali ke luar');
    majuSatuBaris(sesiBaru.core);
    assert.equal(naskah[sesiBaru.core.getState().currentVNIndex].text, 'Kembali ke utama');
    assert.deepEqual(sesiBaru.core.getState().currentVNState.callStack, []);
});

test('bentuk call stack yang tidak dimengerti runtime ditolak sebelum sesi diganti', (t) => {
    const root = buatRoot(t);
    const { core } = muatCore();
    const { save } = muatSaveSystem({ core, naskahJson: null });

    const tidakSah = [
        [{ returnIndex: 1 }],   // bentuk objek: `return` akan memasang objek jadi indeks
        ['2'],                  // string: aritmetika indeks berubah jadi penggabungan teks
        [1.5],
        [-1],
        [null],
        'bukan array',
        [NASKAH.length + 1]     // tujuan kembali di luar naskah
    ];

    for (const callStack of tidakSah) {
        mulaiCerita(core);
        const sebelum = core.getState().currentVNIndex;
        try {
            save.restoreEngineStateFromSave({
                storyTitle: 'Novel Uji', chapter: 'Chapter 1', index: 4,
                history: [], state: { variables: {}, callStack }
            }, { root });
            assert.fail('Call stack ' + JSON.stringify(callStack) + ' seharusnya ditolak.');
        } catch (error) {
            assert.ok(error.code === save.SAVE_DITOLAK.ENVELOPE || error.code === save.SAVE_DITOLAK.INDEKS,
                'Penolakan harus keputusan, bukan kebetulan: ' + error.message);
        }
        assert.equal(core.getState().currentVNIndex, sebelum);
    }
});

test('call stack kosong dan tidak ada sama sekali tetap sah', (t) => {
    const root = buatRoot(t);
    const { core } = muatCore();
    const { save } = muatSaveSystem({ core, naskahJson: null });
    const dasar = { storyTitle: 'Novel Uji', chapter: 'Chapter 1', index: 0, history: [] };

    for (const state of [{ variables: {} }, { variables: {}, callStack: [] }]) {
        const hasil = save.restoreEngineStateFromSave(Object.assign({}, dasar, { state }), { root });
        assert.deepEqual(hasil.state.currentVNState.callStack, []);
    }
});

test('tujuan kembali sama dengan panjang naskah diterima sebagai akhir chapter', (t) => {
    const root = buatRoot(t);
    const { core } = muatCore();
    const { save } = muatSaveSystem({ core, naskahJson: null });

    // `call` pada entri terakhir menghasilkan titik kembali == panjang naskah, dan
    // itu artinya chapter selesai sesudah return. Sama kontraknya dengan indeks.
    const hasil = save.restoreEngineStateFromSave({
        storyTitle: 'Novel Uji', chapter: 'Chapter 1', index: 4,
        history: [], state: { variables: {}, callStack: [NASKAH.length] }
    }, { root });

    assert.deepEqual(hasil.state.currentVNState.callStack, [NASKAH.length]);
});

// pendingJump menyimpan tujuan choice yang jump-nya ditunda. `commitChoiceTarget()`
// hanya menjalankan lompatan untuk STRING tak kosong; bentuk lain jatuh ke cabang
// "maju satu baris". Jadi pendingJump bertipe salah tidak gagal dengan berisik,
// melainkan diam-diam mengubah arti navigasi.
test('pendingJump yang bukan string ditolak sebelum sesi diganti', (t) => {
    const root = buatRoot(t);
    const { core } = muatCore();
    const { save } = muatSaveSystem({ core, naskahJson: null });

    for (const pendingJump of [{ target: 'akhir' }, ['akhir'], 3, true]) {
        mulaiCerita(core);
        const sebelum = core.getState().currentVNIndex;
        try {
            save.restoreEngineStateFromSave({
                storyTitle: 'Novel Uji', chapter: 'Chapter 1', index: 0,
                history: [], state: { variables: {}, pendingJump }
            }, { root });
            assert.fail('pendingJump ' + JSON.stringify(pendingJump) + ' seharusnya ditolak.');
        } catch (error) {
            assert.equal(error.code, save.SAVE_DITOLAK.ENVELOPE, error.message);
        }
        assert.equal(core.getState().currentVNIndex, sebelum);
    }
});

test('pendingJump berupa string bertahan lewat round-trip', (t) => {
    const root = buatRoot(t);
    const { core } = muatCore();
    const { save } = muatSaveSystem({ core, naskahJson: null });

    const hasil = save.restoreEngineStateFromSave({
        storyTitle: 'Novel Uji', chapter: 'Chapter 1', index: 0,
        history: [], state: { variables: {}, pendingJump: 'sisipan' }
    }, { root });

    assert.equal(hasil.state.currentVNState.pendingJump, 'sisipan');
});
