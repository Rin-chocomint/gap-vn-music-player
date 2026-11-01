// VN-05 A: kandidat migrasi dijalankan lewat normalizer dan serializer editor ASLI.
//
// Ini pemeriksaan yang menentukan apakah `entryId` boleh menjadi field aditif di
// script.json sama sekali. Menyimpan id di dalam entri cuma masuk akal kalau jalur
// yang paling sering menyentuh entri, yaitu buka-di-editor lalu Simpan, tidak
// menjatuhkannya. Test yang cuma JSON.parse/stringify tidak menjawab apa pun di
// sini: yang menjatuhkan field bukan JSON, melainkan perakitan ulang entri dari
// widget DOM.
//
// Jalur yang dilewati: normalizeScript() (dipakai loader runtime dan gerbang tulis),
// validateScript() (gerbang tulis), lalu renderGroupedScriptEditor() +
// collectScriptDataFromEditor() dalam dua mode kartu yang memang berbeda kodenya.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { engineDir, fixturesDir } = require('./helpers/paths');
const { buatEditorDom } = require('./helpers/editor-dom');

const { normalizeScript, validateScript } = require(path.join(engineDir, 'schema-validator.js'));
const { ENTRY_ID_FIELD } = require(path.join(engineDir, 'story-identity.js'));
const { planIdentityMigration } = require(path.join(engineDir, 'identity-migrator.js'));

function candidateFromFixture() {
    const source = JSON.parse(fs.readFileSync(path.join(fixturesDir, 'identitas-legacy.json'), 'utf8'));
    let counter = 0;
    const plan = planIdentityMigration({ script: source }, {
        generateEntryId: () => 'e_' + String(++counter).padStart(16, '0'),
        generateChapterId: () => 'c_0000000000000001'
    });
    assert.equal(plan.safeToApply, true, 'Fixture ini harus bisa direncanakan.');
    return plan.candidate.script;
}

function idsOf(script) {
    return script.map(entry => entry && entry[ENTRY_ID_FIELD]);
}

test('normalizeScript mempertahankan identitas dan field extension', () => {
    const candidate = candidateFromFixture();
    const result = normalizeScript(candidate);

    assert.deepEqual(idsOf(result), idsOf(candidate));

    const withExtensionField = result.find(e => e.muatanExtension);
    assert.deepEqual(withExtensionField.muatanExtension, { versi: 2, data: [1, 2, 3] });
    assert.equal(withExtensionField[ENTRY_ID_FIELD], candidate[9][ENTRY_ID_FIELD]);
});

test('gerbang tulis tidak menganggap identitas sebagai masalah baru', () => {
    const candidate = candidateFromFixture();
    const before = validateScript(JSON.parse(fs.readFileSync(
        path.join(fixturesDir, 'identitas-legacy.json'), 'utf8')));
    const after = validateScript(candidate);

    assert.equal(after.valid, before.valid);
    assert.deepEqual(
        after.issues.map(m => m.code + '@' + m.index),
        before.issues.map(m => m.code + '@' + m.index),
        'Memasang entryId tidak boleh menambah atau menghilangkan satu diagnosis pun.');
});

test('round-trip lewat editor asli menjaga identitas tiap entri', () => {
    const candidate = candidateFromFixture();
    const editor = buatEditorDom({ novel: 'Novel Uji', chapter: 'Bab Identitas' });
    try {
        editor.buka(candidate);
        const collected = editor.kumpulkan();

        assert.equal(collected.length, candidate.length,
            'Jumlah entri tidak boleh berubah hanya karena dibuka lalu dikumpulkan.');
        assert.deepEqual(idsOf(collected), idsOf(candidate));
    } finally {
        editor.tutup();
    }
});

test('mengetik di editor tidak menjatuhkan identitas entri yang disunting', () => {
    const candidate = candidateFromFixture();
    const editor = buatEditorDom({ novel: 'Novel Uji', chapter: 'Bab Identitas' });
    try {
        editor.buka(candidate);
        editor.ketikDi('Bab dimulai.', 'Bab dimulai, versi baru.');
        const collected = editor.kumpulkan();

        const edited = collected.find(e => e.text === 'Bab dimulai, versi baru.');
        assert.ok(edited, 'Suntingannya harus benar-benar sampai ke hasil kumpul.');
        assert.equal(edited[ENTRY_ID_FIELD], candidate[1][ENTRY_ID_FIELD],
            'Menyunting teks bukan alasan entri kehilangan identitasnya.');
        assert.deepEqual(idsOf(collected), idsOf(candidate));
    } finally {
        editor.tutup();
    }
});

test('mode kartu ringkas chapter besar juga menjaga identitas', () => {
    // Jalur kode yang berbeda betul: kartu ringkas mengembalikan payload rawEntry
    // langsung tanpa membangun widget, dan itu justru jalur yang dipakai chapter
    // besar. Melewatinya berarti separuh chapter di proyek nyata tidak terjaga.
    const candidate = candidateFromFixture();
    const editor = buatEditorDom({ novel: 'Novel Uji', chapter: 'Bab Identitas' });
    try {
        editor.win._vnEditorCompactMode = true;
        editor.buka(candidate);
        const collected = editor.kumpulkan();

        assert.equal(collected.length, candidate.length);
        assert.deepEqual(idsOf(collected), idsOf(candidate));
    } finally {
        editor.win._vnEditorCompactMode = false;
        editor.tutup();
    }
});

test('payload yang dikirim ke gerbang simpan membawa identitas apa adanya', () => {
    const candidate = candidateFromFixture();
    const editor = buatEditorDom({ novel: 'Novel Uji', chapter: 'Bab Identitas' });
    try {
        editor.buka(candidate);
        editor.ketikDi('Bab dimulai.', 'Bab dimulai lagi.');
        const pending = editor.mulaiSimpan();
        // Payload lahir di dalam jsdom, jadi prototipenya beda realm dan
        // deepStrictEqual menolaknya walaupun isinya sama. Yang dibandingkan di
        // sini isinya, bukan asal realmnya.
        const payload = JSON.parse(JSON.stringify(editor.payloadTerkirim()));

        assert.deepEqual(idsOf(payload.scriptContent), idsOf(candidate));

        editor.selesaikanSave({ success: true, message: 'Tersimpan.', revision: 'revisi-berikutnya' });
        return pending;
    } finally {
        editor.tutup();
    }
});
