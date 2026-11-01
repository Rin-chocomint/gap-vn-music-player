// === assetReferencePanel.js ===
// Panel "Alihkan rujukan aset" (VN-07 C3F): kreator memilih aset pengganti yang
// SUDAH ada, meninjau daftar perubahan, lalu menerapkannya lewat persetujuan yang
// diminta main. Plus riwayat (Undo transaksi sendiri) dan pemulihan transaksi
// tertunda. Media tidak pernah dipindah, diganti, atau dihapus dari sini.
//
// Panel ini cuma pemilih dan penampil. Rencana penuh, persetujuan, token Undo, dan
// penulisan dipegang main (asset-reference-editor-ipc.js); yang dikirim ke sana
// cuma pilihan aset, handle yang diterbitkan main, dan potret keadaan editor.
// Potret itu bukan bukti bersih: main mencocokkannya dengan journal draft naskah.
//
// Selama operasi tulis berjalan, editor dibekukan dan hold dokumen produk dipasang
// (pola panel overlay terjemahan): simpan, dialog draft, dan perpindahan view
// tertahan, jadi hasilnya tidak jatuh ke editor yang sudah bukan pemiliknya.

(function initAssetReferencePanel() {
    'use strict';

    const STYLE = `
        .asset-reference-content {
            background: #1b1b1f; color: #ddd; max-width: 820px; width: 92vw; max-height: 86vh;
            display: flex; flex-direction: column; gap: 10px; padding: 20px 24px;
        }
        .asset-reference-content:focus { outline: none; }
        .asset-reference-header { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; }
        .asset-reference-header h3 { margin: 0 0 4px; color: #fff; }
        .asset-reference-close { background: none; border: none; color: #aaa; font-size: 1.4em; cursor: pointer; }
        .asset-reference-close:disabled { opacity: 0.4; cursor: default; }
        .asset-reference-body { overflow-y: auto; display: flex; flex-direction: column; gap: 12px; }
        .asset-reference-note { font-size: 0.85em; color: #999; margin: 0; }
        .asset-reference-status { margin: 0; padding: 8px 10px; border-radius: 6px; background: #24242a; }
        .asset-reference-status[data-state="error"] { background: #3a1f1f; color: #f2b8b5; }
        .asset-reference-status[data-state="held"] { background: #3a321c; color: #f1d58a; }
        .asset-reference-status[data-state="done"] { background: #1e3326; color: #b6e3c1; }
        .asset-reference-section h4 { margin: 4px 0; font-size: 0.9em; color: #ccc; }
        .asset-reference-section ul { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 6px; }
        .asset-reference-section li { font-size: 0.85em; line-height: 1.4; }
        .asset-reference-doc { font-family: monospace; color: #e6e6e6; }
        .asset-reference-detail { color: #aaa; }
        .asset-reference-row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
        .asset-reference-targets {
            max-height: 180px; overflow-y: auto; display: flex; flex-direction: column; gap: 4px;
            border: 1px solid #333; border-radius: 4px; padding: 6px 8px; margin-bottom: 6px;
        }
        .asset-reference-target { font-family: monospace; font-size: 0.85em; cursor: pointer; }
        .asset-reference-blocker { color: #f2b8b5; }
        .asset-reference-hold { color: #f1d58a; }
        .asset-reference-actions { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
        .asset-reference-actions button, .asset-reference-row button, .asset-reference-section button {
            padding: 4px 10px; border-radius: 4px; border: 1px solid #555; background: #2c2c33; color: #eee; cursor: pointer;
        }
        .asset-reference-actions button:disabled, .asset-reference-row button:disabled,
        .asset-reference-section button:disabled { opacity: 0.45; cursor: default; }
        #asset-reference-apply { background: #2d5a3a; border-color: #3f7a50; }
    `;

    const OUTCOME_STATE = {
        berhasil: 'done', dipulihkan: 'done', dibatalkan: 'idle', ditahan: 'held', basi: 'held',
        konflik: 'error', 'perlu-recovery': 'error', dikembalikan: 'error', ditolak: 'error',
        'tidak-dapat-dipastikan': 'error'
    };
    const PENDING_STATE_LABEL = {
        'not-applied': 'belum ada dokumen yang berubah',
        'partially-applied': 'sebagian dokumen sudah berubah',
        'fully-applied': 'semua dokumen sudah berubah, tetapi transaksinya belum tercatat selesai',
        conflict: 'ada dokumen yang isinya bukan sebelum maupun sesudah transaksi',
        unknown: 'keadaannya tidak dapat dipastikan'
    };

    let overlay = null;
    let bindSeq = 0;
    let requestSeq = 0;
    // Konteks dari main: novel + generasi. Diganti setiap panel dibuka.
    let bound = null;
    let mode = 'replace';
    let view = null;
    let busy = null;
    // Dokumen yang tidak dimuat ulang sesudah commit (ketikan muncul di tengah
    // operasi, atau loader gagal). Menahan operasi berikutnya sampai dibuka ulang.
    let reloadRequired = null;

    function el(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined && text !== null) node.textContent = text;
        return node;
    }

    function editing() {
        return window.currentlyEditing || {};
    }

    function invoke(channel, payload) {
        return Promise.resolve()
            .then(() => ipcRenderer.invoke(channel, payload))
            .catch(error => ({ success: false, outcome: 'ditolak',
                message: error && error.message ? error.message : String(error), issues: [] }));
    }

    function documentsApi() {
        return typeof VN !== 'undefined' && VN.Documents && typeof VN.Documents.holdForTransaction === 'function'
            ? VN.Documents : null;
    }

    // ---- Keadaan editor -----------------------------------------------------

    function flag(name) {
        const check = window[name];
        if (typeof check !== 'function') return null;
        try { return !!check(); } catch (_) { return null; }
    }

    // Potret murni: `_scriptDocumentState()` tidak menyinkronkan kanvas. `pending`
    // (ketikan yang belum masuk dokumen) dihitung kotor oleh main.
    function scriptState() {
        if (typeof window._scriptDocumentState !== 'function') return null;
        try {
            const s = window._scriptDocumentState();
            return s ? { open: !!s.open, dirty: !!s.dirty, pending: !!s.pending,
                generation: s.generation, revision: s.revision === undefined ? null : s.revision } : null;
        } catch (_) {
            return null;
        }
    }

    // Hold yang dipasang operasi panel ini sendiri bukan "transaksi lain". Potret sebelum
    // operasi diambil sebelum hold dipasang; jawaban flush main (VN-07 C3G) diambil
    // selagi hold-nya terpasang, jadi hold itu dikecualikan di sini.
    function ownHoldActive() {
        const docs = documentsApi();
        return !!(busy && busy.hold && docs && docs._transactionHold === busy.hold);
    }

    function editorState() {
        const docs = documentsApi();
        const script = scriptState();
        let held = null;
        if (docs) {
            try { held = !!docs.transactionHold() && !ownHoldActive(); } catch (_) { held = null; }
        }
        return {
            novelTitle: editing().novel || null,
            chapter: editing().chapter || null,
            script: script ? { open: script.open, dirty: script.dirty, pending: script.pending } : null,
            translationDirty: flag('_translationIsDirty'),
            manifestDirty: flag('_manifestIsDirty'),
            profileDirty: flag('_profileIsDirty'),
            saving: docs ? !!docs._saveAllPromise : null,
            transactionHold: held,
            reloadRequired: !!reloadRequired
        };
    }

    function freezeEditor(on) {
        const screen = document.getElementById('editor-main-screen');
        if (!screen) return;
        screen.inert = on;
        screen.classList.toggle('rename-operation-busy', on);
    }

    // Laporan sesi dokumen untuk main: beku = hold operasi ini yang aktif dan layar
    // editor inert. Itu klaim renderer, bukan bukti; main memakainya cuma untuk menahan.
    function sessionAck() {
        const session = window.VNEditorSession;
        if (!session) return null;
        const screen = document.getElementById('editor-main-screen');
        return session.ack(ownHoldActive() && !!screen && screen.inert === true);
    }

    if (window.VNEditorSession) {
        window.VNEditorSession.provideState(() => ({ editorState: editorState(), session: sessionAck() }));
    }

    function beginBusy(kind) {
        const docs = documentsApi();
        busy = { kind, hold: docs ? docs.holdForTransaction('Perubahan rujukan aset sedang diterapkan. Tunggu sampai selesai.') : null };
        freezeEditor(true);
        renderControls();
    }

    // Loader naskah produk berpindah view sendiri; pemegang hold membuka perpindahan
    // view untuk fase muat ulang saja. Simpan dan dialog draft tetap tertahan.
    function busyReloading() {
        const docs = documentsApi();
        if (busy && busy.hold && docs && typeof docs.allowViewSwitch === 'function') docs.allowViewSwitch(busy.hold, true);
    }

    function endBusy() {
        const docs = documentsApi();
        if (busy && busy.hold && docs) docs.releaseTransactionHold(busy.hold);
        busy = null;
        freezeEditor(false);
        renderControls();
    }

    // ---- Kerangka -----------------------------------------------------------

    function ensureOverlay() {
        if (overlay && overlay.isConnected) return overlay;
        if (!document.getElementById('asset-reference-style')) {
            const style = el('style');
            style.id = 'asset-reference-style';
            style.textContent = STYLE;
            document.head.appendChild(style);
        }
        overlay = el('div', 'modal-overlay');
        overlay.id = 'asset-reference-dialog';
        overlay.setAttribute('role', 'dialog');
        overlay.setAttribute('aria-modal', 'true');
        overlay.setAttribute('aria-labelledby', 'asset-reference-title');
        overlay.hidden = true;
        overlay.style.display = 'none';

        const content = el('div', 'modal-content asset-reference-content');
        // Bisa difokus lewat skrip, tidak masuk urutan Tab: tempat fokus mendarat bila
        // kontrol yang tadi difokus hilang karena render ulang (lihat keepFocusInside).
        content.tabIndex = -1;
        const header = el('div', 'asset-reference-header');
        const heading = el('div');
        const title = el('h3', null, 'Alihkan rujukan aset');
        title.id = 'asset-reference-title';
        heading.appendChild(title);
        heading.appendChild(el('div', 'asset-reference-note asset-reference-subtitle'));
        const closeBtn = el('button', 'asset-reference-close', '×');
        closeBtn.type = 'button';
        closeBtn.title = 'Tutup';
        closeBtn.setAttribute('aria-label', 'Tutup');
        closeBtn.addEventListener('click', close);
        header.appendChild(heading);
        header.appendChild(closeBtn);
        content.appendChild(header);
        content.appendChild(el('div', 'asset-reference-body'));
        overlay.appendChild(content);
        overlay.addEventListener('click', (event) => {
            if (event.target === overlay) close();
        });
        // Esc ditelan di sini: shortcut editor tidak boleh ikut bereaksi di balik panel.
        overlay.addEventListener('keydown', (event) => {
            if (event.key !== 'Escape') return;
            event.stopPropagation();
            close();
        });
        overlay.addEventListener('click', onAction);
        overlay.addEventListener('change', onChange);
        document.body.appendChild(overlay);
        return overlay;
    }

    function setShown(shown) {
        overlay.hidden = !shown;
        // modal-overlay membawa display:flex dari CSS; hidden saja tidak menyembunyikannya.
        overlay.style.display = shown ? 'flex' : 'none';
        overlay.classList.toggle('visible', shown);
    }

    function body() {
        return overlay.querySelector('.asset-reference-body');
    }

    function setStatus(text, state) {
        if (!view) return;
        view.status = { text, state: state || 'idle' };
        const node = overlay && overlay.querySelector('.asset-reference-status');
        if (!node) return;
        node.textContent = text;
        node.dataset.state = state || 'idle';
    }

    function section(id, titleText) {
        const wrap = el('div', 'asset-reference-section');
        wrap.id = id;
        if (titleText) wrap.appendChild(el('h4', null, titleText));
        return wrap;
    }

    function button(id, text, attrs) {
        const node = el('button', null, text);
        node.type = 'button';
        if (id) node.id = id;
        Object.keys(attrs || {}).forEach(name => node.setAttribute(name, attrs[name]));
        return node;
    }

    // ---- Fokus --------------------------------------------------------------

    // Esc ditangani listener overlay, dan keyboard sungguhan mengirimnya ke elemen
    // yang sedang fokus. Klik mouse memfokuskan tombol yang diklik; render ulang
    // membuang tombol itu, dan fokus jatuh ke body, di luar overlay. Sejak itu Esc
    // tidak pernah sampai ke listener dan panel tidak bisa ditutup dari keyboard.
    // Loader naskah yang memuat ulang editor juga tidak boleh membawa fokus keluar
    // selama panel modal ini terbuka.
    function focusKeyOf(node) {
        if (!overlay || !node || !overlay.contains(node)) return null;
        if (node.id) return { id: node.id };
        if (node.name === 'asset-reference-target') return { radio: node.value };
        if (node.dataset && node.dataset.action) return { action: node.dataset.action, transactionId: node.dataset.transactionId };
        return null;
    }

    function nodeOfFocusKey(key) {
        if (!key) return null;
        if (key.id) return document.getElementById(key.id);
        const nodes = key.radio !== undefined
            ? [...overlay.querySelectorAll('input[name="asset-reference-target"]')].filter(node => node.value === key.radio)
            : [...overlay.querySelectorAll('[data-action]')].filter(node => node.dataset.action === key.action
                && node.dataset.transactionId === key.transactionId);
        return nodes[0] || null;
    }

    function keepFocusInside(key) {
        if (!overlay || overlay.hidden) return;
        const active = document.activeElement;
        if (active && overlay.contains(active) && !active.disabled && !key) return;
        const wanted = nodeOfFocusKey(key);
        const target = wanted && overlay.contains(wanted) && !wanted.disabled
            ? wanted : overlay.querySelector('.asset-reference-content');
        if (target && typeof target.focus === 'function') target.focus({ preventScroll: true });
    }

    // ---- Render -------------------------------------------------------------

    function render() {
        if (!overlay || !view) return;
        const focusKey = focusKeyOf(document.activeElement);
        overlay.querySelector('.asset-reference-subtitle').textContent = mode === 'replace'
            ? 'Novel "' + view.novel + '" · aset asal ' + view.source
            : 'Novel "' + view.novel + '" · riwayat dan pemulihan';
        overlay.querySelector('#asset-reference-title').textContent = mode === 'replace'
            ? 'Alihkan rujukan aset' : 'Riwayat rujukan aset';
        const root = body();
        root.textContent = '';
        root.appendChild(el('p', 'asset-reference-note', 'Rujukan di naskah, terjemahan legacy, metadata novel, dan ' +
            'Struktur Chapter dialihkan ke aset lain yang sudah ada. Berkas media tidak dipindah, diganti, atau ' +
            'dihapus. Semua perubahan dibaca dari berkas yang tersimpan di disk.'));
        const status = el('p', 'asset-reference-status', view.status ? view.status.text : '');
        status.dataset.state = view.status ? view.status.state : 'idle';
        status.setAttribute('role', 'status');
        root.appendChild(status);
        renderPending(root);
        if (mode === 'replace') {
            renderForm(root);
            renderPreview(root);
        }
        renderResult(root);
        renderHistory(root);
        renderControls();
        keepFocusInside(focusKey);
    }

    function renderPending(root) {
        const info = view.info;
        if (!info) return;
        const items = info.pending || [];
        const unknown = info.unknownOwner || [];
        if (!items.length && !unknown.length && info.discovery && info.discovery.ok) return;
        const wrap = section('asset-reference-pending', 'Transaksi tertunda');
        wrap.appendChild(el('p', 'asset-reference-note', 'Transaksi di bawah belum selesai. Selama tertunda, penulisan ' +
            'dokumen novel yang disentuhnya ditahan. Pemulihan mengembalikan dokumen yang masih berisi perubahannya ke isi ' +
            'sebelum transaksi; dokumen yang sudah diubah dengan cara lain tidak ditimpa.'));
        const list = el('ul');
        items.forEach((item) => {
            const li = el('li');
            li.appendChild(el('span', 'asset-reference-doc', item.transactionId));
            li.appendChild(el('div', 'asset-reference-detail', (item.operation === 'undo-replace-reference'
                ? 'Undo rujukan aset' : 'Pengalihan rujukan aset') + ': ' + (PENDING_STATE_LABEL[item.state] || item.state) + '.'));
            (item.messages || []).forEach(message => li.appendChild(el('div', 'asset-reference-detail', message)));
            li.appendChild(button(null, 'Pulihkan…', { 'data-action': 'recover', 'data-transaction-id': item.transactionId }));
            list.appendChild(li);
        });
        unknown.forEach((item) => {
            const li = el('li', 'asset-reference-hold');
            li.appendChild(el('span', 'asset-reference-doc', item.transactionId));
            li.appendChild(el('div', null, 'Pemilik transaksi ini tidak dapat dipastikan, jadi penulisan semua novel ditahan. ' +
                'Ia tidak dapat dipulihkan dari panel novel mana pun; periksa folder artefaknya secara manual.'));
            (item.messages || []).forEach(message => li.appendChild(el('div', 'asset-reference-detail', message)));
            list.appendChild(li);
        });
        if (info.discovery && !info.discovery.ok) {
            const li = el('li', 'asset-reference-hold', 'Keadaan transaksi aset tidak dapat diperiksa, jadi penulisan ditahan.');
            (info.discovery.messages || []).forEach(message => li.appendChild(el('div', 'asset-reference-detail', message)));
            list.appendChild(li);
        }
        wrap.appendChild(list);
        root.appendChild(wrap);
    }

    // Daftar radio, bukan <select>: popup select di Electron hidup di widget native
    // terpisah, dan pilihan di dalamnya tidak bisa dibuktikan lewat hit testing.
    function renderForm(root) {
        const wrap = section('asset-reference-form', 'Aset pengganti');
        if (!view.targets) {
            wrap.appendChild(el('p', 'asset-reference-note', 'Memuat daftar aset…'));
        } else if (view.targets.length === 0) {
            wrap.appendChild(el('p', 'asset-reference-note', 'Tidak ada aset lain dengan jenis yang sama di novel ini. ' +
                'Tambahkan dulu aset penggantinya lewat pengelola aset.'));
        } else {
            const box = el('div', 'asset-reference-targets');
            box.id = 'asset-reference-targets';
            box.setAttribute('role', 'radiogroup');
            box.setAttribute('aria-label', 'Aset pengganti');
            view.targets.forEach((item) => {
                const label = el('label', 'asset-reference-target');
                const input = el('input');
                input.type = 'radio';
                input.name = 'asset-reference-target';
                input.value = item.relativePath;
                input.checked = item.relativePath === view.target;
                label.appendChild(input);
                label.appendChild(document.createTextNode(' ' + item.relativePath));
                box.appendChild(label);
            });
            wrap.appendChild(box);
        }
        const row = el('div', 'asset-reference-row');
        row.appendChild(button('asset-reference-review', 'Tinjau perubahan'));
        wrap.appendChild(row);
        root.appendChild(wrap);
    }

    function changeLine(change) {
        const parts = [];
        if (typeof change.entryIndex === 'number') parts.push('entri ke-' + (change.entryIndex + 1) +
            (change.entryId ? ' (' + change.entryId + ')' : ''));
        parts.push(change.fieldPath);
        return parts.join(' · ') + ': ' + JSON.stringify(change.before) + ' → ' + JSON.stringify(change.after);
    }

    function renderPreview(root) {
        const res = view.preview;
        if (!res) return;
        const preview = res.preview;
        const wrap = section('asset-reference-preview', 'Daftar perubahan');
        const changed = preview.documents.filter(doc => doc.status === 'changed');
        const fields = changed.reduce((sum, doc) => sum + doc.changes.length, 0);
        wrap.appendChild(el('p', 'asset-reference-summary', preview.status === 'reviewable'
            ? fields + ' rujukan di ' + changed.length + ' dokumen akan dialihkan dari "' + preview.source + '" ke "' +
              preview.target + '".'
            : 'Rencana ini tertahan dan tidak dapat diterapkan sampai penahannya diselesaikan.'));
        const docs = el('ul');
        preview.documents.filter(doc => doc.status !== 'unchanged').forEach((doc) => {
            const li = el('li');
            li.appendChild(el('span', 'asset-reference-doc', doc.document));
            if (doc.status !== 'changed') li.appendChild(el('div', 'asset-reference-blocker', 'Tidak dapat diubah (' + doc.status + ').'));
            doc.changes.forEach(change => li.appendChild(el('div', 'asset-reference-detail', changeLine(change))));
            if (doc.note) li.appendChild(el('div', 'asset-reference-detail', doc.note));
            docs.appendChild(li);
        });
        wrap.appendChild(docs);

        if (preview.blockers.length) {
            const box = section('asset-reference-blockers', 'Penahan rencana');
            const list = el('ul');
            preview.blockers.forEach(item => list.appendChild(el('li', 'asset-reference-blocker',
                (item.document ? item.document + ': ' : '') + item.message)));
            box.appendChild(list);
            box.appendChild(el('p', 'asset-reference-note', 'Penahan ini tidak dapat diabaikan. Selesaikan sebabnya, lalu ' +
                'tinjau ulang.'));
            wrap.appendChild(box);
        }
        if (preview.unknowns.length) {
            const box = section('asset-reference-unknowns', 'Pekerjaan manual');
            const list = el('ul');
            preview.unknowns.forEach(item => list.appendChild(el('li', null, item.message + ' (' + item.count + ')' +
                (item.documents.length ? ': ' + item.documents.slice(0, 5).join(', ') : ''))));
            box.appendChild(list);
            const ack = el('label', 'asset-reference-row');
            const input = el('input');
            input.type = 'checkbox';
            input.id = 'asset-reference-ack';
            input.checked = !!view.acknowledged;
            ack.appendChild(input);
            ack.appendChild(document.createTextNode('Saya mengerti bagian di atas tidak diubah otomatis dan akan ' +
                'memeriksanya sendiri.'));
            box.appendChild(ack);
            wrap.appendChild(box);
        }
        if (res.holds && res.holds.length) {
            const box = section('asset-reference-holds', 'Ditahan sebelum diterapkan');
            const list = el('ul');
            res.holds.forEach(item => list.appendChild(el('li', 'asset-reference-hold', item.message)));
            box.appendChild(list);
            wrap.appendChild(box);
        }
        const actions = el('div', 'asset-reference-actions');
        actions.appendChild(button('asset-reference-apply', 'Terapkan perubahan…'));
        wrap.appendChild(actions);
        root.appendChild(wrap);
    }

    function renderResult(root) {
        const result = view.result;
        if (!result) return;
        const wrap = section('asset-reference-result', 'Hasil');
        const list = el('ul');
        (result.lines || []).forEach(line => list.appendChild(el('li', line.kind ? 'asset-reference-' + line.kind : null, line.text)));
        wrap.appendChild(list);
        if (reloadRequired) {
            wrap.appendChild(button('asset-reference-reload', 'Muat ulang dokumen editor'));
        }
        root.appendChild(wrap);
    }

    function renderHistory(root) {
        const info = view.info;
        if (!info || !info.history) return;
        const history = info.history;
        const wrap = section('asset-reference-history', 'Riwayat perubahan rujukan');
        if (!history.ok && history.message) wrap.appendChild(el('p', 'asset-reference-hold', history.message));
        const entries = history.entries || [];
        if (!entries.length) {
            wrap.appendChild(el('p', 'asset-reference-note', 'Belum ada perubahan rujukan yang tercatat untuk novel ini.'));
        } else {
            const list = el('ul');
            entries.forEach((entry) => {
                const li = el('li');
                li.dataset.transactionId = entry.transactionId;
                const label = entry.operation === 'undo-replace-reference' ? 'Undo: ' : '';
                li.appendChild(el('span', 'asset-reference-doc', label + entry.source + ' → ' + entry.target));
                li.appendChild(el('div', 'asset-reference-detail', entry.documents.length + ' dokumen · ' +
                    (entry.createdAt || '').replace('T', ' ').slice(0, 19) + ' · ' + entry.transactionId));
                if (entry.state === 'pending') {
                    li.appendChild(el('div', 'asset-reference-hold', 'Belum selesai; lihat Transaksi tertunda.'));
                } else if (entry.state === 'recovered') {
                    li.appendChild(el('div', 'asset-reference-detail', 'Dipulihkan; perubahan ini tidak berlaku.'));
                } else if (entry.state === 'unknown') {
                    li.appendChild(el('div', 'asset-reference-hold', 'Bukti transaksinya tidak dapat dibaca.'));
                }
                if (entry.undo && entry.undo.available) {
                    li.appendChild(button(null, 'Undo', { 'data-action': 'undo', 'data-transaction-id': entry.transactionId }));
                }
                if (entry.undo && entry.undo.message) {
                    li.appendChild(el('div', entry.undo.available ? 'asset-reference-hold' : 'asset-reference-detail', entry.undo.message));
                }
                list.appendChild(li);
            });
            wrap.appendChild(list);
        }
        if (history.corrupt) {
            wrap.appendChild(el('p', 'asset-reference-hold', history.corrupt + ' catatan Undo di penyimpanan aplikasi rusak; ' +
                'Undo untuk transaksinya ditahan dan berkasnya tidak dihapus.'));
        }
        root.appendChild(wrap);
    }

    function renderControls() {
        if (!overlay || !view) return;
        const working = !!busy || !!view.loading;
        const closeBtn = overlay.querySelector('.asset-reference-close');
        if (closeBtn) closeBtn.disabled = !!busy;
        overlay.querySelectorAll('input[name="asset-reference-target"]').forEach((input) => {
            input.disabled = working || !view.available;
        });
        const review = overlay.querySelector('#asset-reference-review');
        if (review) review.disabled = working || !view.target || !view.available;
        const apply = overlay.querySelector('#asset-reference-apply');
        if (apply) {
            const res = view.preview;
            const ackOk = !res || !res.requiresAcknowledgement || !!view.acknowledged;
            apply.disabled = working || !res || !res.handle || res.preview.status !== 'reviewable' || !ackOk;
        }
        overlay.querySelectorAll('[data-action]').forEach((node) => { node.disabled = working || !view.available; });
        const reload = overlay.querySelector('#asset-reference-reload');
        if (reload) reload.disabled = !!busy;
    }

    // ---- Alur ---------------------------------------------------------------

    function fresh(seq, novel) {
        return !!view && view.seq === seq && editing().novel === novel && !!bound && bound.novel === novel;
    }

    async function bind(novel) {
        const seq = ++bindSeq;
        const res = await invoke('asset-reference:bind', { novelTitle: novel });
        if (seq !== bindSeq || editing().novel !== novel) return null;
        if (!res || !res.success) {
            bound = null;
            return res || { success: false, message: 'Panel tidak dapat diikat ke novel ini.' };
        }
        bound = { novel, generation: res.document.generation };
        return res;
    }

    async function refreshStatus() {
        if (!view || !bound) return;
        const seq = view.seq;
        const novel = view.novel;
        const res = await invoke('asset-reference:status', { generation: bound.generation });
        if (!fresh(seq, novel)) return;
        if (!res || !res.success) {
            view.info = null;
            setStatus((res && res.message) || 'Keadaan transaksi tidak dapat diperiksa.', 'error');
        } else {
            view.info = res;
        }
        render();
    }

    async function loadTargets() {
        const seq = view.seq;
        const novel = view.novel;
        let assets;
        try {
            assets = await ipcRenderer.invoke('get-all-novel-assets', novel);
        } catch (_) {
            assets = null;
        }
        if (!fresh(seq, novel)) return;
        const list = Array.isArray(assets) ? assets : [];
        const source = list.find(item => item && item.relativePath === view.source);
        const type = source ? source.type : null;
        view.targets = list.filter(item => item && typeof item.relativePath === 'string' && item.relativePath !== view.source
            && (!type || item.type === type)).sort((a, b) => a.relativePath.localeCompare(b.relativePath));
        render();
    }

    async function start(nextMode, source) {
        const novel = editing().novel;
        if (!novel) return;
        ensureOverlay();
        mode = nextMode;
        view = { seq: ++requestSeq, novel, source: source || null, target: null, targets: null, preview: null,
            acknowledged: false, result: null, info: null, status: null, available: false, loading: true };
        setShown(true);
        render();
        setStatus('Memeriksa keadaan transaksi novel…', 'idle');
        const closeBtn = overlay.querySelector('.asset-reference-close');
        if (closeBtn) closeBtn.focus();
        const seq = view.seq;
        const res = await bind(novel);
        if (!view || view.seq !== seq) return;
        view.loading = false;
        if (!res || !res.success) {
            setStatus((res && res.message) || 'Panel tidak dapat diikat ke novel ini.', 'error');
            render();
            return;
        }
        view.available = !!(res.available && res.available.service && res.available.undo);
        setStatus(view.available ? (mode === 'replace' ? 'Pilih aset pengganti, lalu tinjau perubahannya.' : 'Riwayat dan transaksi tertunda novel ini.')
            : (res.message || 'Perubahan rujukan tidak tersedia pada perakitan ini.'), view.available ? 'idle' : 'error');
        if (mode === 'replace') await Promise.all([loadTargets(), refreshStatus()]);
        else await refreshStatus();
    }

    async function review() {
        if (!view || !bound || busy) return;
        const seq = view.seq;
        const novel = view.novel;
        const target = view.target;
        if (!target) return;
        view.preview = null;
        view.acknowledged = false;
        view.result = null;
        view.loading = true;
        setStatus('Menyusun daftar perubahan dari berkas tersimpan…', 'idle');
        render();
        const res = await invoke('asset-reference:preview', { generation: bound.generation, source: view.source, target,
            editorState: editorState(), editorSession: sessionAck() });
        if (!fresh(seq, novel) || view.target !== target) return;
        view.loading = false;
        if (!res || !res.success) {
            setStatus((res && res.message) || 'Daftar perubahan tidak dapat disusun.', 'error');
        } else {
            view.preview = res;
            const status = res.preview.status === 'reviewable'
                ? (res.holds && res.holds.length ? 'Daftar perubahan siap, tetapi penerapan masih ditahan (lihat di bawah).'
                    : 'Periksa daftar perubahan, lalu klik Terapkan untuk meminta persetujuan.')
                : 'Rencana ini tertahan. Lihat penahannya di bawah.';
            setStatus(status, res.preview.status === 'reviewable' && !(res.holds && res.holds.length) ? 'idle' : 'held');
        }
        render();
    }

    function holdLines(res) {
        return (res.holds || []).map(item => ({ kind: 'hold', text: item.message }));
    }

    function resultLines(res, problems) {
        const lines = [{ text: res.message || 'Operasi tidak berhasil.' }];
        (res.reasons || []).forEach(item => lines.push({ kind: 'detail', text: item.message }));
        (res.blockers || []).forEach(item => lines.push({ kind: 'blocker', text: (item.document ? item.document + ': ' : '') + item.message }));
        (res.conflicts || []).forEach(item => lines.push({ kind: 'blocker', text: item.document + ': isinya sudah berubah (' +
            item.state + '), tidak ditimpa.' }));
        holdLines(res).forEach(line => lines.push(line));
        if (res.outcome === 'berhasil' && res.undo) {
            if (res.undo.available && res.undo.persisted) lines.push({ kind: 'detail', text: 'Undo tersedia di Riwayat di bawah.' });
            else if (res.undo.message) lines.push({ kind: 'hold', text: res.undo.message });
        }
        (res.draftsAppeared || []).forEach(chapter => lines.push({ kind: 'hold', text: 'Draft naskah chapter "' + chapter +
            '" muncul selama penerapan. Draft itu tidak diubah; saat dipulihkan ia akan dilaporkan berbeda dari berkas di disk.' }));
        (problems || []).forEach(text => lines.push({ kind: 'hold', text }));
        if (res.outcome === 'perlu-recovery' || res.outcome === 'tidak-dapat-dipastikan') {
            lines.push({ kind: 'hold', text: 'Novel ini ditahan sampai transaksinya dipulihkan. Gunakan tombol Pulihkan di bagian ' +
                'Transaksi tertunda.' });
        }
        if (res.outcome === 'basi') lines.push({ kind: 'detail', text: 'Tinjau ulang perubahan dari isi yang sekarang tersimpan.' });
        return lines;
    }

    function sameName(a, b) {
        return typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
    }

    function viewVisible(id) {
        const node = document.getElementById(id);
        return !!node && node.style.display !== 'none' && !node.hidden;
    }

    /**
     * Muat ulang yang memang disentuh transaksi, dengan pemeriksaan pemilik: novel
     * harus masih sama, dan naskah yang terbuka tidak boleh berubah sejak permintaan
     * dikirim. Naskah yang berubah di tengah operasi TIDAK dimuat ulang; ketikannya
     * tetap di kanvas dan simpan berikutnya ditolak gerbang revisi produk.
     */
    async function reloadAfterWrite(reload, before, res) {
        const problems = [];
        if (!reload || editing().novel !== before.novel) return problems;
        busyReloading();
        const chapter = editing().chapter;
        if (chapter && reload.chapters.some(name => sameName(name, chapter))) {
            const now = scriptState();
            const appeared = (res.draftsAppeared || []).some(name => sameName(name, chapter));
            const untouched = before.chapter === chapter && !!before.script && !!now
                && now.generation === before.script.generation && now.revision === before.script.revision
                && !now.dirty && !now.pending;
            if (!untouched || appeared) {
                reloadRequired = { novel: before.novel, chapter };
                problems.push('Naskah chapter "' + chapter + '" berubah selama penerapan, jadi tidak dimuat ulang supaya ' +
                    'ketikan itu tidak hilang. Isi di disk sudah berubah; simpan dari editor ini akan ditolak sampai chapter ' +
                    'dibuka ulang.');
            } else if (typeof window.loadChapterScript === 'function') {
                try {
                    await window.loadChapterScript(chapter);
                    if (window._scriptLoadedChapter !== chapter) throw new Error('naskah tidak termuat ulang');
                    if (viewVisible('translation-wrapper') && typeof window.renderTranslationView === 'function') {
                        await window.renderTranslationView();
                    }
                } catch (error) {
                    reloadRequired = { novel: before.novel, chapter };
                    problems.push('Editor gagal memuat ulang chapter "' + chapter + '": ' + error.message +
                        '. Klik Muat ulang dokumen editor; jangan terapkan ulang.');
                }
            }
        }
        if (reload.manifest && typeof window.renderChapterManifestView === 'function') {
            if (flag('_manifestIsDirty') === false) {
                try {
                    if ((await window.renderChapterManifestView(true)) === false) {
                        problems.push('Struktur Chapter tidak dimuat ulang. Muat ulang tampilannya sebelum menyimpan dari sana.');
                    }
                } catch (error) {
                    problems.push('Struktur Chapter gagal dimuat ulang: ' + error.message + '. Buka ulang tampilannya.');
                }
            } else {
                problems.push('Struktur Chapter tidak dimuat ulang karena punya perubahan yang belum disimpan.');
            }
        }
        // Cuma Profil yang dimuat ulang (VN-07 C3G). Pemuat novel penuh juga mengganti
        // config Hub dan menandainya bersih, jadi draft Inspector Hub yang belum disimpan
        // ikut hilang padahal transaksi rujukan tidak menyentuh hub-config.json.
        if (reload.metadata && editing().novel === before.novel) {
            if (typeof window.reloadNovelProfileFromDisk !== 'function') {
                problems.push('Profil novel tidak dapat dimuat ulang dari sini. Buka ulang novelnya sebelum menyimpan Profil.');
            } else if (flag('_profileIsDirty') === false) {
                try {
                    const reloaded = await window.reloadNovelProfileFromDisk({ novelTitle: before.novel });
                    if (!reloaded || !reloaded.ok) {
                        problems.push('Profil novel tidak dimuat ulang' + (reloaded && reloaded.reason ? ': ' + reloaded.reason : '') +
                            '. Simpan Profil dari editor ini akan ditolak sampai Profil dimuat ulang.');
                    }
                } catch (error) {
                    problems.push('Profil novel gagal dimuat ulang: ' + error.message + '. Buka ulang novelnya.');
                }
            } else {
                problems.push('Profil novel tidak dimuat ulang karena punya perubahan yang belum disimpan.');
            }
        }
        if (viewVisible('global-asset-view') && typeof window.refreshUnifiedAssetView === 'function') {
            try { await window.refreshUnifiedAssetView(); } catch (_) { /* daftar aset cuma tampilan */ }
        }
        return problems;
    }

    async function write(kind, channel, payload, reviewPrompt) {
        if (!view || !bound || busy) return;
        const seq = view.seq;
        const novel = view.novel;
        if (reloadRequired && editing().novel === reloadRequired.novel) {
            setStatus('Muat ulang dokumen editor dulu sebelum operasi rujukan berikutnya.', 'held');
            return;
        }
        // Potret sebelum hold dipasang: hold milik operasi ini bukan "transaksi lain".
        const state = editorState();
        const before = { novel, chapter: state.chapter, script: scriptState() };
        view.result = null;
        beginBusy(kind);
        render();
        setStatus(reviewPrompt, 'idle');
        let res;
        let problems = [];
        try {
            res = await invoke(channel, Object.assign({ generation: bound.generation, editorState: state,
                editorSession: sessionAck() }, payload));
            if (res && (res.outcome === 'berhasil' || res.outcome === 'dipulihkan') && res.reload) {
                problems = await reloadAfterWrite(res.reload, before, res);
            }
        } finally {
            endBusy();
        }
        if (!view || view.seq !== seq) return;
        if (!res) res = { success: false, outcome: 'ditolak', message: 'Tidak ada jawaban dari aplikasi.' };
        if (res.code === 'KONTEKS_EDITOR_BERGANTI') bound = null;
        // Penulisan apa pun yang berhasil membuat pratinjau yang tampil basi; main
        // sudah menggugurkan handle-nya.
        if (res.outcome === 'berhasil' || res.outcome === 'dipulihkan' || (kind === 'apply' && (res.approvalUsed
            || res.outcome === 'basi' || res.code === 'PERSETUJUAN_TIDAK_BERLAKU' || res.code === 'PERSETUJUAN_SUDAH_DIPAKAI'))) {
            view.preview = null;
            view.acknowledged = false;
        }
        view.result = { outcome: res.outcome, lines: resultLines(res, problems) };
        setStatus(res.message || 'Operasi tidak berhasil.', OUTCOME_STATE[res.outcome] || 'error');
        render();
        if (bound && editing().novel === novel) await refreshStatus();
    }

    function apply() {
        const res = view && view.preview;
        if (!res || !res.handle) return;
        return write('apply', 'asset-reference:apply', {
            handle: res.handle,
            planId: res.planId,
            approval: { planId: res.planId, acknowledgedManualWork: !!view.acknowledged,
                manualFingerprint: res.manualFingerprint }
        }, 'Menunggu persetujuan di dialog aplikasi…');
    }

    async function retryReload() {
        const target = reloadRequired;
        if (!target || busy) return;
        if (editing().novel !== target.novel || editing().chapter !== target.chapter) {
            reloadRequired = null;
            render();
            return;
        }
        const now = scriptState();
        if (now && (now.dirty || now.pending)) {
            setStatus('Naskah yang terbuka punya perubahan yang belum disimpan. Salin atau buang perubahan itu lewat editor, ' +
                'lalu buka ulang chapter-nya.', 'held');
            return;
        }
        beginBusy('reload');
        busyReloading();
        try {
            await window.loadChapterScript(target.chapter);
            if (window._scriptLoadedChapter !== target.chapter) throw new Error('naskah tidak termuat ulang');
            reloadRequired = null;
            if (view) view.result = { outcome: 'berhasil', lines: [{ text: 'Dokumen editor dimuat ulang tanpa menerapkan ulang.' }] };
            setStatus('Dokumen editor dimuat ulang.', 'done');
        } catch (error) {
            setStatus('Pemuatan ulang masih gagal: ' + error.message + '. Coba lagi atau buka ulang chapter-nya.', 'error');
        } finally {
            endBusy();
            render();
        }
    }

    function onChange(event) {
        if (!view) return;
        if (event.target && event.target.name === 'asset-reference-target') {
            if (!event.target.checked) return;
            view.target = event.target.value || null;
            if (view.preview && view.preview.handle && bound) {
                invoke('asset-reference:cancel', { generation: bound.generation, handle: view.preview.handle });
            }
            view.preview = null;
            view.acknowledged = false;
            render();
        } else if (event.target && event.target.id === 'asset-reference-ack') {
            view.acknowledged = !!event.target.checked;
            renderControls();
        }
    }

    function onAction(event) {
        const target = event.target && event.target.closest ? event.target.closest('button') : null;
        if (!target || target.disabled || !view) return;
        if (target.id === 'asset-reference-review') review();
        else if (target.id === 'asset-reference-apply') apply();
        else if (target.id === 'asset-reference-reload') retryReload();
        else if (target.dataset.action === 'undo') {
            write('undo', 'asset-reference:undo', { transactionId: target.dataset.transactionId },
                'Menunggu persetujuan Undo di dialog aplikasi…');
        } else if (target.dataset.action === 'recover') {
            write('recover', 'asset-reference:recover', { transactionId: target.dataset.transactionId },
                'Menunggu persetujuan pemulihan di dialog aplikasi…');
        }
    }

    function close() {
        if (busy) return;
        if (view && view.preview && view.preview.handle && bound) {
            invoke('asset-reference:cancel', { generation: bound.generation, handle: view.preview.handle });
        }
        view = null;
        requestSeq++;
        if (!overlay) return;
        setShown(false);
        body().textContent = '';
    }

    // Pintu riwayat di bilah filter pengelola aset. Disisipkan dari sini supaya
    // markup halaman tidak perlu tahu panel ini ada.
    function mountHistoryButton() {
        const bar = document.querySelector('#global-asset-view .asset-filter-bar');
        if (!bar || document.getElementById('asset-reference-history-btn')) return;
        const btn = button('asset-reference-history-btn', 'Riwayat rujukan');
        btn.className = 'asset-view-btn';
        btn.title = 'Riwayat, Undo, dan pemulihan perubahan rujukan aset novel ini';
        btn.addEventListener('click', () => start('history', null));
        bar.appendChild(btn);
    }
    mountHistoryButton();

    window.VNAssetReferencePanel = Object.freeze({
        open: (assetPath) => (typeof assetPath === 'string' && assetPath ? start('replace', assetPath) : undefined),
        openHistory: () => start('history', null),
        close,
        isOpen: () => !!overlay && !overlay.hidden,
        // Proyeksi baca-saja untuk test dan smoke.
        state: () => ({
            open: !!overlay && !overlay.hidden,
            mode,
            novel: view ? view.novel : null,
            generation: bound ? bound.generation : null,
            source: view ? view.source : null,
            target: view ? view.target : null,
            previewStatus: view && view.preview ? view.preview.preview.status : null,
            hasHandle: !!(view && view.preview && view.preview.handle),
            busy: busy ? busy.kind : null,
            loading: !!(view && view.loading),
            status: view && view.status ? Object.assign({}, view.status) : null,
            outcome: view && view.result ? view.result.outcome : null,
            reloadRequired: reloadRequired ? Object.assign({}, reloadRequired) : null
        })
    });
})();
