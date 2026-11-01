// VN-05 B2B putaran 3D: adapter IPC editor memakai layanan transaksi produksi.
// Yang dibuktikan bukan pemanggilan service langsung, melainkan konteks main,
// handle opaque, persetujuan eksplisit, serta Undo/Redo lintas dokumen.
const test = require('node:test');
const assert = require('node:assert/strict');
const { buatWorkspaceNovel } = require('./helpers/novel-crud-sandbox');
const { naskahDasar, terjemahanDari, fsYangGagal } = require('./helpers/rename-fixture');

const NOVEL = 'Novel IPC';
const CHAPTER = 'Bab 1';

function setup(t, options = {}) {
    const workspace = buatWorkspaceNovel(options);
    t.after(() => workspace.bersihkan());
    const source = naskahDasar();
    workspace.siapkanChapter(NOVEL, CHAPTER, source);
    workspace.siapkanTerjemahan(NOVEL, CHAPTER, 'en', terjemahanDari(source, '[EN]'));
    workspace.siapkanTerjemahan(NOVEL, CHAPTER, 'ja', terjemahanDari(source, '[JA]'));
    return workspace;
}

async function bind(workspace) {
    const result = await workspace.handlers['rename:bind-editor-document'](workspace.eventEditor, {
        storyTitle: NOVEL, chapterName: CHAPTER
    });
    assert.equal(result.success, true, JSON.stringify(result));
    return result;
}

function selection() {
    return { kind: 'label', index: 0, name: 'Lama', entryId: null };
}

test('adapter IPC menerapkan, Undo, lalu Redo pada sumber dan dua terjemahan', async (t) => {
    const workspace = setup(t);
    await bind(workspace);

    const review = await workspace.handlers['rename:begin-review'](workspace.eventEditor, {
        selection: selection(), newName: 'Baru'
    });
    assert.equal(review.success, true, JSON.stringify(review));
    assert.equal(review.review.operation, undefined, 'Rename memakai proyeksi rencana, bukan proyeksi pembalikan.');
    assert.equal(review.review.documents.length, 3);

    const applied = await workspace.handlers['rename:apply-reviewed'](workspace.eventEditor, {
        handle: review.review.handle,
        planFingerprint: review.review.planFingerprint,
        approval: { direction: 'rename' }
    });
    assert.equal(applied.success, true, JSON.stringify(applied));
    assert.equal(applied.result.committed, true);
    assert.match(workspace.bacaMentah(NOVEL, CHAPTER), /"Baru"/);
    assert.match(workspace.bacaTerjemahanMentah(NOVEL, CHAPTER, 'en'), /"Baru"/);
    assert.match(workspace.bacaTerjemahanMentah(NOVEL, CHAPTER, 'ja'), /"Baru"/);

    const inspection = await workspace.handlers['rename:inspect-editor-document'](workspace.eventEditor);
    assert.equal(inspection.success, true, JSON.stringify(inspection));
    assert.equal(inspection.history.canUndo, true);

    const undo = await workspace.handlers['rename:begin-undo-review'](workspace.eventEditor);
    assert.equal(undo.success, true, JSON.stringify(undo));
    assert.equal(undo.review.operation, 'undo');
    const undone = await workspace.handlers['rename:apply-reviewed'](workspace.eventEditor, {
        handle: undo.review.handle,
        planFingerprint: undo.review.planFingerprint,
        approval: {
            direction: 'undo', planFingerprint: undo.review.planFingerprint,
            historyPosition: undo.review.historyPosition
        }
    });
    assert.equal(undone.success, true, JSON.stringify(undone));
    assert.match(workspace.bacaMentah(NOVEL, CHAPTER), /"Lama"/);
    assert.match(workspace.bacaTerjemahanMentah(NOVEL, CHAPTER, 'en'), /"Lama"/);
    assert.match(workspace.bacaTerjemahanMentah(NOVEL, CHAPTER, 'ja'), /"Lama"/);

    const redo = await workspace.handlers['rename:begin-redo-review'](workspace.eventEditor);
    assert.equal(redo.success, true, JSON.stringify(redo));
    const redone = await workspace.handlers['rename:apply-reviewed'](workspace.eventEditor, {
        handle: redo.review.handle,
        planFingerprint: redo.review.planFingerprint,
        approval: {
            direction: 'redo', planFingerprint: redo.review.planFingerprint,
            historyPosition: redo.review.historyPosition
        }
    });
    assert.equal(redone.success, true, JSON.stringify(redone));
    assert.match(workspace.bacaMentah(NOVEL, CHAPTER), /"Baru"/);
    assert.match(workspace.bacaTerjemahanMentah(NOVEL, CHAPTER, 'en'), /"Baru"/);
    assert.match(workspace.bacaTerjemahanMentah(NOVEL, CHAPTER, 'ja'), /"Baru"/);
});

test('adapter menolak iframe dan handle setelah konteks dokumen dilepas', async (t) => {
    const workspace = setup(t);
    await bind(workspace);
    const review = await workspace.handlers['rename:begin-review'](workspace.eventEditor, {
        selection: selection(), newName: 'Baru'
    });
    assert.equal(review.success, true, JSON.stringify(review));

    const iframe = Object.assign({}, workspace.eventEditor, { senderFrame: { parent: {}, routingId: 2 } });
    const rejected = await workspace.handlers['rename:apply-reviewed'](iframe, {
        handle: review.review.handle,
        planFingerprint: review.review.planFingerprint,
        approval: { direction: 'rename' }
    });
    assert.equal(rejected.success, false);
    assert.ok((rejected.issues || []).some(issue => issue.code === 'PEMANGGIL_BUKAN_EDITOR'));

    await workspace.handlers['rename:release-editor-document'](workspace.eventEditor);
    const stale = await workspace.handlers['rename:apply-reviewed'](workspace.eventEditor, {
        handle: review.review.handle,
        planFingerprint: review.review.planFingerprint,
        approval: { direction: 'rename' }
    });
    assert.equal(stale.success, false);
    assert.ok((stale.issues || []).some(issue => issue.code === 'KONTEKS_EDITOR_BELUM_TERIKAT'));
    assert.match(workspace.bacaMentah(NOVEL, CHAPTER), /"Lama"/);
});

test('adapter mendiagnosis lalu memulihkan transaksi parsial tanpa membuka apply kedua', async (t) => {
    let failReceipt = true;
    const workspace = setup(t, {
        fsImpl: fsYangGagal('openSync', ([target]) =>
            failReceipt && String(target).includes('.receipt.json.'))
    });
    await bind(workspace);
    const review = await workspace.handlers['rename:begin-review'](workspace.eventEditor, {
        selection: selection(), newName: 'Baru'
    });
    const partial = await workspace.handlers['rename:apply-reviewed'](workspace.eventEditor, {
        handle: review.review.handle,
        planFingerprint: review.review.planFingerprint,
        approval: { direction: 'rename' }
    });
    assert.equal(partial.success, false, 'Receipt yang gagal tidak boleh dilaporkan commit.');
    assert.equal(partial.result.state, 'perlu-recovery');

    const blockedSource = await workspace.baca(NOVEL, CHAPTER);
    const blockedTranslation = await workspace.bacaTerjemahan(NOVEL, CHAPTER, 'en');
    assert.equal(blockedSource.success, false, 'Pembaca sumber tidak boleh menyajikan chapter parsial.');
    assert.equal(blockedTranslation.success, false, 'Pembaca terjemahan tidak boleh menyajikan chapter parsial.');
    assert.ok((blockedSource.issues || []).some(issue => issue.code === 'CHAPTER_MENUNGGU_RECOVERY'));
    assert.ok((blockedTranslation.issues || []).some(issue => issue.code === 'CHAPTER_MENUNGGU_RECOVERY'));

    const blockedRename = await workspace.handlers['rename-chapter'](null, {
        novelTitle: NOVEL, oldChapterName: CHAPTER, newChapterName: 'Tidak Boleh Pindah'
    });
    const blockedDelete = await workspace.handlers['delete-chapter'](null, {
        novelTitle: NOVEL, chapterName: CHAPTER
    });
    const blockedNovelRename = await workspace.handlers['novel:rename'](null, {
        originalTitle: NOVEL, newTitle: 'Tidak Boleh Ubah Novel'
    });
    assert.equal(blockedRename.success, false);
    assert.equal(blockedDelete.success, false);
    assert.equal(blockedNovelRename.success, false);
    assert.match(workspace.bacaMentah(NOVEL, CHAPTER), /"Baru"/,
        'Penolakan pengelola chapter tidak boleh mengubah byte parsial yang akan dipulihkan.');

    const inspection = await workspace.handlers['rename:inspect-editor-document'](workspace.eventEditor);
    assert.equal(inspection.success, true, JSON.stringify(inspection));
    assert.equal(inspection.pending.length, 1);
    const pendingId = inspection.pending[0].transactionId;

    failReceipt = false;
    const recovered = await workspace.handlers['rename:recover-pending'](workspace.eventEditor, {
        transactionId: pendingId
    });
    assert.equal(recovered.success, true, JSON.stringify(recovered));
    assert.equal(recovered.state, 'sudah-dipulihkan');
    assert.match(workspace.bacaMentah(NOVEL, CHAPTER), /"Lama"/);
    assert.match(workspace.bacaTerjemahanMentah(NOVEL, CHAPTER, 'en'), /"Lama"/);
    assert.match(workspace.bacaTerjemahanMentah(NOVEL, CHAPTER, 'ja'), /"Lama"/);
});
