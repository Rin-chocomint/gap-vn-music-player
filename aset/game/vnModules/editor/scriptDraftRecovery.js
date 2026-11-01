// === scriptDraftRecovery.js ===
// Cadangan dan pemulihan draft naskah (VN-07 A). Backend: IPC script-draft:*
// (vn-engine/script-draft-ipc.js), kontraknya di KONTRAK-DRAFT-VN.md.
//
// Ini bukan autosave. Yang dicadangkan potret isi editor lewat serializer yang sama
// dengan Simpan dan Undo, ke journal di direktori data aplikasi. script.json cuma
// berubah lewat tombol Simpan; draft yang dipulihkan masuk ke editor sebagai
// perubahan belum disimpan.
//
// Jendela yang bisa hilang: ketikan sesudah cadangan terakhir yang berhasil. Cadangan
// menunggu satu detik sesudah perubahan terakhir, paling lama lima detik selagi
// kreator terus mengetik, ditambah waktu tulis di main. Proses yang dibunuh di
// jendela itu kehilangan ketikan yang belum sempat dicadangkan.

(function () {
    'use strict';

    const DEBOUNCE_MS = 1000;
    const MAX_WAIT_MS = 5000;

    // Dokumen naskah yang sedang diikat ke layanan draft. Diganti objek baru tiap
    // chapter dimuat, dan setiap jawaban IPC memeriksa apakah objeknya masih sama
    // DAN token dokumen editor masih sama. Membuka ulang chapter yang sama pun
    // menghasilkan token baru (scriptEditor.js, _scriptDocRevision).
    let _doc = null;

    function docToken() {
        return typeof window._scriptDocRevision === 'function' ? window._scriptDocRevision() : null;
    }

    function isCurrent(doc) {
        return !!doc && doc === _doc && docToken() === doc.token;
    }

    function diskRevision() {
        return window._scriptDiskRevision === undefined ? null : window._scriptDiskRevision;
    }

    function notify(message, kind) {
        if (typeof showNotification === 'function') showNotification(message, kind || 'success');
    }

    function formatTime(iso) {
        const date = new Date(iso);
        if (Number.isNaN(date.getTime())) return 'waktu tidak diketahui';
        try {
            return date.toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'medium' });
        } catch (_) {
            return date.toISOString();
        }
    }

    function formatSize(bytes) {
        const mega = 1024 * 1024;
        return bytes >= mega
            ? (bytes / mega).toFixed(1).replace('.', ',') + ' MB'
            : (bytes / 1024).toFixed(1).replace('.', ',') + ' KB';
    }

    // ---- Status di header naskah ------------------------------------------

    let _statusEl = null;
    let _reviewBtn = null;

    function ensureStatus() {
        if (_statusEl && _statusEl.isConnected) return true;
        const anchor = document.getElementById('undo-script-btn');
        if (!anchor || !anchor.parentElement) return false;
        _statusEl = document.createElement('span');
        _statusEl.id = 'script-draft-status';
        _statusEl.setAttribute('role', 'status');
        _statusEl.setAttribute('aria-live', 'polite');
        _statusEl.title = 'Cadangan draft bukan penyimpanan. script.json baru berubah saat kamu menekan Simpan.';
        _statusEl.style.cssText = 'font-size:0.8em;color:#9a9a9a;margin-right:8px;align-self:center;';
        _reviewBtn = document.createElement('button');
        _reviewBtn.id = 'script-draft-review-btn';
        _reviewBtn.type = 'button';
        _reviewBtn.className = 'header-tool-btn';
        _reviewBtn.textContent = 'Tinjau draft';
        setShown(_reviewBtn, false);
        _reviewBtn.addEventListener('click', function () {
            if (_doc && _doc.offer && (_doc.state === 'awaiting' || _doc.state === 'held')) openDialog(_doc);
        });
        anchor.parentElement.insertBefore(_statusEl, anchor);
        anchor.parentElement.insertBefore(_reviewBtn, anchor);
        return true;
    }

    const STATUS_COLORS = { busy: '#9a9a9a', ok: '#1cccae', error: '#e74c3c', held: '#f5a623' };

    function setStatus(kind, text) {
        if (!ensureStatus()) return;
        _statusEl.textContent = text || '';
        _statusEl.dataset.kind = kind || '';
        _statusEl.style.color = STATUS_COLORS[kind] || '#9a9a9a';
        const reviewable = !!(_doc && _doc.offer && (_doc.state === 'awaiting' || _doc.state === 'held'));
        setShown(_reviewBtn, reviewable);
    }

    function showHeldStatus(doc) {
        if (doc.offer && doc.offer.unreadable) {
            setStatus('held', 'Cadangan otomatis ditahan: berkas draft lama chapter ini tidak dapat dibaca.');
        } else {
            setStatus('held', 'Cadangan otomatis ditahan: chapter ini punya draft lama yang belum diputuskan.');
        }
    }

    function reportRetention(retention) {
        if (!retention) return;
        const names = (list) => list.slice(0, 5).map(item => '"' + item.chapterName + '" (' + item.storyTitle + ')')
            .join(', ') + (list.length > 5 ? ', dan lainnya' : '');
        const parts = [];
        if (retention.expired && retention.expired.length) {
            parts.push(retention.expired.length + ' draft naskah dihapus karena tidak disentuh lebih dari ' +
                retention.retentionDays + ' hari: ' + names(retention.expired) + '.');
        }
        if (retention.pruned && retention.pruned.length) {
            parts.push(retention.pruned.length + ' draft naskah tertua dihapus karena jumlah draft melewati batas ' +
                retention.maxDocuments + ' dokumen: ' + names(retention.pruned) + '.');
        }
        if (retention.overLimit) {
            parts.push('Jumlah draft naskah masih melewati batas ' + retention.maxDocuments +
                ' dokumen karena sisanya sedang terbuka atau tidak dapat dibaca.');
        }
        if (!parts.length) return;
        const message = parts.join(' ');
        if (window.VN && VN.Toast && typeof VN.Toast.show === 'function') {
            VN.Toast.show(message, { type: 'info', duration: 12000 });
        } else {
            notify(message, 'success');
        }
    }

    // ---- Siklus dokumen ---------------------------------------------------

    function resetLocal() {
        const doc = _doc;
        _doc = null;
        if (doc) {
            clearTimeout(doc.timer);
            doc.timer = null;
        }
        closeDialog();
        if (_statusEl) setStatus('', '');
    }

    /** loadChapterScript mulai: dokumen lama berhenti dicadangkan dari sini. */
    function documentOpening() {
        resetLocal();
    }

    /** Editor melepas chapter tanpa memuat penggantinya. Draft-nya tetap di disk. */
    function documentClosing() {
        const doc = _doc;
        resetLocal();
        if (doc && doc.generation !== null) {
            ipcRenderer.invoke('script-draft:release', { generation: doc.generation }).catch(() => {});
        }
    }

    async function documentLoaded(info) {
        const storyTitle = info && info.storyTitle;
        const chapterName = info && info.chapterName;
        resetLocal();
        const doc = {
            token: docToken(),
            storyTitle,
            chapterName,
            generation: null,
            state: 'binding',
            offer: null,
            sequence: 0,
            discardedThrough: 0,
            lastWrittenHash: null,
            mayOwnDraft: false,
            timer: null,
            firstPendingAt: 0,
            inFlight: false,
            again: false,
            changedWhileBinding: false,
            maxBytes: 0,
            intent: 0,
            deciding: null
        };
        _doc = doc;

        let res;
        try {
            res = await ipcRenderer.invoke('script-draft:bind', {
                storyTitle, chapterName, sourceRevision: info && info.revision !== undefined ? info.revision : null
            });
        } catch (error) {
            res = { success: false, message: error && error.message };
        }
        if (!isCurrent(doc)) return;
        if (!res || !res.success) {
            doc.state = 'failed';
            setStatus('error', 'Cadangan draft tidak aktif untuk chapter ini: ' +
                ((res && res.message) || 'layanan draft tidak menjawab') + '.');
            return;
        }
        doc.generation = res.document.generation;
        doc.maxBytes = (res.limits && res.limits.maxBytes) || 0;
        reportRetention(res.retention);

        if (!res.draft) {
            doc.state = 'owner';
            if (doc.changedWhileBinding) schedule(doc);
            return;
        }
        doc.offer = res.draft;
        if (res.draft.unreadable) {
            doc.state = 'held';
            showHeldStatus(doc);
            openDialog(doc);
            return;
        }
        // Draft yang isinya sudah sama dengan naskah sumber tidak membawa apa pun
        // yang bisa hilang, jadi tidak perlu ditawarkan. Pembandingnya baseline
        // bersih editor (hash serializer yang sama), bukan isi kanvas detik ini.
        const baseline = typeof window._scriptBaselineHash === 'function' ? window._scriptBaselineHash() : null;
        const draftHash = typeof window._getScriptSnapshotHash === 'function'
            ? window._getScriptSnapshotHash(res.draft.content) : null;
        if (baseline !== null && draftHash !== null && baseline === draftHash) {
            doc.state = 'awaiting';
            await decide(doc, 'discard', { silent: true });
            return;
        }
        doc.state = 'awaiting';
        showHeldStatus(doc);
        openDialog(doc);
    }

    // ---- Pencadangan ------------------------------------------------------

    function noteChange() {
        const doc = _doc;
        if (!isCurrent(doc)) return;
        if (doc.state === 'binding') {
            doc.changedWhileBinding = true;
            return;
        }
        if (doc.state !== 'owner') return;
        schedule(doc);
    }

    function schedule(doc, delay) {
        const t = Date.now();
        if (!doc.firstPendingAt) doc.firstPendingAt = t;
        clearTimeout(doc.timer);
        const wait = delay !== undefined ? delay
            : Math.max(0, Math.min(DEBOUNCE_MS, doc.firstPendingAt + MAX_WAIT_MS - t));
        doc.timer = setTimeout(function () { flush(doc); }, wait);
    }

    function finishRequest(doc) {
        doc.inFlight = false;
        if (doc.again && isCurrent(doc)) {
            doc.again = false;
            schedule(doc, 0);
        }
    }

    function flush(doc) {
        doc.timer = null;
        if (!isCurrent(doc) || doc.state !== 'owner') return;
        if (doc.inFlight) {
            doc.again = true;
            return;
        }
        doc.firstPendingAt = 0;
        const captured = typeof window._captureScriptDraftSnapshot === 'function'
            ? window._captureScriptDraftSnapshot() : null;
        if (!captured) return;

        if (!captured.dirty) {
            // Editor kembali sama dengan naskah tersimpan (Undo sampai habis, atau
            // save barusan selesai): cadangan milik sesi ini tidak membawa apa-apa.
            if (!doc.mayOwnDraft) return;
            doc.inFlight = true;
            ipcRenderer.invoke('script-draft:clear', { generation: doc.generation, reason: 'clean' })
                .then(function (res) {
                    if (!isCurrent(doc)) return;
                    if (res && res.success) {
                        doc.mayOwnDraft = false;
                        doc.lastWrittenHash = null;
                        setStatus('', '');
                    } else {
                        handleFailure(doc, res);
                    }
                }, function (error) {
                    if (isCurrent(doc)) handleFailure(doc, { message: error && error.message });
                })
                .then(function () { finishRequest(doc); });
            return;
        }

        if (captured.hash === doc.lastWrittenHash) return;
        // Panjang teks JSON tidak pernah melebihi jumlah bytenya, jadi yang sudah
        // lewat batas di sini pasti ditolak main. Tidak perlu mengirimnya lewat IPC.
        if (doc.maxBytes && captured.hash.length > doc.maxBytes) {
            setStatus('error', 'Draft tidak dicadangkan karena ukurannya sekitar ' +
                formatSize(captured.hash.length) + ', melebihi batas cadangan ' +
                formatSize(doc.maxBytes) + '. Simpan naskah secara manual.');
            return;
        }

        const sequence = ++doc.sequence;
        doc.inFlight = true;
        setStatus('busy', 'Mencadangkan draft...');
        ipcRenderer.invoke('script-draft:write', {
            generation: doc.generation,
            sequence,
            sourceRevision: diskRevision(),
            content: captured.snapshot
        }).then(function (res) {
            // Jawaban untuk tulisan yang lahir sebelum kreator membuang perubahannya
            // tidak boleh mencap apa pun sebagai tercadangkan.
            if (!isCurrent(doc) || sequence <= doc.discardedThrough) return;
            if (res && res.success) {
                doc.lastWrittenHash = captured.hash;
                doc.mayOwnDraft = true;
                setStatus('ok', 'Draft dicadangkan ' + formatTime(res.savedAt) + '. Belum disimpan ke script.json.');
                reportRetention(res.retention);
            } else {
                handleFailure(doc, res);
            }
        }, function (error) {
            if (isCurrent(doc)) handleFailure(doc, { message: error && error.message });
        }).then(function () { finishRequest(doc); });
    }

    function handleFailure(doc, res) {
        const code = res && res.code;
        if (code === 'DRAFT_BERUBAH_DI_LUAR' || code === 'DRAFT_MENUNGGU_KEPUTUSAN' || code === 'DRAFT_DITAHAN') {
            doc.state = 'stopped';
        }
        setStatus('error', 'Draft belum dicadangkan: ' + ((res && res.message) || 'layanan draft tidak menjawab.'));
    }

    // ---- Simpan dan buang -------------------------------------------------

    /**
     * Dipanggil saveScriptChanges() SEBELUM payload dikumpulkan. Cadangan yang
     * sudah terkirim sampai titik ini isinya paling baru sama dengan payload, jadi
     * boleh diselesaikan begitu save sukses; yang terkirim sesudahnya bisa memuat
     * ketikan selama save dan harus tetap hidup.
     */
    function beforeSave() {
        const doc = _doc;
        if (!isCurrent(doc) || doc.generation === null) return null;
        return { doc, generation: doc.generation, upToSequence: doc.sequence };
    }

    function afterSave(mark, info) {
        const doc = mark && mark.doc;
        // Tidak digerbang `mayOwnDraft`: tulisan yang jawabannya belum tiba saat save
        // selesai tetap sudah diproses main lebih dulu, dan main yang tahu berkasnya.
        if (!isCurrent(doc) || doc.state !== 'owner') return;
        ipcRenderer.invoke('script-draft:settle', {
            generation: mark.generation,
            upToSequence: mark.upToSequence,
            baseRevision: info && info.baseRevision !== undefined ? info.baseRevision : null,
            savedRevision: info && info.savedRevision !== undefined ? info.savedRevision : null
        }).then(function (res) {
            if (!isCurrent(doc)) return;
            if (!res || !res.success) {
                handleFailure(doc, res);
                return;
            }
            if (res.removed) {
                doc.mayOwnDraft = false;
                doc.lastWrittenHash = null;
                setStatus('', '');
            }
            // Ketikan selama save (atau kebersihan baru sesudahnya) dinilai ulang
            // segera, bukan menunggu ketikan berikutnya.
            schedule(doc, 0);
        }, function (error) {
            if (isCurrent(doc)) handleFailure(doc, { message: error && error.message });
        });
    }

    /**
     * Kreator memilih membuang perubahan naskah (Buang & Lanjut, Keluar Tanpa
     * Simpan). Cadangan milik sesi ini ikut dibuang supaya perubahan itu tidak
     * ditawarkan lagi. Batas urutannya dikirim ke main: tulisan yang masih antre
     * dari sebelum keputusan ini ditolak di sana, tulisan dari ketikan sesudahnya
     * tetap diterima.
     */
    function discard() {
        const doc = _doc;
        if (!isCurrent(doc)) return;
        clearTimeout(doc.timer);
        doc.timer = null;
        doc.firstPendingAt = 0;
        doc.again = false;
        doc.discardedThrough = doc.sequence;
        doc.lastWrittenHash = null;
        doc.mayOwnDraft = false;
        // Draft yang ditunda atau tidak terbaca milik sesi lain, bukan bagian dari
        // perubahan yang barusan dibuang.
        if (doc.state !== 'owner' || doc.generation === null) return;
        setStatus('', '');
        ipcRenderer.invoke('script-draft:clear', {
            generation: doc.generation, reason: 'discard', upToSequence: doc.discardedThrough
        }).then(function (res) {
            if (!res || !res.success) {
                notify('Cadangan draft chapter "' + doc.chapterName + '" tidak dapat dibuang: ' +
                    ((res && res.message) || 'layanan draft tidak menjawab') +
                    ' Draft itu mungkin ditawarkan lagi saat chapter dibuka.', 'error');
            }
        }, function (error) {
            notify('Cadangan draft chapter "' + doc.chapterName + '" tidak dapat dibuang: ' +
                (error && error.message), 'error');
        });
    }

    // ---- Keputusan atas draft sesi lain ------------------------------------

    function askDecision(doc, offer, decision) {
        return ipcRenderer.invoke('script-draft:decide', {
            generation: doc.generation,
            token: offer.token,
            decision,
            currentRevision: diskRevision()
        }).catch(function (error) {
            return { success: false, message: error && error.message };
        });
    }

    function editorHash() {
        const captured = typeof window._captureScriptDraftSnapshot === 'function'
            ? window._captureScriptDraftSnapshot() : null;
        return captured && !captured.dirty ? captured.hash : null;
    }

    async function decide(doc, decision, opts) {
        const offer = doc.offer;
        if (!offer || doc.deciding) return false;
        // Maksud kreator saat tombol ditekan. Menunda (tombol atau Esc) menaikkannya,
        // dan jawaban pemulihan yang tiba sesudah itu tidak lagi punya izin memasang.
        const intent = ++doc.intent;
        // Isi editor saat pemulihan diminta: harus naskah sumber yang belum disentuh.
        // Dibandingkan lagi di batas pemasangan, karena selama jawaban ditunggu isi
        // editor bisa berubah lewat jalan apa pun (ketikan, Undo, shortcut, kode).
        const sourceHash = decision === 'restore' ? editorHash() : null;
        if (decision === 'restore' && sourceHash === null) {
            showDialogError('Naskah di editor sudah kamu ubah sejak dibuka. Simpan atau buang perubahan itu ' +
                'dulu sebelum memulihkan draft, supaya tidak ada yang tertimpa.');
            return false;
        }
        doc.deciding = decision;
        setDialogBusy(true);
        const res = await askDecision(doc, offer, decision);
        doc.deciding = null;
        // Jawaban basi: dokumen sudah berganti atau keputusan lain sudah menang.
        // Tidak ada yang dipasang ke editor, dan dialog dokumen lain tidak disentuh.
        if (!isCurrent(doc) || doc.offer !== offer) return false;
        if (_dialogDoc === doc) setDialogBusy(false);
        if (!res || !res.success) {
            // Main yang memutuskan konflik, bukan tebakan renderer atas revisinya.
            if (res && res.code === 'KONFLIK_REVISI_SUMBER') offer.conflict = true;
            if (doc.intent !== intent) return false;
            if (_dialogDoc !== doc) {
                showHeldStatus(doc);
                openDialog(doc);
            } else {
                renderDialog(doc);
            }
            showDialogError((res && res.message) || 'Keputusan atas draft tidak dapat dijalankan.');
            return false;
        }

        if (decision === 'restore') return installRestored(doc, offer, intent, sourceHash);
        doc.offer = null;
        doc.state = 'owner';
        closeDialog();
        setStatus('', '');
        if (!(opts && opts.silent)) {
            notify(decision === 'set-aside'
                ? 'Berkas draft yang tidak terbaca dipindahkan ke nama lain di folder draft. Cadangan otomatis berjalan lagi.'
                : 'Draft chapter "' + doc.chapterName + '" dibuang.', 'success');
        }
        if (doc.changedWhileBinding) schedule(doc);
        return true;
    }

    /**
     * Batas pemasangan pemulihan. Maksud, dokumen, revisi, dan isi editor diperiksa
     * ulang di task yang sama dengan pemasangannya, jadi tidak ada celah di antara
     * pemeriksaan dan penggantian kanvas.
     *
     * Draft yang tidak dipasang meninggalkan semuanya apa adanya: ketikan baru tetap
     * di editor, main belum menyerahkan berkas draft (fase `restore` cuma memeriksa),
     * jadi konteksnya tetap menahan cadangan dan draft lama tidak tertimpa.
     */
    async function installRestored(doc, offer, intent, sourceHash) {
        if (doc.intent !== intent) return false;
        let refusal = null;
        if (isConflict(doc)) {
            refusal = 'script.json chapter ini berubah selagi pemulihan diproses, jadi draft tidak dipasang.';
        } else if (editorHash() !== sourceHash) {
            refusal = 'Naskah di editor berubah selagi pemulihan diproses, jadi draft tidak dipasang. ' +
                'Perubahanmu tetap di editor dan draft lama tetap tersimpan.';
        } else if (typeof window._applyRecoveredScriptDraft !== 'function'
            || window._applyRecoveredScriptDraft(offer.content) !== true) {
            refusal = 'Draft tidak dapat dipasang ke editor. Berkas draft dibiarkan apa adanya.';
        }
        if (refusal) {
            showHeldStatus(doc);
            if (_dialogDoc !== doc) openDialog(doc); else renderDialog(doc);
            showDialogError(refusal);
            return false;
        }

        doc.offer = null;
        doc.state = 'adopting';
        closeDialog();
        setStatus('busy', 'Draft dipulihkan ke editor. Menyerahkan berkas draft ke sesi ini...');
        const res = await askDecision(doc, offer, 'restore-applied');
        // Draft sudah terpasang; kalau dokumennya sudah berganti, tidak ada lagi
        // yang perlu diserahkan ke sesi ini.
        if (!isCurrent(doc)) return true;
        if (!res || !res.success) {
            doc.state = 'stopped';
            setStatus('error', 'Draft sudah dipulihkan ke editor, tetapi berkas draft lamanya tidak dapat ' +
                'diambil alih: ' + ((res && res.message) || 'layanan draft tidak menjawab.') +
                ' Cadangan otomatis dihentikan; simpan naskah secara manual.');
            return true;
        }
        doc.state = 'owner';
        doc.mayOwnDraft = true;
        doc.lastWrittenHash = null;
        setStatus('ok', 'Draft dipulihkan ke editor. Perubahan ini belum disimpan; tekan Simpan untuk menulisnya ke script.json.');
        notify('Draft chapter "' + doc.chapterName + '" dipulihkan sebagai perubahan yang belum disimpan.', 'success');
        schedule(doc);
        return true;
    }

    // Menunda tidak perlu ke main: konteksnya di sana sudah menahan tulisan baru
    // sampai ada keputusan, dan tidak ada yang berubah di disk. Menunda selagi
    // jawaban pemulihan ditunggu juga membatalkan maksud memulihkan.
    function defer(doc) {
        doc.intent++;
        closeDialog();
        if (isCurrent(doc)) showHeldStatus(doc);
    }

    // ---- Dialog -----------------------------------------------------------

    let _dialog = null;
    let _dialogDoc = null;
    const dialogEl = (id) => document.getElementById(id);

    // Atribut `hidden` saja tidak menyembunyikan apa pun begitu elemennya membawa
    // `display` inline atau dari kelas CSS: aturan bawaan `[hidden]` kalah. Overlay
    // yang "tertutup" dulu tetap `display:flex`, menutupi dan menelan klik editor.
    // Jadi display-nya yang diatur; `hidden` tetap dipasang untuk pembaca layar.
    function setShown(el, visible, display) {
        if (!el) return;
        el.hidden = !visible;
        el.style.display = visible ? (display || '') : 'none';
    }

    function isShown(el) {
        return !!el && !el.hidden && el.style.display !== 'none';
    }

    function ensureDialog() {
        if (_dialog && _dialog.isConnected) return _dialog;
        const overlay = document.createElement('div');
        overlay.id = 'script-draft-dialog';
        overlay.setAttribute('role', 'dialog');
        overlay.setAttribute('aria-modal', 'true');
        overlay.setAttribute('aria-labelledby', 'script-draft-title');
        overlay.setAttribute('aria-describedby', 'script-draft-body');
        overlay.style.cssText = 'position:fixed;inset:0;z-index:7000;background:rgba(0,0,0,0.6);' +
            'align-items:center;justify-content:center;';
        setShown(overlay, false);
        const box = document.createElement('div');
        box.style.cssText = 'background:#202020;color:#e0e0e0;border:1px solid #333;border-radius:10px;' +
            'max-width:560px;width:90%;padding:20px 22px;box-shadow:0 8px 30px rgba(0,0,0,0.6);';
        const title = document.createElement('h3');
        title.id = 'script-draft-title';
        title.style.cssText = 'margin:0 0 10px;font-size:1.05em;color:#fff;';
        const body = document.createElement('p');
        body.id = 'script-draft-body';
        body.style.cssText = 'margin:0 0 8px;line-height:1.5;';
        const detail = document.createElement('p');
        detail.id = 'script-draft-detail';
        detail.style.cssText = 'margin:0 0 8px;line-height:1.5;color:#b0b0b0;font-size:0.92em;';
        const error = document.createElement('p');
        error.id = 'script-draft-error';
        error.setAttribute('role', 'alert');
        error.style.cssText = 'margin:0 0 8px;color:#e74c3c;font-size:0.92em;';
        const actions = document.createElement('div');
        actions.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;margin-top:12px;';
        const button = (id, text) => {
            const b = document.createElement('button');
            b.id = id;
            b.type = 'button';
            b.textContent = text;
            b.style.cssText = 'padding:6px 14px;border-radius:5px;border:1px solid #555;background:transparent;' +
                'color:#ddd;cursor:pointer;';
            actions.appendChild(b);
            return b;
        };
        const restore = button('script-draft-restore', 'Pulihkan');
        restore.style.borderColor = '#1cccae';
        restore.style.color = '#1cccae';
        const later = button('script-draft-defer', 'Simpan untuk nanti');
        const remove = button('script-draft-discard', 'Buang draft');
        const setAside = button('script-draft-set-aside', 'Sisihkan berkas');

        restore.addEventListener('click', function () { onRestore(); });
        later.addEventListener('click', function () { if (_dialogDoc) defer(_dialogDoc); });
        remove.addEventListener('click', function () { if (_dialogDoc) decide(_dialogDoc, 'discard'); });
        setAside.addEventListener('click', function () { if (_dialogDoc) decide(_dialogDoc, 'set-aside'); });
        // Esc sama dengan menunda: tidak ada jalan pintas keyboard yang memulihkan
        // atau membuang draft tanpa tombol yang menyebutnya.
        overlay.addEventListener('keydown', function (event) {
            if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                if (_dialogDoc) defer(_dialogDoc);
            }
        });

        box.appendChild(title);
        box.appendChild(body);
        box.appendChild(detail);
        box.appendChild(error);
        box.appendChild(actions);
        overlay.appendChild(box);
        document.body.appendChild(overlay);
        _dialog = overlay;
        return overlay;
    }

    // Revisi yang dipegang editor bisa bergeser sesudah draft ditawarkan (kreator
    // menunda lalu menyimpan naskah), jadi dinilai ulang tiap dialog digambar.
    function isConflict(doc) {
        const offer = doc.offer;
        return !!offer && !offer.unreadable && (offer.conflict === true || offer.sourceRevision !== diskRevision());
    }

    function renderDialog(doc) {
        const offer = doc.offer;
        const place = 'Chapter "' + doc.chapterName + '" pada novel "' + doc.storyTitle + '"';
        const show = (id, visible) => setShown(dialogEl(id), visible);
        if (offer.unreadable) {
            dialogEl('script-draft-title').textContent = 'Cadangan draft tidak dapat dibaca';
            dialogEl('script-draft-body').textContent = place + ' punya berkas cadangan draft yang tidak dapat ' +
                'dibaca: ' + offer.unreadable.message + ' Naskah dibuka dari script.json seperti biasa, dan berkas ' +
                'itu tidak dihapus.';
            dialogEl('script-draft-detail').textContent = 'Selama berkas itu masih ada, cadangan otomatis chapter ' +
                'ini ditahan supaya tidak menimpanya. Sisihkan berkas memindahkannya ke nama lain di folder draft ' +
                'tanpa menghapusnya.';
            show('script-draft-restore', false);
            show('script-draft-discard', false);
            show('script-draft-set-aside', !!offer.token);
            return;
        }
        const when = formatTime(offer.updatedAt);
        show('script-draft-set-aside', false);
        show('script-draft-discard', true);
        if (isConflict(doc)) {
            dialogEl('script-draft-title').textContent = 'Draft naskah bertabrakan dengan perubahan di disk';
            dialogEl('script-draft-body').textContent = place + ' punya draft yang dicadangkan ' + when +
                ' (' + offer.entryCount + ' entri), tetapi script.json chapter ini sudah berubah sesudahnya.';
            dialogEl('script-draft-detail').textContent = 'Memulihkan draft sekarang akan menimpa perubahan itu ' +
                'tanpa penggabungan, jadi pemulihan untuk keadaan ini belum tersedia. Draft dan script.json ' +
                'dibiarkan apa adanya. Simpan untuk nanti mempertahankan draft; Buang draft menghapusnya.';
            show('script-draft-restore', false);
            return;
        }
        dialogEl('script-draft-title').textContent = 'Draft naskah yang belum disimpan ditemukan';
        dialogEl('script-draft-body').textContent = place + ' punya draft yang dicadangkan ' + when +
            ' (' + offer.entryCount + ' entri) dan belum disimpan ke script.json.';
        dialogEl('script-draft-detail').textContent = 'Pulihkan memasang draft di editor sebagai perubahan yang ' +
            'belum disimpan; script.json baru berubah setelah kamu menekan Simpan. Simpan untuk nanti membuka ' +
            'naskah tersimpan dan mempertahankan draft.';
        show('script-draft-restore', true);
    }

    function openDialog(doc) {
        ensureDialog();
        _dialogDoc = doc;
        showDialogError('');
        renderDialog(doc);
        setDialogBusy(false);
        setShown(_dialog, true, 'flex');
        // Fokus bawaan pada pilihan yang tidak mengubah apa pun.
        const later = dialogEl('script-draft-defer');
        if (later && typeof later.focus === 'function') later.focus();
    }

    function closeDialog() {
        _dialogDoc = null;
        if (_dialog) setShown(_dialog, false);
    }

    function showDialogError(text) {
        const el = dialogEl('script-draft-error');
        if (el) el.textContent = text || '';
    }

    // Simpan untuk nanti tetap bisa ditekan selagi jawaban ditunggu, sama dengan Esc:
    // itu satu-satunya pilihan yang tidak mengubah apa pun, dan ia membatalkan
    // pemasangan pemulihan yang jawabannya belum tiba.
    function setDialogBusy(busy) {
        if (!_dialog) return;
        _dialog.querySelectorAll('button').forEach(function (b) {
            b.disabled = !!busy && b.id !== 'script-draft-defer';
        });
    }

    function onRestore() {
        const doc = _dialogDoc;
        if (!doc || !isCurrent(doc)) {
            closeDialog();
            return;
        }
        if (isConflict(doc)) {
            renderDialog(doc);
            return;
        }
        // Isi editor yang sudah berubah ditolak di decide(), dengan pemeriksaan yang
        // sama yang diulang di batas pemasangan.
        decide(doc, 'restore');
    }

    // ---- Permukaan untuk modul lain ---------------------------------------

    window._scriptDraftDocumentOpening = documentOpening;
    window._scriptDraftDocumentLoaded = documentLoaded;
    window._scriptDraftDocumentClosing = documentClosing;
    window._scriptDraftNoteChange = noteChange;
    window._scriptDraftBeforeSave = beforeSave;
    window._scriptDraftAfterSave = afterSave;
    window._scriptDraftDiscard = discard;
    // Proyeksi baca-saja untuk test dan smoke; bukan pintu mutasi.
    window._scriptDraftState = function () {
        const doc = _doc;
        return doc ? {
            storyTitle: doc.storyTitle,
            chapterName: doc.chapterName,
            generation: doc.generation,
            state: doc.state,
            hasOffer: !!doc.offer,
            sequence: doc.sequence,
            mayOwnDraft: doc.mayOwnDraft,
            pending: !!doc.timer || doc.inFlight,
            status: _statusEl ? _statusEl.textContent : '',
            statusKind: _statusEl ? _statusEl.dataset.kind || '' : '',
            deciding: doc.deciding,
            dialogOpen: isShown(_dialog)
        } : null;
    };
})();
