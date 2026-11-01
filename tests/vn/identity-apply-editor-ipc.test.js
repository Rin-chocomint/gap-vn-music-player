// VN-05 C8: pintu editor penerapan identitas chapter (rename-editor-ipc.js) di atas
// layanan C7 dan disk produk milik test.
//
// Yang dibuktikan lewat handler produk, bukan pemanggilan layanan langsung: konteks
// pemilik diterbitkan main dari lifecycle dokumen editor, payload renderer cuma
// dicocokkan; pemanggil asing, subframe, konteks yang dilepas, dibuka ulang, atau
// gugur karena navigasi/destroy, previewId C6, dan persetujuan yang tidak menyebut
// rencananya tidak pernah menulis. Penerapan yang sah cuma menulis target yang ditinjau, ID bertahan saat
// disimpan lagi, simpan basi ditolak, dan overlay sesudahnya bisa diekspor/diimpor.
// Panggilan ganda tidak membuat transaksi kedua; ditolak, no-op, dipulihkan, dan
// perlu-recovery dijawab berbeda; recovery memakai pintu lama walau pratinjau,
// review, dan overlay ditahan transaksi tertunda.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { buatWorkspaceNovel } = require('./helpers/novel-crud-sandbox');
const { fsYangGagal } = require('./helpers/rename-fixture');
const { scriptedDialog, translateMaterial } = require('./helpers/translation-exchange-fixture');
const { engineDir } = require('./helpers/paths');
const renameEditorIpc = require(path.join(engineDir, 'rename-editor-ipc.js'));
const renamePreview = require(path.join(engineDir, 'rename-preview.js'));

const NOVEL = 'Novel Pintu Identitas';
const CHAPTER = 'Bab 1';
const NEIGHBOUR = 'Bab 2';
const PROJECT_ID = 'aa217256-8da4-4da7-a6fd-34b525ff1653';
const KEPT_ID = 'e_lama01';
const NEIGHBOUR_ID = 'c_tetangga1';

function legacySource() {
    return [
        { type: 'phase', name: 'Pembuka' },
        { type: 'dialogue', speaker: 'Rin', text: 'Halo dunia.' },
        { type: 'dialogue', speaker: 'Rin', text: 'Apa kabar?', entryId: KEPT_ID },
        { type: 'choice', text: 'Ke mana?', choices: [
            { text: 'Kiri', jump: 'kiri' },
            { text: 'Kanan', jump: 'kanan' }
        ] },
        { type: 'label', name: 'kiri' },
        { type: 'label', name: 'kanan' }
    ];
}

function translated(source, tag) {
    return source.map((entry) => {
        const copy = JSON.parse(JSON.stringify(entry));
        if (typeof copy.text === 'string') copy.text = '[' + tag + '] ' + copy.text;
        return copy;
    });
}

function sha(bytes) {
    return crypto.createHash('sha256').update(bytes).digest('hex');
}

// Berkas DAN folder, supaya folder kosong yang lahir diam-diam juga terlihat.
function treeInventory(root) {
    const out = {};
    const walk = (dir) => {
        for (const name of fs.readdirSync(dir)) {
            const full = path.join(dir, name);
            const key = path.relative(root, full).split(path.sep).join('/');
            if (fs.lstatSync(full).isDirectory()) { out[key + '/'] = 'folder'; walk(full); }
            else out[key] = sha(fs.readFileSync(full));
        }
    };
    walk(root);
    return out;
}

function treeChanges(before, after) {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    return [...keys].filter(key => before[key] !== after[key]).sort();
}

function codes(result) {
    return ((result && result.issues) || []).map(item => item.code);
}

function chapterFile(file, chapter) {
    return NOVEL + '/' + (chapter || CHAPTER) + '/' + file;
}

function setup(t, options) {
    const opts = options || {};
    const ws = buatWorkspaceNovel(opts.workspace);
    t.after(() => ws.bersihkan());
    const write = (relative, content) => {
        const target = path.join(ws.akar, relative);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, typeof content === 'string' ? content : JSON.stringify(content, null, 2), 'utf8');
    };
    const read = relative => fs.readFileSync(path.join(ws.akar, relative));
    const exists = relative => fs.existsSync(path.join(ws.akar, relative));
    const artifacts = () => (fs.existsSync(ws.akarArtefak) ? fs.readdirSync(ws.akarArtefak).sort() : []);
    const call = (channel, payload, event) => ws.handlers[channel](event || ws.eventEditor, payload);
    return { ws, write, read, exists, artifacts, call };
}

function seedNovel(ctx, projectMeta) {
    const source = legacySource();
    ctx.write(NOVEL + '/novel-meta.json', projectMeta || { title: NOVEL, id: PROJECT_ID });
    ctx.ws.siapkanChapter(NOVEL, CHAPTER, source);
    ctx.ws.siapkanTerjemahan(NOVEL, CHAPTER, 'en', translated(source, 'EN'));
    ctx.ws.siapkanChapter(NOVEL, NEIGHBOUR, legacySource());
    ctx.write(chapterFile('chapter-meta.json', NEIGHBOUR), { identityFormatVersion: 1, chapterId: NEIGHBOUR_ID });
    ctx.write(NOVEL + '/saves/save_slot_1.json', { versi: 1, chapter: CHAPTER, index: 3 });
    ctx.write(NOVEL + '/saves/seen.json', { [CHAPTER]: ['Rin|Halo dunia.'] });
    return source;
}

async function bind(ctx, chapter) {
    const bound = await ctx.call('rename:bind-editor-document', { storyTitle: NOVEL, chapterName: chapter || CHAPTER });
    assert.equal(bound.success, true, JSON.stringify(bound));
    return bound.document;
}

async function beginReview(ctx, chapter) {
    return ctx.call('identity-setup:begin-review', { storyTitle: NOVEL, chapterName: chapter || CHAPTER });
}

function approvalFor(opened, overrides) {
    return Object.assign({
        handle: opened.review.handle,
        planFingerprint: opened.review.planFingerprint,
        generation: opened.document.generation,
        approval: { direction: 'identity', planFingerprint: opened.review.planFingerprint }
    }, overrides);
}

// ============================================================================
// 1. Jalur sah
// ============================================================================

test('review lalu persetujuan lewat pintu editor cuma menulis target yang ditinjau; ID bertahan saat disimpan lagi dan overlay bisa dipakai', async (t) => {
    const exchange = scriptedDialog();
    const ctx = setup(t, { workspace: { dialog: exchange.dialog } });
    const source = seedNovel(ctx);
    const before = treeInventory(ctx.ws.akar);
    const staleScript = await ctx.ws.baca(NOVEL, CHAPTER);
    const staleTranslation = await ctx.ws.bacaTerjemahan(NOVEL, CHAPTER, 'en');
    const document = await bind(ctx);

    const opened = await beginReview(ctx);
    assert.equal(opened.success, true, JSON.stringify(opened));
    assert.deepEqual(opened.document, { storyTitle: NOVEL, chapterName: CHAPTER, generation: document.generation });
    assert.equal(opened.review.storyTitle, NOVEL);
    assert.equal(opened.review.projectId, PROJECT_ID);
    assert.deepEqual(opened.review.documents.map(doc => [doc.file, doc.action]), [
        ['script.json', 'diubah'], ['script.en.json', 'diubah'], ['chapter-meta.json', 'dibuat']
    ]);
    assert.equal(JSON.stringify(opened).includes(JSON.stringify(ctx.ws.akar).slice(1, -1)), false,
        'Path fisik tidak keluar dari main.');
    assert.deepEqual(treeChanges(before, treeInventory(ctx.ws.akar)), [], 'Peninjauan tidak menulis apa pun.');

    const applied = await ctx.call('identity-setup:apply-reviewed', approvalFor(opened));
    assert.equal(applied.success, true, JSON.stringify(applied));
    assert.equal(applied.outcome, 'berhasil');
    assert.equal(applied.repeated, false);
    assert.equal(applied.result.committed, true);
    assert.deepEqual(applied.result.receipt.documents.map(doc => [doc.role, doc.lang]),
        [['source', null], ['translation', 'en'], ['chapter-meta', null]]);
    assert.equal(JSON.stringify(applied).includes(JSON.stringify(ctx.ws.akar).slice(1, -1)), false,
        'Receipt yang dikirim ke renderer tidak membawa path target.');

    assert.deepEqual(treeChanges(before, treeInventory(ctx.ws.akar)),
        [chapterFile('chapter-meta.json'), chapterFile('script.en.json'), chapterFile('script.json')],
        'Cuma target yang ditinjau yang berubah; tetangga, novel-meta, dan progres utuh.');
    opened.review.documents.forEach((doc) => {
        assert.equal(sha(ctx.read(chapterFile(doc.file))), doc.candidateByteRevision, doc.file);
    });
    const written = JSON.parse(ctx.read(chapterFile('script.json')).toString('utf8'));
    assert.deepEqual(written.map(entry => entry.entryId), opened.review.entries.rows.map(row => row.entryId));
    assert.equal(written[2].entryId, KEPT_ID, 'ID lama dipertahankan.');
    assert.equal(JSON.parse(ctx.read(chapterFile('chapter-meta.json')).toString('utf8')).chapterId,
        opened.review.chapterId);

    // Editor yang dimuat ulang menyimpan lagi: ID ikut, bukan hilang.
    const reloaded = await ctx.ws.baca(NOVEL, CHAPTER);
    const edited = reloaded.data.map(entry => Object.assign({}, entry));
    edited[1].text = 'Halo dunia, versi kedua.';
    const saved = await ctx.ws.simpan(NOVEL, CHAPTER, edited, { baseRevision: reloaded.revision });
    assert.equal(saved.success, true, JSON.stringify(saved));
    const afterSave = JSON.parse(ctx.read(chapterFile('script.json')).toString('utf8'));
    assert.deepEqual(afterSave.map(entry => entry.entryId), opened.review.entries.rows.map(row => row.entryId));

    // Dokumen basi pra-ID (riwayat Undo lama, tab yang tidak dimuat ulang) ditolak gerbang revisi.
    const staleSave = await ctx.ws.simpan(NOVEL, CHAPTER, source, { baseRevision: staleScript.revision });
    assert.equal(staleSave.success, false, 'Naskah tanpa ID dari versi lama tidak boleh menimpa.');
    const staleLegacy = await ctx.ws.simpanTerjemahan(NOVEL, CHAPTER, 'en', translated(source, 'EN2'), {
        baseRevision: staleTranslation.revision, sourceRevision: staleTranslation.sourceRevision
    });
    assert.equal(staleLegacy.success, false, 'Tabel legacy basi tidak boleh menimpa.');
    assert.deepEqual(JSON.parse(ctx.read(chapterFile('script.json')).toString('utf8')).map(entry => entry.entryId),
        opened.review.entries.rows.map(row => row.entryId));

    // Transaksi committed tidak muncul sebagai tertunda dan tidak bisa "dipulihkan".
    const inspection = await ctx.call('rename:inspect-editor-document');
    assert.equal(inspection.success, true, JSON.stringify(inspection));
    assert.deepEqual(inspection.pending, []);
    const scriptBytes = ctx.read(chapterFile('script.json'));
    const terminal = await ctx.call('rename:recover-pending', { transactionId: applied.result.transactionId });
    assert.equal(terminal.success, false);
    assert.ok(codes(terminal).includes('TRANSAKSI_BUKAN_TERTUNDA'), JSON.stringify(terminal.issues));
    assert.deepEqual(ctx.read(chapterFile('script.json')), scriptBytes, 'Recovery tidak membatalkan commit.');

    // Ekspor dan impor overlay sesudahnya.
    const overlay = await ctx.call('translation-overlay:open', { storyTitle: NOVEL, chapterName: CHAPTER, lang: 'en' });
    assert.equal(overlay.success, true, JSON.stringify(overlay));
    assert.equal(overlay.material.exchange.ready, true);
    assert.equal(overlay.material.exchange.identityRequired, false);
    const exportPath = path.join(ctx.ws.workDir, 'bahan-en.json');
    exchange.saveTo(exportPath);
    const exported = await ctx.call('translation-overlay:export', { generation: overlay.document.generation });
    assert.equal(exported.success, true, JSON.stringify(exported));
    const material = JSON.parse(fs.readFileSync(exportPath, 'utf8'));
    const dialogueId = opened.review.entries.rows[1].entryId;
    assert.ok(material.records.some(record => record.entryId === dialogueId));
    const resultPath = path.join(ctx.ws.workDir, 'hasil-en.json');
    fs.writeFileSync(resultPath, JSON.stringify(translateMaterial(material, {
        [dialogueId]: { text: 'Hello world, second take.' }
    }), null, 2), 'utf8');
    exchange.openFrom(resultPath);
    const imported = await ctx.call('translation-overlay:import', { generation: overlay.document.generation });
    assert.equal(imported.success, true, JSON.stringify(imported));
    assert.ok(imported.candidate, JSON.stringify(imported.diagnosis && imported.diagnosis.errors));
    const overlaySaved = await ctx.call('translation-overlay:save', {
        generation: overlay.document.generation, candidateId: imported.candidate.id
    });
    assert.equal(overlaySaved.success, true, JSON.stringify(overlaySaved));
    assert.equal(ctx.exists(chapterFile('locales/en.overlay.json')), true);
    assert.equal(ctx.exists(chapterFile('chapter-meta.json', NEIGHBOUR)), true);
    assert.deepEqual(ctx.read(chapterFile('chapter-meta.json', NEIGHBOUR)),
        Buffer.from(JSON.stringify({ identityFormatVersion: 1, chapterId: NEIGHBOUR_ID }, null, 2)));
});

// ============================================================================
// 2. Pemanggil dan konteks
// ============================================================================

test('pemanggil asing, subframe, konteks belum terikat, dan payload chapter lain ditolak tanpa membuka sesi', async (t) => {
    const ctx = setup(t);
    seedNovel(ctx);
    const before = treeInventory(ctx.ws.akar);

    const unbound = await beginReview(ctx);
    assert.equal(unbound.success, false);
    assert.ok(codes(unbound).includes('KONTEKS_EDITOR_BELUM_TERIKAT'), JSON.stringify(unbound.issues));

    await bind(ctx);
    const foreign = {
        sender: { id: 77, isDestroyed: () => false, getURL: () => pathToFileURL(path.join(ctx.ws.workDir, 'lain.html')).href },
        senderFrame: { parent: null, routingId: 1 }
    };
    const subframe = Object.assign({}, ctx.ws.eventEditor, { senderFrame: { parent: {}, routingId: 9 } });
    for (const event of [foreign, subframe]) {
        const rejected = await ctx.call('identity-setup:begin-review', { storyTitle: NOVEL, chapterName: CHAPTER }, event);
        assert.equal(rejected.success, false);
        assert.ok(codes(rejected).includes('PEMANGGIL_BUKAN_EDITOR'), JSON.stringify(rejected.issues));
        const applyRejected = await ctx.call('identity-setup:apply-reviewed', { handle: 'rev_x' }, event);
        assert.ok(codes(applyRejected).includes('PEMANGGIL_BUKAN_EDITOR'), JSON.stringify(applyRejected.issues));
    }

    // Nama di payload cuma dicocokkan; ia tidak pernah memilih chapter.
    const other = await beginReview(ctx, NEIGHBOUR);
    assert.equal(other.success, false);
    assert.ok(codes(other).includes('KONTEKS_EDITOR_BERGANTI'), JSON.stringify(other.issues));
    const missing = await ctx.call('identity-setup:begin-review', {});
    assert.ok(codes(missing).includes('KONTEKS_EDITOR_BERGANTI'), JSON.stringify(missing.issues));

    assert.equal(ctx.ws.renameOperations.activeReviewCount(), 0, 'Tidak ada sesi yang lahir dari penolakan.');
    assert.deepEqual(treeChanges(before, treeInventory(ctx.ws.akar)), []);
    assert.deepEqual(ctx.artifacts(), []);
});

test('handle basi: dokumen dibuka ulang, konteks dilepas, previewId C6, dan persetujuan yang salah tidak pernah menulis', async (t) => {
    const ctx = setup(t);
    seedNovel(ctx);
    const before = treeInventory(ctx.ws.akar);
    await bind(ctx);

    // Pratinjau C6 bukan izin tulis, walau dikirim lewat pintu penerapan.
    const preview = await ctx.call('identity-setup:preview', { storyTitle: NOVEL, chapterName: CHAPTER });
    assert.equal(preview.success, true, JSON.stringify(preview));
    const first = await beginReview(ctx);
    assert.equal(first.success, true, JSON.stringify(first));
    const viaPreview = await ctx.call('identity-setup:apply-reviewed', approvalFor(first, {
        handle: preview.preview.previewId
    }));
    assert.equal(viaPreview.success, false);
    assert.ok(codes(viaPreview).includes('SESI_TIDAK_DIKENAL'), JSON.stringify(viaPreview.issues));

    // Persetujuan wajib menyebut arah identitas DAN sidik jari rencana yang sama.
    for (const approval of [undefined, { direction: 'rename', planFingerprint: first.review.planFingerprint },
        { direction: 'identity', planFingerprint: 'sidik-lain' }]) {
        const refused = await ctx.call('identity-setup:apply-reviewed', approvalFor(first, { approval }));
        assert.equal(refused.success, false);
        assert.ok(codes(refused).includes('PERSETUJUAN_IDENTITAS_BELUM_ADA'), JSON.stringify(refused.issues));
    }
    const otherPlan = await ctx.call('identity-setup:apply-reviewed', approvalFor(first, {
        planFingerprint: 'sidik-lain', approval: { direction: 'identity', planFingerprint: 'sidik-lain' }
    }));
    assert.ok(codes(otherPlan).includes('SIDIK_JARI_TIDAK_COCOK'), JSON.stringify(otherPlan.issues));
    assert.equal(otherPlan.outcome, 'ditolak');

    // Pintu rename tidak menerima sesi identitas.
    const viaRename = await ctx.call('rename:apply-reviewed', {
        handle: first.review.handle, planFingerprint: first.review.planFingerprint, approval: { direction: 'rename' }
    });
    assert.ok(codes(viaRename).includes('SESI_BUKAN_UNTUK_PINTU_INI'), JSON.stringify(viaRename.issues));

    // Dokumen yang sama dibuka ulang: generasi baru, sesi lama gugur.
    const reopened = await bind(ctx);
    assert.notEqual(reopened.generation, first.document.generation);
    const oldGeneration = await ctx.call('identity-setup:apply-reviewed', approvalFor(first));
    assert.ok(codes(oldGeneration).includes('KONTEKS_EDITOR_BERGANTI'), JSON.stringify(oldGeneration.issues));
    const oldHandle = await ctx.call('identity-setup:apply-reviewed', approvalFor(first, {
        generation: reopened.generation
    }));
    assert.equal(oldHandle.success, false);
    assert.ok(codes(oldHandle).includes('SESI_TIDAK_DIKENAL'), JSON.stringify(oldHandle.issues));

    // Konteks dilepas (dokumen ditutup).
    const second = await beginReview(ctx);
    assert.equal(second.success, true, JSON.stringify(second));
    await ctx.call('rename:release-editor-document');
    const released = await ctx.call('identity-setup:apply-reviewed', approvalFor(second));
    assert.ok(codes(released).includes('KONTEKS_EDITOR_BELUM_TERIKAT'), JSON.stringify(released.issues));
    assert.equal(ctx.ws.renameOperations.activeReviewCount(), 0, 'Pelepasan konteks melepas sesi identitas.');

    assert.deepEqual(treeChanges(before, treeInventory(ctx.ws.akar)), []);
    assert.deepEqual(ctx.artifacts(), []);

    // Sesi yang ditolak sebelum menulis masih boleh disetujui dengan benar.
    await bind(ctx);
    const third = await beginReview(ctx);
    const wrong = await ctx.call('identity-setup:apply-reviewed', approvalFor(third, { approval: null }));
    assert.equal(wrong.success, false);
    const right = await ctx.call('identity-setup:apply-reviewed', approvalFor(third));
    assert.equal(right.outcome, 'berhasil', JSON.stringify(right));
});

test('navigasi frame utama dan destroy jendela mencabut handle identitas; navigasi subframe tidak', async (t) => {
    const ctx = setup(t);
    seedNovel(ctx);
    const before = treeInventory(ctx.ws.akar);

    // Sandbox tidak punya webContents.on, jadi adapter produk dirakit ulang di atas
    // layanan yang SAMA dengan jendela tiruan yang mencatat listener lifecycle-nya.
    const listeners = {};
    const contents = { id: ctx.ws.eventEditor.sender.id, on: (name, fn) => { listeners[name] = fn; } };
    const win = { isDestroyed: () => false, webContents: contents };
    const handlers = {};
    renameEditorIpc.registerHandlers({
        ipcMain: { handle: (name, fn) => { handlers[name] = fn; } },
        renameOperations: ctx.ws.renameOperations,
        renameExecutor: ctx.ws.renameExecutor,
        isEditorSender: renamePreview.createEditorSenderGuard({ getMainWindow: () => win }),
        getMainWindow: () => win,
        stopPreview: () => ({ success: true })
    });
    assert.equal(typeof listeners['did-start-navigation'], 'function');
    assert.equal(typeof listeners.destroyed, 'function');
    const call = (channel, payload) => handlers[channel](ctx.ws.eventEditor, payload);
    const bindHere = async () => {
        const bound = await call('rename:bind-editor-document', { storyTitle: NOVEL, chapterName: CHAPTER });
        assert.equal(bound.success, true, JSON.stringify(bound));
    };
    const review = async () => {
        const opened = await call('identity-setup:begin-review', { storyTitle: NOVEL, chapterName: CHAPTER });
        assert.equal(opened.success, true, JSON.stringify(opened));
        return opened;
    };

    await bindHere();
    const first = await review();
    listeners['did-start-navigation']({}, 'file:///lain.html', false, true);
    const afterNavigation = await call('identity-setup:apply-reviewed', approvalFor(first));
    assert.ok(codes(afterNavigation).includes('KONTEKS_EDITOR_BELUM_TERIKAT'), JSON.stringify(afterNavigation.issues));
    assert.equal(ctx.ws.renameOperations.activeReviewCount(), 0);

    await bindHere();
    const second = await review();
    listeners.destroyed();
    const afterDestroy = await call('identity-setup:apply-reviewed', approvalFor(second));
    assert.ok(codes(afterDestroy).includes('KONTEKS_EDITOR_BELUM_TERIKAT'), JSON.stringify(afterDestroy.issues));
    assert.equal(ctx.ws.renameOperations.activeReviewCount(), 0);
    assert.deepEqual(treeChanges(before, treeInventory(ctx.ws.akar)), []);

    await bindHere();
    const third = await review();
    listeners['did-start-navigation']({}, 'file:///iklan.html', false, false);
    const afterSubframe = await call('identity-setup:apply-reviewed', approvalFor(third));
    assert.equal(afterSubframe.outcome, 'berhasil', 'Navigasi subframe bukan pergantian dokumen editor.');
});

// ============================================================================
// 3. Pergeseran, panggilan ganda, penolakan, dan no-op
// ============================================================================

test('bahan yang berubah sebelum apply ditolak tanpa menulis; panggilan ganda memakai satu transaksi', async (t) => {
    const ctx = setup(t);
    seedNovel(ctx);
    await bind(ctx);

    const opened = await beginReview(ctx);
    assert.equal(opened.success, true, JSON.stringify(opened));
    ctx.ws.siapkanTerjemahan(NOVEL, CHAPTER, 'en', translated(legacySource(), 'EN-LUAR'));
    const shifted = treeInventory(ctx.ws.akar);
    const refused = await ctx.call('identity-setup:apply-reviewed', approvalFor(opened));
    assert.equal(refused.success, false);
    assert.equal(refused.outcome, 'ditolak');
    assert.ok(codes(refused).includes('BAHAN_BERUBAH'), JSON.stringify(refused.issues));
    assert.deepEqual(treeChanges(shifted, treeInventory(ctx.ws.akar)), []);
    assert.deepEqual(ctx.artifacts(), [], 'Penolakan sebelum menulis tidak meninggalkan artefak.');
    await ctx.call('identity-setup:cancel-review', { handle: opened.review.handle });

    const fresh = await beginReview(ctx);
    assert.equal(fresh.success, true, JSON.stringify(fresh));
    const [one, two] = await Promise.all([
        ctx.call('identity-setup:apply-reviewed', approvalFor(fresh)),
        ctx.call('identity-setup:apply-reviewed', approvalFor(fresh))
    ]);
    assert.equal(one.outcome, 'berhasil', JSON.stringify(one));
    assert.equal(two.outcome, 'berhasil', JSON.stringify(two));
    assert.equal(one.repeated, false);
    assert.equal(two.repeated, true, 'Klik kedua membaca ulang hasil yang sama.');
    assert.equal(two.result.transactionId, one.result.transactionId);
    assert.equal(ctx.artifacts().length, 1, 'Satu persetujuan, satu transaksi.');
});

test('novel tanpa ID proyek ditolak dengan diagnosis, chapter yang sudah ber-ID menjadi no-op, keduanya tanpa sesi', async (t) => {
    const ctx = setup(t);
    seedNovel(ctx, { title: NOVEL });
    await bind(ctx);
    const before = treeInventory(ctx.ws.akar);

    const legacyNovel = await beginReview(ctx);
    assert.equal(legacyNovel.success, false);
    assert.equal(legacyNovel.review, null);
    assert.ok(codes(legacyNovel).includes('IDENTITAS_NOVEL_BELUM_ADA'), JSON.stringify(legacyNovel.issues));
    assert.match(legacyNovel.message, /novel-meta\.json/);
    assert.deepEqual(treeChanges(before, treeInventory(ctx.ws.akar)), [], 'Metadata novel tidak ditulis.');

    ctx.write(NOVEL + '/novel-meta.json', { title: NOVEL, id: PROJECT_ID });
    const ready = await beginReview(ctx);
    const applied = await ctx.call('identity-setup:apply-reviewed', approvalFor(ready));
    assert.equal(applied.outcome, 'berhasil', JSON.stringify(applied));
    await ctx.call('identity-setup:cancel-review', { handle: ready.review.handle });

    const again = await beginReview(ctx);
    assert.equal(again.success, true, JSON.stringify(again));
    assert.equal(again.noop, true);
    assert.equal(again.review, null);
    assert.equal(ctx.ws.renameOperations.activeReviewCount(), 0);
    assert.equal(ctx.artifacts().length, 1);
});

// ============================================================================
// 4. Kegagalan di tengah dan recovery
// ============================================================================

test('kegagalan menulis chapter-meta.json dijawab dipulihkan; berkas utuh dan tidak ada yang tertunda', async (t) => {
    const ctx = setup(t, { workspace: {
        fsImpl: fsYangGagal('renameSync', ([, to]) => path.basename(to) === 'chapter-meta.json')
    } });
    seedNovel(ctx);
    await bind(ctx);
    const before = treeInventory(ctx.ws.akar);
    const opened = await beginReview(ctx);
    const applied = await ctx.call('identity-setup:apply-reviewed', approvalFor(opened));
    assert.equal(applied.success, false);
    assert.equal(applied.outcome, 'dipulihkan', JSON.stringify(applied));
    assert.ok(codes(applied).includes('PENERAPAN_GAGAL'));
    assert.deepEqual(treeChanges(before, treeInventory(ctx.ws.akar)), []);
    const inspection = await ctx.call('rename:inspect-editor-document');
    assert.deepEqual(inspection.pending, []);
});

test('receipt gagal: perlu-recovery, pembaca/pratinjau/review/overlay ditahan, recovery lewat pintu lama tetap bisa dicapai', async (t) => {
    const ctx = setup(t, { workspace: {
        fsImpl: fsYangGagal('renameSync', ([, to]) => path.basename(to) === 'receipt.json')
    } });
    seedNovel(ctx);
    await bind(ctx);
    const original = {
        script: ctx.read(chapterFile('script.json')),
        en: ctx.read(chapterFile('script.en.json'))
    };
    const opened = await beginReview(ctx);
    const applied = await ctx.call('identity-setup:apply-reviewed', approvalFor(opened));
    assert.equal(applied.success, false, 'Receipt yang gagal tidak boleh dilaporkan berhasil.');
    assert.equal(applied.outcome, 'perlu-recovery', JSON.stringify(applied));
    assert.ok(codes(applied).includes('COMMIT_TIDAK_TERCATAT'), JSON.stringify(applied.issues));
    const repeated = await ctx.call('identity-setup:apply-reviewed', approvalFor(opened));
    assert.equal(repeated.outcome, 'perlu-recovery');
    assert.equal(repeated.repeated, true, 'Klik ulang tidak menulis lagi.');
    assert.equal(ctx.artifacts().length, 1);

    const preview = await ctx.call('identity-setup:preview', { storyTitle: NOVEL, chapterName: CHAPTER });
    assert.ok(codes(preview).includes('CHAPTER_MENUNGGU_RECOVERY'), JSON.stringify(preview.issues));
    const review = await beginReview(ctx);
    assert.ok(codes(review).includes('CHAPTER_MENUNGGU_RECOVERY'), JSON.stringify(review.issues));
    const overlay = await ctx.call('translation-overlay:open', { storyTitle: NOVEL, chapterName: CHAPTER, lang: 'en' });
    assert.ok(codes(overlay).includes('CHAPTER_MENUNGGU_RECOVERY'), JSON.stringify(overlay.issues));

    // Tidak ada syarat pratinjau berhasil: konteks yang terikat saat dokumen dibuka
    // cukup untuk memeriksa dan memulihkan.
    const inspection = await ctx.call('rename:inspect-editor-document');
    assert.equal(inspection.success, true, JSON.stringify(inspection));
    assert.equal(inspection.pending.length, 1);
    assert.equal(inspection.pending[0].kind, 'identity');
    assert.equal(inspection.pending[0].ownedByThisChapter, true);
    const recovered = await ctx.call('rename:recover-pending', { transactionId: inspection.pending[0].transactionId });
    assert.equal(recovered.success, true, JSON.stringify(recovered));
    assert.equal(recovered.state, 'sudah-dipulihkan');
    assert.deepEqual(ctx.read(chapterFile('script.json')), original.script);
    assert.deepEqual(ctx.read(chapterFile('script.en.json')), original.en);
    assert.equal(ctx.exists(chapterFile('chapter-meta.json')), false);

    const previewAgain = await ctx.call('identity-setup:preview', { storyTitle: NOVEL, chapterName: CHAPTER });
    assert.equal(previewAgain.success, true, JSON.stringify(previewAgain));
});
