// VN-02: kegagalan penulisan menjaga save lama, dan antrean tetap dapat berlanjut.
//
// Save yang gagal ditulis adalah kejadian normal, bukan kasus tepi: disk penuh,
// berkas terkunci antivirus, folder hilang saat sinkronisasi cloud berjalan. Yang
// menentukan apakah itu gangguan kecil atau kehilangan progres adalah apa yang
// tertinggal sesudahnya.
//
// Dua hal yang harus dijaga, dan keduanya diuji dari sisi yang berbeda:
//
//   1. Berkas save SEBELUMNYA harus utuh byte per byte. Penulisan yang gagal di
//      tengah tidak boleh meninggalkan berkas separuh jadi, karena berkas separuh
//      jadi justru lebih buruk daripada tidak menyimpan sama sekali: pemain
//      mengiranya ada, lalu kehilangan keduanya.
//   2. Permintaan simpan berikutnya harus tetap dilayani. Satu kegagalan yang
//      menyumbat jalur simpan berarti seluruh save sesudahnya di sesi itu diam-diam
//      tidak pernah terjadi, dan pemain baru tahu saat menutup permainan.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { muatCore, muatSaveSystem } = require('./helpers/engine-sandbox');
const { engineDir } = require('./helpers/paths');

const { atomicWriteFileSync } = require(path.join(engineDir, 'atomic-writer.js'));
const storyCarry = require(path.join(engineDir, 'story-carry.js'));

function buatFolder(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vn-uji-fault-'));
    t.after(() => {
        assert.ok(path.resolve(dir).startsWith(path.resolve(os.tmpdir())));
        fs.rmSync(dir, { recursive: true, force: true });
    });
    return dir;
}

/** fs asli dengan satu operasi yang sengaja dibuat gagal. */
function fsYangGagalPada(operasi) {
    return Object.assign({}, fs, {
        [operasi](...argumen) {
            const error = new Error('kegagalan disengaja pada ' + operasi);
            error.code = 'EIO';
            throw error;
        }
    });
}

function berkasDiFolder(dir) {
    return fs.readdirSync(dir).sort();
}

// ---- Lapis 1: jaminan atomic-writer terhadap disk sungguhan -----------------

for (const operasi of ['writeFileSync', 'fsyncSync', 'renameSync']) {
    test(`kegagalan ${operasi} menjaga berkas lama dan tidak meninggalkan sisa`, (t) => {
        const dir = buatFolder(t);
        const target = path.join(dir, 'save_slot_1.json');
        const isiLama = JSON.stringify({ index: 3, catatan: 'save lama yang sah' }, null, 2);
        fs.writeFileSync(target, isiLama, 'utf8');

        assert.throws(
            () => atomicWriteFileSync(target, JSON.stringify({ index: 9 }), {
                fsImpl: fsYangGagalPada(operasi)
            }),
            /kegagalan disengaja/
        );

        assert.equal(fs.readFileSync(target, 'utf8'), isiLama,
            'Berkas save sebelumnya harus utuh byte per byte.');
        assert.deepEqual(berkasDiFolder(dir), ['save_slot_1.json'],
            'Tidak boleh ada berkas .tmp yang tertinggal.');
    });
}

test('kegagalan saat belum ada save lama tidak meninggalkan berkas separuh jadi', (t) => {
    const dir = buatFolder(t);
    const target = path.join(dir, 'save_slot_1.json');

    assert.throws(() => atomicWriteFileSync(target, '{"index":9}', {
        fsImpl: fsYangGagalPada('writeFileSync')
    }));

    assert.deepEqual(berkasDiFolder(dir), [],
        'Berkas separuh jadi lebih buruk daripada tidak menyimpan sama sekali.');
});

test('penulisan yang berhasil sesudah kegagalan benar-benar menimpa isinya', (t) => {
    const dir = buatFolder(t);
    const target = path.join(dir, 'save_slot_1.json');
    fs.writeFileSync(target, '{"index":3}', 'utf8');

    assert.throws(() => atomicWriteFileSync(target, '{"index":9}', {
        fsImpl: fsYangGagalPada('renameSync')
    }));
    atomicWriteFileSync(target, '{"index":9}');

    assert.equal(JSON.parse(fs.readFileSync(target, 'utf8')).index, 9);
    assert.deepEqual(berkasDiFolder(dir), ['save_slot_1.json']);
});

// ---- Lapis 2: perilaku save-system sesudah penulisan gagal ------------------
//
// Catatan cakupan, supaya tidak ada yang mengira bagian ini menguji lebih banyak
// daripada yang sebenarnya.
//
// Yang menjaga permintaan simpan berikutnya tetap jalan adalah try/catch DI DALAM
// tiap operasi antrean, bukan `.catch()` pada `_saveQueue`. Yang terakhir itu sabuk
// kedua untuk pemanggil masa depan yang lupa menangkap sendiri, dan hari ini tidak
// dapat dicapai dari jalur mana pun karena setiap operasi sudah menangkap
// kegagalannya lebih dulu.
//
// Dibuktikan dengan melucuti tiap penangkap satu per satu: melucuti `.catch()`
// antrean tidak membuat satu test pun di sini merah, sedangkan melucuti penangkap
// di dalam handler membuat dua di antaranya merah. Jadi jangan membaca test ini
// sebagai bukti bahwa `_saveQueue` sendiri tahan banting.

const pengirim = { sender: { send() {} } };
const tungguAntrean = () => new Promise(lanjut => setImmediate(lanjut));

function sesiCerita(core, skor) {
    core.setState({
        currentStoryTitle: 'Novel Uji',
        currentChapter: 'Chapter 1',
        currentVNIndex: 1,
        vnDialogueHistory: [],
        currentVNState: Object.assign({}, storyCarry.stateAwal(), { variables: { skor } }),
        currentVNScript: [{ type: 'dialogue', text: 'A' }, { type: 'dialogue', text: 'B' }]
    });
}

/** save-system dengan penulis yang gagal pada panggilan ke-`gagalKe`. */
function muatDenganPenulisRewel(core, gagalKe) {
    const tulisan = [];
    let panggilan = 0;
    const modul = muatSaveSystem({
        core,
        atomicWriter: (_p, data) => {
            panggilan++;
            if (panggilan === gagalKe) {
                const error = new Error('kegagalan disengaja pada penulisan ke-' + panggilan);
                error.code = 'EIO';
                throw error;
            }
            tulisan.push(JSON.parse(data));
        }
    });
    return { modul, tulisan, jumlahPanggilan: () => panggilan };
}

test('penulisan yang gagal tidak menghalangi permintaan simpan berikutnya', async () => {
    const { core } = muatCore();
    const { modul, tulisan, jumlahPanggilan } = muatDenganPenulisRewel(core, 1);
    const pesan = [];
    const penerima = { sender: { send(channel, muatan) { pesan.push({ channel, muatan }); } } };

    sesiCerita(core, 1);
    modul.handlers['vn-engine:save-game'](penerima, { slotId: 1 });
    await tungguAntrean();

    sesiCerita(core, 2);
    modul.handlers['vn-engine:save-game'](penerima, { slotId: 2 });
    await tungguAntrean();

    assert.equal(jumlahPanggilan(), 2, 'Penulisan kedua harus benar-benar dicoba.');
    assert.equal(tulisan.length, 1);
    assert.equal(tulisan[0].state.variables.skor, 2);

    assert.equal(pesan.filter(p => p.channel === 'vn-engine:save-error').length, 1);
    assert.equal(pesan.filter(p => p.channel === 'vn-engine:save-success').length, 1);
});

test('slot yang gagal ditulis tidak dilaporkan sukses', async () => {
    const { core } = muatCore();
    const { modul } = muatDenganPenulisRewel(core, 1);
    const pesan = [];
    const penerima = { sender: { send(channel, muatan) { pesan.push({ channel, muatan }); } } };

    sesiCerita(core, 1);
    modul.handlers['vn-engine:save-game'](penerima, { slotId: 3 });
    await tungguAntrean();

    assert.equal(pesan.length, 1);
    assert.equal(pesan[0].channel, 'vn-engine:save-error');
    assert.equal(pesan[0].muatan.slotId, 3, 'Pemain harus tahu slot mana yang gagal.');
});

test('autosave yang gagal menulis tidak menghentikan cerita maupun simpan berikutnya', async () => {
    const { core } = muatCore();
    const { modul, tulisan, jumlahPanggilan } = muatDenganPenulisRewel(core, 1);

    sesiCerita(core, 1);
    assert.doesNotThrow(() => modul.save.autoSave('uji'));
    await tungguAntrean();

    sesiCerita(core, 2);
    modul.handlers['vn-engine:save-game'](pengirim, { slotId: 1 });
    await tungguAntrean();

    assert.equal(jumlahPanggilan(), 2);
    assert.equal(tulisan.length, 1);
    assert.equal(tulisan[0].state.variables.skor, 2);
});
