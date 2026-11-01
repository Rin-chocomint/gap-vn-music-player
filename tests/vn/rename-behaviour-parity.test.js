// VN-05 B tahap 2A: kandidat rename dimainkan lewat interpreter produk.
//
// Berkas ini menjawab satu pertanyaan saja, dan itu pertanyaan yang tidak bisa
// dijawab modul planner sendiri: setelah kandidatnya dipakai, apakah cerita pergi
// ke tempat yang sama? Yang dibandingkan JEJAK, bukan hasil akhir. Cerita yang
// akhirnya sampai ke tempat yang benar setelah melewati cabang yang salah adalah
// cerita yang rusak, dan hasil akhir tidak bisa membedakan keduanya.
//
// Tiga aturan yang dipegang di sini, semuanya pelajaran dari smoke tahap 1 yang
// sempat hijau padahal produknya rusak:
//   - Langkahnya DITENTUKAN di muka. Tidak ada driver yang terus maju sampai teks
//     yang dicari muncul: driver begitu memperlakukan cabang salah sebagai
//     beberapa klik ekstra, bukan sebagai kegagalan.
//   - Jalur salah diberi SENTINEL sendiri, sehingga gagal dan berhasil tidak
//     pernah mendarat di tempat yang sama.
//   - Yang diperiksa seluruh payload yang sempat dikirim engine, direkam dari sisi
//     pengirim, bukan baris terakhir yang kebetulan masih terlihat.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { engineDir, fixturesDir } = require('./helpers/paths');
const { muatCoreTerisolasi, muatIpcHandlers } = require('./helpers/engine-sandbox');
const { buatEditorDom } = require('./helpers/editor-dom');

const storyCarry = require(path.join(engineDir, 'story-carry.js'));
const { planSymbolRename } = require(path.join(engineDir, 'rename-planner.js'));
const { normalizeScript, validateScript } = require(path.join(engineDir, 'schema-validator.js'));

function readFixture(name) {
    return JSON.parse(fs.readFileSync(path.join(fixturesDir, name), 'utf8'));
}

/**
 * Mainkan satu naskah lewat interpreter dan handler IPC produk.
 *
 * @param {Array} script
 * @param {Array<'advance'|{choose:number}>} steps urutan yang sudah ditentukan penuh
 * @returns {{texts:string[], indexes:number[], stack:number[]}} `texts` adalah jejak
 *   SELURUH payload update-display sejak sebelum langkah pertama.
 */
function play(script, steps) {
    const { core, jendela } = muatCoreTerisolasi({ naskah: script });
    core.setState({
        currentStoryTitle: 'Novel Uji', currentChapter: 'Bab',
        currentVNIndex: 0, currentVNScript: script,
        currentVNState: Object.assign({}, storyCarry.stateAwal(), { variables: {} }),
        vnDialogueHistory: []
    });
    const handlers = muatIpcHandlers({ core, jendela });
    const event = { sender: { id: 7, send() {} } };
    const sentDisplays = () =>
        jendela.terkirim.filter(x => x.kanal === 'vn-engine:update-display');

    core.processAndSendVNUpdate();

    const indexes = [];
    const stack = [];
    steps.forEach((step, order) => {
        if (step === 'advance') {
            handlers['vn-engine:request-next-line'](event, {});
        } else {
            const last = sentDisplays()[sentDisplays().length - 1];
            assert.ok(last && last.muatan.choiceToken,
                'Langkah ' + order + ' memilih, jadi core produk harus sudah memasang intent pilihan.');
            handlers['vn-engine:choice-made'](event,
                { choiceToken: last.muatan.choiceToken, optionIndex: step.choose });
        }
        indexes.push(core.getState().currentVNIndex);
        stack.push((core.getState().currentVNState.callStack || []).length);
    });

    return {
        texts: sentDisplays().map(x => x.muatan.text || '<' + x.muatan.type + '>'),
        indexes,
        stack
    };
}

function validPlan(request) {
    const plan = planSymbolRename(request);
    assert.equal(plan.status, 'siap', 'Prasyarat: rencananya harus sah. Diagnosis: ' +
        JSON.stringify(plan.issues));
    return plan;
}

// ============================================================================
// 1. Sembilan jalur pilihan pada satu fixture
// ============================================================================

// Sengaja dituliskan di sini, bukan dihitung dari naskah. Kalau jejaknya berubah,
// yang harus dibaca manusia adalah SELISIHNYA, dan itu cuma mungkin kalau ada
// nilai harapan yang ditulis tangan untuk dibandingkan.
const FIXTURE_TRACE = [
    ['MULAI', 'DI-KOTA', 'Ke mana?', 'DI-PASAR', 'DI-LOS', 'SELESAI'],
    ['MULAI', 'DI-KOTA', 'Ke mana?', 'DI-LOS', 'SELESAI'],
    ['MULAI', 'DI-KOTA', 'Ke mana?', 'DI-KOTA-BESAR', 'DI-KOTA', 'Ke mana?'],
    ['MULAI', 'DI-KOTA', 'Ke mana?', 'SELESAI'],
    ['MULAI', 'DI-KOTA', 'Ke mana?', 'SELESAI'],
    ['MULAI', 'DI-KOTA', 'Ke mana?', 'DI-KUSTOM', 'DI-PASAR', 'DI-LOS'],
    ['MULAI', 'DI-KOTA', 'Ke mana?', 'SELESAI'],
    ['MULAI', 'DI-KOTA', 'Ke mana?', 'SALAH-LINEAR-2', 'DI-PASAR', 'DI-LOS'],
    ['MULAI', 'DI-KOTA', 'Ke mana?', 'SALAH-LINEAR-2', 'DI-PASAR', 'DI-LOS']
];

function stepsForOption(optionIndex) {
    return ['advance', 'advance', { choose: optionIndex }, 'advance', 'advance'];
}

test('kontrol: tiap opsi fixture memang menempuh jalur yang berbeda', () => {
    // Tanpa ini, "sebelum sama dengan sesudah" bisa saja berarti kedua-duanya
    // tidak pernah bergerak dari tempatnya.
    const script = readFixture('rename-simbol.json');
    FIXTURE_TRACE.forEach((expected, optionIndex) => {
        assert.deepEqual(play(script, stepsForOption(optionIndex)).texts, expected,
            'Opsi ' + optionIndex + ' harus menempuh jalur yang tertulis di FIXTURE_TRACE.');
    });
    const distinct = new Set(FIXTURE_TRACE.map(trace => trace.join('>')));
    assert.ok(distinct.size >= 6, 'Jalur-jalur itu harus benar-benar berbeda satu sama lain.');
});

test('rename label: delapan dari sembilan jalur identik sesudah kandidat dipakai', () => {
    const script = readFixture('rename-simbol.json');
    const plan = validPlan({
        script, selection: { kind: 'label', index: 4, name: 'Kota' }, newName: 'Ibukota'
    });

    // Opsi 5 sengaja dikeluarkan: jalurnya melewati `targetConcat`, dan justru itu
    // yang dinyatakan planner TIDAK dapat dipastikan. Buktinya ada di test
    // berikutnya, bukan disembunyikan di sini.
    [0, 1, 2, 3, 4, 6, 7, 8].forEach((optionIndex) => {
        const before = play(script, stepsForOption(optionIndex));
        const after = play(plan.candidate.script, stepsForOption(optionIndex));
        assert.deepEqual(after.texts, before.texts,
            'Jejak teks opsi ' + optionIndex + ' bergeser.');
        assert.deepEqual(after.indexes, before.indexes,
            'Jejak entri opsi ' + optionIndex + ' bergeser.');
        assert.deepEqual(after.stack, before.stack,
            'Jejak call stack opsi ' + optionIndex + ' bergeser.');
    });
});

test('jalur lewat targetConcat memang bergeser, dan planner sudah mengatakannya', () => {
    // Ini yang membuat field `verification` bukan hiasan. Rencananya sah secara
    // struktur, seluruh referensi statisnya terbukti tetap, dan tetap saja ada
    // satu jalur yang berubah. Menyatakan rencana semacam ini "terverifikasi
    // penuh" berarti berbohong kepada kreator.
    const script = readFixture('rename-simbol.json');
    const plan = validPlan({
        script, selection: { kind: 'label', index: 4, name: 'Kota' }, newName: 'Ibukota'
    });

    assert.equal(plan.verification, 'ada-yang-tidak-dapat-dipastikan');
    assert.ok(plan.references.unverifiable.some(
        reference => reference.entryIndex === 18 && reference.field === 'targetConcat'),
        'Entri yang bergeser di bawah harus persis yang disebut planner.');

    const before = play(script, stepsForOption(5));
    const after = play(plan.candidate.script, stepsForOption(5));
    assert.deepEqual(before.texts,
        ['MULAI', 'DI-KOTA', 'Ke mana?', 'DI-KUSTOM', 'DI-PASAR', 'DI-LOS']);
    assert.deepEqual(after.texts, ['MULAI', 'DI-KOTA', 'Ke mana?', 'DI-KUSTOM', 'SELESAI'],
        'Tujuan yang dirangkai saat dimainkan tetap menyebut nama lama, jadi ia jatuh ' +
        'ke kelanjutan linear.');
});

test('sentinel jalur salah tidak pernah muncul pada jalur yang seharusnya berhasil', () => {
    const script = readFixture('rename-simbol.json');
    const plan = validPlan({
        script, selection: { kind: 'label', index: 4, name: 'Kota' }, newName: 'Ibukota'
    });

    // SALAH-LINEAR-1 berada tepat sesudah jump pembuka. Ia hanya terjangkau kalau
    // lompatan itu gagal, jadi kemunculannya di jalur mana pun berarti kandidatnya
    // memutuskan sebuah tujuan.
    [0, 1, 2, 3, 4, 5, 6, 7, 8].forEach((optionIndex) => {
        const trace = play(plan.candidate.script, stepsForOption(optionIndex)).texts;
        assert.ok(!trace.includes('SALAH-LINEAR-1'),
            'Opsi ' + optionIndex + ' melewati SALAH-LINEAR-1, artinya jump pembukanya gagal.');
    });

    // SALAH-LINEAR-2 memang jalur yang benar untuk opsi 7 dan 8 (tujuan hilang dan
    // opsi tanpa tujuan sama-sama melanjutkan ke baris berikutnya). Yang tidak
    // boleh adalah ia muncul di opsi yang tujuannya jelas.
    [0, 1, 2, 3, 4, 5, 6].forEach((optionIndex) => {
        const trace = play(plan.candidate.script, stepsForOption(optionIndex)).texts;
        assert.ok(!trace.includes('SALAH-LINEAR-2'),
            'Opsi ' + optionIndex + ' punya tujuan yang jelas, jadi ia tidak boleh jatuh ke ' +
            'kelanjutan linear.');
    });
});

// ============================================================================
// 2. call/return bertingkat
// ============================================================================

const CALL_SCRIPT = [
    { type: 'phase', name: 'Awal' },
    { type: 'dialogue', text: 'MULAI' },
    { type: 'call', target: 'Sapa' },
    { type: 'dialogue', text: 'KEMBALI-1' },
    { type: 'call', target: 'Sapa' },
    { type: 'dialogue', text: 'KEMBALI-2' },
    { type: 'jump', target: 'fase:Penutup' },
    { type: 'dialogue', text: 'SALAH-JATUH-KE-BLOK' },
    { type: 'label', name: 'Sapa' },
    { type: 'dialogue', text: 'DI-SAPA' },
    { type: 'call', target: 'Dalam' },
    { type: 'dialogue', text: 'DI-SAPA-2' },
    { type: 'return' },
    { type: 'dialogue', text: 'SALAH-RETURN-LUAR' },
    { type: 'label', name: 'Dalam' },
    { type: 'dialogue', text: 'DI-DALAM' },
    { type: 'return' },
    { type: 'dialogue', text: 'SALAH-RETURN-DALAM' },
    { type: 'phase', name: 'Penutup' },
    { type: 'dialogue', text: 'SELESAI' }
];

test('rename label yang dipanggil call menjaga jejak dan kedalaman stack', () => {
    const steps = ['advance', 'advance', 'advance', 'advance',
        'advance', 'advance', 'advance', 'advance'];
    const before = play(CALL_SCRIPT, steps);

    assert.deepEqual(before.texts,
        ['MULAI', 'DI-SAPA', 'DI-DALAM', 'DI-SAPA-2', 'KEMBALI-1',
            'DI-SAPA', 'DI-DALAM', 'DI-SAPA-2', 'KEMBALI-2'],
        'Kontrol: naskahnya memang menempuh call bertingkat dua kali.');
    assert.deepEqual(before.stack, [1, 2, 1, 0, 1, 2, 1, 0],
        'Kontrol: kedalaman stack memang naik dan turun, bukan diam di nol.');

    const plan = validPlan({
        script: CALL_SCRIPT, selection: { kind: 'label', index: 8, name: 'Sapa' }, newName: 'Salam'
    });
    const after = play(plan.candidate.script, steps);

    assert.deepEqual(after.texts, before.texts);
    assert.deepEqual(after.indexes, before.indexes);
    assert.deepEqual(after.stack, before.stack);
    assert.ok(!after.texts.some(text => text.startsWith('SALAH-')));
    assert.equal(plan.candidate.script[2].target, 'Salam');
    assert.equal(plan.candidate.script[4].target, 'Salam');
    assert.equal(plan.candidate.script[14].name, 'Dalam', 'Label lain tidak ikut tersentuh.');
});

test('`return` tidak pernah masuk daftar yang boleh di-rename', () => {
    const plan = validPlan({
        script: CALL_SCRIPT, selection: { kind: 'label', index: 8, name: 'Sapa' }, newName: 'Salam'
    });
    const touchesReturn = plan.changes.some(change => change.index === 12 || change.index === 16);
    assert.equal(touchesReturn, false,
        '`return` memakai call stack, bukan nama simbol, jadi ia tidak punya urusan dengan rename.');
});

// ============================================================================
// 3. Perintah batas induk dan sub-label
// ============================================================================

const BLOCK_SCRIPT = [
    { type: 'phase', name: 'Awal' },
    { type: 'dialogue', text: 'MULAI' },
    { type: 'jump', target: 'Blok' },
    { type: 'dialogue', text: 'SALAH-LEWAT-BLOK' },
    { type: 'label', name: 'Blok' },
    { type: 'dialogue', text: 'DI-BLOK' },
    { type: 'label', name: 'Blok.Sub' },
    { type: 'dialogue', text: 'DI-SUB' },
    { type: 'jump', target: '##CONTINUE_PARENT##' },
    { type: 'dialogue', text: 'SALAH-MASIH-DI-SUB' },
    { type: 'label', name: 'Blok.Sub2' },
    { type: 'dialogue', text: 'DI-SUB2' },
    { type: 'jump', target: '##FINISH_PARENT##' },
    { type: 'dialogue', text: 'LANJUT-INDUK' },
    { type: 'jump', target: 'fase:Penutup' },
    { type: 'dialogue', text: 'SALAH-LEWAT-FASE' },
    { type: 'phase', name: 'Penutup' },
    { type: 'dialogue', text: 'SELESAI' }
];

const BLOCK_STEPS = ['advance', 'advance', 'advance', 'advance', 'advance'];

test('rename induk beserta sub-labelnya tidak menggeser perintah batas blok', () => {
    const before = play(BLOCK_SCRIPT, BLOCK_STEPS);
    assert.deepEqual(before.texts, ['MULAI', 'DI-BLOK', 'DI-SUB', 'LANJUT-INDUK', 'SELESAI'],
        'Kontrol: naskahnya memang melewati perintah batas sub-label.');

    const plan = validPlan({
        script: BLOCK_SCRIPT, selection: { kind: 'label', index: 4, name: 'Blok' },
        newName: 'Bagian'
    });
    assert.deepEqual(plan.declarationMap.map(item => item.from + '>' + item.to),
        ['Blok>Bagian', 'Blok.Sub>Bagian.Sub', 'Blok.Sub2>Bagian.Sub2']);

    const after = play(plan.candidate.script, BLOCK_STEPS);
    assert.deepEqual(after.texts, before.texts);
    assert.deepEqual(after.indexes, before.indexes);
    assert.ok(!after.texts.some(text => text.startsWith('SALAH-')));
});

test('rename phase menjaga prefix, sehingga jump penutup blok tetap terbaca begitu', () => {
    // `##FINISH_PARENT##` dan `##SKIP_ALL_LABEL##` mencari jump penutup blok dengan
    // membaca awalan `fase:` pada teks targetnya. Menuliskan ulang `fase:Penutup`
    // menjadi `Penutup` telanjang akan tetap menemukan phase yang sama lewat
    // resolver, tetapi jump itu berhenti menjadi penutup blok.
    const before = play(BLOCK_SCRIPT, BLOCK_STEPS);
    const plan = validPlan({
        script: BLOCK_SCRIPT, selection: { kind: 'phase', index: 16, name: 'Penutup' },
        newName: 'Akhir'
    });

    assert.equal(plan.candidate.script[14].target, 'fase:Akhir');
    assert.deepEqual(play(plan.candidate.script, BLOCK_STEPS).texts, before.texts);
});

// ============================================================================
// 4. Terjemahan
// ============================================================================

test('dokumen terjemahan kandidat menempuh rute entri yang sama dengan dasarnya', () => {
    // Teksnya memang berbeda, jadi yang dibandingkan rute entrinya. Kalau rute ini
    // berbeda, pemain bahasa itu benar-benar pergi ke cabang cerita yang lain, dan
    // tidak ada satu pun tempat di editor yang menampilkan perbedaannya.
    const script = readFixture('rename-simbol.json');
    const en = readFixture('rename-simbol.en.json');
    const plan = validPlan({
        script, translations: { en },
        selection: { kind: 'label', index: 4, name: 'Kota' }, newName: 'Ibukota'
    });

    [0, 1, 2, 3, 4, 5, 6, 7, 8].forEach((optionIndex) => {
        const baseRun = play(plan.candidate.script, stepsForOption(optionIndex));
        const translatedRun = play(plan.candidate.translations.en, stepsForOption(optionIndex));
        assert.deepEqual(translatedRun.indexes, baseRun.indexes,
            'Rute opsi ' + optionIndex + ' berbeda per bahasa.');
        assert.deepEqual(translatedRun.texts, baseRun.texts.map(text => '[EN] ' + text),
            'Yang boleh berbeda cuma teksnya.');
    });
});

// ============================================================================
// 5. Round-trip lewat editor produk
// ============================================================================

test('kandidat lolos normalizer dan gerbang tulis tanpa menambah diagnosis', () => {
    const script = readFixture('rename-simbol.json');
    const plan = validPlan({
        script, selection: { kind: 'label', index: 4, name: 'Kota' }, newName: 'Ibukota'
    });

    const before = validateScript(script);
    const after = validateScript(plan.candidate.script);
    assert.deepEqual(after.issues.map(issue => issue.code + '@' + issue.index),
        before.issues.map(issue => issue.code + '@' + issue.index),
        'Rename tidak boleh menambah atau menghilangkan satu diagnosis skema pun.');

    assert.deepEqual(normalizeScript(plan.candidate.script).map(entry => entry.name || null),
        plan.candidate.script.map(entry => entry.name || null));
});

test('round-trip kartu penuh lewat editor produk menjaga nama dan tujuan', () => {
    const script = readFixture('rename-simbol.json');
    const plan = validPlan({
        script, selection: { kind: 'label', index: 4, name: 'Kota' }, newName: 'Ibukota'
    });
    const editor = buatEditorDom({ novel: 'Novel Uji', chapter: 'Bab Rename' });
    try {
        editor.buka(plan.candidate.script);
        const collected = editor.kumpulkan();

        assert.equal(collected.length, plan.candidate.script.length);
        assert.deepEqual(collected.map(entry => entry.name || null),
            plan.candidate.script.map(entry => entry.name || null));
        assert.equal(collected[2].target, 'Ibukota');
        assert.equal(collected[6].choices[0].jump, 'Ibukota.Pasar');
        assert.equal(collected[6].choices[2].jump, 'KotaBesar');
    } finally {
        editor.tutup();
    }
});

test('mode kartu ringkas juga menjaga kandidat apa adanya', () => {
    // Jalur kode yang berbeda betul: kartu ringkas mengembalikan rawEntry tanpa
    // membangun widget, dan itu justru jalur yang dipakai chapter besar.
    const script = readFixture('rename-simbol.json');
    const plan = validPlan({
        script, selection: { kind: 'label', index: 4, name: 'Kota' }, newName: 'Ibukota'
    });
    const editor = buatEditorDom({ novel: 'Novel Uji', chapter: 'Bab Rename' });
    try {
        editor.win._vnEditorCompactMode = true;
        editor.buka(plan.candidate.script);
        const collected = editor.kumpulkan();

        assert.equal(collected.length, plan.candidate.script.length);
        assert.deepEqual(collected.map(entry => entry.name || null),
            plan.candidate.script.map(entry => entry.name || null));
        assert.deepEqual(collected[18].targetConcat, ['Kota', '.Pasar']);
    } finally {
        editor.win._vnEditorCompactMode = false;
        editor.tutup();
    }
});

// ============================================================================
// 6. Pasangan legacy tanpa ID
// ============================================================================

test('pada naskah tanpa ID, urutan entri yang tidak berubah menjadi buktinya', () => {
    // Batas yang harus dinyatakan: indeks entri BUKAN identitas tetap lintas
    // revisi. Ia cuma sah sebagai bukti untuk snapshot ini, dan sahnya justru
    // karena operasi ini memang tidak menambah, menghapus, atau memindahkan entri
    // satu pun. Begitu ada operasi yang menggeser urutan, bukti ini gugur.
    const script = readFixture('rename-simbol.json');
    const en = readFixture('rename-simbol.en.json');
    const plan = validPlan({
        script, translations: { en },
        selection: { kind: 'label', index: 4, name: 'Kota' }, newName: 'Ibukota'
    });

    assert.equal(plan.candidate.script.length, script.length);
    assert.deepEqual(plan.candidate.script.map(entry => entry.type), script.map(entry => entry.type));
    assert.deepEqual(plan.candidate.translations.en.map(entry => entry.type),
        script.map(entry => entry.type));

    const touched = new Set(plan.changes.filter(change => change.scope === 'script')
        .map(change => change.index));
    script.forEach((entry, index) => {
        if (touched.has(index)) return;
        assert.deepEqual(plan.candidate.script[index], entry,
            'Entri nomor ' + index + ' tidak ikut rencana, jadi isinya harus sama persis.');
    });
});
