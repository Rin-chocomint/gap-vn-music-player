// VN-05 A: planner migrasi identitas, mapping posisi save, dan rencana apply.
//
// Planner ini tidak menyentuh disk dan tidak dipanggil dari mana pun di aplikasi.
// Yang diuji karena itu bukan "migrasinya jalan", melainkan janji-janji yang
// membuat migrasi nanti bisa ditinjau sebelum dijalankan:
//
// - sumbernya tidak pernah termutasi, jadi kandidat bisa dibandingkan dengannya,
// - merencanakan ulang kandidat tidak membuat identitas baru; kalau ia membuat,
//   setiap kali novel dibuka identitasnya bergeser dan seluruh gunanya hilang,
// - identitas yang sudah dipakai pihak lain tidak ditimpa dengan dugaan,
// - mapping mengaku tidak tahu ketika memang tidak tahu. Save legacy tidak
//   menyimpan revisi apa pun, dan menebak padanan dari kemiripan teks dilarang.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { engineDir, fixturesDir } = require('./helpers/paths');
const { muatCoreTerisolasi, muatSaveSystem, muatIpcHandlers } = require('./helpers/engine-sandbox');

const storyCarry = require(path.join(engineDir, 'story-carry.js'));

const { ENTRY_ID_FIELD, contentRevision, validateScriptIdentity } =
    require(path.join(engineDir, 'story-identity.js'));
const { lintScriptParity, lintTranslationFields } =
    require(path.join(engineDir, 'translation-parity.js'));
const {
    planIdentityMigration,
    mapSavedPosition,
    buildApplyPlan,
    checkApplyPreconditions
} = require(path.join(engineDir, 'identity-migrator.js'));

function readFixture(name) {
    return JSON.parse(fs.readFileSync(path.join(fixturesDir, name), 'utf8'));
}

// Generator berurutan supaya diff kandidat bisa dibaca mata, bukan supaya
// planner-nya jadi deterministik di produksi.
function sequentialIds(prefix) {
    let counter = 0;
    return () => {
        counter++;
        return prefix + String(counter).padStart(16, '0');
    };
}

function testOptions() {
    return {
        generateEntryId: sequentialIds('e_'),
        generateChapterId: sequentialIds('c_'),
        generateProjectId: sequentialIds('p_')
    };
}

function codes(list) {
    return list.map(issue => issue.code);
}

// Isi entri tanpa identitasnya, untuk membuktikan migrasi tidak menyentuh cerita.
function withoutIds(script) {
    return script.map((entry) => {
        const copy = Object.assign({}, entry);
        delete copy[ENTRY_ID_FIELD];
        return copy;
    });
}

// --- Legacy ke kandidat ---

test('legacy ke kandidat: cerita, kondisi, urutan, dan field extension tetap utuh', () => {
    const source = readFixture('identitas-legacy.json');
    const before = JSON.parse(JSON.stringify(source));

    const plan = planIdentityMigration({ script: source }, testOptions());

    assert.equal(plan.status, 'siap');
    assert.equal(plan.safeToApply, true);
    assert.deepEqual(plan.issues.filter(m => m.severity === 'error'), []);

    assert.deepEqual(source, before, 'Sumber tidak boleh termutasi oleh perencanaan.');
    assert.deepEqual(withoutIds(plan.candidate.script), before,
        'Selain entryId, tidak satu pun field boleh berubah, hilang, atau bergeser.');

    const identityResult = validateScriptIdentity(plan.candidate.script);
    assert.equal(identityResult.status, 'stable');
    assert.deepEqual(identityResult.issues, []);

    // Field milik extension dan kondisi bersarang termasuk yang paling gampang
    // hilang saat dokumen dirakit ulang.
    const withExtensionField = plan.candidate.script.find(e => e.muatanExtension);
    assert.deepEqual(withExtensionField.muatanExtension, { versi: 2, data: [1, 2, 3] });
    const choiceEntry = plan.candidate.script.find(e => e.type === 'choice');
    assert.deepEqual(choiceEntry.choices[1].condition, { var: 'lelah', op: '>', value: 0 });
});

test('mapping merekam revisi sumber yang dipakai, bukan revisi kandidatnya', () => {
    const source = readFixture('identitas-legacy.json');
    const plan = planIdentityMigration({ script: source }, testOptions());

    assert.equal(plan.mapping.sourceRevision, contentRevision(source));
    assert.equal(plan.mapping.candidateRevision, contentRevision(plan.candidate.script));
    assert.notEqual(plan.mapping.sourceRevision, plan.mapping.candidateRevision);
});

test('perencanaan ulang atas kandidat tidak membuat identitas baru', () => {
    const source = readFixture('identitas-legacy.json');
    const first = planIdentityMigration({ script: source }, testOptions());

    // Generator yang sama sekali baru: kalau planner sempat memanggilnya, id-nya
    // akan mulai lagi dari nomor satu dan bentrok terlihat langsung.
    const second = planIdentityMigration({
        script: first.candidate.script,
        chapterMeta: first.candidate.chapterMeta
    }, testOptions());

    assert.equal(second.status, 'tidak-perlu');
    assert.deepEqual(second.changes, []);
    assert.deepEqual(second.candidate.script, first.candidate.script);
    assert.deepEqual(second.candidate.chapterMeta, first.candidate.chapterMeta);
    assert.equal(second.mapping.sourceRevision, first.mapping.candidateRevision);
});

test('kandidat yang direncanakan ulang tanpa chapter-meta cuma kehilangan identitas chapter', () => {
    // Planner tidak boleh menebak apa yang tidak diberikan kepadanya. Lupa
    // menyertakan chapter-meta.json berarti chapter itu memang belum punya
    // identitas dari sudut pandang rencana ini, dan itu memang jawabannya. Yang
    // TIDAK boleh: entri yang sudah ber-identitas ikut diberi identitas baru.
    const first = planIdentityMigration({ script: readFixture('identitas-legacy.json') }, testOptions());
    const second = planIdentityMigration({ script: first.candidate.script }, testOptions());

    assert.deepEqual(second.changes.map(p => p.kind), ['CHAPTER_ID_DIBUAT']);
    assert.deepEqual(second.candidate.script, first.candidate.script);
});

test('reorder, insert, edit teks, dan rename label menjaga identitas entri lama', () => {
    const first = planIdentityMigration({ script: readFixture('identitas-legacy.json') }, testOptions());
    const script = JSON.parse(JSON.stringify(first.candidate.script));

    const firstDialogueId = script[1][ENTRY_ID_FIELD];
    const choiceId = script[4][ENTRY_ID_FIELD];
    const labelId = script[8][ENTRY_ID_FIELD];

    // Kreator menyunting: entri kedua dipindah ke depan, satu entri baru
    // disisipkan, teks diubah, label diganti namanya.
    const moved = script.splice(1, 1)[0];
    script.unshift(moved);
    script.splice(3, 0, { type: 'dialogue', speaker: 'Rin', text: 'Baris sisipan.' });
    script[0].text = 'Bab dimulai, versi baru.';
    script.find(e => e.type === 'label').name = 'Blok Ulang v2';

    const followUp = planIdentityMigration({
        script: script,
        chapterMeta: first.candidate.chapterMeta
    }, {
        generateEntryId: () => 'e_9999999999999999',
        generateChapterId: sequentialIds('c_'),
        generateProjectId: sequentialIds('p_')
    });

    assert.equal(followUp.status, 'siap');
    assert.equal(followUp.changes.length, 1, 'Hanya entri sisipan yang butuh identitas baru.');
    assert.equal(followUp.changes[0].index, 3);

    const result = followUp.candidate.script;
    assert.equal(result[0][ENTRY_ID_FIELD], firstDialogueId,
        'Dipindah ke posisi lain, identitasnya ikut, bukan tertinggal di indeks lama.');
    assert.equal(result.find(e => e.type === 'choice')[ENTRY_ID_FIELD], choiceId);
    assert.equal(result.find(e => e.type === 'label')[ENTRY_ID_FIELD], labelId,
        'Rename label bukan alasan mengganti identitas entrinya.');
});

test('identitas bentrok pada input ditolak, planner tidak memilih salah satunya', () => {
    const plan = planIdentityMigration({
        script: [
            { type: 'dialogue', text: 'a', entryId: 'e_0000000000000001' },
            { type: 'dialogue', text: 'b', entryId: 'e_0000000000000001' }
        ]
    }, testOptions());

    assert.equal(plan.status, 'tidak-aman');
    assert.equal(plan.safeToApply, false);
    assert.equal(plan.candidate, null);
    assert.equal(plan.mapping, null, 'Mapping dari dokumen ambigu tidak boleh diterbitkan.');
    assert.ok(codes(plan.issues).includes('ENTRY_ID_BENTROK'));
});

test('entryId milik extension tidak ditimpa, dan rencananya tidak dinyatakan aman', () => {
    const plan = planIdentityMigration({
        script: [
            { type: 'dialogue', text: 'a' },
            { type: 'custom', command: 'kartu', entryId: { versi: 2, data: 'punya extension' } }
        ]
    }, testOptions());

    assert.equal(plan.safeToApply, false);
    assert.equal(plan.candidate, null);
    assert.ok(codes(plan.issues).includes('ENTRY_ID_MILIK_LAIN'));
});

test('entryId rusak dilaporkan dan tidak diperbaiki diam-diam', () => {
    const plan = planIdentityMigration({
        script: [{ type: 'dialogue', text: 'a', entryId: 'bukan id yang sah' }]
    }, testOptions());

    assert.equal(plan.safeToApply, false);
    assert.ok(codes(plan.issues).includes('ENTRY_ID_RUSAK'));
});

test('teks Unicode dan emoji lewat tanpa berubah satu byte pun', () => {
    const source = [{ type: 'dialogue', speaker: '凛', text: 'こんにちは 🌸 é' }];
    const plan = planIdentityMigration({ script: source }, testOptions());

    assert.equal(plan.candidate.script[0].speaker, '凛');
    assert.equal(plan.candidate.script[0].text, 'こんにちは 🌸 é');
});

// --- Identitas proyek dan chapter ---

test('novel-meta.id yang sudah ada dipakai ulang, bukan diganti', () => {
    const plan = planIdentityMigration({
        script: [{ type: 'dialogue', text: 'a' }],
        projectMeta: { id: 'aa217256-8da4-4da7-a6fd-34b525ff1653', title: 'Demo Novel' }
    }, testOptions());

    assert.equal(plan.mapping.projectId, 'aa217256-8da4-4da7-a6fd-34b525ff1653');
    assert.equal(plan.candidate.projectMeta.id, 'aa217256-8da4-4da7-a6fd-34b525ff1653');
    assert.equal(plan.changes.some(p => p.kind === 'PROYEK_ID_DIBUAT'), false);
});

test('novel legacy tanpa id mendapat usulan id tanpa kehilangan field lain', () => {
    const plan = planIdentityMigration({
        script: [{ type: 'dialogue', text: 'a' }],
        projectMeta: { storyDesc: 'Contoh pembuatan alur cerita' }
    }, testOptions());

    assert.equal(plan.candidate.projectMeta.id, 'p_0000000000000001');
    assert.equal(plan.candidate.projectMeta.storyDesc, 'Contoh pembuatan alur cerita');
    assert.ok(plan.changes.some(p => p.kind === 'PROYEK_ID_DIBUAT'));
});

test('chapter-meta.json baru dibuat lengkap dengan versi formatnya', () => {
    const plan = planIdentityMigration({ script: [{ type: 'dialogue', text: 'a' }] }, testOptions());

    assert.deepEqual(plan.candidate.chapterMeta, {
        identityFormatVersion: 1,
        chapterId: 'c_0000000000000001'
    });
    assert.equal(plan.mapping.chapterId, 'c_0000000000000001');
});

// Review R1. Cabang "chapterId sudah ada" dulu menyalin metadata apa adanya
// sebelum kebijakan versi sempat diperiksa, jadi berkas versi 99 yang KEBETULAN
// sudah ber-chapterId masuk ke daftar tulis dengan safeToApply=true.
test('chapter-meta.json dari versi lebih baru tidak ditulis ulang, ada chapterId maupun tidak', () => {
    const withoutIds = planIdentityMigration({
        script: [{ type: 'dialogue', text: 'a' }],
        chapterMeta: { identityFormatVersion: 99, sesuatuYangBelumAda: true }
    }, testOptions());
    assert.equal(withoutIds.safeToApply, false);
    assert.ok(codes(withoutIds.issues).includes('CHAPTER_META_TAK_BOLEH_DITULIS'));

    const withExistingId = planIdentityMigration({
        script: [{ type: 'dialogue', text: 'a' }],
        chapterMeta: { identityFormatVersion: 99, chapterId: 'chapter_future', extra: { policy: 'new' } }
    }, testOptions());
    assert.equal(withExistingId.safeToApply, false);
    assert.ok(codes(withExistingId.issues).includes('CHAPTER_META_TAK_BOLEH_DITULIS'));
    assert.equal(withExistingId.candidate.chapterMeta, null,
        'Tidak ada kandidat tulis untuk berkas yang tidak boleh ditulis.');
    assert.equal(withExistingId.mapping, null);
});

test('rencana dari chapter versi asing tidak menghasilkan langkah tulis apa pun', () => {
    const plan = planIdentityMigration({
        script: [{ type: 'dialogue', text: 'a' }],
        chapterMeta: { identityFormatVersion: 99, chapterId: 'chapter_future' }
    }, testOptions());
    const applyPlan = buildApplyPlan(plan, testContext(plan, {
        sourceDiskRevisions: { 'script.json': 'disk-1', 'chapter-meta.json': 'disk-future' }
    }));

    assert.equal(applyPlan.safeToApply, false);
    assert.equal(applyPlan.writes.some(w => w.kind === 'chapter-meta'), false);
    assert.deepEqual(applyPlan.writes, [], 'Naskahnya pun tidak boleh ikut dimigrasikan.');
});

test('versi yang bentuknya tidak sah tidak bisa dipakai melewati kebijakan', () => {
    for (const version of ['99', 1.5, 0]) {
        const plan = planIdentityMigration({
            script: [{ type: 'dialogue', text: 'a' }],
            chapterMeta: { identityFormatVersion: version, chapterId: 'c_0000000000000009' }
        }, testOptions());
        assert.equal(plan.safeToApply, false, 'Harus ditolak: ' + JSON.stringify(version));
        assert.ok(codes(plan.issues).includes('CHAPTER_META_VERSI_TIDAK_SAH'));
    }
});

test('kontrol: chapter-meta.json format 1 yang sudah ber-chapterId tetap boleh dimigrasikan', () => {
    const plan = planIdentityMigration({
        script: [{ type: 'dialogue', text: 'a' }],
        chapterMeta: { identityFormatVersion: 1, chapterId: 'c_0000000000000009', catatan: 'punya kreator' }
    }, testOptions());

    assert.equal(plan.safeToApply, true);
    assert.equal(plan.mapping.chapterId, 'c_0000000000000009');
    assert.equal(plan.candidate.chapterMeta.catatan, 'punya kreator',
        'Field yang tidak dimengerti pada format yang dimengerti tetap dipertahankan.');
});

// --- Terjemahan ---

test('terjemahan menerima identitas yang sama dengan entri dasarnya', () => {
    const plan = planIdentityMigration({
        script: readFixture('identitas-legacy.json'),
        translations: { en: readFixture('identitas-legacy.en.json') }
    }, testOptions());

    assert.equal(plan.safeToApply, true);
    const base = plan.candidate.script;
    const english = plan.candidate.translations.en;
    assert.equal(english.length, base.length);
    base.forEach((entry, index) => {
        assert.equal(english[index][ENTRY_ID_FIELD], entry[ENTRY_ID_FIELD],
            'Entri ' + index + ' terjemahan harus memakai identitas entri dasarnya.');
    });

    // Teks terjemahannya sendiri tidak boleh ikut tersentuh.
    assert.equal(english[1].text, 'The chapter begins.');
});

test('terjemahan yang tidak sejajar ditolak, bukan dipasangkan dengan menebak', () => {
    const base = readFixture('identitas-legacy.json');
    const english = readFixture('identitas-legacy.en.json');
    english.splice(3, 1);

    const plan = planIdentityMigration({ script: base, translations: { english } }, testOptions());

    assert.equal(plan.safeToApply, false);
    assert.ok(codes(plan.issues).includes('TERJEMAHAN_TIDAK_SEJAJAR'));
});

// Review R2. Panjang array yang sama BUKAN bukti pasangannya benar, dan planner
// yang cuma menghitung panjang justru memberi pasangan yang salah itu identitas
// yang tampak resmi. Yang tadinya kesalahan yang masih terlihat lint berubah
// menjadi hubungan yang seolah sudah disahkan.
test('entri yang tertukar posisinya ditolak walau jumlahnya sama', () => {
    const base = [{ type: 'dialogue', text: 'Halo' }, { type: 'label', name: 'akhir' }];
    const english = [{ type: 'label', name: 'akhir' }, { type: 'dialogue', text: 'Hello' }];

    assert.ok(lintScriptParity(base, english).length > 0,
        'Prasyarat: lint parity produk memang mengenali pergeseran ini.');

    const plan = planIdentityMigration({ script: base, translations: { english } }, testOptions());
    assert.equal(plan.safeToApply, false);
    assert.ok(codes(plan.issues).includes('TERJEMAHAN_TIDAK_SEJAJAR'));
    assert.equal(plan.candidate.translations.en, undefined,
        'Tidak ada kandidat terjemahan untuk pasangan yang tidak dapat dipastikan.');
});

test('terjemahan yang mengubah tujuan jump ditolak walau strukturnya sejajar', () => {
    const base = [{ type: 'choice', choices: [{ text: 'Pulang', jump: 'rumah' }] }];
    const english = [{ type: 'choice', choices: [{ text: 'Home', jump: 'jurang' }] }];

    assert.equal(lintScriptParity(base, english).length, 0,
        'Strukturnya memang sejajar; yang berbeda cuma isinya.');
    assert.ok(lintTranslationFields(base, english).length > 0,
        'Prasyarat: allowlist produk mengenali perubahan alur.');

    const plan = planIdentityMigration({ script: base, translations: { english } }, testOptions());
    assert.equal(plan.safeToApply, false);
    assert.ok(codes(plan.issues).includes('TERJEMAHAN_MENGUBAH_ALUR'));
});

test('diagnosis terjemahan membawa kalimat lint aslinya, bukan cuma kode', () => {
    const base = [{ type: 'dialogue', text: 'Halo', background: 'a.png' }];
    const english = [{ type: 'dialogue', text: 'Hello', background: 'b.png' }];
    const plan = planIdentityMigration({ script: base, translations: { english } }, testOptions());

    const issue = plan.issues.find(m => m.code === 'TERJEMAHAN_MENGUBAH_ALUR');
    assert.ok(Array.isArray(issue.details) && issue.details.length > 0);
    assert.match(issue.message, /background/,
        'Kreator harus tahu field mana yang menyimpang, bukan cuma bahwa ada yang salah.');
});

test('kontrol: naskah dasar yang sudah ber-identitas tidak membuat terjemahan lama ditolak', () => {
    // Jebakan yang gampang terpasang sendiri: allowlist menuntut semua field di
    // luar teks sama persis, dan `entryId` adalah field seperti itu. Kalau lintnya
    // dijalankan tanpa membuang id dulu, dokumen setengah bermigrasi ditolak justru
    // karena ketidaksamaan yang sedang diperbaiki.
    const first = planIdentityMigration({ script: readFixture('identitas-legacy.json') }, testOptions());
    const followUp = planIdentityMigration({
        script: first.candidate.script,
        chapterMeta: first.candidate.chapterMeta,
        translations: { en: readFixture('identitas-legacy.en.json') }
    }, testOptions());

    assert.equal(followUp.safeToApply, true, JSON.stringify(followUp.issues));
    assert.deepEqual(
        followUp.candidate.translations.en.map(e => e[ENTRY_ID_FIELD]),
        first.candidate.script.map(e => e[ENTRY_ID_FIELD]));
});

test('terjemahan yang sudah membawa identitas berbeda tidak ditimpa', () => {
    const plan = planIdentityMigration({
        script: [{ type: 'dialogue', text: 'a', entryId: 'e_0000000000000001' }],
        translations: { en: [{ type: 'dialogue', text: 'a', entryId: 'e_000000000000000f' }] }
    }, testOptions());

    assert.equal(plan.safeToApply, false);
    assert.ok(codes(plan.issues).includes('TERJEMAHAN_ID_BERBEDA'));
});

// --- Golden mapping, dirakit dari alur runtime asli ---
//
// Review R3. Golden fixture yang posisinya ditulis tangan cuma membuktikan
// aritmetika indeks. Yang perlu dibuktikan adalah mapping mengenali keadaan yang
// benar-benar dihasilkan engine, termasuk satu keadaan yang tidak akan pernah
// terpikir dari membaca script.json saja: choice ber-autoDialogue yang SUDAH
// dijawab menyimpan tujuannya di `state.pendingJump` dan berhenti di entri yang
// sama, jadi indeksnya tidak bergerak sedikit pun.
//
// Karena itu save di bawah dibuat core dan handler produk, bukan diketik.

const RUNTIME_SCRIPT = [
    { type: 'phase', name: 'Pembuka' },                                  // 0
    { type: 'call', target: 'Luar' },                                    // 1
    { type: 'dialogue', speaker: 'N', text: 'Sesudah blok luar.' },      // 2
    {
        type: 'choice', autoDialogue: true, speaker: 'N', text: 'Mau ke mana?',
        choices: [{ text: 'Pulang', jump: 'rumah' }]
    },                                                                   // 3
    { type: 'dialogue', speaker: 'N', text: 'Tidak dipilih.' },          // 4
    { type: 'label', name: 'Luar' },                                     // 5
    { type: 'call', target: 'Dalam' },                                   // 6
    { type: 'dialogue', speaker: 'N', text: 'Kembali ke blok luar.' },   // 7
    { type: 'return' },                                                  // 8
    { type: 'label', name: 'Dalam' },                                    // 9
    { type: 'dialogue', speaker: 'N', text: 'Di dalam blok dalam.' },    // 10
    { type: 'return' },                                                  // 11
    { type: 'label', name: 'rumah' },                                    // 12
    { type: 'dialogue', speaker: 'N', text: 'Sudah pulang.' }            // 13
];

// Pemuat handler IPC runtime pindah ke helpers/engine-sandbox.js supaya tidak ada
// salinan ketiga saat test navigasi VN-05 B ikut membutuhkannya.

/** Sesi runtime yang siap dijalankan, beserta save-system yang menangkap tulisan. */
function runtimeSession(script) {
    const naskah = script || RUNTIME_SCRIPT;
    const { core, jendela } = muatCoreTerisolasi({ naskah });
    core.setState({
        currentStoryTitle: 'Novel Uji',
        currentChapter: 'Bab',
        currentVNIndex: 0,
        currentVNScript: naskah,
        currentVNState: Object.assign({}, storyCarry.stateAwal(), { variables: {} }),
        vnDialogueHistory: []
    });
    const storage = muatSaveSystem({ core });
    const handlers = muatIpcHandlers({ core, jendela });
    const event = { sender: { id: 11, send() {} } };

    return {
        core, jendela, handlers, event,
        lastPayload() {
            return jendela.terkirim
                .filter(x => x.kanal === 'vn-engine:update-display').at(-1).muatan;
        },
        async save(slotId) {
            storage.handlers['vn-engine:save-game'](event, { slotId });
            await new Promise(resolve => setImmediate(resolve));
            return storage.tulisan.at(-1);
        },
        // Lewat handler produk, bukan core.incrementIndex(). Bedanya menentukan:
        // komit pendingJump hidup di handler ini, jadi memanggil core langsung akan
        // melewati pilihan yang sudah dijawab dan mendarat di entri yang salah.
        advance() {
            handlers['vn-engine:request-next-line'](event, {});
        }
    };
}

test('golden mapping: titik kembali call bertingkat berasal dari engine, bukan dari tangan', async () => {
    const session = runtimeSession();
    session.core.processAndSendVNUpdate();

    // Dua call bersarang yang belum kembali. Nilai callStack-nya milik engine.
    const state = session.core.getState();
    assert.deepEqual(state.currentVNState.callStack, [2, 7],
        'Prasyarat: engine memang menumpuk dua titik kembali di sini.');

    const save = await session.save(1);
    const plan = planIdentityMigration({ script: RUNTIME_SCRIPT }, testOptions());
    save.contentRevision = plan.mapping.sourceRevision;

    const result = mapSavedPosition(plan.mapping, save);

    assert.equal(result.confidence, 'verified');
    assert.equal(result.complete, true);
    assert.deepEqual(result.current,
        { kind: 'entry', index: 10, entryId: 'e_0000000000000011', type: 'dialogue' });
    assert.deepEqual(result.callStack, [
        { depth: 0, kind: 'entry', index: 2, entryId: 'e_0000000000000003', type: 'dialogue' },
        { depth: 1, kind: 'entry', index: 7, entryId: 'e_0000000000000008', type: 'dialogue' }
    ]);
    assert.equal(result.pendingChoice, null);
    assert.equal(result.pendingJump, null);
    assert.deepEqual(result.issues, []);
});

test('pilihan yang sudah dijawab tidak boleh terlihat sama dengan yang belum', async () => {
    const session = runtimeSession();
    session.core.processAndSendVNUpdate();
    session.advance();   // return dari blok dalam
    session.advance();   // return dari blok luar
    session.advance();   // sampai di choice

    const payload = session.lastPayload();
    assert.equal(payload.type, 'choice');
    assert.ok(payload.choiceToken, 'Prasyarat: intent pilihan dibuat core asli.');

    const plan = planIdentityMigration({ script: RUNTIME_SCRIPT }, testOptions());
    const before = await session.save(1);

    // Pilihan dijawab lewat handler produk, bukan dengan menyetel state sendiri.
    session.handlers['vn-engine:choice-made'](session.event,
        { choiceToken: payload.choiceToken, optionIndex: 0 });
    assert.equal(session.core.getState().currentVNState.pendingJump, 'rumah',
        'Prasyarat: handler asli menahan tujuannya di pendingJump.');
    assert.equal(session.core.getState().currentVNIndex, 3,
        'Prasyarat: indeksnya memang tidak bergerak, dan itu inti masalahnya.');

    const after = await session.save(2);
    assert.equal(after.state.pendingJump, 'rumah', 'Prasyarat: snapshot save membawanya.');

    before.contentRevision = after.contentRevision = plan.mapping.sourceRevision;
    const resultBefore = mapSavedPosition(plan.mapping, before);
    const resultAfter = mapSavedPosition(plan.mapping, after);

    assert.notDeepEqual(resultBefore, resultAfter,
        'Dua keadaan yang benar-benar berbeda tidak boleh dipetakan menjadi hasil yang sama.');

    // Belum dijawab: pilihan menggantung, dan posisinya terpetakan seluruhnya.
    assert.deepEqual(resultBefore.pendingChoice,
        { index: 3, entryId: 'e_0000000000000004' });
    assert.equal(resultBefore.pendingJump, null);
    assert.equal(resultBefore.complete, true);

    // Sudah dijawab: bukan pilihan menggantung lagi. Targetnya dibawa apa adanya,
    // dan hasilnya menolak menyebut dirinya lengkap karena penerjemahan nama
    // target menjadi identitas entri baru ada di paket B.
    assert.equal(resultAfter.pendingChoice, null);
    assert.deepEqual(resultAfter.pendingJump,
        { target: 'rumah', resolution: 'belum-dipetakan' });
    assert.equal(resultAfter.complete, false);
    assert.ok(codes(resultAfter.issues).includes('PENDING_JUMP_BELUM_DIPETAKAN'));
});

test('target pendingJump dibawa apa adanya, tidak ditebak dan tidak dibuang', async () => {
    // Target dinamis maupun khusus tetap harus muncul di hasil. Membuangnya
    // membuat pemulihan mengira tidak ada apa-apa yang tertunda.
    const session = runtimeSession();
    session.core.processAndSendVNUpdate();
    const save = await session.save(1);
    save.state.pendingJump = 'fase:Penutup Rahasia';

    const plan = planIdentityMigration({ script: RUNTIME_SCRIPT }, testOptions());
    save.contentRevision = plan.mapping.sourceRevision;
    const result = mapSavedPosition(plan.mapping, save);

    assert.equal(result.pendingJump.target, 'fase:Penutup Rahasia');
    assert.equal(result.complete, false);
});

test('pendingJump yang bentuknya bukan teks dilaporkan sebagai kerusakan', () => {
    const plan = planIdentityMigration({ script: RUNTIME_SCRIPT }, testOptions());
    const result = mapSavedPosition(plan.mapping, {
        index: 3, contentRevision: plan.mapping.sourceRevision,
        state: { callStack: [], pendingJump: { target: 'rumah' } }
    });

    assert.ok(codes(result.issues).includes('PENDING_JUMP_RUSAK'));
    assert.equal(result.complete, false);
});

test('akhir chapter yang benar-benar dicapai engine bukan save rusak', async () => {
    const session = runtimeSession();
    session.core.processAndSendVNUpdate();
    session.advance();
    session.advance();
    session.advance();   // di choice

    const payload = session.lastPayload();
    session.handlers['vn-engine:choice-made'](session.event,
        { choiceToken: payload.choiceToken, optionIndex: 0 });
    session.advance();   // komit lompatan, mendarat di 'rumah'
    session.advance();   // melewati baris terakhir

    const state = session.core.getState();
    assert.equal(state.currentVNIndex, RUNTIME_SCRIPT.length,
        'Prasyarat: engine memang berhenti tepat di panjang naskah.');

    const save = await session.save(1);
    const plan = planIdentityMigration({ script: RUNTIME_SCRIPT }, testOptions());
    save.contentRevision = plan.mapping.sourceRevision;

    const result = mapSavedPosition(plan.mapping, save);
    assert.deepEqual(result.current,
        { kind: 'end-of-chapter', index: RUNTIME_SCRIPT.length });
    assert.deepEqual(result.issues, [], 'Akhir chapter bukan kesalahan.');
    assert.equal(result.complete, true);
});

test('save tanpa revisi dinyatakan unverified, padanannya tetap dihitung', () => {
    const plan = planIdentityMigration({ script: readFixture('identitas-legacy.json') }, testOptions());

    const result = mapSavedPosition(plan.mapping, { index: 1, state: { callStack: [] } });

    assert.equal(result.confidence, 'unverified');
    assert.equal(result.reason, 'tanpa-revisi');
    assert.equal(result.current.kind, 'entry');
    assert.ok(codes(result.issues).includes('SAVE_TANPA_REVISI'));
});

test('save dari naskah yang sudah berubah dinyatakan unverified', () => {
    const plan = planIdentityMigration({ script: readFixture('identitas-legacy.json') }, testOptions());

    const result = mapSavedPosition(plan.mapping, {
        index: 1,
        contentRevision: 'sha256-' + '0'.repeat(64),
        state: { callStack: [] }
    });

    assert.equal(result.confidence, 'unverified');
    assert.equal(result.reason, 'revisi-berbeda');
    assert.ok(codes(result.issues).includes('SAVE_REVISI_BERBEDA'));
});

test('indeks di luar dokumen dan titik kembali rusak dilaporkan, bukan ditebak', () => {
    const plan = planIdentityMigration({ script: readFixture('identitas-legacy.json') }, testOptions());
    const total = plan.mapping.entries.length;

    const result = mapSavedPosition(plan.mapping, {
        index: total + 5,
        contentRevision: plan.mapping.sourceRevision,
        state: { callStack: [-1, '3', 1.5] }
    });

    assert.equal(result.current.kind, 'out-of-range');
    assert.equal(result.complete, false);
    assert.ok(codes(result.issues).includes('POSISI_DI_LUAR_DOKUMEN'));
    assert.equal(result.callStack.every(t => t.kind === 'invalid'), true,
        'Indeks negatif, string, dan pecahan bukan posisi yang sah.');
    assert.equal(codes(result.issues).filter(k => k === 'TITIK_KEMBALI_DI_LUAR_DOKUMEN').length, 3);
});

// --- Rencana apply ---

function testContext(plan, opts) {
    const o = opts || {};
    return {
        novelDir: o.novelDir || path.join('C:', 'novel', 'Demo Novel'),
        chapterDir: o.chapterDir || path.join('C:', 'novel', 'Demo Novel', '01 Dasar'),
        backupDir: o.backupDir === undefined ? path.join('C:', 'temp', 'backup-vn') : o.backupDir,
        sourceDiskRevisions: o.sourceDiskRevisions || {
            'script.json': 'disk-1',
            'script.en.json': 'disk-2',
            'chapter-meta.json': null
        }
    };
}

test('rencana apply menyebut prasyarat, backup, urutan tulis, dan pemulihannya', () => {
    const plan = planIdentityMigration({
        script: readFixture('identitas-legacy.json'),
        translations: { en: readFixture('identitas-legacy.en.json') }
    }, testOptions());

    const applyPlan = buildApplyPlan(plan, testContext(plan));

    assert.equal(applyPlan.safeToApply, true);
    assert.deepEqual(applyPlan.writes.map(w => w.file),
        ['script.json', 'script.en.json', 'chapter-meta.json'],
        'Penanda "chapter ini sudah bermigrasi" ditulis paling akhir.');

    // chapter-meta.json belum ada, jadi prasyaratnya justru "belum boleh ada".
    const metaRequirement = applyPlan.preconditions.find(p => p.file === 'chapter-meta.json');
    assert.equal(metaRequirement.mustExist, false);
    assert.equal(metaRequirement.expectedDiskRevision, null);

    // Berkas yang sudah ada wajib punya backup; yang baru dibuat tidak punya apa-apa
    // untuk dicadangkan, dan pemulihannya berarti menghapusnya kembali.
    assert.deepEqual(applyPlan.backups.map(b => b.file), ['script.json', 'script.en.json']);
    assert.deepEqual(applyPlan.recovery.map(r => r.file + ':' + r.action), [
        'chapter-meta.json:hapus-berkas-baru',
        'script.en.json:kembalikan-dari-backup',
        'script.json:kembalikan-dari-backup'
    ]);
});

// Review R4. Rencana yang menyuruh menimpa sumbernya sendiri, atau menulis ke
// luar folder chapter, tidak boleh pernah menyebut dirinya aman. Semua ini murni
// leksikal dan tidak menyentuh filesystem; symlink, realpath, dan kepemilikan
// folder backup tetap prasyarat executor kelak.
test('backup yang menunjuk berkas sumbernya sendiri menggugurkan rencana', () => {
    const plan = planIdentityMigration({ script: [{ type: 'dialogue', text: 'a' }] }, testOptions());
    const context = testContext(plan, {
        sourceDiskRevisions: { 'script.json': 'disk-1', 'chapter-meta.json': null }
    });
    context.backupDir = context.chapterDir;

    const applyPlan = buildApplyPlan(plan, context);

    assert.equal(applyPlan.safeToApply, false,
        'Recovery akan membaca berkas yang barusan ditimpa sebagai salinan lama.');
    assert.ok(codes(applyPlan.issues).includes('BACKUP_DI_DALAM_SUMBER'));
});

test('backup di dalam folder novel juga ditolak', () => {
    const plan = planIdentityMigration({ script: [{ type: 'dialogue', text: 'a' }] }, testOptions());
    const context = testContext(plan, {
        sourceDiskRevisions: { 'script.json': 'disk-1', 'chapter-meta.json': null }
    });
    context.backupDir = path.join(context.novelDir, 'backup');

    const applyPlan = buildApplyPlan(plan, context);
    assert.equal(applyPlan.safeToApply, false);
    assert.ok(codes(applyPlan.issues).includes('BACKUP_DI_DALAM_SUMBER'));
});

test('perbandingan backup memakai semantik path yang sama dengan guard produk', () => {
    // Di Windows nama folder tidak peka huruf besar-kecil. Perbandingan yang peka
    // akan meloloskan backupDir yang sebenarnya folder chapter itu juga.
    const plan = planIdentityMigration({ script: [{ type: 'dialogue', text: 'a' }] }, testOptions());
    const context = testContext(plan, {
        sourceDiskRevisions: { 'script.json': 'disk-1', 'chapter-meta.json': null }
    });
    context.backupDir = context.chapterDir.toUpperCase();

    const applyPlan = buildApplyPlan(plan, context);
    if (process.platform === 'win32') {
        assert.equal(applyPlan.safeToApply, false);
        assert.ok(codes(applyPlan.issues).includes('BACKUP_DI_DALAM_SUMBER'));
    } else {
        assert.equal(applyPlan.safeToApply, true,
            'Di luar Windows dua nama itu memang folder yang berbeda.');
    }
});

test('kode bahasa yang bisa menjadi path ditolak sebelum menjadi target tulis', () => {
    const lang = 'en/../../outside';
    const plan = planIdentityMigration({
        script: [{ type: 'dialogue', text: 'a' }],
        translations: { [lang]: [{ type: 'dialogue', text: 'a' }] }
    }, testOptions());
    const context = testContext(plan, {
        sourceDiskRevisions: {
            'script.json': 'disk-1', 'chapter-meta.json': null,
            ['script.' + lang + '.json']: 'disk-2'
        }
    });

    const applyPlan = buildApplyPlan(plan, context);

    assert.equal(applyPlan.safeToApply, false);
    assert.ok(codes(applyPlan.issues).includes('KODE_BAHASA_TIDAK_SAH'));
    // Sanitisasi diam-diam bukan jawabannya: yang salah harus ditolak, bukan
    // diubah menjadi nama lain yang kebetulan aman.
    assert.equal(applyPlan.writes.some(w => w.kind === 'translation'), false);
    applyPlan.writes.forEach((w) => {
        assert.ok(w.path.startsWith(context.chapterDir) || w.path.startsWith(context.novelDir),
            'Tidak ada target yang boleh keluar dari folder chapter/novel: ' + w.path);
    });
});

test('kontrol: kode bahasa biasa tetap menghasilkan target di dalam chapter', () => {
    const plan = planIdentityMigration({
        script: [{ type: 'dialogue', text: 'a' }],
        translations: { en: [{ type: 'dialogue', text: 'a' }], ja: [{ type: 'dialogue', text: 'a' }] }
    }, testOptions());
    const context = testContext(plan, {
        sourceDiskRevisions: {
            'script.json': 'disk-1', 'script.en.json': 'disk-2',
            'script.ja.json': 'disk-3', 'chapter-meta.json': null
        }
    });

    const applyPlan = buildApplyPlan(plan, context);

    assert.equal(applyPlan.safeToApply, true, JSON.stringify(applyPlan.issues));
    assert.deepEqual(applyPlan.writes.map(w => w.file),
        ['script.json', 'script.en.json', 'script.ja.json', 'chapter-meta.json']);
    assert.equal(applyPlan.writes[1].path, path.join(context.chapterDir, 'script.en.json'));
});

test('rencana yang belum aman tidak bisa lolos lewat pemeriksaan prasyarat', () => {
    const plan = planIdentityMigration({ script: [{ type: 'dialogue', text: 'a' }] }, testOptions());
    const context = testContext(plan, {
        sourceDiskRevisions: { 'script.json': 'disk-1', 'chapter-meta.json': null }
    });
    context.backupDir = context.chapterDir;
    const applyPlan = buildApplyPlan(plan, context);

    const result = checkApplyPreconditions(applyPlan, context.sourceDiskRevisions);
    assert.equal(result.ok, false, 'Keadaan disk yang cocok tidak menyembuhkan rencana yang cacat.');
    assert.ok(codes(result.issues).includes('RENCANA_BELUM_AMAN'));
});

test('rencana apply menolak dirakit tanpa lokasi backup', () => {
    const plan = planIdentityMigration({ script: [{ type: 'dialogue', text: 'a' }] }, testOptions());
    const applyPlan = buildApplyPlan(plan, testContext(plan, {
        backupDir: null,
        sourceDiskRevisions: { 'script.json': 'disk-1', 'chapter-meta.json': null }
    }));

    assert.equal(applyPlan.safeToApply, false);
    assert.ok(codes(applyPlan.issues).includes('BACKUP_TIDAK_DITENTUKAN'));
});

test('rencana yang belum aman tidak menghasilkan satu pun langkah tulis', () => {
    const plan = planIdentityMigration({
        script: [
            { type: 'dialogue', text: 'a', entryId: 'e_0000000000000001' },
            { type: 'dialogue', text: 'b', entryId: 'e_0000000000000001' }
        ]
    }, testOptions());

    const applyPlan = buildApplyPlan(plan, testContext(plan));
    assert.deepEqual(applyPlan.writes, []);
    assert.equal(applyPlan.safeToApply, false);
});

test('rencana apply mengikuti folder SideStories apa adanya', () => {
    const plan = planIdentityMigration({ script: [{ type: 'dialogue', text: 'a' }] }, testOptions());
    const chapterDir = path.join('C:', 'novel', 'Demo Novel', 'SideStories', 'Ekstra Musim Panas');
    const applyPlan = buildApplyPlan(plan, testContext(plan, {
        chapterDir,
        sourceDiskRevisions: { 'script.json': 'disk-1', 'chapter-meta.json': null }
    }));

    assert.equal(applyPlan.safeToApply, true);
    assert.equal(applyPlan.writes[0].path, path.join(chapterDir, 'script.json'));
    assert.equal(applyPlan.writes[1].path, path.join(chapterDir, 'chapter-meta.json'));
});

test('sumber yang berubah sesudah rencana dibuat ketahuan di pemeriksaan prasyarat', () => {
    const plan = planIdentityMigration({
        script: readFixture('identitas-legacy.json'),
        translations: { en: readFixture('identitas-legacy.en.json') }
    }, testOptions());
    const applyPlan = buildApplyPlan(plan, testContext(plan));

    const unchanged = checkApplyPreconditions(applyPlan, {
        'script.json': 'disk-1', 'script.en.json': 'disk-2', 'chapter-meta.json': null
    });
    assert.equal(unchanged.ok, true);

    const changed = checkApplyPreconditions(applyPlan, {
        'script.json': 'disk-1-baru', 'script.en.json': 'disk-2', 'chapter-meta.json': null
    });
    assert.equal(changed.ok, false);
    assert.ok(codes(changed.issues).includes('SUMBER_BERUBAH'));
});

test('berkas sumber yang hilang dan berkas baru yang keburu ada sama-sama menggugurkan rencana', () => {
    const plan = planIdentityMigration({ script: [{ type: 'dialogue', text: 'a' }] }, testOptions());
    const applyPlan = buildApplyPlan(plan, testContext(plan, {
        sourceDiskRevisions: { 'script.json': 'disk-1', 'chapter-meta.json': null }
    }));

    const missing = checkApplyPreconditions(applyPlan,
        { 'script.json': null, 'chapter-meta.json': null });
    assert.equal(missing.ok, false);
    assert.ok(codes(missing.issues).includes('BERKAS_SUMBER_HILANG'));

    const alreadyThere = checkApplyPreconditions(applyPlan,
        { 'script.json': 'disk-1', 'chapter-meta.json': 'ditulis-pihak-lain' });
    assert.equal(alreadyThere.ok, false);
    assert.ok(codes(alreadyThere.issues).includes('BERKAS_BARU_SUDAH_ADA'));
});

test('prasyarat yang tidak dibaca sama sekali tidak dianggap lolos', () => {
    const plan = planIdentityMigration({ script: [{ type: 'dialogue', text: 'a' }] }, testOptions());
    const applyPlan = buildApplyPlan(plan, testContext(plan, {
        sourceDiskRevisions: { 'script.json': 'disk-1', 'chapter-meta.json': null }
    }));

    const unread = checkApplyPreconditions(applyPlan, {});
    assert.equal(unread.ok, false);
    assert.ok(codes(unread.issues).includes('REVISI_SEKARANG_TIDAK_DIBACA'));
});

test('revisi sumber yang tidak disertakan saat merakit rencana bukan hal yang dimaafkan', () => {
    const plan = planIdentityMigration({ script: [{ type: 'dialogue', text: 'a' }] }, testOptions());
    const applyPlan = buildApplyPlan(plan, testContext(plan, { sourceDiskRevisions: {} }));

    assert.equal(applyPlan.safeToApply, false);
    assert.ok(codes(applyPlan.issues).includes('REVISI_SUMBER_TIDAK_DISERTAKAN'));
});

// --- Sisa review: batas input yang tidak boleh dijawab dengan diam ---

// R2 sisa. Salinan yang menyiapkan bahan lint memakai Object.assign, dan itu
// memanggil setter `__proto__` bawaan untuk kunci JSON bernama sama. Field-nya
// lenyap sebelum lint melihatnya, jadi terjemahan yang mengubahnya lolos sebagai
// "tidak ada bedanya" padahal kandidatnya tetap membawa perubahan itu.
test('perbedaan pada kunci JSON __proto__ tidak boleh lolos gerbang terjemahan', () => {
    const base = JSON.parse('[{"type":"custom","command":"x","__proto__":{"route":"a"}}]');
    const english = JSON.parse('[{"type":"custom","command":"x","__proto__":{"route":"b"}}]');

    assert.equal(Object.hasOwn(base[0], '__proto__'), true,
        'Prasyarat: JSON.parse memang membuatnya own property, bukan sintaks khusus.');
    assert.ok(lintTranslationFields(base, english).length > 0,
        'Prasyarat: lint produk sendiri menolak perbedaan ini.');

    const plan = planIdentityMigration({ script: base, translations: { english } }, testOptions());
    assert.equal(plan.safeToApply, false);
    assert.ok(codes(plan.issues).includes('TERJEMAHAN_MENGUBAH_ALUR'));
});

test('kontrol: kunci __proto__ yang sama di dua bahasa tetap boleh bermigrasi', () => {
    const base = JSON.parse('[{"type":"dialogue","text":"Halo","__proto__":{"route":"a"}}]');
    const english = JSON.parse('[{"type":"dialogue","text":"Hello","__proto__":{"route":"a"}}]');

    const plan = planIdentityMigration({ script: base, translations: { english } }, testOptions());
    assert.equal(plan.safeToApply, true, JSON.stringify(plan.issues));
    assert.equal(plan.candidate.translations.english[0][ENTRY_ID_FIELD],
        plan.candidate.script[0][ENTRY_ID_FIELD]);
});

test('kandidat tetap membawa kunci __proto__ milik extension', () => {
    // Yang dibuang tadi cuma bahan pemeriksaan, bukan isi kandidat. Kalau
    // kandidatnya sendiri ikut kehilangan field itu, migrasi berubah menjadi
    // penghapusan data extension.
    const base = JSON.parse('[{"type":"custom","command":"x","__proto__":{"route":"a"}}]');
    const plan = planIdentityMigration({ script: base }, testOptions());

    assert.equal(Object.hasOwn(plan.candidate.script[0], '__proto__'), true);
    assert.deepEqual(plan.candidate.script[0]['__proto__'], { route: 'a' });
});

// R3 sisa a. Fallback diam-diam `Array.isArray(x) ? x : []` mengubah stack yang
// tidak terbaca menjadi stack kosong yang tampak sehat, lalu hasilnya menyatakan
// seluruh posisi sudah terpetakan padahal sumbernya barusan dibuang.
test('callStack yang bentuknya bukan daftar dilaporkan rusak, bukan dijadikan kosong', () => {
    const plan = planIdentityMigration({ script: readFixture('identitas-legacy.json') }, testOptions());

    for (const callStack of ['2', { 0: 0 }, 7]) {
        const result = mapSavedPosition(plan.mapping, {
            index: 0, contentRevision: plan.mapping.sourceRevision, state: { callStack }
        });
        const label = JSON.stringify(callStack);
        assert.ok(codes(result.issues).includes('CALL_STACK_RUSAK'), 'Harus rusak: ' + label);
        assert.equal(result.complete, false, 'Tidak boleh mengaku lengkap: ' + label);
        assert.deepEqual(result.callStack, [], 'Tidak ada titik kembali yang bisa dipetakan: ' + label);
    }
});

test('state yang bentuknya bukan objek juga dilaporkan, bukan diganti objek kosong', () => {
    const plan = planIdentityMigration({ script: readFixture('identitas-legacy.json') }, testOptions());
    const result = mapSavedPosition(plan.mapping, {
        index: 0, contentRevision: plan.mapping.sourceRevision, state: 'rusak'
    });

    assert.ok(codes(result.issues).includes('STATE_RUSAK'));
    assert.equal(result.complete, false);
});

test('kontrol: stack kosong, stack sah, dan save tanpa state tetap lengkap', () => {
    const plan = planIdentityMigration({ script: readFixture('identitas-legacy.json') }, testOptions());

    // Kebijakan field yang tidak ada mengikuti reader save produk
    // (_periksaEnvelopeSave): tidak ada berarti sah, ada tapi salah bentuk berarti
    // rusak. Save lama yang belum pernah menyimpan callStack masuk kategori pertama.
    for (const state of [{ callStack: [] }, { callStack: [1] }, {}, undefined]) {
        const result = mapSavedPosition(plan.mapping, {
            index: 0, contentRevision: plan.mapping.sourceRevision, state
        });
        const label = JSON.stringify(state);
        assert.equal(result.complete, true, 'Harus lengkap: ' + label);
        assert.deepEqual(result.issues, [], 'Tidak boleh ada diagnosis: ' + label);
    }
});

// R3 sisa b. Teks kosong adalah keluaran runtime yang sah, bukan target bertipe
// salah. commitChoiceTarget() melompat hanya untuk string tak kosong; selain itu
// ia menaikkan indeks satu.
const EMPTY_JUMP_SCRIPT = [
    { type: 'choice', autoDialogue: true, text: 'Lanjut?', choices: [{ text: 'Lanjut', jump: '' }] },
    { type: 'dialogue', speaker: 'N', text: 'Sesudah pilihan.' }
];

test('pilihan tanpa tujuan menghasilkan kelanjutan linear, bukan save yang disebut korup', async () => {
    const session = runtimeSession(EMPTY_JUMP_SCRIPT);
    session.core.processAndSendVNUpdate();
    const payload = session.lastPayload();
    assert.ok(payload.choiceToken, 'Prasyarat: intent pilihan dibuat core asli.');

    session.handlers['vn-engine:choice-made'](session.event,
        { choiceToken: payload.choiceToken, optionIndex: 0 });
    assert.equal(session.core.getState().currentVNState.pendingJump, '',
        'Prasyarat: handler produk memang menyimpan teks kosong, bukan null.');

    const save = await session.save(1);
    assert.equal(save.state.pendingJump, '', 'Prasyarat: snapshot save produk membawanya.');

    const plan = planIdentityMigration({ script: EMPTY_JUMP_SCRIPT }, testOptions());
    save.contentRevision = plan.mapping.sourceRevision;
    const result = mapSavedPosition(plan.mapping, save);

    assert.equal(codes(result.issues).includes('PENDING_JUMP_RUSAK'), false,
        'Save yang sah tidak boleh disebut korup.');
    assert.deepEqual(result.issues, []);
    assert.equal(result.pendingChoice, null, 'Pilihannya sudah dijawab.');
    assert.equal(result.pendingJump.target, '');
    assert.equal(result.pendingJump.resolution, 'kelanjutan-linear');
    assert.deepEqual(result.pendingJump.next,
        { kind: 'entry', index: 1, entryId: 'e_0000000000000002', type: 'dialogue' });
    assert.equal(result.complete, true,
        'Kelanjutan linear tidak butuh resolver mana pun, jadi posisinya memang terpetakan penuh.');

    // Kelanjutan yang dipetakan di atas harus sama dengan yang benar-benar
    // dijalankan runtime, bukan tebakan yang kebetulan masuk akal.
    session.advance();
    assert.equal(session.core.getState().currentVNIndex, 1);
});

test('kontrol: target nonkosong tetap belum terpetakan, target non-string tetap rusak', () => {
    const plan = planIdentityMigration({ script: EMPTY_JUMP_SCRIPT }, testOptions());
    const dasar = { index: 0, contentRevision: plan.mapping.sourceRevision };

    const nonkosong = mapSavedPosition(plan.mapping,
        Object.assign({}, dasar, { state: { pendingJump: 'rumah' } }));
    assert.equal(nonkosong.pendingJump.resolution, 'belum-dipetakan');
    assert.equal(nonkosong.complete, false);

    const nonString = mapSavedPosition(plan.mapping,
        Object.assign({}, dasar, { state: { pendingJump: { target: 'rumah' } } }));
    assert.ok(codes(nonString.issues).includes('PENDING_JUMP_RUSAK'));
    assert.equal(nonString.complete, false);
});

// R4 sisa. Jaminan "backup di luar novel" tidak bisa diberikan tanpa tahu di mana
// novelnya berakhir, dan selama novelDir opsional pemeriksaannya tidak pernah jalan.
test('rencana apply menolak dirakit tanpa akar novel', () => {
    const plan = planIdentityMigration({ script: [{ type: 'dialogue', text: 'a' }] }, testOptions());
    const chapterDir = path.join('C:', 'novel', 'Demo Novel', 'Bab');

    const applyPlan = buildApplyPlan(plan, {
        chapterDir,
        backupDir: path.dirname(chapterDir),
        sourceDiskRevisions: { 'script.json': 'disk-1', 'chapter-meta.json': null }
    });

    assert.equal(applyPlan.safeToApply, false);
    assert.ok(codes(applyPlan.issues).includes('KONTEKS_TIDAK_LENGKAP'));
    assert.deepEqual(applyPlan.writes, []);
});

test('folder chapter yang bukan bagian dari akar novel ditolak sebagai konteks ambigu', () => {
    const plan = planIdentityMigration({ script: [{ type: 'dialogue', text: 'a' }] }, testOptions());
    const applyPlan = buildApplyPlan(plan, testContext(plan, {
        novelDir: path.join('C:', 'novel', 'Novel A'),
        chapterDir: path.join('C:', 'novel', 'Novel B', 'Bab'),
        sourceDiskRevisions: { 'script.json': 'disk-1', 'chapter-meta.json': null }
    }));

    assert.equal(applyPlan.safeToApply, false);
    assert.ok(codes(applyPlan.issues).includes('CHAPTER_DI_LUAR_NOVEL'));
});

test('kontrol: akar novel jelas plus backup terpisah tetap diterima, termasuk side story', () => {
    const plan = planIdentityMigration({ script: [{ type: 'dialogue', text: 'a' }] }, testOptions());
    const novelDir = path.join('C:', 'novel', 'Demo Novel');

    for (const chapterDir of [
        path.join(novelDir, 'Bab'),
        path.join(novelDir, 'SideStories', 'Ekstra Musim Panas')
    ]) {
        const applyPlan = buildApplyPlan(plan, testContext(plan, {
            novelDir, chapterDir,
            backupDir: path.join('C:', 'temp', 'backup-vn'),
            sourceDiskRevisions: { 'script.json': 'disk-1', 'chapter-meta.json': null }
        }));
        assert.equal(applyPlan.safeToApply, true, chapterDir + ': ' + JSON.stringify(applyPlan.issues));
        assert.equal(applyPlan.writes[0].path, path.join(chapterDir, 'script.json'));
    }
});
