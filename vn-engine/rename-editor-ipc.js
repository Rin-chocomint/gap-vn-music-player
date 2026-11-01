// ============================================================================
// Pintu IPC editor untuk transaksi rename chapter.
//
// Renderer hanya menyebut pilihan, nama, dan handle yang sudah ia terima.
// Konteks pemilik dokumen dibuat di main dari frame editor yang tepercaya; ia
// tidak pernah boleh berasal dari payload renderer.
//
// Penerapan identitas chapter (VN-05 C8) memakai pintu ini juga, bukan adapter
// kedua: konteks, generasi, dan pelepasannya harus SATU. Adapter terpisah dengan
// peta konteks sendiri akan menerbitkan pemilik yang tidak ikut gugur saat
// dokumen editor dibuka ulang, dan handle identitas lama tetap bisa disetujui.
// ============================================================================

function firstErrorMessage(issues, fallback) {
    const first = (issues || []).find(issue => issue && issue.severity === 'error');
    return first && first.message ? first.message : fallback;
}

function readSelection(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    if (value.kind !== 'label' && value.kind !== 'phase') return null;
    if (!Number.isInteger(value.index) || value.index < 0 || typeof value.name !== 'string') return null;
    return {
        kind: value.kind,
        index: value.index,
        name: value.name,
        entryId: typeof value.entryId === 'string' ? value.entryId : null
    };
}

function operationResponse(result, fallback) {
    const value = result || {};
    return {
        success: value.ok === true,
        message: value.message || firstErrorMessage(value.issues, fallback),
        issues: value.issues || [],
        review: value.review || null,
        noop: value.noop === true,
        state: value.state || null,
        result: value.result || null,
        history: value.history || null,
        pending: value.pending || [],
        restored: value.restored || [],
        released: value.released || []
    };
}

// Receipt identitas tanpa `target`: path fisik tetap di main, sama dengan proyeksi
// peninjauannya. Yang dibutuhkan renderer cuma bukti dokumen mana yang tercatat.
function identityReceiptView(receipt) {
    if (!receipt || typeof receipt !== 'object') return null;
    return {
        transactionId: receipt.transactionId,
        recordedAt: receipt.recordedAt,
        documents: (Array.isArray(receipt.documents) ? receipt.documents : []).map(doc => ({
            role: doc.role, lang: doc.lang, byteRevision: doc.byteRevision
        }))
    };
}

/**
 * Jawaban penerapan identitas dengan hasil yang sudah dipilah.
 *
 * `berhasil` cuma untuk commit yang receipt-nya ada. `dipulihkan` berarti apply
 * gagal di tengah lalu dikembalikan di tempat, jadi disk sama dengan sebelum;
 * `perlu-recovery` berarti chapter tertahan sampai transaksi tertunda dipulihkan.
 * Ketiganya tidak boleh dilebur jadi satu "gagal": tindakan kreator berikutnya
 * berbeda untuk masing-masing.
 */
function identityApplyResponse(result) {
    const value = result || {};
    const applied = value.result || null;
    let outcome = 'ditolak';
    if (value.inFlight) outcome = 'sedang-berjalan';
    else if (applied && applied.committed === true && applied.receipt) outcome = 'berhasil';
    else if (value.state === 'dipulihkan') outcome = 'dipulihkan';
    else if (value.state === 'perlu-recovery') outcome = 'perlu-recovery';
    else if (value.state === 'committed') outcome = 'tidak-dapat-dipastikan';
    return {
        success: outcome === 'berhasil',
        outcome,
        repeated: value.repeated === true,
        state: value.state || null,
        message: outcome === 'berhasil'
            ? 'ID chapter diterapkan dan receipt-nya tersimpan.'
            : firstErrorMessage(value.issues, 'Penerapan ID chapter tidak berhasil.'),
        issues: value.issues || [],
        result: applied ? {
            transactionId: applied.transactionId,
            planFingerprint: applied.planFingerprint,
            state: applied.state,
            committed: applied.committed === true,
            appliedAt: applied.appliedAt,
            receipt: identityReceiptView(applied.receipt),
            recovery: applied.recovery || null
        } : null
    };
}

/**
 * Adapter tipis untuk `renameOperations`. Ia sengaja tidak menyentuh executor
 * atau artefak transaksi secara langsung: layanan adalah satu-satunya pemilik
 * sesi, rencana, penerapan, pembalikan, dan recovery.
 */
function registerHandlers(deps) {
    const options = deps || {};
    const { ipcMain, renameOperations, renameExecutor, isEditorSender, getMainWindow, stopPreview } = options;
    if (!ipcMain || typeof ipcMain.handle !== 'function') {
        throw new Error('rename-editor-ipc.registerHandlers: ipcMain wajib dioper perakitan engine.');
    }

    const senderGuard = typeof isEditorSender === 'function' ? isEditorSender : () => false;
    const contexts = new Map();
    let nextGeneration = 0;
    let lifecycleAttached = false;

    const senderRejected = () => ({
        success: false,
        message: 'Permintaan ini tidak datang dari frame editor naskah utama, jadi transaksi tidak dijalankan.',
        issues: [{ severity: 'error', code: 'PEMANGGIL_BUKAN_EDITOR',
            message: 'Pengirim bukan frame utama halaman editor pada jendela utama.' }]
    });
    const serviceUnavailable = () => ({
        success: false,
        message: 'Layanan rename belum siap pada perakitan aplikasi ini.',
        issues: [{ severity: 'error', code: 'LAYANAN_RENAME_TIDAK_TERPASANG',
            message: 'Layanan transaksi rename tidak tersedia.' }]
    });

    function frameKey(event) {
        const sender = event && event.sender;
        const frame = event && event.senderFrame;
        if (!sender || !frame || frame.parent) return null;
        if (!Number.isInteger(sender.id)) return null;
        const routingId = Number.isInteger(frame.routingId) ? frame.routingId : 'main';
        return String(sender.id) + ':' + String(routingId);
    }

    function releaseContext(key) {
        const current = contexts.get(key);
        if (!current) return;
        if (renameOperations && typeof renameOperations.releaseReviewsFor === 'function') {
            renameOperations.releaseReviewsFor({ novel: current.owner.novel, chapter: current.owner.chapter });
        }
        contexts.delete(key);
    }

    function contextFor(event) {
        if (!senderGuard(event)) return { error: senderRejected() };
        const key = frameKey(event);
        if (!key || !contexts.has(key)) {
            return { error: {
                success: false,
                message: 'Dokumen editor belum siap. Buka ulang chapter sampai naskah selesai dimuat.',
                issues: [{ severity: 'error', code: 'KONTEKS_EDITOR_BELUM_TERIKAT',
                    message: 'Main belum menerima lifecycle dokumen editor yang termuat.' }]
            } };
        }
        return { key, context: contexts.get(key) };
    }

    function ready() {
        return !!renameOperations && !!renameExecutor
            && typeof renameExecutor.chapterIdentity === 'function';
    }

    function stopTargetPreview() {
        if (typeof stopPreview !== 'function') return;
        try { stopPreview(); } catch (error) {
            console.error('[VN Rename IPC] Gagal menghentikan preview sebelum tulis:', error.message);
        }
    }

    function attachLifecycle() {
        if (lifecycleAttached || typeof getMainWindow !== 'function') return;
        let win;
        try { win = getMainWindow(); } catch (_) { return; }
        const contents = win && win.webContents;
        if (!contents || typeof contents.on !== 'function') return;
        lifecycleAttached = true;
        const releaseMainFrame = () => {
            const prefix = String(contents.id) + ':';
            [...contexts.keys()].filter(key => key.indexOf(prefix) === 0).forEach(releaseContext);
        };
        contents.on('did-start-navigation', (_event, _url, _isInPlace, isMainFrame) => {
            if (isMainFrame !== false) releaseMainFrame();
        });
        contents.on('destroyed', releaseMainFrame);
    }
    attachLifecycle();

    ipcMain.handle('rename:bind-editor-document', (event, payload = {}) => {
        if (!senderGuard(event)) return senderRejected();
        if (!ready()) return serviceUnavailable();
        // Pada boot awal perakitan bisa terjadi sebelum jendela utama tersedia.
        // Coba pasang lagi saat editor benar-benar membuka dokumen, agar reload
        // jendela tetap melepas seluruh sesi yang tersisa.
        attachLifecycle();
        const key = frameKey(event);
        if (!key) return senderRejected();
        const storyTitle = payload && payload.storyTitle;
        const chapterName = payload && payload.chapterName;
        const identity = renameExecutor.chapterIdentity({ storyTitle, chapter: chapterName });
        if (!identity.ok) return operationResponse(identity, 'Chapter editor tidak dapat diikat.');

        releaseContext(key);
        const owner = {
            // `chapterIdentity()` sengaja hanya menjawab lokasi fisik, bukan
            // menyalin nama input. Nama yang sudah ia validasi ini tetap dipakai
            // sebagai konteks layanan; kesamaannya kemudian dibuktikan lagi lewat
            // canonicalKey di setiap operasi.
            novel: storyTitle,
            chapter: chapterName,
            generation: ++nextGeneration,
            senderId: event.sender.id
        };
        contexts.set(key, { owner, canonicalKey: identity.canonicalKey });
        return {
            success: true,
            document: {
                storyTitle: owner.novel,
                chapterName: owner.chapter,
                generation: owner.generation
            }
        };
    });

    ipcMain.handle('rename:release-editor-document', (event) => {
        if (!senderGuard(event)) return senderRejected();
        const key = frameKey(event);
        if (key) releaseContext(key);
        return { success: true };
    });

    ipcMain.handle('rename:begin-review', (event, payload = {}) => {
        const found = contextFor(event);
        if (found.error) return found.error;
        if (!ready()) return serviceUnavailable();
        const selection = readSelection(payload.selection);
        const newName = typeof payload.newName === 'string' ? payload.newName : '';
        if (!selection || newName.trim() === '') {
            return { success: false, message: 'Pilih deklarasi dan isi nama baru sebelum meninjau penerapan.',
                issues: [{ severity: 'error', code: 'PERMINTAAN_RENAME_TIDAK_LENGKAP',
                    message: 'Pilihan deklarasi atau nama baru tidak lengkap.' }] };
        }
        return operationResponse(renameOperations.beginReview({
            storyTitle: found.context.owner.novel,
            chapter: found.context.owner.chapter,
            selection,
            newName: newName.trim(),
            owner: found.context.owner
        }), 'Rencana penerapan tidak dapat disusun.');
    });

    ipcMain.handle('rename:begin-undo-review', (event) => {
        const found = contextFor(event);
        if (found.error) return found.error;
        if (!ready()) return serviceUnavailable();
        return operationResponse(renameOperations.beginUndoReview({
            storyTitle: found.context.owner.novel,
            chapter: found.context.owner.chapter,
            owner: found.context.owner
        }), 'Undo rename tidak dapat ditinjau.');
    });

    ipcMain.handle('rename:begin-redo-review', (event) => {
        const found = contextFor(event);
        if (found.error) return found.error;
        if (!ready()) return serviceUnavailable();
        return operationResponse(renameOperations.beginRedoReview({
            storyTitle: found.context.owner.novel,
            chapter: found.context.owner.chapter,
            owner: found.context.owner
        }), 'Redo rename tidak dapat ditinjau.');
    });

    ipcMain.handle('rename:apply-reviewed', (event, payload = {}) => {
        const found = contextFor(event);
        if (found.error) return found.error;
        if (!ready()) return serviceUnavailable();
        // Menghentikan preview terjadi tepat sebelum satu-satunya layanan yang
        // dapat menulis dipanggil. Ia tidak menyusun transaksi kedua.
        stopTargetPreview();
        return operationResponse(renameOperations.approveAndApply({
            handle: payload.handle,
            planFingerprint: payload.planFingerprint,
            approval: payload.approval,
            decision: payload.decision,
            owner: found.context.owner
        }), 'Penerapan rencana tidak dapat dijalankan.');
    });

    ipcMain.handle('rename:inspect-editor-document', (event) => {
        const found = contextFor(event);
        if (found.error) return found.error;
        if (!ready()) return serviceUnavailable();
        return operationResponse(renameOperations.inspectChapter({
            storyTitle: found.context.owner.novel,
            chapter: found.context.owner.chapter,
            owner: found.context.owner
        }), 'Keadaan rename chapter tidak dapat diperiksa.');
    });

    ipcMain.handle('rename:recover-pending', (event, payload = {}) => {
        const found = contextFor(event);
        if (found.error) return found.error;
        if (!ready()) return serviceUnavailable();
        if (typeof payload.transactionId !== 'string' || payload.transactionId === '') {
            return { success: false, message: 'Pilih transaksi tertunda yang akan dipulihkan.',
                issues: [{ severity: 'error', code: 'TRANSAKSI_TIDAK_DISEBUT',
                    message: 'Pemulihan memerlukan id transaksi dari hasil pemeriksaan.' }] };
        }
        stopTargetPreview();
        return operationResponse(renameOperations.recoverPendingTransaction({
            storyTitle: found.context.owner.novel,
            chapter: found.context.owner.chapter,
            transactionId: payload.transactionId,
            owner: found.context.owner
        }), 'Transaksi tertunda tidak dapat dipulihkan.');
    });

    ipcMain.handle('rename:cancel-review', (event, payload = {}) => {
        const found = contextFor(event);
        if (found.error) return found.error;
        if (!ready()) return serviceUnavailable();
        return operationResponse(renameOperations.cancelReview({
            handle: payload.handle,
            owner: found.context.owner
        }), 'Peninjauan tidak dapat dibatalkan.');
    });

    // ------------------------------------------------------------------------
    // Penyiapan identitas chapter (VN-05 C8)
    //
    // Sasaran dan pemilik SELALU dari konteks frame ini. Nama dan generasi di
    // payload cuma dicocokkan: yang tidak cocok ditolak, tidak pernah dipakai
    // untuk memilih chapter. Pratinjau C6 (`previewId`) tidak diterima di sini;
    // satu-satunya handle yang bisa disetujui lahir dari begin-review di bawah.
    // Pelepasan konteks (dokumen dibuka ulang, navigasi, destroy) sudah melepas
    // sesi identitas lewat releaseReviewsFor() yang sama dengan rename.
    // ------------------------------------------------------------------------

    function identityReady() {
        return ready() && typeof renameOperations.beginIdentityReview === 'function'
            && typeof renameOperations.approveIdentitySetup === 'function';
    }

    const identityUnavailable = () => ({
        success: false,
        message: 'Layanan penerapan identitas chapter belum siap pada perakitan aplikasi ini.',
        issues: [{ severity: 'error', code: 'LAYANAN_IDENTITAS_TIDAK_TERPASANG',
            message: 'Layanan penerapan identitas chapter tidak tersedia.' }]
    });

    const documentChanged = () => ({
        success: false,
        message: 'Dokumen editor sudah berganti sejak rencana ini diminta. Tidak ada yang ditulis; ' +
            'tinjau ulang dari dokumen yang sekarang terbuka.',
        issues: [{ severity: 'error', code: 'KONTEKS_EDITOR_BERGANTI',
            message: 'Permintaan menyebut dokumen atau generasi yang bukan milik konteks frame ini.' }]
    });

    function documentView(owner) {
        return { storyTitle: owner.novel, chapterName: owner.chapter, generation: owner.generation };
    }

    ipcMain.handle('identity-setup:begin-review', (event, payload = {}) => {
        const found = contextFor(event);
        if (found.error) return found.error;
        if (!identityReady()) return identityUnavailable();
        const owner = found.context.owner;
        if (!payload || payload.storyTitle !== owner.novel || payload.chapterName !== owner.chapter) {
            return documentChanged();
        }
        const reviewed = renameOperations.beginIdentityReview({
            storyTitle: owner.novel,
            chapter: owner.chapter,
            owner
        }) || {};
        return {
            success: reviewed.ok === true,
            noop: reviewed.noop === true,
            message: reviewed.message || (reviewed.ok === true ? null
                : firstErrorMessage(reviewed.issues, 'Rencana penerapan ID tidak dapat disusun.')),
            issues: reviewed.issues || [],
            review: reviewed.review || null,
            document: documentView(owner)
        };
    });

    ipcMain.handle('identity-setup:apply-reviewed', (event, payload = {}) => {
        const found = contextFor(event);
        if (found.error) return found.error;
        if (!identityReady()) return identityUnavailable();
        const owner = found.context.owner;
        const request = payload || {};
        if (request.generation !== owner.generation) return documentChanged();
        // Persetujuan wajib menyebut sidik jari yang sama dengan yang diminta
        // diterapkan. Layanan lalu mencocokkan sidik jari itu dengan transaksi yang
        // ditinjau, jadi persetujuan yang lahir untuk rencana lain gugur di dua lapis.
        const approval = request.approval;
        if (!approval || typeof approval !== 'object' || approval.direction !== 'identity'
            || typeof request.planFingerprint !== 'string'
            || approval.planFingerprint !== request.planFingerprint) {
            return {
                success: false,
                outcome: 'ditolak',
                message: 'Penerapan ID membutuhkan persetujuan eksplisit atas rencana yang ditinjau.',
                issues: [{ severity: 'error', code: 'PERSETUJUAN_IDENTITAS_BELUM_ADA',
                    message: 'Persetujuan tidak menyebut arah penerapan identitas dan sidik jari rencana ini.' }],
                result: null
            };
        }
        stopTargetPreview();
        return identityApplyResponse(renameOperations.approveIdentitySetup({
            handle: request.handle,
            planFingerprint: request.planFingerprint,
            approval: { direction: 'identity' },
            owner
        }));
    });

    ipcMain.handle('identity-setup:cancel-review', (event, payload = {}) => {
        const found = contextFor(event);
        if (found.error) return found.error;
        if (!identityReady()) return identityUnavailable();
        return operationResponse(renameOperations.cancelReview({
            handle: payload && payload.handle,
            owner: found.context.owner
        }), 'Peninjauan penerapan ID tidak dapat dibatalkan.');
    });
}

module.exports = { registerHandlers, readSelection };
