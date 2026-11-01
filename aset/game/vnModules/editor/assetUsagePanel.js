// === assetUsagePanel.js ===
// Panel "Lihat pemakaian" pengelola aset (VN-07 C1). Baca-saja: cuma meminta
// `asset-usage:scan` ke main lalu menampilkan hasilnya. Tidak memanggil hapus,
// ganti, atau rename, tidak menyentuh dokumen naskah, history, maupun draft.
// Tombol "Alihkan rujukan" (C3F) cuma menutup panel ini dan membuka
// assetReferencePanel.js; penulisan apa pun milik panel itu dan persetujuan main.
//
// Hasilnya selalu dari berkas TERSIMPAN (main membaca disk saat diminta). Jawaban
// yang datang sesudah panel ditutup, sesudah aset lain diminta, atau sesudah novel
// berganti dibuang: hasil lama tidak boleh tampil seolah milik permintaan baru.

(function initAssetUsagePanel() {
    'use strict';

    const STYLE = `
        .asset-card-usage {
            position: absolute; top: 4px; left: 4px; width: 22px; height: 22px;
            border: none; border-radius: 50%; background: rgba(0, 0, 0, 0.6); color: #ddd;
            font-size: 0.75em; cursor: pointer; opacity: 0; transition: opacity 0.15s;
            display: flex; align-items: center; justify-content: center;
        }
        .asset-card:hover .asset-card-usage, .asset-card-usage:focus-visible { opacity: 1; }
        .asset-row-usage {
            background: none; border: 1px solid #333; border-radius: 4px; color: #999;
            cursor: pointer; padding: 2px 6px; font-size: 0.75em; opacity: 0; transition: opacity 0.15s;
        }
        .asset-row:hover .asset-row-usage, .asset-row-usage:focus-visible { opacity: 1; }
        .asset-usage-content {
            background: #1b1b1f; color: #ddd; max-width: 760px; max-height: 82vh;
            display: flex; flex-direction: column; gap: 10px; padding: 20px 24px;
        }
        .asset-usage-header { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; }
        .asset-usage-header h3 { margin: 0 0 4px; color: #fff; }
        .asset-usage-target { font-family: monospace; color: #aaa; word-break: break-all; }
        .asset-usage-close { background: none; border: none; color: #aaa; font-size: 1.4em; cursor: pointer; }
        .asset-usage-body { overflow-y: auto; display: flex; flex-direction: column; gap: 10px; }
        .asset-usage-note { font-size: 0.85em; color: #999; margin: 0; }
        .asset-usage-status { margin: 0; padding: 8px 10px; border-radius: 6px; background: #24242a; }
        .asset-usage-status[data-state="error"] { background: #3a1f1f; color: #f2b8b5; }
        .asset-usage-status[data-state="incomplete"] { background: #3a321c; color: #f1d58a; }
        .asset-usage-status[data-state="found"] { background: #1e3326; color: #b6e3c1; }
        .asset-usage-section h4 { margin: 4px 0; font-size: 0.9em; color: #ccc; }
        .asset-usage-section ul { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 6px; }
        .asset-usage-section li { font-size: 0.85em; line-height: 1.4; }
        .asset-usage-doc { font-family: monospace; color: #e6e6e6; }
        .asset-usage-detail { color: #aaa; }
        .asset-usage-replace {
            align-self: flex-start; padding: 4px 10px; border-radius: 4px; border: 1px solid #555;
            background: #2c2c33; color: #eee; cursor: pointer;
        }
    `;

    let overlay = null;
    let requestSeq = 0;
    let active = null;

    function el(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined && text !== null) node.textContent = text;
        return node;
    }

    function ensureOverlay() {
        if (overlay && overlay.isConnected) return overlay;
        if (!document.getElementById('asset-usage-style')) {
            const style = el('style');
            style.id = 'asset-usage-style';
            style.textContent = STYLE;
            document.head.appendChild(style);
        }
        overlay = el('div', 'modal-overlay');
        overlay.id = 'asset-usage-dialog';
        overlay.setAttribute('role', 'dialog');
        overlay.setAttribute('aria-modal', 'true');
        overlay.setAttribute('aria-labelledby', 'asset-usage-title');
        overlay.hidden = true;
        overlay.style.display = 'none';

        const content = el('div', 'modal-content asset-usage-content');
        const header = el('div', 'asset-usage-header');
        const heading = el('div');
        const title = el('h3', null, 'Pemakaian aset');
        title.id = 'asset-usage-title';
        heading.appendChild(title);
        heading.appendChild(el('div', 'asset-usage-target'));
        const closeBtn = el('button', 'asset-usage-close', '×');
        closeBtn.type = 'button';
        closeBtn.title = 'Tutup';
        closeBtn.setAttribute('aria-label', 'Tutup');
        closeBtn.addEventListener('click', close);
        header.appendChild(heading);
        header.appendChild(closeBtn);
        content.appendChild(header);
        content.appendChild(el('div', 'asset-usage-body'));
        overlay.appendChild(content);

        overlay.addEventListener('click', (event) => {
            if (event.target === overlay) close();
        });
        // Esc ditangani di sini dan tidak diteruskan: shortcut editor di document tidak
        // boleh ikut bereaksi selama panel menutupi editor.
        overlay.addEventListener('keydown', (event) => {
            if (event.key !== 'Escape') return;
            event.stopPropagation();
            close();
        });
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
        return overlay.querySelector('.asset-usage-body');
    }

    function scopeLabel(asset) {
        if (!asset) return '';
        return asset.scope === 'global' ? 'Aset global novel' : 'Aset folder "' + asset.folder + '"';
    }

    function documentLabel(item) {
        let label = item.document || '';
        if (item.language) label += ' (bahasa ' + item.language + ')';
        return label;
    }

    function locationLabel(item) {
        const parts = [];
        if (typeof item.entryIndex === 'number') {
            let entry = 'entri ke-' + (item.entryIndex + 1);
            const extra = [item.entryType, item.entryId].filter(Boolean);
            if (extra.length) entry += ' (' + extra.join(', ') + ')';
            parts.push(entry);
        }
        if (item.manifestFolder) parts.push('chapter ' + item.manifestFolder);
        if (typeof item.line === 'number') parts.push('baris ' + item.line);
        if (item.fieldPath) parts.push(item.fieldPath);
        return parts.join(' · ');
    }

    function usageItem(item) {
        const li = el('li');
        li.appendChild(el('span', 'asset-usage-doc', documentLabel(item)));
        const location = locationLabel(item);
        if (location) li.appendChild(el('div', 'asset-usage-detail', location));
        li.appendChild(el('div', 'asset-usage-detail', 'Nilai: ' + JSON.stringify(item.value)));
        if (item.match === 'alias') {
            li.appendChild(el('div', 'asset-usage-detail', 'Menunjuk berkas yang sama lewat folder lain (symlink/junction).'));
        }
        if (item.note) li.appendChild(el('div', 'asset-usage-detail', item.note));
        return li;
    }

    function section(titleText, items, render) {
        const wrap = el('div', 'asset-usage-section');
        wrap.appendChild(el('h4', null, titleText));
        const list = el('ul');
        items.forEach(item => list.appendChild(render(item)));
        wrap.appendChild(list);
        return wrap;
    }

    // Keterbatasan bisa ratusan (mis. tiap entri custom). Dikelompokkan per sebab;
    // tiap kelompok menunjukkan beberapa lokasi pertama dan jumlah sisanya.
    const LIMITATION_SAMPLE = 5;
    function limitationGroups(limitations) {
        const groups = new Map();
        limitations.forEach(item => {
            const key = item.code + '\u0000' + item.message;
            if (!groups.has(key)) groups.set(key, { message: item.message, items: [] });
            groups.get(key).items.push(item);
        });
        return [...groups.values()];
    }

    function limitationItem(group) {
        const li = el('li');
        li.appendChild(el('div', null, group.message + ' (' + group.items.length + ')'));
        group.items.slice(0, LIMITATION_SAMPLE).forEach(item => {
            let text = documentLabel(item);
            const location = locationLabel(item);
            if (location) text += ' · ' + location;
            if (item.value !== undefined && item.value !== null) text += ' · ' + JSON.stringify(item.value);
            li.appendChild(el('div', 'asset-usage-detail', text));
        });
        if (group.items.length > LIMITATION_SAMPLE) {
            li.appendChild(el('div', 'asset-usage-detail', 'dan ' + (group.items.length - LIMITATION_SAMPLE) + ' lokasi lain.'));
        }
        return li;
    }

    // Naskah yang sedang dibuka bisa punya ketikan yang belum disimpan. Dibaca dari
    // potret keadaan dokumen yang murni baca; JANGAN _scriptIsDirty(), karena ia
    // menyinkronkan kanvas ke dokumen dan bisa menutup langkah history.
    function unsavedScriptNote() {
        if (typeof window._scriptDocumentState !== 'function') return null;
        try {
            const state = window._scriptDocumentState();
            return state && state.open && (state.dirty || state.pending)
                ? 'Naskah chapter yang sedang dibuka punya perubahan yang belum disimpan; perubahan itu tidak ada di hasil ini.'
                : null;
        } catch (_) {
            return null;
        }
    }

    function renderShell(assetPath, statusText, state) {
        overlay.querySelector('.asset-usage-target').textContent = assetPath;
        const root = body();
        root.textContent = '';
        root.appendChild(el('p', 'asset-usage-note',
            'Hasil dibaca dari berkas yang tersimpan di disk. Perubahan yang belum disimpan di editor tidak ikut dianalisis.'));
        const unsaved = unsavedScriptNote();
        if (unsaved) root.appendChild(el('p', 'asset-usage-note', unsaved));
        const status = el('p', 'asset-usage-status', statusText);
        status.dataset.state = state;
        status.setAttribute('role', 'status');
        root.appendChild(status);
        return root;
    }

    function renderResult(assetPath, result) {
        if (!result || !result.success) {
            renderShell(assetPath, 'Pemakaian aset tidak dapat dianalisis. ' +
                ((result && result.message) || 'Tidak ada jawaban dari aplikasi.'), 'error');
            return;
        }
        const usages = result.usages || [];
        const issues = result.issues || [];
        const limitations = result.limitations || [];
        let statusText;
        let state;
        if (usages.length) {
            statusText = 'Dipakai di ' + usages.length + ' lokasi.';
            state = 'found';
        } else {
            statusText = 'Tidak ditemukan pemakaian dalam cakupan yang dianalisis.';
            state = 'empty';
        }
        if (!result.complete) {
            statusText += ' Hasil tidak lengkap: ' + issues.length + ' dokumen atau folder tidak dapat dianalisis.';
            state = 'incomplete';
        }
        const root = renderShell(assetPath, statusText, state);
        overlay.querySelector('.asset-usage-target').textContent = assetPath + ' · ' + scopeLabel(result.asset);

        if (usages.length) root.appendChild(section('Lokasi pemakaian', usages, usageItem));
        if (issues.length) {
            root.appendChild(section('Tidak dapat dianalisis', issues, (item) => el('li', null, item.message)));
        }
        if (limitations.length) {
            root.appendChild(section('Keterbatasan analisis', limitationGroups(limitations), limitationItem));
        }
        const scanned = result.scanned || {};
        root.appendChild(el('p', 'asset-usage-note', 'Dianalisis: ' + (scanned.chapters || 0) + ' chapter, ' +
            (scanned.documents || 0) + ' dokumen. Daftar ini membantu melihat pemakai aset dan tidak menjamin aset aman dihapus.'));
        if (usages.length && window.VNAssetReferencePanel) {
            const replaceBtn = el('button', 'asset-usage-replace', 'Alihkan rujukan ke aset lain…');
            replaceBtn.type = 'button';
            replaceBtn.id = 'asset-usage-replace';
            replaceBtn.addEventListener('click', () => {
                close();
                window.VNAssetReferencePanel.open(assetPath);
            });
            root.appendChild(replaceBtn);
        }
    }

    async function open(assetPath) {
        const novel = window.currentlyEditing && window.currentlyEditing.novel;
        if (!novel || typeof assetPath !== 'string' || !assetPath) return;
        ensureOverlay();
        const seq = ++requestSeq;
        active = { seq, novel, assetPath };
        renderShell(assetPath, 'Menganalisis pemakaian…', 'loading');
        setShown(true);
        const closeBtn = overlay.querySelector('.asset-usage-close');
        if (closeBtn) closeBtn.focus();

        let result;
        try {
            result = await ipcRenderer.invoke('asset-usage:scan', { novelTitle: novel, assetPath });
        } catch (error) {
            result = { success: false, message: error && error.message ? error.message : String(error) };
        }
        const current = window.currentlyEditing && window.currentlyEditing.novel;
        if (!active || active.seq !== seq || current !== novel) return;
        if (result && result.success && (result.novelTitle !== novel || !result.asset || result.asset.path !== assetPath)) return;
        renderResult(assetPath, result);
    }

    function close() {
        active = null;
        if (!overlay) return;
        setShown(false);
        body().textContent = '';
    }

    window.VNAssetUsagePanel = Object.freeze({
        open,
        close,
        isOpen: () => !!overlay && !overlay.hidden
    });
})();
