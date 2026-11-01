// VN-05 B tahap 1: perilaku navigasi runtime yang tidak boleh bergeser.
//
// Penyatuan resolver menyentuh jalur yang paling mahal kalau salah: ke mana cerita
// pergi. Jadi yang diuji di sini bukan layanannya, melainkan interpreter produk
// yang dijalankan sungguhan, dengan intent choice datang dari handler
// `vn-engine:choice-made` asli dan kelanjutan dari `vn-engine:request-next-line`
// asli. Memakai incrementIndex() saja akan melewati justru keputusan yang hidup di
// dalam handler.
//
// Aturan batas blok label/sub-label TIDAK diubah paket ini. Fixture perilaku di
// bawah merekam apa yang memang dilakukan handleJump() hari ini, termasuk yang
// terasa mengejutkan, supaya penyatuan berikutnya tidak menggesernya diam-diam.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { engineDir } = require('./helpers/paths');
const { muatCoreTerisolasi, muatSaveSystem, muatIpcHandlers } = require('./helpers/engine-sandbox');

const nav = require(path.join(engineDir, 'story-navigation.js'));
const storyCarry = require(path.join(engineDir, 'story-carry.js'));

function runtimeSession(script) {
    const { core, jendela } = muatCoreTerisolasi({ naskah: script });
    core.setState({
        currentStoryTitle: 'Novel Uji',
        currentChapter: 'Bab',
        currentVNIndex: 0,
        currentVNScript: script,
        currentVNState: Object.assign({}, storyCarry.stateAwal(), { variables: {} }),
        vnDialogueHistory: []
    });
    const handlers = muatIpcHandlers({ core, jendela });
    const event = { sender: { id: 21, send() {} } };

    return {
        core, jendela, handlers, event,
        index() { return core.getState().currentVNIndex; },
        state() { return core.getState().currentVNState; },
        lastPayload() {
            const kirim = jendela.terkirim.filter(x => x.kanal === 'vn-engine:update-display');
            return kirim.length ? kirim[kirim.length - 1].muatan : null;
        },
        mulai() { core.processAndSendVNUpdate(); return this.index(); },
        advance() {
            handlers['vn-engine:request-next-line'](event, {});
            return this.index();
        },
        jawabPilihan(optionIndex) {
            const payload = this.lastPayload();
            assert.ok(payload && payload.choiceToken, 'Prasyarat: intent pilihan dibuat core asli.');
            handlers['vn-engine:choice-made'](event, { choiceToken: payload.choiceToken, optionIndex });
            return this.index();
        }
    };
}

// --- Jump, choice, call/return ---

test('jump ke label mendarat di label itu, lewat interpreter produk', () => {
    const script = [
        { type: 'phase', name: 'Awal' },
        { type: 'dialogue', speaker: 'N', text: 'mulai' },
        { type: 'jump', target: 'Rumah' },
        { type: 'dialogue', speaker: 'N', text: 'terlewat' },
        { type: 'label', name: 'Rumah' },
        { type: 'dialogue', speaker: 'N', text: 'di rumah' }
    ];
    const sesi = runtimeSession(script);

    assert.equal(sesi.mulai(), 1);
    assert.equal(sesi.advance(), 5, 'Jump harus melewati entri 3, bukan jatuh ke baris berikutnya.');
    assert.equal(sesi.lastPayload().text, 'di rumah');
});

test('jump ke nama phase telanjang memakai fallback yang sama dengan layanan', () => {
    const script = [
        { type: 'phase', name: 'Awal' },
        { type: 'dialogue', speaker: 'N', text: 'mulai' },
        { type: 'jump', target: 'Penutup' },
        { type: 'dialogue', speaker: 'N', text: 'terlewat' },
        { type: 'phase', name: 'Penutup' },
        { type: 'dialogue', speaker: 'N', text: 'selesai' }
    ];
    assert.equal(nav.resolveTarget('Penutup', script).kind, 'phase');

    const sesi = runtimeSession(script);
    sesi.mulai();
    assert.equal(sesi.advance(), 5);
    assert.equal(sesi.lastPayload().text, 'selesai');
});

test('pilihan yang dijawab lewat handler produk pergi ke tujuan opsinya', () => {
    const script = [
        { type: 'phase', name: 'Awal' },
        {
            type: 'choice', speaker: 'N', text: 'Ke mana?', choices: [
                { text: 'Ke rumah', jump: 'Rumah' },
                { text: 'Ke kamar', jump: 'Kamar' }
            ]
        },
        { type: 'label', name: 'Rumah' },
        { type: 'dialogue', speaker: 'N', text: 'di rumah' },
        { type: 'label', name: 'Kamar' },
        { type: 'dialogue', speaker: 'N', text: 'di kamar' }
    ];
    const sesi = runtimeSession(script);
    sesi.mulai();
    // Label `Kamar` ada di index 4, tetapi entri label sendiri tidak ditampilkan:
    // engine melewatinya dan berhenti di entri konten pertama sesudahnya.
    assert.equal(sesi.jawabPilihan(1), 5);
    assert.equal(sesi.lastPayload().text, 'di kamar');
});

test('opsi tanpa tujuan melanjutkan linear, dan itu memang sah', () => {
    const script = [
        { type: 'phase', name: 'Awal' },
        { type: 'choice', speaker: 'N', text: 'Diam?', choices: [{ text: 'Diam', jump: '' }] },
        { type: 'dialogue', speaker: 'N', text: 'lanjut' }
    ];
    assert.equal(nav.resolveTarget('', script).status, 'linear');

    const sesi = runtimeSession(script);
    sesi.mulai();
    assert.equal(sesi.jawabPilihan(0), 2);
    assert.equal(sesi.lastPayload().text, 'lanjut');
});

test('call bertingkat lalu return kembali ke entri sesudah call', () => {
    const script = [
        { type: 'phase', name: 'Awal' },                                // 0
        { type: 'call', target: 'Luar' },                               // 1
        { type: 'dialogue', speaker: 'N', text: 'sesudah luar' },        // 2
        { type: 'label', name: 'Luar' },                                // 3
        { type: 'call', target: 'Dalam' },                              // 4
        { type: 'dialogue', speaker: 'N', text: 'sesudah dalam' },       // 5
        { type: 'return' },                                             // 6
        { type: 'label', name: 'Dalam' },                               // 7
        { type: 'dialogue', speaker: 'N', text: 'di dalam' },            // 8
        { type: 'return' }                                              // 9
    ];
    const sesi = runtimeSession(script);

    assert.equal(sesi.mulai(), 8, 'Dua call bersarang mendarat di isi blok terdalam.');
    assert.deepEqual(sesi.state().callStack, [2, 5]);

    assert.equal(sesi.advance(), 5, 'return pertama kembali ke titik sesudah call kedua.');
    assert.deepEqual(sesi.state().callStack, [2]);

    assert.equal(sesi.advance(), 2, 'return kedua kembali ke titik sesudah call pertama.');
    assert.deepEqual(sesi.state().callStack, []);
});

test('navigasi sampai akhir chapter berhenti tepat di panjang naskah', () => {
    const script = [
        { type: 'phase', name: 'Awal' },
        { type: 'dialogue', speaker: 'N', text: 'satu' },
        { type: 'dialogue', speaker: 'N', text: 'dua' }
    ];
    const sesi = runtimeSession(script);
    sesi.mulai();
    sesi.advance();
    assert.equal(sesi.advance(), script.length);
});

// --- Fixture perilaku: batas parent dan sub-label ---

// Rekaman perilaku handleJump() apa adanya. Yang paling gampang dianggap bug
// padahal memang perilaku sekarang: `##CONTINUE_PARENT##` di index 5 mendarat di
// index 8, MELEWATI dialogue di index 6, karena findEndOfSubLabelBlock() berhenti
// pada jump di index 7 lalu bergerak melewatinya. Kalau suatu hari itu diperbaiki,
// yang harus berubah adalah keputusan produk beserta test ini, bukan test ini saja.
const NASKAH_BLOK = [
    { type: 'phase', name: 'Awal' },                            // 0
    { type: 'label', name: 'Bab' },                             // 1
    { type: 'dialogue', speaker: 'N', text: 'A di Bab' },        // 2
    { type: 'label', name: 'Bab.Sub' },                         // 3
    { type: 'dialogue', speaker: 'N', text: 'B di Bab.Sub' },    // 4
    { type: 'jump', target: '##CONTINUE_PARENT##' },             // 5
    { type: 'dialogue', speaker: 'N', text: 'C di Bab' },        // 6
    { type: 'jump', target: '##FINISH_PARENT##' },               // 7
    { type: 'dialogue', speaker: 'N', text: 'D di luar' },       // 8
    { type: 'label', name: 'Lain' },                            // 9
    { type: 'dialogue', speaker: 'N', text: 'E di Lain' },       // 10
    { type: 'jump', target: '##SKIP_ALL_LABEL##' },              // 11
    { type: 'dialogue', speaker: 'N', text: 'F di luar' }        // 12
];

test('perintah batas blok menghasilkan jejak indeks yang sudah berlaku', () => {
    const sesi = runtimeSession(NASKAH_BLOK);
    const jejak = [sesi.mulai()];
    for (let i = 0; i < 8 && jejak[jejak.length - 1] < NASKAH_BLOK.length; i++) {
        jejak.push(sesi.advance());
    }

    assert.deepEqual(jejak, [2, 4, 8, 10, 12, 13]);
});

test('keenam perintah khusus dikenali layanan, dan yang asing dibedakan', () => {
    for (const perintah of nav.SPECIAL_TARGETS) {
        const hasil = nav.resolveTarget(perintah, NASKAH_BLOK);
        assert.equal(hasil.status, 'special', perintah);
        assert.equal(hasil.recognized, true, perintah);
    }
    assert.equal(nav.resolveTarget('##NGACO##', NASKAH_BLOK).recognized, false);
});

test('perintah khusus yang asing diam-diam maju satu baris di runtime', () => {
    // Ini yang membenarkan peringatan lint: tidak ada error di mana pun, cerita
    // cuma melanjutkan seolah jump-nya tidak pernah ada.
    const script = [
        { type: 'phase', name: 'Awal' },
        { type: 'dialogue', speaker: 'N', text: 'sebelum' },
        { type: 'jump', target: '##NGACO##' },
        { type: 'dialogue', speaker: 'N', text: 'sesudah' }
    ];
    const sesi = runtimeSession(script);
    sesi.mulai();
    assert.equal(sesi.advance(), 3);
    assert.equal(sesi.lastPayload().text, 'sesudah');
});

test('target dinamis mengikuti prioritas produk saat dijalankan', () => {
    const script = [
        { type: 'phase', name: 'Awal' },
        { type: 'dialogue', speaker: 'N', text: 'mulai' },
        { type: 'jump', targetVar: 'tujuan', target: 'Cadangan' },
        { type: 'label', name: 'Pilihan' },
        { type: 'dialogue', speaker: 'N', text: 'lewat variabel' },
        { type: 'label', name: 'Cadangan' },
        { type: 'dialogue', speaker: 'N', text: 'lewat fallback' }
    ];

    const terisi = runtimeSession(script);
    terisi.state().variables.tujuan = 'Pilihan';
    terisi.mulai();
    assert.equal(terisi.advance(), 4, 'Variabel terisi menang atas target statis.');

    const kosong = runtimeSession(script);
    kosong.state().variables.tujuan = '';
    kosong.mulai();
    assert.equal(kosong.advance(), 6, 'Variabel kosong jatuh ke target statis.');
});

test('save yang dibuat sesudah jump menyimpan posisi hasil resolusi', async () => {
    // Bukti bahwa penyatuan resolver tidak menggeser apa yang tersimpan: posisinya
    // datang dari interpreter, dan writer save-nya ditangkap ke array.
    const script = [
        { type: 'phase', name: 'Awal' },
        { type: 'dialogue', speaker: 'N', text: 'mulai' },
        { type: 'jump', target: 'Rumah' },
        { type: 'label', name: 'Rumah' },
        { type: 'dialogue', speaker: 'N', text: 'di rumah' }
    ];
    const sesi = runtimeSession(script);
    const penyimpanan = muatSaveSystem({ core: sesi.core });
    sesi.mulai();
    sesi.advance();

    penyimpanan.handlers['vn-engine:save-game'](sesi.event, { slotId: 1 });
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(penyimpanan.tulisan[penyimpanan.tulisan.length - 1].index, 4);
});

// --- Review R1: nama berbentuk perintah yang punya simbol ---
//
// Regresi yang lahir dari penyatuan resolver tahap 1: seluruh pola `##...##`
// ditandai `special`, dan adapter menjawab -1 tanpa mencari simbol. Cabang cerita
// yang selama ini berjalan jadi dilewati. handleJump() hanya mengeksekusi enam
// nama; sisanya memang lookup biasa.

test('label bernama ##CUSTOM## tetap dapat dituju interpreter', () => {
    const script = [
        { type: 'phase', name: 'Awal' },
        { type: 'dialogue', speaker: 'N', text: 'sebelum' },
        { type: 'jump', target: '##CUSTOM##' },
        { type: 'dialogue', speaker: 'N', text: 'cabang salah' },
        { type: 'label', name: '##CUSTOM##' },
        { type: 'dialogue', speaker: 'N', text: 'tujuan benar' }
    ];
    const sesi = runtimeSession(script);
    sesi.mulai();

    assert.equal(sesi.advance(), 5);
    assert.equal(sesi.lastPayload().text, 'tujuan benar');
});

test('phase bernama ##CUSTOM## juga tetap dapat dituju', () => {
    const script = [
        { type: 'phase', name: 'Awal' },
        { type: 'dialogue', speaker: 'N', text: 'sebelum' },
        { type: 'jump', target: '##CUSTOM##' },
        { type: 'dialogue', speaker: 'N', text: 'cabang salah' },
        { type: 'phase', name: '##CUSTOM##' },
        { type: 'dialogue', speaker: 'N', text: 'tujuan benar' }
    ];
    const sesi = runtimeSession(script);
    sesi.mulai();

    assert.equal(sesi.advance(), 5);
    assert.equal(sesi.lastPayload().text, 'tujuan benar');
});

test('kontrol: nama berbentuk perintah tanpa simbol tetap maju linear', () => {
    const script = [
        { type: 'phase', name: 'Awal' },
        { type: 'dialogue', speaker: 'N', text: 'sebelum' },
        { type: 'jump', target: '##CUSTOM##' },
        { type: 'dialogue', speaker: 'N', text: 'sesudah' }
    ];
    const sesi = runtimeSession(script);
    sesi.mulai();
    assert.equal(sesi.advance(), 3);
    assert.equal(sesi.lastPayload().text, 'sesudah');
});
