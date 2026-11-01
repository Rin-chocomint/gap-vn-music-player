// ============================================================================
// Pintu IPC editor untuk journal draft naskah (VN-07 A).
//
// Polanya sama dengan rename-editor-ipc.js: renderer cuma menyebut nama chapter
// saat mengikat dokumen, sesudah itu cuma generasi yang diterbitkan main. Sasaran
// tulis, hapus, dan pemulihan selalu diambil dari konteks frame editor, bukan dari
// payload. Jawaban atau timer yang lahir untuk dokumen lama membawa generasi lama,
// dan generasi lama tidak pernah bisa menyentuh draft dokumen yang sekarang.
//
// Keadaan konteks:
//   owner             sesi ini boleh menulis draft-nya sendiri
//   awaiting-decision ada draft dari sesi lain; ditahan sampai kreator memilih
//   held-unreadable   berkas draft tidak dapat dibaca; ditahan, tidak ditimpa
//   held-external     berkas draft berubah di luar sesi ini; ditahan
// ============================================================================

const crypto = require('crypto');
const fs = require('fs');
const { isValidContent, isValidRevision } = require('./script-draft-store');
const { resolveNovelChapterPath } = require('./path-utils');

// Sapuan retensi saat dokumen diikat paling sering sekali per jam. Pembuatan
// berkas draft baru selalu menyapu karena di situlah jumlah dokumen bertambah.
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;

function rejected(code, message, extra) {
    return Object.assign({ success: false, code, message }, extra || {});
}

function formatSize(bytes) {
    const mega = 1024 * 1024;
    return bytes >= mega
        ? (bytes / mega).toFixed(1).replace('.', ',') + ' MB'
        : (bytes / 1024).toFixed(1).replace('.', ',') + ' KB';
}

/**
 * Identitas fisik novel dan chapter untuk journal draft. Nama dari renderer cuma
 * dipakai mencari folder lewat resolver path produk (traversal dan bentuk selain
 * `SideStories/<nama>` ditolak di sana); kuncinya kunci koordinator chapter, jadi
 * chapter legacy tanpa ID tetap punya identitas tanpa menerbitkan ID apa pun.
 *
 * @param {object} deps
 * @param {string} deps.visualNovelsRoot
 * @param {function(string):string} deps.chapterKey `coordinator.chapterKey`
 */
function createChapterIdentityResolver(deps) {
    const { visualNovelsRoot, chapterKey } = deps || {};
    if (typeof chapterKey !== 'function') {
        throw new Error('script-draft-ipc: chapterKey koordinator wajib dioper perakitan.');
    }
    return function resolveChapter(storyTitle, chapterName) {
        const { novelDir, chapterDir } = resolveNovelChapterPath(visualNovelsRoot, storyTitle, chapterName);
        let isDirectory = false;
        try { isDirectory = !!chapterDir && fs.statSync(chapterDir).isDirectory(); } catch (_) { /* tidak ada */ }
        if (!isDirectory) throw new Error('Folder chapter tidak ditemukan.');
        return { novelKey: chapterKey(novelDir), chapterKey: chapterKey(chapterDir) };
    };
}

/**
 * @param {object} deps
 * @param {object} deps.ipcMain
 * @param {object|null} deps.store dari createScriptDraftStore(), atau null kalau
 *   perakitannya gagal. Handler tetap dipasang dan menjawab dengan sebabnya.
 * @param {function(object):boolean} deps.isEditorSender penjaga pemanggil produk
 * @param {function} [deps.getMainWindow]
 * @param {function(string,string):{novelKey:string,chapterKey:string}} deps.resolveChapter
 *   identitas fisik novel dan chapter; melempar untuk nama yang tidak sah
 * @param {function():number} [deps.now]
 */
function registerHandlers(deps) {
    const options = deps || {};
    const { ipcMain, store, getMainWindow, resolveChapter } = options;
    if (!ipcMain || typeof ipcMain.handle !== 'function') {
        throw new Error('script-draft-ipc.registerHandlers: ipcMain wajib dioper perakitan engine.');
    }
    const senderGuard = typeof options.isEditorSender === 'function' ? options.isEditorSender : () => false;
    const now = typeof options.now === 'function' ? options.now : () => Date.now();

    // Pemilik draft lintas restart dibedakan lewat id proses ini. Generasi saja
    // tidak cukup: penghitungnya mulai dari satu lagi tiap aplikasi dibuka, dan
    // draft sesi lama bergenerasi sama akan terbaca sebagai milik sesi baru.
    const instanceId = crypto.randomUUID();
    const contexts = new Map();
    let nextGeneration = 0;
    let lastSweepAt = null;
    let lifecycleAttached = false;

    const senderRejected = () => rejected('PEMANGGIL_BUKAN_EDITOR',
        'Permintaan cadangan draft tidak datang dari frame editor naskah utama.');
    const serviceUnavailable = () => rejected('LAYANAN_DRAFT_TIDAK_TERPASANG',
        'Layanan cadangan draft belum siap pada perakitan aplikasi ini, jadi draft naskah tidak dicadangkan.');
    const documentChanged = () => rejected('KONTEKS_EDITOR_BERGANTI',
        'Dokumen editor sudah berganti sejak permintaan ini dibuat, jadi tidak ada draft yang diubah.');

    function frameKey(event) {
        const sender = event && event.sender;
        const frame = event && event.senderFrame;
        if (!sender || !frame || frame.parent) return null;
        if (!Number.isInteger(sender.id)) return null;
        const routingId = Number.isInteger(frame.routingId) ? frame.routingId : 'main';
        return String(sender.id) + ':' + String(routingId);
    }

    function contextFor(event, generation) {
        if (!senderGuard(event)) return { error: senderRejected() };
        if (!store) return { error: serviceUnavailable() };
        const key = frameKey(event);
        const ctx = key ? contexts.get(key) : null;
        if (!ctx) {
            return { error: rejected('KONTEKS_EDITOR_BELUM_TERIKAT',
                'Dokumen editor belum terikat ke layanan cadangan draft. Buka ulang chapter-nya.') };
        }
        if (generation !== ctx.generation) return { error: documentChanged() };
        return { ctx };
    }

    function activeKeys() {
        return new Set([...contexts.values()].map(ctx => ctx.chapterKey));
    }

    function runSweep() {
        lastSweepAt = now();
        try {
            const report = store.sweep({ activeKeys: activeKeys() });
            if (report.expired.length || report.pruned.length) {
                console.log('[VN Draft] Retensi membuang ' + report.expired.length + ' draft kedaluwarsa dan ' +
                    report.pruned.length + ' draft karena batas jumlah dokumen.');
            }
            if (report.errors.length) console.error('[VN Draft] Sapuan retensi: ' + report.errors.join('; '));
            return report;
        } catch (error) {
            console.error('[VN Draft] Sapuan retensi gagal:', error.message);
            return null;
        }
    }

    function retentionView(report) {
        if (!report || (!report.expired.length && !report.pruned.length && !report.overLimit)) return null;
        return {
            expired: report.expired,
            pruned: report.pruned,
            overLimit: report.overLimit,
            maxDocuments: store.maxDocuments,
            retentionDays: Math.round(store.retentionMs / (24 * 60 * 60 * 1000))
        };
    }

    function ownsRecord(ctx, record) {
        return !!record && record.owner.instanceId === instanceId && record.owner.generation === ctx.generation;
    }

    function releaseKey(key) {
        contexts.delete(key);
    }

    function attachLifecycle() {
        if (lifecycleAttached || typeof getMainWindow !== 'function') return;
        let win;
        try { win = getMainWindow(); } catch (_) { return; }
        const contents = win && win.webContents;
        if (!contents || typeof contents.on !== 'function') return;
        lifecycleAttached = true;
        const releaseContents = () => {
            const prefix = String(contents.id) + ':';
            [...contexts.keys()].filter(key => key.indexOf(prefix) === 0).forEach(releaseKey);
        };
        // Navigasi atau reload jendela tidak memindahkan draft ke dokumen yang
        // dibuka sesudahnya: konteksnya dilepas, draft-nya tetap di disk dan
        // ditawarkan lagi sebagai draft sesi lain saat chapter itu diikat ulang.
        contents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
            if (isMainFrame !== false && isInPlace !== true) releaseContents();
        });
        contents.on('destroyed', releaseContents);
    }
    attachLifecycle();

    // ------------------------------------------------------------------------
    // Ikat dokumen
    // ------------------------------------------------------------------------

    ipcMain.handle('script-draft:bind', (event, payload = {}) => {
        if (!senderGuard(event)) return senderRejected();
        if (!store) return serviceUnavailable();
        attachLifecycle();
        const key = frameKey(event);
        if (!key) return senderRejected();
        const request = payload || {};
        const storyTitle = request.storyTitle;
        const chapterName = request.chapterName;
        if (typeof storyTitle !== 'string' || !storyTitle || typeof chapterName !== 'string' || !chapterName
            || !isValidRevision(request.sourceRevision === undefined ? null : request.sourceRevision)) {
            return rejected('PERMINTAAN_DRAFT_TIDAK_SAH', 'Permintaan pengikatan draft tidak lengkap.');
        }
        let identity;
        try {
            identity = resolveChapter(storyTitle, chapterName);
        } catch (error) {
            return rejected('LOKASI_CHAPTER_TIDAK_SAH', error.message);
        }
        releaseKey(key);
        const ctx = {
            key,
            contentsId: event.sender.id,
            generation: ++nextGeneration,
            storyTitle,
            chapterName,
            novelKey: identity.novelKey,
            chapterKey: identity.chapterKey,
            state: 'owner',
            draftToken: null,
            knownToken: null,
            adoptedToken: null,
            createdAt: null,
            lastSequence: 0,
            discardedThrough: 0
        };
        contexts.set(key, ctx);

        let draft = null;
        try {
            const found = store.inspect(ctx.chapterKey);
            if (found.status === 'valid') {
                const record = found.record;
                ctx.state = 'awaiting-decision';
                ctx.draftToken = found.token;
                draft = {
                    token: found.token,
                    storyTitle: record.document.storyTitle,
                    chapterName: record.document.chapterName,
                    createdAt: record.createdAt,
                    updatedAt: record.updatedAt,
                    entryCount: record.content.length,
                    sourceRevision: record.sourceRevision,
                    content: record.content
                };
            } else if (found.status === 'unreadable') {
                ctx.state = 'held-unreadable';
                ctx.draftToken = found.token;
                draft = { token: found.token, unreadable: { code: found.code, message: found.message } };
            }
        } catch (error) {
            // Journal yang tidak dapat diperiksa sama sekali tidak menghalangi naskah
            // dibuka, tapi juga bukan izin menimpanya.
            ctx.state = 'held-unreadable';
            draft = { token: null, unreadable: { code: 'DRAFT_TIDAK_DAPAT_DIPERIKSA', message: error.message } };
        }

        const due = lastSweepAt === null || now() - lastSweepAt >= SWEEP_INTERVAL_MS;
        const retention = due ? retentionView(runSweep()) : null;
        return {
            success: true,
            document: { storyTitle, chapterName, generation: ctx.generation },
            draft,
            limits: { maxBytes: store.maxBytes },
            retention
        };
    });

    ipcMain.handle('script-draft:release', (event, payload = {}) => {
        if (!senderGuard(event)) return senderRejected();
        const key = frameKey(event);
        const ctx = key ? contexts.get(key) : null;
        // Pelepasan dari dokumen lama yang tiba sesudah dokumen baru diikat tidak
        // boleh melepas konteks dokumen baru.
        if (ctx && (!payload || payload.generation === undefined || payload.generation === ctx.generation)) {
            releaseKey(key);
        }
        return { success: true };
    });

    // ------------------------------------------------------------------------
    // Cadangkan, bersihkan, selesaikan sesudah save
    // ------------------------------------------------------------------------

    function stateRefusal(ctx) {
        if (ctx.state === 'awaiting-decision') {
            return rejected('DRAFT_MENUNGGU_KEPUTUSAN',
                'Chapter ini masih punya draft lama yang belum diputuskan, jadi draft baru tidak menimpanya.');
        }
        if (ctx.state === 'held-unreadable') {
            return rejected('DRAFT_DITAHAN',
                'Berkas draft lama chapter ini tidak dapat dibaca, jadi cadangan baru tidak menimpanya.');
        }
        return rejected('DRAFT_BERUBAH_DI_LUAR',
            'Berkas draft chapter ini berubah di luar sesi editor ini, jadi cadangan dihentikan supaya tidak menimpanya.');
    }

    ipcMain.handle('script-draft:write', (event, payload = {}) => {
        const request = payload || {};
        const found = contextFor(event, request.generation);
        if (found.error) return found.error;
        const ctx = found.ctx;
        if (ctx.state !== 'owner') return stateRefusal(ctx);
        // Urutan menahan dua hal: tulisan lama yang menyusul tulisan baru, dan
        // tulisan yang lahir sebelum kreator memilih membuang perubahannya.
        if (!Number.isInteger(request.sequence)
            || request.sequence <= Math.max(ctx.lastSequence, ctx.discardedThrough)) {
            return rejected('URUTAN_DRAFT_BASI', 'Cadangan ini sudah digantikan cadangan yang lebih baru.');
        }
        const sourceRevision = request.sourceRevision === undefined ? null : request.sourceRevision;
        if (!isValidRevision(sourceRevision) || !isValidContent(request.content)) {
            return rejected('ISI_DRAFT_TIDAK_SAH', 'Isi draft yang dikirim editor bukan daftar entri naskah.');
        }
        const record = store.buildRecord({
            document: ctx,
            owner: { instanceId, generation: ctx.generation, sequence: request.sequence },
            sourceRevision,
            content: request.content,
            createdAt: ctx.createdAt
        });
        let result;
        try {
            result = store.write(ctx.chapterKey, record, ctx.knownToken);
        } catch (error) {
            return rejected('DRAFT_GAGAL_DITULIS', 'Draft gagal ditulis ke disk: ' + error.message);
        }
        if (!result.ok) {
            if (result.code === 'DRAFT_TERLALU_BESAR') {
                return rejected(result.code, 'Draft tidak dicadangkan karena ukurannya ' +
                    formatSize(result.bytes) + ', melebihi batas cadangan ' +
                    formatSize(result.maxBytes) + '. Simpan naskah secara manual.',
                { bytes: result.bytes, maxBytes: result.maxBytes });
            }
            if (result.code === 'DRAFT_BERUBAH_DI_LUAR') ctx.state = 'held-external';
            return rejected(result.code, result.message);
        }
        ctx.knownToken = result.token;
        ctx.adoptedToken = null;
        ctx.lastSequence = request.sequence;
        ctx.createdAt = record.createdAt;
        const retention = result.created ? retentionView(runSweep()) : null;
        return { success: true, savedAt: record.updatedAt, bytes: result.bytes, retention };
    });

    function removeKnown(ctx) {
        if (ctx.state !== 'owner' || !ctx.knownToken) return { ok: true, removed: false };
        const result = store.remove(ctx.chapterKey, ctx.knownToken);
        if (result.ok) {
            ctx.knownToken = null;
            ctx.adoptedToken = null;
        }
        return result;
    }

    ipcMain.handle('script-draft:clear', (event, payload = {}) => {
        const request = payload || {};
        const found = contextFor(event, request.generation);
        if (found.error) return found.error;
        const ctx = found.ctx;
        if (request.reason === 'discard') {
            if (!Number.isInteger(request.upToSequence) || request.upToSequence < 0) {
                return rejected('PERMINTAAN_DRAFT_TIDAK_SAH', 'Permintaan membuang draft tidak menyebut batas urutannya.');
            }
            ctx.discardedThrough = Math.max(ctx.discardedThrough, request.upToSequence);
        } else if (request.reason !== 'clean') {
            return rejected('PERMINTAAN_DRAFT_TIDAK_SAH', 'Alasan pembersihan draft tidak dikenal.');
        }
        // Draft milik sesi lain (ditunda atau tidak terbaca) bukan bagian dari
        // perubahan yang dibuang kreator di sesi ini, jadi tidak ikut dihapus.
        let result;
        try {
            result = removeKnown(ctx);
        } catch (error) {
            return rejected('DRAFT_GAGAL_DIHAPUS', 'Draft gagal dihapus: ' + error.message);
        }
        if (!result.ok) {
            ctx.state = 'held-external';
            return rejected(result.code, result.message);
        }
        return { success: true, removed: result.removed };
    });

    ipcMain.handle('script-draft:settle', (event, payload = {}) => {
        const request = payload || {};
        const found = contextFor(event, request.generation);
        if (found.error) return found.error;
        const ctx = found.ctx;
        const baseRevision = request.baseRevision === undefined ? null : request.baseRevision;
        if (!Number.isInteger(request.upToSequence) || request.upToSequence < 0
            || !isValidRevision(baseRevision) || !isValidRevision(request.savedRevision)) {
            return rejected('PERMINTAAN_DRAFT_TIDAK_SAH', 'Permintaan penyelesaian draft tidak lengkap.');
        }
        if (ctx.state !== 'owner' || !ctx.knownToken) return { success: true, removed: false };
        let found2;
        try {
            found2 = store.inspect(ctx.chapterKey);
        } catch (error) {
            return rejected('DRAFT_TIDAK_DAPAT_DIPERIKSA', error.message);
        }
        if (found2.status !== 'valid' || found2.token !== ctx.knownToken) {
            ctx.state = 'held-external';
            return stateRefusal(ctx);
        }
        const record = found2.record;
        try {
            // Draft pulihan yang belum sempat ditimpa sesi ini sudah dipasang ke
            // editor sebelum payload save dikumpulkan, jadi ikut tersimpan.
            const superseded = ctx.adoptedToken === ctx.knownToken
                || (ownsRecord(ctx, record) && record.owner.sequence <= request.upToSequence);
            if (superseded) {
                const removed = store.remove(ctx.chapterKey, ctx.knownToken);
                if (!removed.ok) return rejected(removed.code, removed.message);
                ctx.knownToken = null;
                ctx.adoptedToken = null;
                return { success: true, removed: true };
            }
            // Draft yang ditulis SELAGI save berjalan memuat ketikan yang belum ikut
            // tersimpan. Isinya tetap; dasar revisinya digeser ke versi yang barusan
            // ditulis, karena ketikan itu memang lahir di atas isi yang kini ada di
            // disk. Tanpa ini ia terbaca sebagai konflik saat dipulihkan.
            if (ownsRecord(ctx, record) && record.sourceRevision === baseRevision
                && typeof request.savedRevision === 'string') {
                const rebased = Object.assign({}, record, {
                    sourceRevision: request.savedRevision,
                    updatedAt: new Date(now()).toISOString()
                });
                const written = store.write(ctx.chapterKey, rebased, ctx.knownToken);
                if (!written.ok) return rejected(written.code, written.message);
                ctx.knownToken = written.token;
                return { success: true, removed: false, rebased: true };
            }
            return { success: true, removed: false };
        } catch (error) {
            return rejected('DRAFT_GAGAL_DISELESAIKAN', 'Draft gagal diselesaikan: ' + error.message);
        }
    });

    // ------------------------------------------------------------------------
    // Keputusan kreator atas draft sesi lain
    // ------------------------------------------------------------------------

    ipcMain.handle('script-draft:decide', (event, payload = {}) => {
        const request = payload || {};
        const found = contextFor(event, request.generation);
        if (found.error) return found.error;
        const ctx = found.ctx;
        const decision = request.decision;
        if (ctx.state !== 'awaiting-decision' && ctx.state !== 'held-unreadable') {
            return rejected('TIDAK_ADA_DRAFT_TERTUNDA', 'Tidak ada draft yang menunggu keputusan untuk dokumen ini.');
        }
        if (typeof request.token !== 'string' || request.token !== ctx.draftToken) {
            return rejected('DRAFT_BERUBAH', 'Draft yang diputuskan bukan lagi draft yang ditawarkan. Buka ulang chapter-nya.');
        }
        let current;
        try {
            current = store.inspect(ctx.chapterKey);
        } catch (error) {
            return rejected('DRAFT_TIDAK_DAPAT_DIPERIKSA', error.message);
        }
        if (current.status === 'none' || current.token !== ctx.draftToken) {
            return rejected('DRAFT_BERUBAH', 'Berkas draft berubah sejak ditawarkan. Buka ulang chapter-nya.');
        }

        try {
            // Pemulihan dua fase. `restore` cuma memeriksa: kepemilikan TIDAK pindah,
            // karena jawabannya bisa tiba sesudah kreator menunda atau mengetik, dan
            // renderer yang memutuskan di batas pemasangan apakah draft masih boleh
            // dipasang. Baru `restore-applied` (dikirim sesudah draft benar-benar
            // terpasang) menyerahkan berkas draft ke sesi ini. Tanpa pemisahan ini,
            // jawaban basi yang tidak dipasang tetap membuat sesi ini pemilik, dan
            // cadangan ketikan berikutnya menimpa draft yang belum pernah dipulihkan.
            if (decision === 'restore' || decision === 'restore-applied') {
                if (ctx.state !== 'awaiting-decision' || current.status !== 'valid') {
                    return rejected('DRAFT_TIDAK_DAPAT_DIPULIHKAN', 'Draft ini tidak dapat dipulihkan.');
                }
                const currentRevision = request.currentRevision === undefined ? null : request.currentRevision;
                if (!isValidRevision(currentRevision) || current.record.sourceRevision !== currentRevision) {
                    return rejected('KONFLIK_REVISI_SUMBER',
                        'script.json chapter ini sudah berubah sejak draft dicadangkan. Draft tidak dipulihkan ' +
                        'supaya perubahan di disk tidak tertimpa; draft dan berkas sumber dibiarkan apa adanya.');
                }
                if (decision === 'restore') return { success: true, decision, pending: true };
                ctx.state = 'owner';
                ctx.knownToken = ctx.draftToken;
                ctx.adoptedToken = ctx.draftToken;
                ctx.createdAt = current.record.createdAt;
                ctx.draftToken = null;
                return { success: true, decision };
            }
            if (decision === 'discard') {
                if (ctx.state !== 'awaiting-decision') {
                    return rejected('KEPUTUSAN_DRAFT_TIDAK_SAH', 'Draft yang tidak terbaca disisihkan, bukan dibuang.');
                }
                const removed = store.remove(ctx.chapterKey, ctx.draftToken);
                if (!removed.ok) return rejected(removed.code, removed.message);
                ctx.state = 'owner';
                ctx.knownToken = null;
                ctx.draftToken = null;
                return { success: true, decision };
            }
            if (decision === 'set-aside') {
                if (ctx.state !== 'held-unreadable') {
                    return rejected('KEPUTUSAN_DRAFT_TIDAK_SAH', 'Hanya draft yang tidak terbaca yang disisihkan.');
                }
                const moved = store.setAside(ctx.chapterKey, ctx.draftToken);
                if (!moved.ok) return rejected(moved.code, moved.message);
                ctx.state = 'owner';
                ctx.knownToken = null;
                ctx.draftToken = null;
                return { success: true, decision, movedTo: moved.movedTo };
            }
        } catch (error) {
            return rejected('KEPUTUSAN_DRAFT_GAGAL', 'Keputusan atas draft gagal dijalankan: ' + error.message);
        }
        return rejected('KEPUTUSAN_DRAFT_TIDAK_SAH', 'Keputusan atas draft tidak dikenal.');
    });

    /**
     * Kreator memilih keluar tanpa menyimpan di dialog penutupan jendela. Draft
     * milik dokumen yang terbuka di jendela itu ikut dibuang, lalu konteksnya
     * ditutup: tulisan yang masih antre dari renderer sesudah keputusan ini tidak
     * lagi punya pemilik dan tidak dapat menerbitkan ulang draft yang dibuang.
     */
    function discardForContents(contentsId) {
        let discarded = 0;
        const failures = [];
        const prefix = String(contentsId) + ':';
        [...contexts.entries()].filter(([key]) => key.indexOf(prefix) === 0).forEach(([key, ctx]) => {
            try {
                const result = removeKnown(ctx);
                if (result.ok && result.removed) discarded++;
                if (!result.ok) failures.push(ctx.chapterName + ': ' + result.message);
            } catch (error) {
                failures.push(ctx.chapterName + ': ' + error.message);
            }
            releaseKey(key);
        });
        if (failures.length) console.error('[VN Draft] Draft tidak dapat dibuang saat keluar: ' + failures.join('; '));
        return { discarded, failures };
    }

    /**
     * Apa yang menahan penulisan main lain (transaksi referensi aset, VN-07 C3F) ke
     * script.json chapter-chapter ini, dibaca dari journal draft dan konteks editor
     * yang terikat. Baca-saja: tidak menyentuh draft, kepemilikan, maupun urutan.
     *
     * Draft APA PUN untuk kunci itu menahan, termasuk draft milik sesi ini sendiri:
     * berkas draft ada berarti ada ketikan yang belum masuk script.json, dan transaksi
     * yang menulis script.json di bawahnya membuat draft itu konflik revisi saat
     * dipulihkan. Journal yang tidak dapat diperiksa atau layanan yang tidak terpasang
     * bukan bukti bersih.
     *
     * @param {string[]} chapterKeys kunci koordinator chapter
     * @returns {{ok:boolean, holds:object[], bound:object[]}}
     */
    function holdsForChapters(chapterKeys) {
        const keys = [...new Set((chapterKeys || []).filter(key => typeof key === 'string' && key))];
        const holds = [];
        if (!store) {
            holds.push({ chapterKey: null, code: 'LAYANAN_DRAFT_TIDAK_TERPASANG',
                message: 'Layanan cadangan draft naskah tidak terpasang, jadi draft yang belum disimpan tidak dapat diperiksa.' });
            return { ok: false, holds, bound: [] };
        }
        const bound = [...contexts.values()].filter(ctx => keys.includes(ctx.chapterKey)).map(ctx => ({
            contentsId: ctx.contentsId, frameKey: ctx.key, chapterKey: ctx.chapterKey,
            chapterName: ctx.chapterName, state: ctx.state
        }));
        bound.filter(item => item.state !== 'owner').forEach((item) => {
            holds.push({ chapterKey: item.chapterKey, chapterName: item.chapterName, code: 'DRAFT_MENUNGGU_KEPUTUSAN',
                message: 'Chapter "' + item.chapterName + '" yang terbuka di editor masih punya draft yang belum diputuskan.' });
        });
        keys.forEach((key) => {
            const name = (bound.find(item => item.chapterKey === key) || {}).chapterName || null;
            let found;
            try {
                found = store.inspect(key);
            } catch (error) {
                holds.push({ chapterKey: key, chapterName: name, code: 'DRAFT_TIDAK_DAPAT_DIPERIKSA',
                    message: 'Draft naskah chapter ini tidak dapat diperiksa: ' + error.message });
                return;
            }
            if (found.status === 'valid') {
                holds.push({ chapterKey: key, chapterName: found.record.document.chapterName || name,
                    code: 'DRAFT_NASKAH_BELUM_DISIMPAN',
                    message: 'Chapter "' + (found.record.document.chapterName || name) + '" punya draft naskah yang ' +
                        'belum disimpan atau belum diputuskan.' });
            } else if (found.status === 'unreadable') {
                holds.push({ chapterKey: key, chapterName: name, code: 'DRAFT_TIDAK_TERBACA',
                    message: 'Berkas draft naskah ' + (name ? 'chapter "' + name + '" ' : '') + 'tidak dapat dibaca.' });
            }
        });
        return { ok: true, holds, bound };
    }

    return {
        instanceId,
        discardForContents,
        holdsForChapters,
        contextCount: () => contexts.size
    };
}

module.exports = { registerHandlers, createChapterIdentityResolver, SWEEP_INTERVAL_MS };
