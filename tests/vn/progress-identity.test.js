// VN-05 D1: posisi save dan catatan sudah-dibaca berdasarkan identitas entri.
//
// Yang dibuktikan di sini kontrak modulnya. Sambungan runtime D2 (save builder,
// reader, seen) punya berkasnya sendiri, progress-identity-runtime.test.js. Sejak
// D2 reader produk merencanakan dulu setiap save yang membawa blok, jadi sesi di
// bawah dirakit dengan pembaca identitas produk, dan pilihan yang sudah dijawab
// tidak ditawarkan ulang saat `ready`.
//
// - save yang dipakai test DIBUAT core, handler IPC, dan save builder produk,
//   sampai dua call bersarang dan pilihan yang benar-benar dijawab lewat handler,
// - kandidat hasil pemetaan DIMUAT reader save produk lalu dilanjutkan dengan
//   langkah yang ditetapkan di muka; jejaknya dibandingkan dengan kontrol yang
//   memuat save aslinya di revisi asal. Yang dibandingkan perilaku (entri yang
//   tampil, titik kembali, undian, variabel), bukan kesamaan objek rencana,
// - satu kontrol negatif: save yang cuma disesuaikan nama foldernya, indeks apa
//   adanya, mendarat di entri sentinel. Itu bukti oracle-nya menggigit.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { engineDir } = require('./helpers/paths');
const { muatCoreTerisolasi, muatSaveSystem, muatIpcHandlers } = require('./helpers/engine-sandbox');

const storyCarry = require(path.join(engineDir, 'story-carry.js'));
const rngSesi = require(path.join(engineDir, 'rng-sesi.js'));
const { readChapterScript } = require(path.join(engineDir, 'chapter-script-reader.js'));
const { resolveTarget } = require(path.join(engineDir, 'story-navigation.js'));
const { buatPelacak, sidikBaris } = require(path.join(engineDir, 'seen-tracker.js'));
const { createChapterServices } = require(path.join(engineDir, 'chapter-services.js'));
const {
    captureSaveIdentity,
    planSaveRestore,
    resolveSeenStatus,
    markEntrySeen,
    planSeenMigration
} = require(path.join(engineDir, 'progress-identity.js'));

const PROJECT_ID = 'aa217256-8da4-4da7-a6fd-34b525ff1653';
const OTHER_PROJECT_ID = '5b0c7e7e-1f0d-4c1a-9a7e-0d2a4e1b9c33';
const CHAPTER_ID = 'c_d1a0000000000001';
const NEIGHBOUR_CHAPTER_ID = 'c_d1a0000000000002';
const STORY = 'Novel Uji D1';
const CHAPTER = 'Bab Satu';
const RENAMED_CHAPTER = 'Bab Pertama';
const NOVEL_META = { title: STORY, id: PROJECT_ID };
const CHAPTER_META = { identityFormatVersion: 1, chapterId: CHAPTER_ID };

function withId(id, entry) {
    return Object.assign({ entryId: 'e_' + id }, entry);
}

function codes(issues) {
    return issues.map(issue => issue.code);
}

// --- Naskah revisi asal ---------------------------------------------------
// Tiga undian ditempatkan di jalur kelanjutan supaya urutan RNG ikut menjadi
// oracle: titik kembali yang meleset satu entri saja akan menjalankan undian
// yang salah atau mengulang yang sudah keluar.
const SOURCE = [
    withId('fase', { type: 'phase', name: 'Pembuka' }),                                       // 0
    withId('awal', { type: 'dialogue', speaker: 'N', text: 'Awal cerita.' }),                 // 1
    withId('undi1', { type: 'set_var', name: 'u1', op: 'random', value: [1, 1000000] }),      // 2
    withId('panggilLuar', { type: 'call', target: 'Luar' }),                                   // 3
    withId('sesudahLuar', { type: 'dialogue', speaker: 'N', text: 'Kembali ke alur utama.' }),// 4
    withId('undi3', { type: 'set_var', name: 'u3', op: 'random', value: [1, 1000000] }),      // 5
    withId('penutup', { type: 'dialogue', speaker: 'N', text: 'Menjelang tamat.' }),          // 6
    withId('keTamat', { type: 'jump', target: 'Tamat' }),                                      // 7
    withId('labelLuar', { type: 'label', name: 'Luar' }),                                      // 8
    withId('masukLuar', { type: 'dialogue', speaker: 'N', text: 'Masuk blok luar.' }),        // 9
    withId('panggilDalam', { type: 'call', target: 'Dalam' }),                                 // 10
    withId('kembaliLuar', { type: 'dialogue', speaker: 'N', text: 'Kembali ke blok luar.' }), // 11
    withId('undi2', { type: 'set_var', name: 'u2', op: 'random', value: [1, 1000000] }),      // 12
    withId('pulangLuar', { type: 'return' }),                                                  // 13
    withId('labelDalam', { type: 'label', name: 'Dalam' }),                                    // 14
    withId('masukDalam', { type: 'dialogue', speaker: 'N', text: 'Masuk blok dalam.' }),      // 15
    withId('pilih', {
        type: 'choice', autoDialogue: true, speaker: 'N', text: 'Ke mana sekarang?',
        choices: [
            { text: 'Pulang dulu', jump: 'rumah', setVariable: { name: 'skor', op: '+=', value: 1 } },
            { text: 'Tetap di sini', jump: '', setVariable: { name: 'skor', op: '+=', value: 10 } }
        ]
    }),                                                                                        // 16
    withId('tidakDipilih', { type: 'dialogue', speaker: 'N', text: 'Tetap di blok dalam.' }), // 17
    withId('pulangDalam', { type: 'return' }),                                                 // 18
    withId('labelRumah', { type: 'label', name: 'rumah' }),                                    // 19
    withId('diRumah', { type: 'dialogue', speaker: 'N', text: 'Sudah di rumah.' }),           // 20
    withId('pulangRumah', { type: 'return' }),                                                 // 21
    withId('labelTamat', { type: 'label', name: 'Tamat' }),                                    // 22
    withId('tamat', { type: 'dialogue', speaker: 'N', text: 'Tamat.' })                       // 23
];

// Entri baru di revisi tujuan yang kebetulan berada di indeks lama posisi save
// (16). Save yang dimuat per indeks mendarat persis di sini.
const SENTINEL_ID = 'e_baruLuar';

function pick(id, changes) {
    const entry = SOURCE.find(e => e.entryId === 'e_' + id);
    return Object.assign(JSON.parse(JSON.stringify(entry)), changes || {});
}

/**
 * Revisi tujuan: sisipan sebelum posisi, blok Dalam dipindah ke depan blok Luar
 * (id tetap, semua indeks bergeser), label `rumah` di-rename beserta
 * referensinya, dan teks beberapa entri diubah.
 */
function targetRevision(edit) {
    const pilih = pick('pilih');
    pilih.choices[0].jump = 'rumah-baru';
    pilih.choices[0].text = 'Pulang sebentar';
    const script = [
        pick('fase'),
        pick('awal', { text: 'Awal cerita, revisi kedua.' }),                                // 1
        withId('sisipan1', { type: 'dialogue', speaker: 'N', text: 'Sisipan pertama.' }),    // 2
        // Teksnya sama persis dengan baris yang sudah dibaca, tapi entrinya baru.
        withId('sisipan2', { type: 'dialogue', speaker: 'N', text: 'Masuk blok luar.' }),    // 3
        pick('undi1'), pick('panggilLuar'), pick('sesudahLuar'), pick('undi3'),               // 4-7
        pick('penutup', { text: 'Menjelang tamat, versi revisi.' }),                          // 8
        pick('keTamat'),                                                                      // 9
        pick('labelDalam'), pick('masukDalam'), pilih, pick('tidakDipilih'), pick('pulangDalam'), // 10-14
        pick('labelLuar'),                                                                    // 15
        withId('baruLuar', { type: 'dialogue', speaker: 'N', text: 'Baris baru di awal blok luar.' }), // 16
        pick('masukLuar'), pick('panggilDalam'), pick('kembaliLuar'), pick('undi2'), pick('pulangLuar'), // 17-21
        pick('labelRumah', { name: 'rumah-baru' }), pick('diRumah'), pick('pulangRumah'),     // 22-24
        pick('labelTamat'), pick('tamat')                                                     // 25-26
    ];
    return edit ? edit(script) : script;
}

// --- Disk milik test ------------------------------------------------------

function novelRoot(t, chapters, novelMeta) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vn-uji-d1-'));
    t.after(() => {
        assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir())));
        fs.rmSync(root, { recursive: true, force: true });
    });
    const novelDir = path.join(root, 'aset', 'game', 'visual_novels', STORY);
    fs.mkdirSync(novelDir, { recursive: true });
    fs.writeFileSync(path.join(novelDir, 'novel-meta.json'), JSON.stringify(novelMeta || NOVEL_META), 'utf8');
    for (const chapter of chapters) {
        const dir = path.join(novelDir, chapter.name);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'script.json'), JSON.stringify(chapter.script, null, 2), 'utf8');
        if (chapter.meta !== undefined) {
            fs.writeFileSync(path.join(dir, 'chapter-meta.json'), JSON.stringify(chapter.meta), 'utf8');
        }
    }
    return root;
}

function novelsDir(root) {
    return path.join(root, 'aset', 'game', 'visual_novels');
}

/** Naskah runtime persis seperti yang dibaca gameplay dan restore. */
function runtimeScript(root, chapter) {
    const read = readChapterScript({ chapterDir: path.join(novelsDir(root), STORY, chapter), language: 'default' });
    assert.ok(read.ok, 'Prasyarat: pembaca naskah produk membaca fixture.');
    return read.script;
}

// --- Sesi runtime ---------------------------------------------------------

function runtimeSession(root) {
    const { core, jendela } = muatCoreTerisolasi();
    // Akar data dipindah ke direktori test supaya akhir chapter dan story-vars
    // tidak pernah membaca folder novel pemain.
    core.init(() => jendela, novelsDir(root));
    // Pembaca identitas dari layanan chapter produk, dirakit seperti index.js,
    // dengan akar artefak di luar pohon novel milik test.
    core.setIdentityReader(createChapterServices({
        visualNovelsRoot: novelsDir(root), artifactsRoot: path.join(root, 'artefak')
    }).identityReader);
    const storage = muatSaveSystem({ core, naskahJson: null });
    const handlers = muatIpcHandlers({ core, jendela, rootData: novelsDir(root) });
    const event = { sender: { id: 11, send() {} } };
    return {
        core, jendela, storage, handlers, event,
        start(chapter) {
            core.setState({
                currentStoryTitle: STORY,
                currentChapter: chapter,
                currentVNIndex: 0,
                currentVNScript: runtimeScript(root, chapter),
                vnDialogueHistory: [],
                currentVNState: Object.assign({}, storyCarry.stateAwal(),
                    { variables: {}, rng: rngSesi.buatState(20261007) })
            });
        },
        restore(save) {
            return storage.save.restoreEngineStateFromSave(save, { root, language: 'default' });
        },
        async save(slotId) {
            storage.handlers['vn-engine:save-game'](event, { slotId });
            await new Promise(resolve => setImmediate(resolve));
            return storage.tulisan.at(-1);
        }
    };
}

function identityOfTarget(name, script) {
    const result = resolveTarget(name, script);
    return result.status === 'found' ? result.matches[0].entryId : 'tidak-terselesaikan:' + result.status;
}

/**
 * Jalankan langkah yang ditetapkan di muka lewat handler produk, dan catat jejak
 * dalam bahasa identitas supaya dua revisi bisa dibandingkan.
 */
function runSteps(session, steps) {
    return steps.map((step) => {
        const before = session.jendela.terkirim.length;
        if (step === 'ready') {
            session.handlers['vn-engine:ready'](session.event, {});
        } else if (step === 'next') {
            session.handlers['vn-engine:request-next-line'](session.event, {});
        } else if (step.startsWith('pilih:')) {
            const payload = session.jendela.terkirim
                .filter(x => x.kanal === 'vn-engine:update-display' && x.muatan.choiceToken).at(-1).muatan;
            session.handlers['vn-engine:choice-made'](session.event,
                { choiceToken: payload.choiceToken, optionIndex: Number(step.slice(6)) }, {});
        } else {
            throw new Error('Langkah tidak dikenal: ' + step);
        }
        const sent = session.jendela.terkirim.slice(before);
        const state = session.core.getState();
        const script = state.currentVNScript;
        const pending = state.currentVNState.pendingJump;
        return {
            step,
            shown: sent.filter(x => x.kanal === 'vn-engine:update-display')
                .map(x => ({ type: x.muatan.type, entryId: x.muatan.entryId || null })),
            ended: sent.some(x => x.kanal === 'vn-engine:end-of-chapter'),
            returnsAfter: (state.currentVNState.callStack || []).map(p => (script[p - 1] || {}).entryId || null),
            pendingTarget: typeof pending === 'string' && pending
                ? identityOfTarget(pending, script) : (pending === '' ? 'linear' : null),
            rng: { semai: state.currentVNState.rng.semai, langkah: state.currentVNState.rng.langkah },
            variables: Object.assign({}, state.currentVNState.variables)
        };
    });
}

/**
 * Save golden dari runtime produk, ditambah blok identitas yang ditangkap dari
 * naskah yang sama pada saat yang sama (itulah yang akan dirangkai D2 di dalam
 * save builder). Juga catatan seen.json dari seen-tracker produk.
 */
async function goldenSaves(t) {
    const root = novelRoot(t, [{ name: CHAPTER, script: SOURCE, meta: CHAPTER_META }]);
    const session = runtimeSession(root);
    const tracker = buatPelacak(novelsDir(root));
    session.core.setSeenTracker(tracker);
    session.start(CHAPTER);

    const trail = runSteps(session, ['ready', 'next', 'next', 'next']);
    assert.deepEqual(trail.at(-1).shown, [{ type: 'choice', entryId: 'e_pilih' }],
        'Prasyarat: sesi berhenti di pilihan di dalam dua call bersarang.');
    assert.deepEqual(session.core.getState().currentVNState.callStack, [4, 11],
        'Prasyarat: dua titik kembali ini milik engine, bukan ketikan.');

    const script = session.core.getState().currentVNScript;
    const capture = (save) => {
        const result = captureSaveIdentity(save, {
            script, projectMeta: NOVEL_META, chapterMeta: CHAPTER_META, language: 'default'
        });
        assert.equal(result.status, 'lengkap', JSON.stringify(result.issues));
        return Object.assign(save, { identity: result.record });
    };

    const unanswered = capture(await session.save(1));
    runSteps(session, ['pilih:0']);
    assert.equal(session.core.getState().currentVNState.pendingJump, 'rumah',
        'Prasyarat: handler produk menahan tujuan pilihan di pendingJump.');
    const answered = capture(await session.save(2));
    assert.equal(answered.index, 16);
    assert.deepEqual(answered.state.callStack, [4, 11]);
    assert.equal(answered.state.pendingJump, 'rumah');

    tracker.tulisSekarang();
    const legacySeen = tracker.readSeenRecord(STORY);
    session.core.setSeenTracker(null);
    return { root, unanswered, answered, sourceScript: script, legacySeen };
}

function targetContext(root, chapter, extra) {
    return Object.assign({
        storyTitle: STORY,
        chapter,
        script: runtimeScript(root, chapter),
        projectMeta: NOVEL_META,
        chapterMeta: CHAPTER_META,
        chapters: [
            { chapter, meta: CHAPTER_META },
            { chapter: 'Bab Dua', meta: { identityFormatVersion: 1, chapterId: NEIGHBOUR_CHAPTER_ID } },
            { chapter: 'SideStories/Lain' }
        ],
        language: 'default'
    }, extra || {});
}

const CONTINUATION = ['ready', 'next', 'next', 'next', 'next', 'next', 'next'];

// ============================================================================
// Golden runtime
// ============================================================================

test('golden: kandidat di revisi baru melanjutkan cerita persis seperti save asli di revisi asal', async (t) => {
    const golden = await goldenSaves(t);
    const targetRoot = novelRoot(t, [{ name: RENAMED_CHAPTER, script: targetRevision(), meta: CHAPTER_META }]);
    const target = targetContext(targetRoot, RENAMED_CHAPTER);

    const plan = planSaveRestore(golden.answered, target);
    assert.equal(plan.status, 'siap', JSON.stringify(plan.issues));
    assert.equal(plan.ready, true);
    assert.equal(plan.basis, 'identitas');
    assert.equal(plan.storyEquivalence, 'tidak-diklaim');
    assert.deepEqual(plan.relocation.chapter, { from: CHAPTER, to: RENAMED_CHAPTER });
    // Prasyarat angka. Oracle sebenarnya jejak runtime di bawah.
    assert.equal(plan.candidate.index, 12);
    assert.deepEqual(plan.candidate.state.callStack, [6, 19]);
    assert.equal(plan.candidate.state.pendingJump, 'rumah-baru');

    // Kontrol: save asli di revisi asal.
    const control = runtimeSession(golden.root);
    control.restore(golden.answered);
    const controlTrail = runSteps(control, CONTINUATION);

    // Kandidat: hasil pemetaan di revisi tujuan, lewat reader save produk.
    const mapped = runtimeSession(targetRoot);
    mapped.restore(plan.candidate);
    const mappedTrail = runSteps(mapped, CONTINUATION);

    assert.deepEqual(mappedTrail, controlTrail,
        'Langkah yang sama harus menghasilkan entri, titik kembali, undian, dan variabel yang sama.');

    // Jejak kontrol sendiri dibaca sekali supaya jelas apa yang dibandingkan.
    // Sejak D2 `ready` melanjutkan pilihan yang sudah dijawab ke tujuannya, jadi
    // langkah pertama sudah mendarat di label `rumah`, bukan di panel opsi.
    assert.deepEqual(controlTrail.map(s => s.shown.map(x => x.entryId)), [
        ['e_diRumah'], ['e_kembaliLuar'], ['e_sesudahLuar'], ['e_penutup'], ['e_tamat'], [], []
    ]);
    assert.equal(controlTrail.at(-1).ended, true);
    assert.deepEqual(controlTrail[0].returnsAfter, ['e_panggilLuar', 'e_panggilDalam']);
    assert.equal(controlTrail[0].pendingTarget, null, 'Tujuan tertunda dikomit sekali, lalu dihapus.');
    assert.equal(controlTrail[0].variables.skor, 1, 'setVariable opsi tidak dijalankan ulang saat pulih.');
    assert.ok(controlTrail.at(-1).rng.langkah > controlTrail[0].rng.langkah,
        'Undian sesudah titik simpan memang terjadi, jadi RNG ikut menjadi pembanding.');
    assert.equal(controlTrail.some(s => s.shown.some(x => x.type === 'choice')), false,
        'Pilihan yang sudah dijawab tidak ditawarkan ulang.');
});

test('kontrol negatif: indeks lama tanpa pemetaan mendarat di sentinel dan jejaknya berbeda', async (t) => {
    const golden = await goldenSaves(t);
    const targetRoot = novelRoot(t, [{ name: RENAMED_CHAPTER, script: targetRevision(), meta: CHAPTER_META }]);

    const control = runtimeSession(golden.root);
    control.restore(golden.answered);
    const controlTrail = runSteps(control, CONTINUATION);

    // Save yang cuma disesuaikan nama foldernya, persis yang dilakukan pemindahan
    // per indeks. Bloknya dibuang supaya reader tidak punya apa-apa selain indeks.
    const naive = JSON.parse(JSON.stringify(golden.answered));
    delete naive.identity;
    naive.chapter = RENAMED_CHAPTER;

    const wrong = runtimeSession(targetRoot);
    wrong.restore(naive);
    const wrongTrail = runSteps(wrong, CONTINUATION);

    assert.equal(wrongTrail[0].shown[0].entryId, SENTINEL_ID,
        'Indeks lama di revisi tujuan memang menunjuk entri lain.');
    assert.notDeepEqual(wrongTrail, controlTrail);

    const plan = planSaveRestore(golden.answered, targetContext(targetRoot, RENAMED_CHAPTER));
    const mapped = runtimeSession(targetRoot);
    mapped.restore(plan.candidate);
    const mappedTrail = runSteps(mapped, CONTINUATION);
    assert.equal(mappedTrail.some(s => s.shown.some(x => x.entryId === SENTINEL_ID)), false,
        'Kandidat hasil pemetaan tidak pernah lewat sentinel.');
});

test('pilihan yang belum dijawab tetap pilihan menggantung di revisi baru', async (t) => {
    const golden = await goldenSaves(t);
    const targetRoot = novelRoot(t, [{ name: CHAPTER, script: targetRevision(), meta: CHAPTER_META }]);
    const plan = planSaveRestore(golden.unanswered, targetContext(targetRoot, CHAPTER));

    assert.equal(plan.status, 'siap', JSON.stringify(plan.issues));
    assert.equal(plan.relocation, null);
    assert.equal(plan.candidate.index, 12);
    assert.equal(plan.candidate.state.pendingJump, undefined);

    const steps = ['ready', 'pilih:1', 'next', 'next', 'next'];
    const control = runtimeSession(golden.root);
    control.restore(golden.unanswered);
    const mapped = runtimeSession(targetRoot);
    mapped.restore(plan.candidate);
    assert.deepEqual(runSteps(mapped, steps), runSteps(control, steps));
});

// ============================================================================
// Posisi yang tidak terbukti
// ============================================================================

test('entri posisi, entri call, dan label tujuan yang dihapus menahan seluruh rencana', async (t) => {
    const golden = await goldenSaves(t);
    const cases = [
        { drop: 'e_pilih', code: 'JANGKAR_HILANG', role: 'current' },
        { drop: 'e_panggilDalam', code: 'JANGKAR_HILANG', role: 'return', depth: 1 },
        { drop: 'e_labelRumah', code: 'TUJUAN_TERTUNDA_HILANG', role: 'pending-jump' }
    ];
    for (const item of cases) {
        const script = targetRevision(s => s.filter(e => e.entryId !== item.drop));
        if (item.drop === 'e_labelRumah') {
            // Label lain dengan nama yang dulu dipakai save. Tidak boleh dipakai
            // sebagai pengganti hanya karena namanya sama.
            script.push(withId('rumahLain', { type: 'label', name: 'rumah' }));
        }
        const root = novelRoot(t, [{ name: CHAPTER, script, meta: CHAPTER_META }]);
        const plan = planSaveRestore(golden.answered, targetContext(root, CHAPTER));
        const label = item.drop;
        assert.equal(plan.status, 'ditolak', label);
        assert.equal(plan.ready, false, label);
        assert.equal(plan.candidate, null, 'Satu posisi hilang tidak boleh menghasilkan kandidat setengah: ' + label);
        const issue = plan.issues.find(i => i.code === item.code);
        assert.ok(issue, label + ': ' + JSON.stringify(codes(plan.issues)));
        assert.equal(issue.role, item.role);
        if (item.depth !== undefined) assert.equal(issue.depth, item.depth);
    }
});

test('entri call yang berganti jenis menahan rencana di lokasi titik kembalinya', async (t) => {
    const golden = await goldenSaves(t);
    const script = targetRevision(s => s.map(e => (e.entryId === 'e_panggilLuar'
        ? Object.assign({}, e, { type: 'jump' }) : e)));
    const root = novelRoot(t, [{ name: CHAPTER, script, meta: CHAPTER_META }]);
    const plan = planSaveRestore(golden.answered, targetContext(root, CHAPTER));
    const issue = plan.issues.find(i => i.code === 'JANGKAR_BERGANTI_JENIS');
    assert.equal(plan.status, 'ditolak');
    assert.ok(issue);
    assert.equal(issue.role, 'return');
    assert.equal(issue.depth, 0);
});

test('perubahan choice: belum dijawab perlu konfirmasi, sudah dijawab ditolak, ubah teks saja lolos', async (t) => {
    const golden = await goldenSaves(t);
    const changed = targetRevision(s => s.map((e) => {
        if (e.entryId !== 'e_pilih') return e;
        const copy = JSON.parse(JSON.stringify(e));
        copy.choices[1].condition = { var: 'skor', op: '>=', value: 5 };
        return copy;
    }));
    const root = novelRoot(t, [{ name: CHAPTER, script: changed, meta: CHAPTER_META }]);
    const target = targetContext(root, CHAPTER);

    const pending = planSaveRestore(golden.unanswered, target);
    assert.equal(pending.status, 'perlu-konfirmasi');
    assert.equal(pending.ready, false, 'Kandidat ada, tetapi bukan izin dipakai tanpa konfirmasi.');
    assert.ok(pending.candidate);
    assert.deepEqual(pending.confirmations.map(c => c.code), ['PILIHAN_BERUBAH']);

    const answered = planSaveRestore(golden.answered, target);
    assert.equal(answered.status, 'ditolak');
    assert.ok(codes(answered.issues).includes('PILIHAN_TERJAWAB_BERUBAH'));

    // Kontrol: revisi golden mengubah teks opsi dan ejaan tujuannya saja.
    const textOnlyRoot = novelRoot(t, [{ name: CHAPTER, script: targetRevision(), meta: CHAPTER_META }]);
    const textOnly = planSaveRestore(golden.answered, targetContext(textOnlyRoot, CHAPTER));
    assert.equal(textOnly.status, 'siap');
    assert.ok(codes(textOnly.issues).includes('JANGKAR_TEKS_BERUBAH'));
});

test('pendingJump kosong dari runtime terpetakan sebagai kelanjutan linear sesudah pilihan', async (t) => {
    const script = [
        withId('pembuka', { type: 'dialogue', speaker: 'N', text: 'Pembuka.' }),
        withId('pilihLinear', { type: 'choice', autoDialogue: true, text: 'Lanjut?',
            choices: [{ text: 'Lanjut', jump: '', setVariable: { name: 'x', op: '=', value: 1 } }] }),
        withId('sesudahPilih', { type: 'dialogue', speaker: 'N', text: 'Sesudah pilihan.' }),
        withId('akhir', { type: 'dialogue', speaker: 'N', text: 'Akhir.' })
    ];
    const root = novelRoot(t, [{ name: CHAPTER, script, meta: CHAPTER_META }]);
    const session = runtimeSession(root);
    session.start(CHAPTER);
    runSteps(session, ['ready', 'next', 'pilih:0']);
    assert.equal(session.core.getState().currentVNState.pendingJump, '', 'Prasyarat: keluaran runtime.');
    const save = await session.save(1);
    const capture = captureSaveIdentity(save, { script: session.core.getState().currentVNScript,
        projectMeta: NOVEL_META, chapterMeta: CHAPTER_META });
    assert.equal(capture.status, 'lengkap');
    assert.deepEqual(capture.record.anchors.pendingJump, { kind: 'linear' });
    save.identity = capture.record;

    const revised = [withId('baru', { type: 'dialogue', speaker: 'N', text: 'Baru di depan.' })].concat(script);
    const targetRoot = novelRoot(t, [{ name: CHAPTER, script: revised, meta: CHAPTER_META }]);
    const plan = planSaveRestore(save, targetContext(targetRoot, CHAPTER));
    assert.equal(plan.status, 'siap', JSON.stringify(plan.issues));
    assert.equal(plan.candidate.index, 2);
    assert.equal(plan.candidate.state.pendingJump, '');

    const steps = ['ready', 'next', 'next'];
    const control = runtimeSession(root);
    control.restore(save);
    const mapped = runtimeSession(targetRoot);
    mapped.restore(plan.candidate);
    assert.deepEqual(runSteps(mapped, steps), runSteps(control, steps));
});

test('perintah khusus di pendingJump terbukti hanya di revisi yang sama', async (t) => {
    const script = [
        withId('labelBlok', { type: 'label', name: 'Blok' }),
        withId('pilihKeluar', { type: 'choice', autoDialogue: true, text: 'Keluar?',
            choices: [{ text: 'Ya', jump: '##EXIT_LABEL##' }] }),
        withId('diBlok', { type: 'dialogue', speaker: 'N', text: 'Masih di blok.' }),
        withId('labelLain', { type: 'label', name: 'Lain' }),
        withId('diLuar', { type: 'dialogue', speaker: 'N', text: 'Di luar blok.' })
    ];
    const root = novelRoot(t, [{ name: CHAPTER, script, meta: CHAPTER_META }]);
    const session = runtimeSession(root);
    session.start(CHAPTER);
    runSteps(session, ['ready', 'pilih:0']);
    const save = await session.save(1);
    const capture = captureSaveIdentity(save, { script: session.core.getState().currentVNScript,
        projectMeta: NOVEL_META, chapterMeta: CHAPTER_META });
    assert.equal(capture.status, 'sebagian');
    assert.equal(capture.record.anchors.pendingJump.kind, 'unresolved');
    save.identity = capture.record;

    const same = planSaveRestore(save, targetContext(root, CHAPTER));
    assert.equal(same.status, 'siap');
    assert.equal(same.basis, 'revisi-sama');

    const revisedRoot = novelRoot(t, [{ name: CHAPTER,
        script: script.concat([withId('tambahan', { type: 'dialogue', speaker: 'N', text: 'Tambahan.' })]),
        meta: CHAPTER_META }]);
    const revised = planSaveRestore(save, targetContext(revisedRoot, CHAPTER));
    assert.equal(revised.status, 'ditolak');
    const issue = revised.issues.find(i => i.code === 'JANGKAR_TIDAK_TERBUKTI');
    assert.equal(issue.role, 'pending-jump');
    assert.equal(issue.target, '##EXIT_LABEL##');
});

test('akhir chapter dibawa hanya bila revisi baru masih berakhir di entri yang sama', async (t) => {
    const script = [
        withId('satu', { type: 'dialogue', speaker: 'N', text: 'Satu.' }),
        withId('dua', { type: 'dialogue', speaker: 'N', text: 'Dua.' })
    ];
    const root = novelRoot(t, [{ name: CHAPTER, script, meta: CHAPTER_META }]);
    const session = runtimeSession(root);
    session.start(CHAPTER);
    const trail = runSteps(session, ['ready', 'next', 'next']);
    assert.equal(trail.at(-1).ended, true, 'Prasyarat: runtime mencapai akhir chapter.');
    const save = await session.save(1);
    assert.equal(save.index, 2);
    save.identity = captureSaveIdentity(save, { script: session.core.getState().currentVNScript,
        projectMeta: NOVEL_META, chapterMeta: CHAPTER_META }).record;
    assert.deepEqual(save.identity.anchors.current, { kind: 'end-of-chapter', lastEntryId: 'e_dua' });

    const insertedRoot = novelRoot(t, [{ name: CHAPTER,
        script: [withId('nol', { type: 'dialogue', speaker: 'N', text: 'Nol.' })].concat(script), meta: CHAPTER_META }]);
    const inserted = planSaveRestore(save, targetContext(insertedRoot, CHAPTER));
    assert.equal(inserted.status, 'siap');
    assert.equal(inserted.candidate.index, 3);

    const appendedRoot = novelRoot(t, [{ name: CHAPTER,
        script: script.concat([withId('tiga', { type: 'dialogue', speaker: 'N', text: 'Tiga.' })]), meta: CHAPTER_META }]);
    const appended = planSaveRestore(save, targetContext(appendedRoot, CHAPTER));
    assert.equal(appended.status, 'ditolak');
    assert.ok(codes(appended.issues).includes('AKHIR_CHAPTER_TIDAK_TERBUKTI'));
});

test('autosave batas fase menyimpan entri berikutnya yang belum tampil, dan undiannya terjadi sesudah pulih', async (t) => {
    const script = [
        withId('faseAkhir', { type: 'phase', name: 'Akhir', isEnding: true }),
        withId('undiFase', { type: 'set_var', name: 'u', op: 'random', value: [1, 1000000] }),
        withId('sesudahFase', { type: 'dialogue', speaker: 'N', text: 'Sesudah fase.' }),
        withId('terakhir', { type: 'dialogue', speaker: 'N', text: 'Terakhir.' })
    ];
    const root = novelRoot(t, [{ name: CHAPTER, script, meta: CHAPTER_META }]);
    const session = runtimeSession(root);
    session.core.setAutoSaver(alasan => session.storage.save.autoSave(alasan));
    session.start(CHAPTER);
    runSteps(session, ['ready']);
    await new Promise(resolve => setImmediate(resolve));
    session.core.setAutoSaver(null);
    const save = session.storage.tulisan.find(s => s.savedBy === 'auto');
    assert.ok(save, 'Prasyarat: autosave produk di batas fase.');
    assert.equal(save.index, 1, 'Indeksnya entri sesudah phase, belum diproses dan belum tampil.');
    assert.equal(save.state.isInEndingPhase, true);
    save.identity = captureSaveIdentity(save, { script: session.core.getState().currentVNScript,
        projectMeta: NOVEL_META, chapterMeta: CHAPTER_META }).record;
    assert.equal(save.identity.anchors.current.entryId, 'e_undiFase');

    const revised = [script[0], withId('sisipFase', { type: 'dialogue', speaker: 'N', text: 'Sisipan sesudah fase.' })]
        .concat(script.slice(1));
    const revisedRoot = novelRoot(t, [{ name: CHAPTER, script: revised, meta: CHAPTER_META }]);
    const plan = planSaveRestore(save, targetContext(revisedRoot, CHAPTER));
    assert.equal(plan.status, 'siap');
    assert.equal(plan.candidate.index, 2);
    assert.ok(codes(plan.issues).includes('FASE_ENDING_DIPERTAHANKAN'));

    const steps = ['ready', 'next', 'next'];
    const control = runtimeSession(root);
    control.restore(save);
    const mapped = runtimeSession(revisedRoot);
    mapped.restore(plan.candidate);
    const controlTrail = runSteps(control, steps);
    assert.deepEqual(runSteps(mapped, steps), controlTrail);
    assert.ok(controlTrail[0].variables.u !== undefined, 'Undian entri jangkar memang dijalankan saat pulih.');
});

test('pilihan autoDialogue tanpa field jump: save produk membedakannya dari yang belum dijawab', async (t) => {
    // Gap D1 yang ditutup D2: handler dulu menyimpan `choice.jump` apa adanya, dan
    // undefined hilang di JSON. Sekarang jawaban tanpa `jump` disimpan sebagai ""
    // (kelanjutan linear eksplisit), jadi save di jeda ini terbaca sudah dijawab.
    const script = [
        withId('tanyaTanpaJump', { type: 'choice', autoDialogue: true, text: 'Siap?',
            choices: [{ text: 'Siap', setVariable: { name: 'siap', op: '+=', value: 1 } }] }),
        withId('lanjutTanpaJump', { type: 'dialogue', speaker: 'N', text: 'Lanjut.' })
    ];
    const root = novelRoot(t, [{ name: CHAPTER, script, meta: CHAPTER_META }]);
    const session = runtimeSession(root);
    session.start(CHAPTER);
    runSteps(session, ['ready', 'pilih:0']);
    assert.equal(session.core.getState().currentVNState.variables.siap, 1, 'Prasyarat: pilihan sudah dijawab.');
    const save = await session.save(1);
    assert.equal(save.state.pendingJump, '');
    const capture = captureSaveIdentity(save, { script: session.core.getState().currentVNScript,
        projectMeta: NOVEL_META, chapterMeta: CHAPTER_META });
    assert.deepEqual(capture.record.anchors.pendingJump, { kind: 'linear' });
    assert.equal(capture.record.binding.pendingJump, '');

    // Dimuat lagi: pilihan tidak ditawarkan ulang dan efeknya tidak berlipat.
    save.identity = capture.record;
    const resumed = runtimeSession(root);
    resumed.restore(save);
    const trail = runSteps(resumed, ['ready', 'next']);
    assert.deepEqual(trail[0].shown, [{ type: 'dialogue', entryId: 'e_lanjutTanpaJump' }]);
    assert.equal(trail[0].variables.siap, 1);
    assert.equal(trail[1].ended, true);
});

test('call bertarget dinamis: titik kembalinya berjangkar ke entri call, perubahan ekspresinya perlu konfirmasi', async (t) => {
    const script = [
        withId('setTujuan', { type: 'set_var', name: 'tujuan', op: '=', value: 'Sisi' }),
        withId('panggilDinamis', { type: 'call', targetVar: 'tujuan', target: 'Cadangan' }),
        withId('kembaliDinamis', { type: 'dialogue', speaker: 'N', text: 'Kembali.' }),
        withId('labelSisi', { type: 'label', name: 'Sisi' }),
        withId('diSisi', { type: 'dialogue', speaker: 'N', text: 'Di sisi.' }),
        withId('pulangSisi', { type: 'return' }),
        withId('labelCadangan', { type: 'label', name: 'Cadangan' }),
        withId('diCadangan', { type: 'dialogue', speaker: 'N', text: 'Di cadangan.' }),
        withId('pulangCadangan', { type: 'return' })
    ];
    const root = novelRoot(t, [{ name: CHAPTER, script, meta: CHAPTER_META }]);
    const session = runtimeSession(root);
    session.start(CHAPTER);
    runSteps(session, ['ready']);
    const save = await session.save(1);
    assert.deepEqual(save.state.callStack, [2], 'Prasyarat: call dinamis milik runtime.');
    save.identity = captureSaveIdentity(save, { script: session.core.getState().currentVNScript,
        projectMeta: NOVEL_META, chapterMeta: CHAPTER_META }).record;

    const moved = [withId('awalBaru', { type: 'dialogue', speaker: 'N', text: 'Awal baru.' })].concat(script);
    const movedRoot = novelRoot(t, [{ name: CHAPTER, script: moved, meta: CHAPTER_META }]);
    const plan = planSaveRestore(save, targetContext(movedRoot, CHAPTER));
    assert.equal(plan.status, 'siap');
    assert.deepEqual(plan.candidate.state.callStack, [3]);

    const steps = ['ready', 'next', 'next'];
    const control = runtimeSession(root);
    control.restore(save);
    const mapped = runtimeSession(movedRoot);
    mapped.restore(plan.candidate);
    assert.deepEqual(runSteps(mapped, steps), runSteps(control, steps));

    const rewired = moved.map(e => (e.entryId === 'e_panggilDinamis'
        ? Object.assign({}, e, { targetVar: 'tujuanLain' }) : e));
    const rewiredRoot = novelRoot(t, [{ name: CHAPTER, script: rewired, meta: CHAPTER_META }]);
    const confirm = planSaveRestore(save, targetContext(rewiredRoot, CHAPTER));
    assert.equal(confirm.status, 'perlu-konfirmasi');
    assert.deepEqual(confirm.confirmations.map(c => [c.code, c.depth]), [['PEMANGGIL_BERUBAH', 0]]);
});

// ============================================================================
// Identitas sumber dan tujuan
// ============================================================================

test('ID ganda di naskah tujuan ditolak, dan penangkapan di naskah ber-ID ganda gagal tanpa blok pengganti', async (t) => {
    const golden = await goldenSaves(t);
    const duplicated = targetRevision(s => s.map(e => (e.entryId === 'e_sisipan1'
        ? Object.assign({}, e, { entryId: 'e_masukDalam' }) : e)));
    const root = novelRoot(t, [{ name: CHAPTER, script: duplicated, meta: CHAPTER_META }]);
    const plan = planSaveRestore(golden.answered, targetContext(root, CHAPTER));
    assert.equal(plan.status, 'ditolak');
    assert.ok(codes(plan.issues).includes('NASKAH_TUJUAN_ID_TIDAK_SAH'));
    assert.ok(codes(plan.issues).includes('ENTRY_ID_BENTROK'));

    const capture = captureSaveIdentity(golden.answered, { script: duplicated,
        projectMeta: NOVEL_META, chapterMeta: CHAPTER_META });
    assert.equal(capture.status, 'gagal');
    assert.equal(capture.record, null);
    assert.ok(codes(capture.issues).includes('ENTRY_ID_BENTROK'));
});

// R1 review D1. `undefined` berarti berkasnya memang tidak ada; nilai lain,
// termasuk null, berasal dari berkas yang ada. Yang rusak tidak boleh berubah
// menjadi blok hanya-revisi, karena blok itu kelak dipakai sebagai bukti.
test('penangkapan: metadata atau identitas naskah yang rusak menggagalkan capture, legacy sah tetap tercatat', async (t) => {
    const golden = await goldenSaves(t);
    const capture = (context) => captureSaveIdentity(golden.answered,
        Object.assign({ script: golden.sourceScript }, context));

    const broken = [
        ['proyek null', { projectMeta: null, chapterMeta: CHAPTER_META }, 'META_BUKAN_OBJEK'],
        ['proyek array', { projectMeta: [], chapterMeta: CHAPTER_META }, 'META_BUKAN_OBJEK'],
        ['id proyek rusak', { projectMeta: { id: 'x' }, chapterMeta: CHAPTER_META }, 'PROYEK_ID_RUSAK'],
        ['chapter null', { projectMeta: NOVEL_META, chapterMeta: null }, 'CHAPTER_META_BUKAN_OBJEK'],
        ['chapter array', { projectMeta: NOVEL_META, chapterMeta: [] }, 'CHAPTER_META_BUKAN_OBJEK'],
        ['chapterId rusak', { projectMeta: NOVEL_META, chapterMeta: { chapterId: 'x' } }, 'CHAPTER_ID_RUSAK'],
        ['versi chapter tak sah', { projectMeta: NOVEL_META,
            chapterMeta: { identityFormatVersion: '2', chapterId: CHAPTER_ID } }, 'CHAPTER_META_VERSI_TIDAK_SAH'],
        ['entryId milik pihak lain', { projectMeta: NOVEL_META, chapterMeta: CHAPTER_META,
            script: golden.sourceScript.map((e, i) => (i === 1 ? Object.assign({}, e, { entryId: 7 }) : e)) },
        'ENTRY_ID_MILIK_LAIN']
    ];
    for (const [label, context, code] of broken) {
        const result = capture(context);
        assert.equal(result.status, 'gagal', label);
        assert.equal(result.record, null, 'Tidak ada blok pengganti: ' + label);
        assert.ok(codes(result.issues).includes(code), label + ': ' + JSON.stringify(codes(result.issues)));
        assert.ok(codes(result.issues).includes('IDENTITAS_INPUT_TIDAK_SAH'), label);
    }

    // Kontrol: berkas yang tidak ada, metadata legacy sah tanpa id, dan metadata
    // chapter versi lebih baru yang sah.
    const absent = capture({});
    assert.equal(absent.status, 'hanya-revisi');
    assert.equal(absent.record.projectId, null);
    assert.equal(absent.record.chapterId, null);

    const legacyMeta = capture({ projectMeta: { title: STORY }, chapterMeta: { identityFormatVersion: 1 } });
    assert.equal(legacyMeta.status, 'hanya-revisi', JSON.stringify(legacyMeta.issues));
    assert.equal(legacyMeta.record.anchors, null);

    const newer = capture({ projectMeta: NOVEL_META, chapterMeta: { identityFormatVersion: 2, chapterId: CHAPTER_ID } });
    assert.equal(newer.status, 'lengkap', JSON.stringify(newer.issues));
    assert.equal(newer.record.chapterId, CHAPTER_ID);
});

test('target: metadata null atau rusak menahan rencana, juga untuk blok hanya-revisi dengan naskah identik', async (t) => {
    const script = [
        { type: 'dialogue', speaker: 'N', text: 'Satu.' },
        { type: 'dialogue', speaker: 'N', text: 'Dua.' }
    ];
    const root = novelRoot(t, [{ name: CHAPTER, script }]);
    const session = runtimeSession(root);
    session.start(CHAPTER);
    runSteps(session, ['ready']);
    const save = await session.save(1);
    const capture = captureSaveIdentity(save, { script: session.core.getState().currentVNScript });
    assert.equal(capture.status, 'hanya-revisi');
    save.identity = capture.record;

    const base = { storyTitle: STORY, chapter: CHAPTER, script: runtimeScript(root, CHAPTER) };
    const broken = [
        ['CHAPTER_TUJUAN_RUSAK', { chapterMeta: null }],
        ['CHAPTER_TUJUAN_RUSAK', { chapterMeta: [] }],
        ['CHAPTER_TUJUAN_RUSAK', { chapterMeta: { chapterId: 'x' } }],
        ['PROYEK_TUJUAN_RUSAK', { projectMeta: null }],
        ['PROYEK_TUJUAN_RUSAK', { projectMeta: 'novel' }],
        ['PROYEK_TUJUAN_RUSAK', { projectMeta: { id: 'x' } }]
    ];
    for (const [code, override] of broken) {
        const plan = planSaveRestore(save, Object.assign({}, base, override));
        const label = code + ' ' + JSON.stringify(override);
        assert.equal(plan.ready, false, label);
        assert.equal(plan.status, 'ditolak', label);
        assert.equal(plan.candidate, null, label);
        assert.ok(codes(plan.issues).includes(code), label + ': ' + JSON.stringify(codes(plan.issues)));
    }

    // Kontrol: metadata yang tidak ada dan metadata legacy sah tanpa id.
    for (const override of [{}, { projectMeta: { title: STORY }, chapterMeta: { identityFormatVersion: 1 } }]) {
        const plan = planSaveRestore(save, Object.assign({}, base, override));
        assert.equal(plan.status, 'siap', JSON.stringify(override) + ': ' + JSON.stringify(plan.issues));
        assert.equal(plan.basis, 'revisi-sama');
    }

    // Blok beridentitas juga: novel-meta null di tujuan bukan "novel tanpa id".
    const golden = await goldenSaves(t);
    const nullProject = planSaveRestore(golden.answered, targetContext(golden.root, CHAPTER, { projectMeta: null }));
    assert.equal(nullProject.status, 'ditolak');
    assert.ok(codes(nullProject.issues).includes('PROYEK_TUJUAN_RUSAK'));
});

test('identitas proyek dan chapter: berbeda, ganda, tak terpastikan, atau tanpa daftar ditolak', async (t) => {
    const golden = await goldenSaves(t);
    const root = novelRoot(t, [{ name: CHAPTER, script: targetRevision(), meta: CHAPTER_META }]);
    const base = targetContext(root, CHAPTER);

    const cases = [
        // Chapter yang disalin ke novel lain membawa chapterId dan entryId yang
        // sama persis. Keunikan keduanya hanya berlaku di dalam proyeknya.
        ['PROYEK_BERBEDA', { projectMeta: { id: OTHER_PROJECT_ID } }],
        ['PROYEK_TUJUAN_TANPA_ID', { projectMeta: { title: STORY } }],
        ['CHAPTER_BERBEDA', { chapterMeta: { identityFormatVersion: 1, chapterId: NEIGHBOUR_CHAPTER_ID } }],
        ['CHAPTER_ID_TIDAK_UNIK', { chapters: base.chapters.concat([{ chapter: 'Salinan', meta: CHAPTER_META }]) }],
        ['CHAPTER_ID_TIDAK_TERPASTIKAN', { chapters: base.chapters.concat([{ chapter: 'Rusak', meta: null }]) }],
        ['KONTEKS_TIDAK_LENGKAP', { chapters: undefined }],
        ['CHAPTER_TUJUAN_BUKAN_PEMILIK', { chapters: [{ chapter: 'Lain', meta: CHAPTER_META }] }]
    ];
    for (const [code, override] of cases) {
        const plan = planSaveRestore(golden.answered, Object.assign({}, base, override));
        assert.equal(plan.status, 'ditolak', code);
        assert.equal(plan.candidate, null, code);
        assert.ok(codes(plan.issues).includes(code), code + ': ' + JSON.stringify(codes(plan.issues)));
    }

    // Kontrol: metadata chapter dari versi lebih baru tetap boleh dibaca id-nya.
    const newer = planSaveRestore(golden.answered, Object.assign({}, base, {
        chapterMeta: { identityFormatVersion: 2, chapterId: CHAPTER_ID },
        chapters: [{ chapter: CHAPTER, meta: { identityFormatVersion: 2, chapterId: CHAPTER_ID } }]
    }));
    assert.equal(newer.status, 'siap', JSON.stringify(newer.issues));
});

// ============================================================================
// Save lama dan blok yang rusak
// ============================================================================

test('save lama tanpa revisi tetap legacy walau indeksnya masih dalam rentang', async (t) => {
    const golden = await goldenSaves(t);
    const legacy = JSON.parse(JSON.stringify(golden.answered));
    delete legacy.identity;

    // Revisi asal sendiri: indeksnya bahkan menunjuk entri yang benar, tapi itu
    // tidak bisa dibuktikan dari isi save.
    const plan = planSaveRestore(legacy, targetContext(golden.root, CHAPTER));
    assert.equal(plan.status, 'legacy');
    assert.equal(plan.ready, false);
    assert.equal(plan.candidate, null);
    assert.equal(plan.legacy.confidence, 'unverified');
    assert.equal(plan.legacy.interpretation.confidence, 'unverified');
    assert.equal(plan.legacy.interpretation.current.index, 16);
    assert.ok(codes(plan.issues).includes('SAVE_LEGACY_TANPA_REVISI'));

    // Reader produk working tree ini tetap memuatnya per indeks seperti sebelumnya.
    const session = runtimeSession(golden.root);
    session.restore(legacy);
    assert.equal(session.core.getState().currentVNIndex, 16);
});

test('blok identitas yang ada tapi rusak, lebih baru, atau tidak sejalan tidak jatuh ke legacy', async (t) => {
    const golden = await goldenSaves(t);
    const target = targetContext(golden.root, CHAPTER);
    const variants = [
        ['IDENTITAS_SAVE_RUSAK', (s) => { s.identity = null; }],
        ['IDENTITAS_SAVE_RUSAK', (s) => { s.identity = 'rusak'; }],
        ['IDENTITAS_SAVE_RUSAK', (s) => { s.identity.anchors.current.entryId = 'x'; }],
        ['IDENTITAS_SAVE_RUSAK', (s) => { s.identity.binding.callStack = ['4', 11]; }],
        ['IDENTITAS_SAVE_RUSAK', (s) => { delete s.identity.anchors.pendingJump; }],
        ['IDENTITAS_SAVE_VERSI_BARU', (s) => { s.identity.version = 2; }],
        // Posisi di envelope bergerak tanpa bloknya ikut diperbarui.
        ['IDENTITAS_SAVE_TIDAK_SEJALAN', (s) => { s.index = 15; }],
        ['IDENTITAS_SAVE_TIDAK_SEJALAN', (s) => { s.state.callStack = [4]; }],
        ['IDENTITAS_SAVE_TIDAK_SEJALAN', (s) => { delete s.state.pendingJump; }]
    ];
    for (const [code, mutate] of variants) {
        const save = JSON.parse(JSON.stringify(golden.answered));
        mutate(save);
        const plan = planSaveRestore(save, target);
        const label = code + ' ' + mutate.toString();
        assert.equal(plan.status, 'ditolak', label);
        assert.equal(plan.legacy, null, 'Tidak boleh turun pangkat menjadi legacy: ' + label);
        assert.equal(plan.candidate, null, label);
        assert.ok(codes(plan.issues).includes(code), label + ': ' + JSON.stringify(codes(plan.issues)));
    }

    // Blok yang berbohong tentang entri, padahal revisinya cocok.
    const lying = JSON.parse(JSON.stringify(golden.answered));
    lying.identity.anchors.current.entryId = 'e_tidakDipilih';
    const plan = planSaveRestore(lying, target);
    assert.equal(plan.status, 'ditolak');
    assert.ok(codes(plan.issues).includes('PEMETAAN_TIDAK_KONSISTEN'));
});

test('save beridentitas revisi saja dimigrasikan hanya dengan sumber lama yang terbukti', async (t) => {
    // Novel yang belum ber-ID saat save dibuat: chapter tanpa chapter-meta.json
    // dan naskah tanpa entryId. Save tetap mencatat revisi naskahnya.
    const bare = SOURCE.map(({ entryId, ...rest }) => rest);
    const oldRoot = novelRoot(t, [{ name: CHAPTER, script: bare }]);
    const session = runtimeSession(oldRoot);
    session.start(CHAPTER);
    runSteps(session, ['ready', 'next', 'next', 'next', 'pilih:0']);
    const save = await session.save(1);
    const capture = captureSaveIdentity(save, { script: session.core.getState().currentVNScript,
        projectMeta: NOVEL_META });
    assert.equal(capture.status, 'hanya-revisi');
    assert.equal(capture.record.chapterId, null);
    save.identity = capture.record;

    // Sesudah penerapan ID (C7/C8): isi dan urutan sama, cuma ID yang bertambah.
    const appliedRoot = novelRoot(t, [{ name: CHAPTER, script: SOURCE, meta: CHAPTER_META }]);
    const applied = planSaveRestore(save, targetContext(appliedRoot, CHAPTER));
    assert.equal(applied.status, 'siap', JSON.stringify(applied.issues));
    assert.equal(applied.basis, 'sumber-lama-terbukti');
    assert.equal(applied.candidate.index, 16);
    assert.equal(applied.candidate.identity.anchors.current.entryId, 'e_pilih');

    // Sesudah naskahnya juga disunting, revisi saja tidak cukup.
    const editedRoot = novelRoot(t, [{ name: CHAPTER, script: targetRevision(), meta: CHAPTER_META }]);
    const edited = planSaveRestore(save, targetContext(editedRoot, CHAPTER));
    assert.equal(edited.status, 'ditolak');
    assert.ok(codes(edited.issues).includes('REVISI_BERUBAH_TANPA_JANGKAR'));

    // Dengan sumber lama terbukti (naskah sesudah penerapan ID, sebelum disunting).
    const proven = planSaveRestore(save, targetContext(editedRoot, CHAPTER,
        { provenSource: { script: runtimeScript(appliedRoot, CHAPTER) } }));
    assert.equal(proven.status, 'siap', JSON.stringify(proven.issues));
    assert.equal(proven.basis, 'sumber-lama-terbukti');
    assert.equal(proven.candidate.index, 12);

    // Nama folder berbeda tanpa identitas chapter yang tercatat tidak bisa dipercaya.
    const movedRoot = novelRoot(t, [{ name: RENAMED_CHAPTER, script: SOURCE, meta: CHAPTER_META }]);
    const moved = planSaveRestore(save, targetContext(movedRoot, RENAMED_CHAPTER));
    assert.equal(moved.status, 'ditolak');
    assert.ok(codes(moved.issues).includes('RELOKASI_TANPA_IDENTITAS'));
});

// ============================================================================
// Kompatibilitas reader/writer working tree ini
// ============================================================================

test('writer tidak membawa blok basi: save berikutnya menerangkan sesi yang sedang berjalan', async (t) => {
    const golden = await goldenSaves(t);
    const withMarker = JSON.parse(JSON.stringify(golden.answered));
    withMarker.state.extensionMarker = { tetap: true };

    const session = runtimeSession(golden.root);
    session.restore(withMarker);
    assert.equal(session.core.getState().currentVNIndex, 16, 'Revisi sama: indeks dibawa apa adanya.');

    runSteps(session, ['ready', 'next']);
    const resaved = await session.save(3);
    // Writer membangun envelope baru, dan bloknya ditangkap ulang dari sesi ini
    // (D2). Blok save yang dimuat tidak pernah disalin: posisinya sudah maju.
    assert.ok(resaved.identity, 'Sesi yang dimuat lewat reader produk membawa konteks identitasnya.');
    assert.notDeepEqual(resaved.identity.binding, golden.answered.identity.binding);
    assert.equal(resaved.identity.binding.index, resaved.index);
    assert.deepEqual(resaved.identity.binding.callStack, resaved.state.callStack);
    assert.equal(planSaveRestore(resaved, targetContext(golden.root, CHAPTER)).status, 'siap');
    // Isi `state` dibawa writer apa adanya. Itu sebabnya blok identity TIDAK boleh
    // tinggal di dalam state: posisinya akan maju, bloknya tidak.
    assert.deepEqual(resaved.state.extensionMarker, { tetap: true });
});

test('input tidak termutasi, dan kandidat yang disunting tidak mengubah sumber atau rencana berikutnya', async (t) => {
    const golden = await goldenSaves(t);
    const targetRoot = novelRoot(t, [{ name: RENAMED_CHAPTER, script: targetRevision(), meta: CHAPTER_META }]);
    const target = targetContext(targetRoot, RENAMED_CHAPTER);
    const saveBefore = JSON.stringify(golden.answered);
    const targetBefore = JSON.stringify(target);

    const first = planSaveRestore(golden.answered, target);
    assert.equal(JSON.stringify(golden.answered), saveBefore);
    assert.equal(JSON.stringify(target), targetBefore);

    first.candidate.state.variables.skor = 999;
    first.candidate.state.callStack.push(1);
    first.candidate.identity.anchors.current.entryId = 'e_awal';
    first.positions.find(p => p.role === 'current').from.entryId = 'e_awal';
    assert.equal(JSON.stringify(golden.answered), saveBefore, 'Jangkar di hasil rencana bukan milik save sumber.');
    first.positions.length = 0;

    const second = planSaveRestore(golden.answered, target);
    assert.equal(JSON.stringify(golden.answered), saveBefore);
    assert.equal(second.candidate.state.variables.skor, 1);
    assert.deepEqual(second.candidate.state.callStack, [6, 19]);
    assert.equal(second.candidate.identity.anchors.current.entryId, 'e_pilih');
    assert.ok(second.positions.length > 0);

    // State nonposisi dibawa apa adanya, termasuk posisi undian.
    assert.deepEqual(second.candidate.state.rng, golden.answered.state.rng);
    assert.deepEqual(second.candidate.history, golden.answered.history);
    assert.ok(second.preserved.state.includes('rng'));
    assert.ok(second.preserved.state.includes('variables'));
});

// ============================================================================
// Catatan sudah-dibaca
// ============================================================================

test('seen dari tracker produk berpindah ke identitas: reorder tetap, entri baru dan teks berubah belum dibaca', async (t) => {
    const golden = await goldenSaves(t);
    assert.ok(Array.isArray(golden.legacySeen.chapters[CHAPTER]), 'Prasyarat: seen.json ditulis tracker produk.');

    const migration = planSeenMigration(golden.legacySeen, {
        projectMeta: NOVEL_META,
        chapters: [{ chapter: CHAPTER, chapterMeta: CHAPTER_META, script: golden.sourceScript }]
    });
    assert.equal(migration.status, 'siap');
    assert.equal(migration.chapters[0].carried, 4);

    // Revisi tujuan di folder yang sudah di-rename: catatan lama per nama folder
    // tidak akan menemukannya, catatan identitas menemukannya.
    const targetRoot = novelRoot(t, [{ name: RENAMED_CHAPTER, script: targetRevision(), meta: CHAPTER_META }]);
    const script = runtimeScript(targetRoot, RENAMED_CHAPTER);
    const status = resolveSeenStatus(migration.record, { projectMeta: NOVEL_META, chapterMeta: CHAPTER_META, script });
    assert.equal(status.usable, true);
    const byEntry = Object.fromEntries(status.entries.filter(e => e.entryId).map(e => [e.entryId, e.reason]));

    assert.equal(byEntry.e_masukLuar, 'terbaca');
    assert.equal(byEntry.e_masukDalam, 'terbaca', 'Reorder tidak memindahkan status.');
    assert.equal(byEntry.e_pilih, 'terbaca', 'Teks opsi bukan bagian sidik baris, sama seperti tracker.');
    assert.equal(byEntry.e_awal, 'teks-berubah');
    assert.equal(byEntry.e_sisipan2, 'belum-pernah',
        'Entri baru belum dibaca meski teksnya sama persis dengan baris yang sudah.');
    assert.equal(byEntry.e_baruLuar, 'belum-pernah');
    assert.deepEqual(status.entries.filter(e => e.seen).map(e => e.entryId).sort(),
        ['e_masukDalam', 'e_masukLuar', 'e_pilih']);

    // Pembanding: aturan sidik teks lama memang menganggap sisipan2 sudah dibaca.
    const legacySet = new Set(golden.legacySeen.chapters[CHAPTER]);
    const sisipan2 = script.find(e => e.entryId === 'e_sisipan2');
    assert.equal(legacySet.has(sidikBaris(sisipan2.speaker, sisipan2.text)), true);
});

test('seen per bahasa mengikuti teks mentah naskah runtime, dan menandai mengembalikan catatan baru', () => {
    const source = [
        withId('halo', { type: 'dialogue', speaker: 'Rin', text: 'Halo.' }),
        withId('pilihBahasa', { type: 'choice', text: 'Ikut?', choices: [{ text: 'Ya' }] }),
        withId('setX', { type: 'set_var', name: 'x', op: '=', value: 1 })
    ];
    const english = source.map(e => Object.assign({}, e,
        e.type === 'dialogue' ? { text: 'Hello.' } : e.type === 'choice' ? { text: 'Join?' } : {}));
    const context = (script) => ({ projectMeta: NOVEL_META, chapterMeta: CHAPTER_META, script });

    let record;
    for (const index of [0, 1]) {
        const result = markEntrySeen(record, context(source), index);
        assert.equal(result.marked, true);
        assert.equal(result.alreadySeen, false);
        record = result.record;
    }
    const frozen = JSON.stringify(record);

    const inEnglish = resolveSeenStatus(record, context(english));
    assert.deepEqual(inEnglish.entries.map(e => e.reason), ['teks-berubah', 'teks-berubah', 'bukan-baris-teks']);

    const marked = markEntrySeen(record, context(english), 0);
    assert.equal(JSON.stringify(record), frozen, 'Catatan lama tidak disentuh.');
    assert.equal(marked.alreadySeen, false);
    const again = markEntrySeen(marked.record, context(english), 0);
    assert.equal(again.alreadySeen, true, 'Jawabannya "sudah dibaca sebelum ini", seperti tandaiBaris().');
    assert.equal(resolveSeenStatus(again.record, context(source)).entries[0].seen, true,
        'Bacaan bahasa lain tidak menghapus catatan bahasa asal.');
});

test('seen menolak catatan rusak, proyek lain, dan ID ganda tanpa memberi kredit', () => {
    const script = [
        withId('a1', { type: 'dialogue', speaker: 'N', text: 'Satu.' }),
        withId('a2', { type: 'dialogue', speaker: 'N', text: 'Dua.' })
    ];
    const context = { projectMeta: NOVEL_META, chapterMeta: CHAPTER_META, script };
    const record = markEntrySeen(undefined, context, 0).record;

    const broken = JSON.parse(JSON.stringify(record));
    broken.chapters[CHAPTER_ID].e_a1 = ['bukan-sidik'];
    const fromBroken = resolveSeenStatus(broken, context);
    assert.equal(fromBroken.usable, false);
    assert.ok(codes(fromBroken.issues).includes('SEEN_IDENTITAS_RUSAK'));
    assert.equal(fromBroken.entries.some(e => e.seen), false);

    const newer = resolveSeenStatus(Object.assign({}, record, { version: 2 }), context);
    assert.ok(codes(newer.issues).includes('SEEN_IDENTITAS_VERSI_BARU'));
    assert.equal(newer.entries.some(e => e.seen), false);

    const foreign = resolveSeenStatus(record, Object.assign({}, context, { projectMeta: { id: OTHER_PROJECT_ID } }));
    assert.ok(codes(foreign.issues).includes('SEEN_PROYEK_BERBEDA'));
    assert.equal(foreign.entries.some(e => e.seen), false);

    const duplicated = [script[0], Object.assign({}, script[1], { entryId: 'e_a1' })];
    const fromDuplicate = resolveSeenStatus(record, Object.assign({}, context, { script: duplicated }));
    assert.deepEqual(fromDuplicate.entries.map(e => e.reason), ['id-tidak-sah', 'id-tidak-sah']);
});

test('seen aman untuk entryId yang kebetulan bernama properti bawaan objek', () => {
    const script = [
        withId('_proto__', { type: 'dialogue', speaker: 'N', text: 'Satu.' }),
        { type: 'dialogue', entryId: '__proto__', speaker: 'N', text: 'Dua.' },
        { type: 'dialogue', entryId: 'constructor', speaker: 'N', text: 'Tiga.' }
    ];
    const context = { projectMeta: NOVEL_META, chapterMeta: CHAPTER_META, script };

    const initial = resolveSeenStatus({ version: 1, projectId: PROJECT_ID, chapters: {} }, context);
    assert.deepEqual(initial.entries.map(e => e.seen), [false, false, false],
        '"constructor" tidak boleh terbaca sebagai catatan yang ada.');

    const marked = markEntrySeen(undefined, context, 1);
    const roundTrip = JSON.parse(JSON.stringify(marked.record));
    assert.deepEqual(Object.keys(roundTrip.chapters[CHAPTER_ID]), ['__proto__'],
        'Kunci __proto__ tersimpan sebagai data, bukan prototype.');
    assert.deepEqual(resolveSeenStatus(roundTrip, context).entries.map(e => e.seen), [false, true, false]);
});

test('migrasi seen lama menolak versi asing, dan chapter ber-ID ganda tidak dipindahkan', () => {
    const script = [withId('b1', { type: 'dialogue', speaker: 'N', text: 'Satu.' })];
    const fp = sidikBaris('N', 'Satu.');

    const foreign = planSeenMigration({ version: 9, chapters: { [CHAPTER]: [fp] } },
        { projectMeta: NOVEL_META, chapters: [{ chapter: CHAPTER, chapterMeta: CHAPTER_META, script }] });
    assert.equal(foreign.status, 'ditolak');
    assert.equal(foreign.record, null);
    assert.ok(codes(foreign.issues).includes('SEEN_LEGACY_VERSI_TIDAK_DIKENAL'));

    const legacy = { version: 1, chapters: { [CHAPTER]: [fp], Kembar: [fp] } };
    const before = JSON.stringify(legacy);
    const twin = planSeenMigration(legacy, { projectMeta: NOVEL_META, chapters: [
        { chapter: CHAPTER, chapterMeta: CHAPTER_META, script },
        { chapter: 'Kembar', chapterMeta: CHAPTER_META, script }
    ] });
    assert.equal(JSON.stringify(legacy), before);
    assert.equal(twin.status, 'sebagian');
    assert.deepEqual(twin.chapters.map(c => c.status), ['ditolak', 'ditolak']);
    assert.deepEqual(twin.record.chapters, {});
});

// R2 review D1. Inventaris yang hilang atau tak terbaca bukan bukti novel tanpa
// chapter; hasilnya tidak boleh berupa migrasi siap yang kosong.
test('migrasi seen menolak inventaris chapter yang bukan daftar eksplisit', async (t) => {
    const golden = await goldenSaves(t);
    const legacy = golden.legacySeen;
    assert.ok(legacy.chapters[CHAPTER].length > 0, 'Prasyarat: seen.json produk memuat progres.');

    for (const chapters of [undefined, null, {}, 'Bab Satu', 1, { length: 1, 0: {} }]) {
        const result = planSeenMigration(legacy, { projectMeta: NOVEL_META, chapters });
        const label = JSON.stringify(chapters);
        assert.equal(result.status, 'ditolak', label);
        assert.equal(result.record, null, label);
        assert.ok(codes(result.issues).includes('INVENTARIS_CHAPTER_TIDAK_SAH'), label);
    }
    const noContext = planSeenMigration(legacy);
    assert.equal(noContext.status, 'ditolak');
    assert.equal(noContext.record, null);

    // Kontrol: daftar kosong eksplisit tetap sah, dan catatan yang tidak ikut
    // pindah disebut, bukan hilang tanpa suara.
    const empty = planSeenMigration(legacy, { projectMeta: NOVEL_META, chapters: [] });
    assert.equal(empty.status, 'siap');
    assert.deepEqual(empty.record.chapters, {});
    const orphan = empty.issues.find(i => i.code === 'SEEN_LEGACY_CHAPTER_TANPA_INVENTARIS');
    assert.equal(orphan.severity, 'warning');
    assert.equal(orphan.chapter, CHAPTER);

    // Kontrol: inventaris lengkap tetap memindahkan tanpa peringatan itu.
    const full = planSeenMigration(legacy, { projectMeta: NOVEL_META,
        chapters: [{ chapter: CHAPTER, chapterMeta: CHAPTER_META, script: golden.sourceScript }] });
    assert.equal(full.status, 'siap');
    assert.equal(codes(full.issues).includes('SEEN_LEGACY_CHAPTER_TANPA_INVENTARIS'), false);
});
