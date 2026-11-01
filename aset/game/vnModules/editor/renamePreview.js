// === renamePreview.js ===
// Preview rename simbol: pilih deklarasi label/phase, masukkan nama usulan, lalu
// lihat rencana perubahan pada naskah sumber dan SELURUH terjemahan chapter ini.
// Backend: IPC rename:list-symbols / rename:preview-symbol (vn-engine/rename-preview.js).
//
// Pembacaan rencana tetap baca-saja. Penerapan 3D memakai peninjauan baru dari
// layanan, handle opaque, dan persetujuan eksplisit. Ia tidak memakai hasil
// preview sebagai izin tulis dan tidak mengambil alih Undo/Redo ketikan naskah.
//
// Bahan yang diperiksa adalah VERSI TERSIMPAN di disk, bukan isi kanvas. Bedanya
// harus terbaca di layar, karena kreator yang baru menyunting lima menit tanpa
// menyimpan akan membaca rencana ini sebagai rencana atas apa yang dilihatnya.
//
// Dua hal yang dikerjakan drawer, bukan view workspace: naskahnya tetap ter-mount
// di sebelahnya, jadi tidak ada satu pun jalur yang bisa membuang draft hanya
// karena kreator ingin melihat rencana.

(function () {
    'use strict';

    // ---- State -----------------------------------------------------------
    //
    // Dua generasi, dan keduanya menjawab pertanyaan yang berbeda.
    //
    // `_docGeneration` naik tiap daftar simbol dimuat. Ia yang membedakan "chapter
    // yang sama" dari "chapter yang sama, dibuka ulang": nama novel dan chapternya
    // identik, tetapi daftar simbol beserta posisinya sudah dibaca dari berkas yang
    // mungkin sudah lain. Jawaban yang lahir dari pemuatan lama tidak boleh
    // menggambar apa pun di atas pemuatan baru.
    //
    // `_requestGeneration` naik tiap permintaan preview dikirim DAN tiap panel
    // ditutup. Dua usulan yang jawabannya tiba terbalik karena itu tidak saling
    // menimpa, dan jawaban yang datang sesudah panel ditutup tidak menghidupkan
    // kembali panel yang sudah ditinggalkan kreator.
    // `_intentGeneration` naik hanya ketika KREATOR mengubah maksudnya: mengetik
    // nama usulan lain, memilih deklarasi lain, atau menutup panel. Ia sengaja
    // tidak ikut naik saat daftar dimuat ulang, dan itu bedanya dengan
    // `_requestGeneration`. Rangkaian Baca Ulang membentang melewati satu
    // pemuatan daftar, jadi ia butuh penanda yang bertahan melintasi pemuatan itu
    // untuk bertanya "apakah maksud yang mau kulanjutkan masih maksud yang sama".
    let _docGeneration = 0;
    let _docOwner = null;
    let _requestGeneration = 0;
    let _intentGeneration = 0;
    let _open = false;
    let _symbols = [];
    // Dua metadata, karena keduanya milik pembacaan yang BERBEDA. `_chapterInfo`
    // milik daftar deklarasi; `_resultInfo` milik snapshot yang dipakai rencana
    // yang sedang tampil. Backend membaca snapshot segar tiap permintaan, jadi
    // menerangkan hasil baru dengan revisi dan daftar bahasa dari pembacaan lama
    // berarti panel menyebutkan provenance yang bukan milik angka di bawahnya.
    let _chapterInfo = null;
    let _resultInfo = null;
    let _mainDocument = null;
    let _review = null;
    let _inspection = null;
    let _operationBusy = false;
    let _bindRequest = 0;
    // Dokumen yang sudah committed tetapi editornya belum berhasil dimuat ulang.
    // Selama ini terisi, naskah dan tabel terjemahan yang masih basi ditahan dari
    // editing/simpan, tetapi drawer (termasuk Baca Ulang) tetap hidup supaya retry
    // benar-benar dapat dijalankan. Isinya dokumen yang commit-nya tercatat.
    let _reloadRequired = null;

    function _isSameDocument(owner) {
        return !!owner && _docOwner === owner &&
            currentlyEditing.novel === owner.novel &&
            currentlyEditing.chapter === owner.chapter;
    }

    const el = (id) => document.getElementById(id);

    // Semua teks milik kreator masuk lewat sini. Nama simbol, isi naskah, dan
    // pesan diagnosis boleh memuat `<`, `&`, atau apa pun yang kebetulan terlihat
    // seperti markup; yang begitu adalah DATA, dan menafsirkannya sebagai HTML
    // berarti panel ini menjalankan tulisan kreator di dalam renderer editor.
    function textNode(value) {
        return document.createTextNode(value === undefined || value === null ? '' : String(value));
    }

    function makeNode(tag, className, body) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (body !== undefined && body !== null) node.appendChild(textNode(body));
        return node;
    }

    function clearNode(node) {
        while (node.firstChild) node.removeChild(node.firstChild);
    }

    function shortRevision(value) {
        return typeof value === 'string' && value.length > 12 ? value.slice(0, 12) : (value || '?');
    }

    /**
     * Cabut hak jawaban yang masih di jalan, lalu buang hasil yang sudah basi.
     *
     * Dipanggil tiap kreator mengubah maksudnya: nama usulan diketik ulang, atau
     * deklarasi lain dipilih. Rencana yang sedang tampil disusun untuk maksud yang
     * SUDAH BUKAN maksudnya lagi, dan membiarkannya di layar sambil menunggu
     * jawaban lama mendarat adalah dua kesalahan sekaligus.
     *
     * Yang dihitung KEJADIANNYA, bukan nilainya. Nama yang diubah lalu dikembalikan
     * sama persis sebelum jawabannya tiba tetap menghasilkan generasi yang berbeda:
     * membandingkan teks akan meloloskan jawaban yang lahir dari pembacaan disk
     * yang sudah tidak berlaku, cuma karena hurufnya kebetulan cocok lagi.
     *
     * Yang TIDAK dilakukan di sini: mengirim permintaan baru sendiri. Preview
     * otomatis tiap ketikan mengubah panel baca-saja menjadi pembaca disk yang
     * berjalan terus, dan itu menutupi celahnya alih-alih menutupnya.
     */
    /** Buang hasil yang sedang tampil, tanpa menyatakan maksud kreator berubah. */
    function clearActiveResult() {
        _requestGeneration++;
        _resultInfo = null;
        invalidateReview('Rencana penerapan sebelumnya tidak lagi berlaku.');
        clearNode(el('rename-preview-result'));
        renderProvenance();
    }

    function discardResult(message) {
        _intentGeneration++;
        clearActiveResult();
        if (message !== undefined) setStatus(message, null);
    }

    // ---- Draft yang belum tersimpan --------------------------------------

    /**
     * Status draft yang DIKETAHUI jendela ini, dipilah tiga: kotor, bersih, dan
     * tidak diketahui. Jendela editor lain, proses lain, dan editor teks di luar
     * aplikasi tidak terlihat dari sini sama sekali.
     *
     * Bedanya dengan sekadar "kotor atau tidak" ada di celah yang dulu diam-diam
     * dianggap bersih: pemeriksaan draft yang MELEMPAR atau BELUM ADA bukan bukti
     * dokumennya bersih. Kalau statusnya tidak dapat dipastikan lalu dihitung
     * bersih, satu transaksi tulis bisa menimpa draft yang sebenarnya ada hanya
     * karena pemeriksaannya kebetulan gagal. Status seperti itu masuk `unknown`,
     * yang menahan aksi tulis tetapi tidak perlu menutup preview baca-saja.
     *
     * Naskah sumber selalu ada begitu chapter terbuka, jadi pemeriksaannya yang
     * hilang adalah keadaan yang tak dapat dipastikan, bukan tanda bersih. Tabel
     * terjemahan berbeda: banyak chapter memang tidak punya terjemahan, dan
     * modulnya yang belum memegang dokumen bukan kegagalan. Karena itu yang
     * dihitung tidak-diketahui untuk terjemahan hanya pemeriksaan yang MELEMPAR;
     * fungsinya yang tidak ada diperlakukan sebagai tidak ada dokumen terjemahan.
     */
    function draftState() {
        const dirty = [];
        const unknown = [];
        const scriptCheck = window._scriptIsDirty;
        if (typeof scriptCheck === 'function') {
            try {
                if (scriptCheck()) dirty.push('naskah sumber');
            } catch (error) {
                unknown.push('naskah sumber (' + ((error && error.message) || 'pemeriksaan draft gagal') + ')');
            }
        } else {
            unknown.push('naskah sumber (pemeriksaan draft belum tersedia)');
        }
        const translationCheck = window._translationIsDirty;
        if (typeof translationCheck === 'function') {
            try {
                if (translationCheck()) dirty.push('tabel terjemahan');
            } catch (error) {
                unknown.push('tabel terjemahan (' + ((error && error.message) || 'pemeriksaan draft gagal') + ')');
            }
        }
        return { dirty, unknown };
    }

    /** Nama dokumen yang draftnya diketahui kotor, untuk peringatan baca-saja. */
    function dirtyDrafts() {
        return draftState().dirty;
    }

    // ---- Render ----------------------------------------------------------

    function setStatus(message, type) {
        const node = el('rename-preview-status');
        if (!node) return;
        clearNode(node);
        node.className = 'rename-preview-status' + (type ? ' is-' + type : '');
        if (message) node.appendChild(textNode(message));
    }

    function setOperationSummary(message, type) {
        const node = el('rename-operation-summary');
        if (!node) return;
        clearNode(node);
        node.className = 'rename-preview-note' + (type ? ' is-' + type : '');
        if (message) node.appendChild(textNode(message));
    }

    function saveOrLoadBusy() {
        if (typeof VN !== 'undefined' && VN.Documents && VN.Documents._saveAllPromise) return true;
        if (!currentlyEditing.chapter || window._scriptLoadedChapter !== currentlyEditing.chapter) return true;
        return false;
    }

    function documentReady() {
        return !!_mainDocument && currentlyEditing.novel === _mainDocument.storyTitle &&
            currentlyEditing.chapter === _mainDocument.chapterName && !saveOrLoadBusy();
    }

    function documentBound() {
        return !!_mainDocument && currentlyEditing.novel === _mainDocument.storyTitle &&
            currentlyEditing.chapter === _mainDocument.chapterName;
    }

    function setOperationControls() {
        const reviewBtn = el('rename-begin-review-btn');
        const applyBtn = el('rename-apply-btn');
        const undoBtn = el('rename-undo-btn');
        const redoBtn = el('rename-redo-btn');
        const inspectBtn = el('rename-inspect-btn');
        const decisionWrap = el('rename-decision-wrap');
        const decision = el('rename-risk-decision');
        const usable = documentReady() && !_operationBusy;
        const inspectable = documentBound() && !_operationBusy;
        const { dirty, unknown } = draftState();
        // Draft kotor DAN status draft yang tidak dapat dipastikan sama-sama menahan
        // tulis. Dokumen yang masih basi setelah commit (reload gagal) juga menahan
        // transaksi baru sampai pemuatan ulangnya terbukti sukses.
        const writeBlocked = !usable || dirty.length > 0 || unknown.length > 0 || !!_reloadRequired;
        if (reviewBtn) reviewBtn.disabled = writeBlocked || !_resultInfo;
        if (applyBtn) {
            const needsDecision = !!(_review && _review.requiresDecision);
            applyBtn.disabled = writeBlocked || !_review ||
                (needsDecision && (!decision || decision.value !== 'accept-unverifiable'));
        }
        if (undoBtn) undoBtn.disabled = writeBlocked || !_inspection ||
            !_inspection.history || !_inspection.history.canUndo;
        if (redoBtn) redoBtn.disabled = writeBlocked || !_inspection ||
            !_inspection.history || !_inspection.history.canRedo;
        if (inspectBtn) inspectBtn.disabled = !inspectable;
        if (decisionWrap) decisionWrap.hidden = !(_review && _review.requiresDecision);

        // Penahanan UI dua tingkat. Selama layanan sedang menulis atau memulihkan,
        // seluruh editor dibekukan agar tidak ada klik chapter atau ketikan yang
        // masuk di tengah transaksi. Setelah commit yang reload-nya gagal,
        // penahanannya lebih terarah: naskah dan tabel terjemahan yang masih basi
        // dibekukan supaya editing/simpan tidak menimpa disk yang sudah berganti,
        // tetapi drawer TIDAK ikut beku, jadi tombol Baca Ulang tetap dapat diklik
        // untuk mencoba reload. IPC tetap memeriksa owner sendiri; ini pagar UI.
        // Penerapan identitas chapter (VN-05 C8) memegang hold dokumen selama apply
        // dan pemuatan ulangnya. Pengikatan dokumen di tengah pemuatan itu memanggil
        // fungsi ini; tanpa memeriksa hold, layar editor dilepas di tengah transaksi
        // yang bukan milik drawer ini.
        const heldByTransaction = typeof VN !== 'undefined' && !!VN.Documents &&
            typeof VN.Documents.transactionHold === 'function' && !!VN.Documents.transactionHold();
        const frozen = _operationBusy || heldByTransaction;
        const editorScreen = el('editor-main-screen');
        if (editorScreen) {
            editorScreen.inert = frozen;
            editorScreen.classList.toggle('rename-operation-busy', frozen);
        }
        const holdStale = !!_reloadRequired && !_operationBusy;
        const scriptArea = el('script-editor-area');
        if (scriptArea) scriptArea.inert = holdStale;
        const translationBody = el('translation-body');
        if (translationBody) translationBody.inert = holdStale;
    }

    function invalidateReview(message) {
        if (_review && _review.handle) {
            ipcRenderer.invoke('rename:cancel-review', { handle: _review.handle }).catch(() => {});
        }
        _review = null;
        const decision = el('rename-risk-decision');
        if (decision) decision.value = '';
        if (message) setOperationSummary(message);
        setOperationControls();
    }

    function operationBlockedMessage() {
        if (_reloadRequired) return 'Dokumen masih menampilkan versi sebelum rename terakhir. ' +
            'Klik Baca Ulang sampai berhasil sebelum menyusun transaksi baru.';
        const { dirty, unknown } = draftState();
        if (dirty.length > 0) return 'Simpan dulu ' + dirty.join(' dan ') +
            ' agar transaksi rename tidak menulis di atas draft yang belum masuk disk.';
        if (unknown.length > 0) return 'Status draft belum dapat dipastikan (' + unknown.join('; ') +
            '). Buka ulang chapter agar pemeriksaan draft aktif sebelum rename menulis.';
        if (saveOrLoadBusy()) return 'Tunggu pemuatan atau penyimpanan dokumen selesai terlebih dahulu.';
        if (!_mainDocument) return 'Dokumen editor belum siap. Buka ulang chapter sampai naskah selesai dimuat.';
        return '';
    }

    function recoveryBlockedMessage() {
        if (_reloadRequired) return 'Dokumen masih menampilkan versi sebelum rename terakhir. ' +
            'Klik Baca Ulang sampai berhasil sebelum memulihkan transaksi.';
        const { dirty, unknown } = draftState();
        if (dirty.length > 0) return 'Simpan dulu ' + dirty.join(' dan ') +
            ' sebelum memulihkan transaksi pada dokumen ini.';
        if (unknown.length > 0) return 'Status draft belum dapat dipastikan (' + unknown.join('; ') +
            '). Buka ulang chapter sebelum memulihkan transaksi.';
        if (typeof VN !== 'undefined' && VN.Documents && VN.Documents._saveAllPromise) {
            return 'Tunggu penyimpanan dokumen selesai terlebih dahulu.';
        }
        if (!documentBound()) return 'Dokumen editor belum terikat pada layanan transaksi.';
        return '';
    }

    function renderProvenance() {
        const bar = el('rename-preview-source');
        if (!bar) return;
        clearNode(bar);
        // Hasil yang sedang tampil menerangkan dirinya sendiri. Selama belum ada
        // hasil, yang diterangkan daftar pilihannya.
        const info = _resultInfo || _chapterInfo;
        if (!info) return;

        const line = makeNode('p', 'rename-preview-source-line');
        line.appendChild(textNode(_resultInfo
            ? 'Rencana di bawah dibaca dari versi tersimpan script.json (revisi '
            : 'Daftar deklarasi dibaca dari versi tersimpan script.json (revisi '));
        line.appendChild(makeNode('code', null, shortRevision(info.sourceRevision)));
        line.appendChild(textNode(info.languages.length > 0
            ? ') beserta ' + info.languages.length + ' berkas terjemahan: '
            : ') tanpa berkas terjemahan.'));
        if (info.languages.length > 0) {
            line.appendChild(textNode(info.languages.join(', ') + '.'));
        }
        bar.appendChild(line);

        const { dirty, unknown } = draftState();
        if (dirty.length > 0) {
            bar.appendChild(makeNode('p', 'rename-preview-warn',
                'Ada suntingan yang belum disimpan pada ' + dirty.join(' dan ') +
                '. Suntingan itu BELUM termasuk dalam rencana di bawah. Simpan dulu kalau ' +
                'rencananya harus memperhitungkannya.'));
        }
        if (unknown.length > 0) {
            bar.appendChild(makeNode('p', 'rename-preview-warn',
                'Status draft pada ' + unknown.join(' dan ') + ' belum dapat dipastikan. ' +
                'Preview ini tetap dapat dibaca, tetapi penerapan ditahan sampai statusnya ' +
                'jelas. Buka ulang chapter agar pemeriksaannya aktif.'));
        }
        if (info.blocked) {
            bar.appendChild(makeNode('p', 'rename-preview-warn',
                'Chapter ini sedang menunggu pemulihan transaksi, atau keadaan artefaknya ' +
                'tidak dapat dipastikan. Isi yang dibaca preview ini belum tentu utuh, jadi ' +
                'rencananya tidak dapat dinyatakan siap diterapkan.'));
        }
    }

    function renderSymbolOptions() {
        const select = el('rename-symbol-select');
        if (!select) return;
        // Ordinal dropdown TIDAK dipertahankan. Ia bukan identitas: daftar yang
        // baru dibaca bisa punya urutan yang lain, dan "pilihan ke-2" pada daftar
        // lama adalah deklarasi yang sama sekali berbeda pada daftar baru. Yang
        // memulihkan pilihan sesudah Baca Ulang adalah pencocokan identitas di
        // `rematchDeclaration()`, bukan angka ini.
        clearNode(select);

        if (_symbols.length === 0) {
            const empty = document.createElement('option');
            empty.value = '';
            empty.appendChild(textNode('Chapter ini belum punya label atau phase.'));
            select.appendChild(empty);
            select.disabled = true;
            return;
        }
        select.disabled = false;
        _symbols.forEach((symbol, position) => {
            const option = document.createElement('option');
            option.value = String(position);
            // Nama saja tidak cukup: satu chapter boleh punya dua label bernama
            // sama, dan yang membedakannya posisi entrinya. Itu juga identitas yang
            // dimengerti planner, jadi yang dibaca kreator dan yang dikirim ke main
            // menunjuk deklarasi yang sama persis.
            option.appendChild(textNode(symbol.name + '  (' + symbol.kind + ', entri #' + symbol.index + ')'));
            select.appendChild(option);
        });
    }

    /**
     * Cari lagi deklarasi yang tadi dipilih di dalam daftar yang baru dibaca.
     *
     * Dua tingkat, dan tingkat kedua sengaja pemilih. Posisi yang masih sama persis
     * adalah jawaban yang pasti. Kalau posisinya bergeser (ada entri baru di
     * atasnya), pasangannya boleh dipakai HANYA kalau tunggal: nama yang muncul dua
     * kali tidak membuktikan yang mana yang tadi dipilih kreator, dan menebaknya
     * berarti menyusun rename untuk deklarasi yang tidak pernah dipilih siapa pun.
     *
     * Tidak ada ID yang dibuat di sini. `entryId` cuma dibaca kalau memang sudah ada.
     */
    function rematchDeclaration(previous) {
        if (!previous) return -1;
        const exact = _symbols.findIndex(s => s.kind === previous.kind
            && s.index === previous.index && s.name === previous.name
            && s.entryId === previous.entryId);
        if (exact >= 0) return exact;

        const candidates = [];
        _symbols.forEach((s, position) => {
            if (s.kind === previous.kind && s.name === previous.name
                && s.entryId === previous.entryId) candidates.push(position);
        });
        return candidates.length === 1 ? candidates[0] : -1;
    }

    /** Deklarasi yang sedang terpilih, sebagai identitas lengkap. */
    function selectedDeclaration() {
        const select = el('rename-symbol-select');
        if (!select) return null;
        // `Number('')` adalah 0. Tanpa penjaga ini, "belum memilih apa-apa"
        // terbaca sebagai "memilih deklarasi pertama", dan menambahkan option
        // kosong saja justru memperburuk: pilihannya terlihat kosong di layar
        // sementara pembacanya tetap menyerahkan simbol pertama.
        if (select.value === '') return null;
        return _symbols[Number(select.value)] || null;
    }

    /**
     * Paksa dropdown ke keadaan "belum memilih", dan pastikan keadaan itu nyata.
     *
     * Dipakai saat deklarasi yang tadi dipilih tidak dapat dipasangkan lagi pada
     * isi yang sekarang tersimpan. Meminta kreator memilih ulang sambil tetap
     * menyorot deklarasi pertama berarti satu klik Lihat Rencana sudah cukup untuk
     * menyusun rename yang tidak pernah dimintanya.
     */
    function clearSelection() {
        const select = el('rename-symbol-select');
        if (!select) return;
        const placeholder = document.createElement('option');
        placeholder.value = '';
        placeholder.appendChild(textNode('Pilih deklarasi...'));
        select.insertBefore(placeholder, select.firstChild);
        select.value = '';
    }

    function tableRow(cellTag, values) {
        const tr = document.createElement('tr');
        values.forEach((value) => {
            const td = document.createElement(cellTag);
            td.appendChild(textNode(value));
            tr.appendChild(td);
        });
        return tr;
    }

    function makeTable(className, headers, rows) {
        const t = makeNode('table', className);
        const thead = document.createElement('thead');
        thead.appendChild(tableRow('th', headers));
        t.appendChild(thead);
        const tbody = document.createElement('tbody');
        rows.forEach(row => tbody.appendChild(tableRow('td', row)));
        t.appendChild(tbody);
        return t;
    }

    function makeSection(heading, body) {
        const wrap = makeNode('section', 'rename-preview-section');
        wrap.appendChild(makeNode('h4', null, heading));
        wrap.appendChild(body);
        return wrap;
    }

    const STATUS_LABEL = {
        'siap': 'Rencana tersusun',
        'tidak-perlu': 'Tidak ada yang perlu diubah',
        'tidak-aman': 'Rencana ditolak'
    };
    const VERIFICATION_LABEL = {
        'terverifikasi-penuh': 'Seluruh referensi dalam naskah ini statis dan sudah dicocokkan.',
        'ada-yang-tidak-dapat-dipastikan': 'Ada tujuan yang baru diketahui saat cerita dimainkan, ' +
            'jadi jangkauan rename ini tidak dapat dibuktikan seluruhnya dari naskah.',
        'tidak-diperiksa': 'Referensinya tidak sempat diperiksa karena rencananya sudah gugur lebih dulu.'
    };

    function renderPlan(preview, issues) {
        const container = el('rename-preview-result');
        if (!container) return;
        clearNode(container);

        const verdict = makeNode('div', 'rename-preview-verdict is-' + preview.status);
        verdict.appendChild(makeNode('strong', null, STATUS_LABEL[preview.status] || preview.status));
        const subject = makeNode('p', 'rename-preview-subject');
        subject.appendChild(textNode((preview.selection.kind || 'simbol') + ' "'));
        subject.appendChild(makeNode('code', null, preview.selection.name));
        subject.appendChild(textNode('" menjadi "'));
        subject.appendChild(makeNode('code', null, preview.newName));
        subject.appendChild(textNode('"'));
        verdict.appendChild(subject);
        verdict.appendChild(makeNode('p', 'rename-preview-verification',
            VERIFICATION_LABEL[preview.verification] || preview.verification));
        container.appendChild(verdict);

        if (preview.status === 'tidak-perlu') {
            container.appendChild(makeNode('p', 'rename-preview-note',
                'Nama usulannya sama persis dengan nama sekarang, jadi tidak ada perubahan ' +
                'yang perlu direncanakan. Ini bukan kegagalan.'));
        }

        const errors = (issues || []).filter(m => m && m.severity === 'error');
        const warnings = (issues || []).filter(m => m && m.severity === 'warning');
        if (errors.length > 0) {
            container.appendChild(makeSection('Kenapa ditolak', makeTable('rename-preview-table',
                ['Kode', 'Dokumen', 'Entri', 'Keterangan'],
                errors.map(m => [
                    m.code || '-',
                    m.lang ? 'terjemahan ' + m.lang : (m.scope === 'translation' ? 'terjemahan' : 'script.json'),
                    Number.isInteger(m.index) ? '#' + m.index : '-',
                    m.message || ''
                ]))));
        }
        if (warnings.length > 0) {
            container.appendChild(makeSection('Peringatan', makeTable('rename-preview-table',
                ['Kode', 'Dokumen', 'Entri', 'Keterangan'],
                warnings.map(m => [
                    m.code || '-',
                    m.lang ? 'terjemahan ' + m.lang : (m.scope === 'translation' ? 'terjemahan' : 'script.json'),
                    Number.isInteger(m.index) ? '#' + m.index : '-',
                    m.message || ''
                ]))));
        }

        container.appendChild(makeSection('Dokumen yang diperiksa', makeTable('rename-preview-table',
            ['Dokumen', 'Revisi tersimpan', 'Jumlah perubahan'],
            preview.documents.map(doc => [
                doc.role === 'source' ? 'script.json' : 'script.' + doc.lang + '.json',
                shortRevision(doc.byteRevision),
                String(doc.changeCount)
            ]))));

        if (preview.declarationMap.length > 0) {
            container.appendChild(makeSection('Deklarasi yang ikut berganti nama', makeTable('rename-preview-table',
                ['Entri', 'Jenis', 'Sebelum', 'Sesudah', 'Sebab'],
                preview.declarationMap.map(d => [
                    '#' + d.index, d.kind, d.from, d.to,
                    d.role === 'dipilih' ? 'dipilih kreator' : 'keturunan'
                ]))));
        }

        if (preview.changes.length > 0) {
            container.appendChild(makeSection('Lokasi perubahan', makeTable('rename-preview-table',
                ['Dokumen', 'Entri', 'Field', 'Sebelum', 'Sesudah'],
                preview.changes.map(c => [
                    c.scope === 'translation' ? 'terjemahan ' + c.lang : 'script.json',
                    '#' + c.index, c.field, c.from, c.to
                ]))));
        } else if (preview.status === 'siap') {
            container.appendChild(makeNode('p', 'rename-preview-note',
                'Rencananya tersusun tetapi tidak memuat satu perubahan pun.'));
        }

        const refs = preview.references;
        if (refs.preserved.length > 0) {
            container.appendChild(makeSection('Sengaja TIDAK diubah', makeTable('rename-preview-table',
                ['Entri', 'Field', 'Nilai', 'Sebab'],
                refs.preserved.map(r => ['#' + r.entryIndex, r.field, r.value, r.reason || '-']))));
        }
        if (refs.unverifiable.length > 0) {
            const details = makeNode('div');
            details.appendChild(makeNode('p', 'rename-preview-note',
                'Tujuan berikut baru diketahui saat cerita dimainkan, jadi rename ini tidak ' +
                'dapat membuktikan ke mana ia bermuara. Yang terdaftar di sini hanya yang ' +
                'ditemukan planner pada naskah; tujuan yang dirakit di luar naskah tidak terlihat.'));
            details.appendChild(makeTable('rename-preview-table',
                ['Entri', 'Field', 'Nilai'],
                refs.unverifiable.map(r => [
                    '#' + r.entryIndex, r.field,
                    Array.isArray(r.value) ? r.value.join(' + ') : String(r.value === undefined ? '' : r.value)
                ])));
            container.appendChild(makeSection('Yang belum dapat dipastikan', details));
        }

        if (preview.limits.length > 0) {
            const list = makeNode('ul', 'rename-preview-limits');
            preview.limits.forEach(limit => list.appendChild(makeNode('li', null, limit)));
            container.appendChild(makeSection('Batas analisis', list));
        }
    }

    // ---- Permintaan ------------------------------------------------------

    async function requestSymbolList() {
        const novel = currentlyEditing.novel;
        const chapter = currentlyEditing.chapter;
        const generation = ++_docGeneration;
        _docOwner = null;
        _symbols = [];
        _chapterInfo = null;
        renderSymbolOptions();
        clearActiveResult();

        if (!novel || !chapter) {
            setStatus('Buka sebuah chapter dulu: rename simbol selalu terikat pada satu chapter.', 'error');
            return null;
        }
        setStatus('Membaca deklarasi dari versi tersimpan...', null);

        const res = await ipcRenderer.invoke('rename:list-symbols', {
            storyTitle: novel, chapterName: chapter
        });
        // Jawaban milik pemuatan yang sudah dibatalkan tidak memasang apa pun.
        // Yang membedakannya generasi, bukan nama chapter: pindah chapter lalu
        // kembali menghasilkan nama yang sama persis.
        if (generation !== _docGeneration || !_open) return null;

        if (!res || !res.success) {
            setStatus((res && res.message) || 'Daftar deklarasi tidak dapat dibaca.', 'error');
            return null;
        }
        _chapterInfo = res.chapter;
        _symbols = res.chapter.symbols || [];
        _docOwner = { novel, chapter, generation };
        renderProvenance();
        renderSymbolOptions();
        setStatus(_symbols.length === 0
            ? 'Chapter ini belum punya deklarasi label atau phase.'
            : _symbols.length + ' deklarasi dapat diganti namanya.', null);
        // Pemilik yang BARU SAJA dipasang, dikembalikan supaya pemanggilnya dapat
        // membuktikan bahwa daftar di layar memang hasil pemuatan MILIKNYA.
        // Tanpa nilai balik ini, penolakan di dalam sini tidak membatalkan
        // kelanjutan fungsi luarnya: yang dipakai fungsi luar cuma `_docOwner`
        // terkini, yang boleh saja milik pemuatan orang lain.
        return _docOwner;
    }

    async function requestPlan() {
        const select = el('rename-symbol-select');
        const input = el('rename-new-name');
        if (!select || !input) return;

        // Pemilik dan generasi permintaan ditangkap SEBELUM await, sama seperti
        // jalur simpan terjemahan: sesudah IPC selesai, chapter yang terbuka dan
        // nama usulan yang tertulis sudah boleh berbeda dari yang barusan dikirim.
        const owner = _docOwner;
        const request = ++_requestGeneration;
        const symbol = selectedDeclaration();
        const newName = input.value.trim();

        if (!owner) {
            setStatus('Daftar deklarasi belum termuat untuk chapter ini. Buka ulang panelnya.', 'error');
            return;
        }
        if (!symbol) {
            setStatus('Pilih dulu deklarasi yang mau diganti namanya.', 'error');
            return;
        }
        if (!newName) {
            setStatus('Isi dulu nama penggantinya.', 'error');
            return;
        }

        setStatus('Menyusun rencana...', null);
        const res = await ipcRenderer.invoke('rename:preview-symbol', {
            storyTitle: owner.novel,
            chapterName: owner.chapter,
            selection: { kind: symbol.kind, index: symbol.index, name: symbol.name, entryId: symbol.entryId },
            newName
        });

        // Tiga syarat, dan ketiganya menjawab hal yang berbeda: panelnya masih
        // terbuka, dokumennya masih dokumen yang sama, dan jawaban ini masih
        // jawaban terbaru. Dua usulan yang jawabannya tiba terbalik gugur di
        // syarat ketiga, bukan di dua yang pertama.
        if (!_open || request !== _requestGeneration || !_isSameDocument(owner)) return;

        if (!res || !res.success) {
            _resultInfo = null;
            clearNode(el('rename-preview-result'));
            renderProvenance();
            setStatus((res && res.message) || 'Rencana tidak dapat disusun.', 'error');
            return;
        }
        // Provenance hasil diambil dari jawaban INI, di dalam gerbang kepemilikan
        // yang sama. Memasangnya di luar berarti jawaban basi tetap dapat mengganti
        // keterangan milik hasil yang baru.
        const sourceDocument = res.preview.documents.find(doc => doc.role === 'source');
        _resultInfo = {
            sourceRevision: sourceDocument ? sourceDocument.byteRevision : null,
            languages: res.preview.languages || [],
            blocked: !!res.preview.blocked
        };
        renderProvenance();
        renderPlan(res.preview, res.issues);
        setOperationSummary(res.preview.safeToApply
            ? 'Rencana preview siap dibaca. Klik Tinjau Penerapan untuk membuat transaksi yang akan disetujui.'
            : 'Rencana preview belum aman untuk diterapkan. Perbaiki diagnosisnya atau baca ulang setelah menyimpan.');
        setOperationControls();
        setStatus(res.preview.status === 'tidak-aman'
            ? 'Rencana ditolak. Alasannya ada di bawah.'
            : 'Rencana di bawah dibaca dari versi tersimpan saat tombol ini ditekan.',
            res.preview.status === 'tidak-aman' ? 'error' : null);
    }

    // ---- Peninjauan, penerapan, riwayat, dan recovery -------------------

    function renderReversal(review) {
        const container = el('rename-preview-result');
        if (!container) return;
        clearNode(container);
        const direction = review.operation === 'undo' ? 'Undo Rename' : 'Redo Rename';
        const subject = review.entry || {};
        container.appendChild(makeSection(direction, makeNode('p', 'rename-preview-note',
            'Transaksi ini akan ' + (review.operation === 'undo' ? 'membatalkan' : 'mengulangi') +
            ' rename "' + ((subject.selection && subject.selection.name) || '?') + '" menjadi "' +
            (subject.newName || '?') + '" pada seluruh dokumen yang tercatat.')));
        container.appendChild(makeSection('Dokumen yang akan dibalik', makeTable('rename-preview-table',
            ['Dokumen', 'Revisi sekarang', 'Revisi kandidat'],
            (review.documents || []).map(doc => [
                doc.role === 'source' ? 'script.json' : 'script.' + doc.lang + '.json',
                shortRevision(doc.byteRevision), shortRevision(doc.candidateByteRevision)
            ]))));
    }

    function renderRecovery(inspection) {
        const panel = el('rename-recovery-panel');
        if (!panel) return;
        clearNode(panel);
        const pending = (inspection && inspection.pending) || [];
        panel.hidden = pending.length === 0;
        const recoveryBlocked = recoveryBlockedMessage();
        pending.forEach(item => {
            const row = makeNode('div', 'rename-recovery-item');
            row.appendChild(textNode('Transaksi ' + item.transactionId + ' berstatus ' + item.state + '. '));
            if (!item.ownedByThisChapter || !item.stateKnown) {
                row.appendChild(textNode('Pemulihan tidak dapat disetujui dari dokumen ini.'));
            } else {
                const button = makeNode('button', 'rename-preview-secondary', 'Pulihkan transaksi ini');
                button.type = 'button';
                button.disabled = !!recoveryBlocked;
                if (recoveryBlocked) button.title = recoveryBlocked;
                button.addEventListener('click', () => recoverPending(item));
                row.appendChild(button);
            }
            panel.appendChild(row);
        });
        if (pending.length > 0 && dirtyDrafts().length > 0) {
            const note = makeNode('p', 'rename-preview-warn',
                'Simpan dapat ditolak selama chapter tertahan. Salin dulu draft ke clipboard, lalu buang lewat alur editor sebelum memulihkan transaksi.');
            const copy = makeNode('button', 'rename-preview-secondary', 'Salin draft lokal');
            copy.type = 'button';
            copy.addEventListener('click', copyLocalDraft);
            panel.appendChild(note);
            panel.appendChild(copy);
        }
    }

    async function copyLocalDraft() {
        const drafts = {};
        try {
            if (typeof window._scriptIsDirty === 'function' && window._scriptIsDirty() &&
                typeof window.collectScriptDataFromEditor === 'function') {
                drafts.source = window.collectScriptDataFromEditor();
            }
            if (typeof window._translationIsDirty === 'function' && window._translationIsDirty() &&
                typeof window._exportTranslationDraft === 'function') {
                drafts.translation = window._exportTranslationDraft();
            }
        } catch (error) {
            setStatus('Draft tidak dapat disalin: ' + error.message, 'error');
            return;
        }
        if (Object.keys(drafts).length === 0) {
            setStatus('Tidak ada draft lokal yang dapat disalin.', 'error');
            return;
        }
        const text = JSON.stringify({
            exportedAt: new Date().toISOString(),
            novel: currentlyEditing.novel,
            chapter: currentlyEditing.chapter,
            drafts
        }, null, 2);
        try {
            if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
                await navigator.clipboard.writeText(text);
            } else {
                const field = makeNode('textarea');
                field.value = text;
                field.setAttribute('readonly', '');
                field.style.position = 'fixed';
                field.style.opacity = '0';
                document.body.appendChild(field);
                field.select();
                const copied = document.execCommand && document.execCommand('copy');
                field.remove();
                if (!copied) throw new Error('Clipboard tidak tersedia.');
            }
            setStatus('Draft lokal telah disalin ke clipboard. Periksa isinya sebelum membuang draft.', null);
            setOperationSummary('Draft lokal sudah ada di clipboard. Gunakan alur editor untuk membuang draft, lalu pulihkan transaksi.');
        } catch (error) {
            setStatus('Draft tidak dapat disalin ke clipboard: ' + error.message, 'error');
        }
    }

    async function inspectOperations() {
        const blocked = documentBound() ? '' : 'Dokumen editor belum siap untuk diperiksa.';
        if (blocked) {
            setStatus(blocked, 'error');
            setOperationSummary(blocked, 'error');
            setOperationControls();
            return null;
        }
        const documentAtRequest = _mainDocument;
        _operationBusy = true;
        setOperationControls();
        try {
            const res = await ipcRenderer.invoke('rename:inspect-editor-document');
            if (documentAtRequest !== _mainDocument) return null;
            if (!res || !res.success) {
                setStatus((res && res.message) || 'Riwayat rename tidak dapat diperiksa.', 'error');
                setOperationSummary((res && res.message) || 'Riwayat rename tidak dapat diperiksa.', 'error');
                return null;
            }
            _inspection = { history: res.history, pending: res.pending || [] };
            renderRecovery(_inspection);
            const history = res.history || {};
            setOperationSummary('Riwayat rename: ' + (history.position || 0) + '/' +
                ((history.entries && history.entries.length) || 0) + ' langkah berlaku, batas ' +
                (history.limit || 50) + '.');
            return _inspection;
        } catch (error) {
            setStatus('Riwayat rename tidak dapat diperiksa: ' + error.message, 'error');
            setOperationSummary('Riwayat rename tidak dapat diperiksa.', 'error');
            return null;
        } finally {
            _operationBusy = false;
            setOperationControls();
        }
    }

    async function beginOperation(operation) {
        const blocked = operationBlockedMessage();
        if (blocked) {
            setStatus(blocked, 'error');
            setOperationSummary(blocked, 'error');
            setOperationControls();
            return;
        }
        let channel;
        let payload = {};
        if (operation === 'rename') {
            const symbol = selectedDeclaration();
            const input = el('rename-new-name');
            if (!_resultInfo || !symbol || !input || !input.value.trim()) {
                setStatus('Susun dulu rencana preview untuk deklarasi dan nama yang dipilih.', 'error');
                return;
            }
            channel = 'rename:begin-review';
            payload = { selection: { kind: symbol.kind, index: symbol.index, name: symbol.name,
                entryId: symbol.entryId }, newName: input.value.trim() };
        } else {
            channel = operation === 'undo' ? 'rename:begin-undo-review' : 'rename:begin-redo-review';
        }
        invalidateReview();
        const documentAtRequest = _mainDocument;
        _operationBusy = true;
        setOperationControls();
        try {
            const res = await ipcRenderer.invoke(channel, payload);
            if (documentAtRequest !== _mainDocument) return;
            if (!res || !res.success) {
                setStatus((res && res.message) || 'Peninjauan transaksi tidak dapat disusun.', 'error');
                setOperationSummary((res && res.message) || 'Peninjauan transaksi tidak dapat disusun.', 'error');
                return;
            }
            if (res.noop || !res.review) {
                setOperationSummary(res.message || 'Tidak ada perubahan yang perlu diterapkan.');
                return;
            }
            _review = res.review;
            if (_review.operation === 'undo' || _review.operation === 'redo') renderReversal(_review);
            else renderPlan(_review, res.issues);
            setOperationSummary(_review.requiresDecision
                ? 'Rencana ini memiliki referensi yang tidak dapat dipastikan. Pilih keputusan eksplisit sebelum menerapkan.'
                : 'Transaksi sudah ditinjau. Periksa proyeksi di atas lalu setujui penerapannya secara eksplisit.');
        } catch (error) {
            setStatus('Peninjauan transaksi gagal: ' + error.message, 'error');
            setOperationSummary('Peninjauan transaksi gagal.', 'error');
        } finally {
            _operationBusy = false;
            setOperationControls();
        }
    }

    /**
     * Muat ulang naskah dan terjemahan yang sedang ter-mount tanpa menerapkan
     * transaksi lagi. Melempar bila naskahnya gagal termuat.
     *
     * Termasuk kegagalan yang DITELAN loader lalu di-return: `loadChapterScript`
     * menangkap galat rendernya sendiri lalu mengosongkan `_scriptLoadedChapter`,
     * jadi promise yang selesai tanpa exception belum tentu berarti naskahnya
     * benar-benar tergambar. Karena itu keberhasilannya diperiksa lewat penanda
     * chapter yang dimuat, bukan sekadar "promise-nya tidak melempar".
     */
    async function reloadMountedDocuments() {
        if (typeof window.loadChapterScript === 'function') {
            await window.loadChapterScript(currentlyEditing.chapter);
            if (window._scriptLoadedChapter !== currentlyEditing.chapter) {
                throw new Error('naskah tidak termuat ulang setelah commit');
            }
        }
        const translation = el('translation-wrapper');
        if (translation && translation.style.display !== 'none' &&
            typeof window.renderTranslationView === 'function') {
            await window.renderTranslationView();
        }
    }

    // Identitas LOGIS dokumen (novel + chapter), bukan objek konteks main. Reload
    // menyangkut dokumen yang sama, dan loader produk memancarkan opening/loaded
    // yang MENERBITKAN owner baru untuk chapter yang sama pada tiap pemuatan. Kalau
    // kebutuhan reload disimpan sebagai objek `_mainDocument`, satu opening di
    // tengah reload yang gagal langsung membuat objeknya tak sama lagi, dan retry
    // mengira dokumennya berganti lalu membuang kebutuhan reload. Yang benar-benar
    // harus dilindungi adalah pindah ke chapter/novel LAIN, dan itu terbaca dari
    // `currentlyEditing`, bukan dari identitas objek konteks.
    function documentIdentity(doc) {
        return doc ? { novel: doc.storyTitle, chapter: doc.chapterName } : null;
    }

    function isCommittedDocumentStillOpen(identity) {
        return !!identity && !!currentlyEditing.chapter &&
            currentlyEditing.novel === identity.novel &&
            currentlyEditing.chapter === identity.chapter;
    }

    async function reloadAfterCommit(committed) {
        if (!isCommittedDocumentStillOpen(committed)) return;
        try {
            await reloadMountedDocuments();
            if (!isCommittedDocumentStillOpen(committed)) return;
            _reloadRequired = null;
            await inspectOperations();
        } catch (error) {
            // Commit sudah tercatat layanan. Tahan editing/simpan atas tampilan basi
            // sampai reload berhasil, tetapi jangan bekukan drawer: Baca Ulang yang
            // dipakai mencoba reload, bukan menerapkan ulang. Yang disimpan identitas
            // LOGIS dokumen, bukan objek konteks: opening produk boleh menerbitkan
            // owner baru untuk chapter yang sama, dan itu bukan pergantian dokumen.
            _reloadRequired = committed;
            setStatus('Rename sudah tercatat, tetapi editor gagal memuat ulang: ' + error.message +
                '. Klik Baca Ulang untuk memuat ulang dokumen; jangan menerapkan ulang.', 'error');
            setOperationSummary('Rename sudah tercatat. Naskah basi ditahan sampai Baca Ulang ' +
                'berhasil; penerapan tidak diulang.', 'error');
            setOperationControls();
        }
    }

    /**
     * Coba muat ulang dokumen yang sudah committed tetapi gagal digambar. Ini yang
     * dijalankan Baca Ulang saat `_reloadRequired` terisi: memuat ulang dokumen dan
     * revisinya, TANPA menerapkan transaksi lagi. Commit-nya sudah tercatat.
     */
    async function retryReloadAfterCommit() {
        const target = _reloadRequired;
        if (!target) return;
        if (!isCommittedDocumentStillOpen(target)) {
            // Kreator sudah pindah ke chapter/novel lain; penahanan basi tidak
            // berlaku lagi untuk dokumen yang sekarang terbuka.
            _reloadRequired = null;
            setOperationControls();
            return;
        }
        _operationBusy = true;
        setOperationControls();
        setStatus('Memuat ulang dokumen editor setelah rename...', null);
        try {
            await reloadMountedDocuments();
            if (!isCommittedDocumentStillOpen(target)) return;
            _reloadRequired = null;
            setStatus('Dokumen editor berhasil dimuat ulang. Rename tetap yang sudah tercatat.', null);
            setOperationSummary('Dokumen editor sudah dimuat ulang tanpa penerapan baru.');
            await inspectOperations();
        } catch (error) {
            // Retry yang gagal tidak boleh menghapus hak mencoba lagi. Loader produk
            // memancarkan opening yang MENGOSONGKAN `_reloadRequired` di tengah retry
            // ini (lihat bindMainDocument), jadi tanpa pemasangan ulang kegagalan
            // berikutnya kehilangan keadaan perlu-reload dan Baca Ulang berikutnya
            // jatuh ke refresh daftar biasa. Dipasang lagi HANYA bila dokumen yang
            // committed masih terbuka; kalau kreator sudah pindah chapter/novel,
            // biarkan tetap kosong agar chapter baru tidak ikut tertahan.
            if (isCommittedDocumentStillOpen(target)) _reloadRequired = target;
            setStatus('Pemuatan ulang masih gagal: ' + error.message +
                '. Rename tetap tercatat. Klik Baca Ulang lagi atau buka ulang chapter.', 'error');
            setOperationSummary('Rename sudah tercatat. Pemuatan ulang masih gagal; coba lagi ' +
                'tanpa menulis ulang.', 'error');
        } finally {
            _operationBusy = false;
            setOperationControls();
        }
    }

    async function applyReview() {
        const review = _review;
        const blocked = operationBlockedMessage();
        if (!review || blocked) {
            const message = blocked || 'Tidak ada transaksi rename yang telah ditinjau untuk diterapkan.';
            setStatus(message, 'error');
            setOperationSummary(message, 'error');
            setOperationControls();
            return;
        }
        const decisionSelect = el('rename-risk-decision');
        let decision;
        if (review.requiresDecision) {
            if (!decisionSelect || decisionSelect.value !== 'accept-unverifiable') {
                setStatus('Pilih keputusan eksplisit untuk referensi yang tidak dapat dipastikan.', 'error');
                return;
            }
            decision = { planFingerprint: review.planFingerprint, acknowledgedUnverifiable: true };
        }
        const label = review.operation === 'undo' ? 'membatalkan' : review.operation === 'redo'
            ? 'mengulangi' : 'menerapkan';
        if (!window.confirm('Setujui untuk ' + label + ' transaksi rename lintas dokumen ini?')) return;

        const approval = review.operation && review.operation !== 'rename'
            ? { direction: review.operation, planFingerprint: review.planFingerprint,
                historyPosition: review.historyPosition }
            : { direction: 'rename' };
        const documentAtCommit = _mainDocument;
        _operationBusy = true;
        setOperationControls();
        try {
            const res = await ipcRenderer.invoke('rename:apply-reviewed', {
                handle: review.handle,
                planFingerprint: review.planFingerprint,
                approval,
                decision
            });
            if (documentAtCommit !== _mainDocument) return;
            if (!res || !res.success || !res.result || !res.result.committed) {
                const message = (res && res.message) || 'Transaksi rename tidak berhasil diterapkan.';
                setStatus(message, 'error');
                setOperationSummary(message, 'error');
                if (res && res.result && res.result.state === 'perlu-recovery') {
                    _review = null;
                    await inspectOperations();
                }
                return;
            }
            _review = null;
            setStatus('Transaksi rename telah committed. Memuat ulang dokumen editor...', null);
            setOperationSummary('Transaksi rename telah committed. Memuat ulang naskah dan terjemahan tanpa menulis ulang.');
            await reloadAfterCommit(documentIdentity(documentAtCommit));
        } catch (error) {
            setStatus('Penerapan rename gagal: ' + error.message, 'error');
            setOperationSummary('Penerapan rename gagal.', 'error');
        } finally {
            _operationBusy = false;
            setOperationControls();
        }
    }

    async function recoverPending(item) {
        const blocked = recoveryBlockedMessage();
        if (blocked) {
            setStatus(blocked, 'error');
            return;
        }
        if (!window.confirm('Pulihkan transaksi rename tertunda ' + item.transactionId + '? Ini mengembalikan dokumen dari bukti transaksi.')) return;
        const documentAtRequest = _mainDocument;
        _operationBusy = true;
        setOperationControls();
        try {
            const res = await ipcRenderer.invoke('rename:recover-pending', { transactionId: item.transactionId });
            if (documentAtRequest !== _mainDocument) return;
            if (!res || !res.success) {
                setStatus((res && res.message) || 'Pemulihan transaksi gagal.', 'error');
                setOperationSummary((res && res.message) || 'Pemulihan transaksi gagal.', 'error');
                return;
            }
            setStatus('Pemulihan transaksi selesai. Memuat ulang dokumen editor...', null);
            setOperationSummary('Pemulihan selesai. Memuat ulang dokumen tanpa menerapkan rename baru.');
            await reloadAfterCommit(documentIdentity(documentAtRequest));
        } catch (error) {
            setStatus('Pemulihan transaksi gagal: ' + error.message, 'error');
            setOperationSummary('Pemulihan transaksi gagal.', 'error');
        } finally {
            _operationBusy = false;
            setOperationControls();
        }
    }

    async function bindMainDocument(payload) {
        const storyTitle = payload && payload.storyTitle;
        const chapterName = payload && payload.chapterName;
        if (!storyTitle || !chapterName || currentlyEditing.novel !== storyTitle ||
            currentlyEditing.chapter !== chapterName) return;
        const request = ++_bindRequest;
        _mainDocument = null;
        _inspection = null;
        _reloadRequired = null;
        invalidateReview('Dokumen editor dimuat ulang. Peninjauan sebelumnya tidak berlaku.');
        setOperationControls();
        try {
            const res = await ipcRenderer.invoke('rename:bind-editor-document', { storyTitle, chapterName });
            if (request !== _bindRequest || !res || !res.success || currentlyEditing.novel !== storyTitle ||
                currentlyEditing.chapter !== chapterName) return;
            _mainDocument = res.document;
            setOperationSummary('Dokumen editor siap. Periksa riwayat rename atau susun rencana baru.');
            setOperationControls();
            await inspectOperations();
        } catch (error) {
            setOperationSummary('Konteks transaksi editor tidak dapat dipasang: ' + error.message, 'error');
            setOperationControls();
        }
    }

    function releaseMainDocument() {
        _bindRequest++;
        _mainDocument = null;
        _inspection = null;
        _reloadRequired = null;
        invalidateReview('Dokumen editor ditutup atau berganti.');
        ipcRenderer.invoke('rename:release-editor-document').catch(() => {});
        renderRecovery(null);
        setOperationControls();
    }

    window._renameEditorDocumentOpening = bindMainDocument;
    window._renameEditorDocumentLoaded = bindMainDocument;
    window._renameEditorDocumentClosing = releaseMainDocument;

    // ---- Buka dan tutup --------------------------------------------------

    function canvasRow() {
        return el('script-canvas-row');
    }

    function openPanel() {
        if (_open) return;
        _open = true;
        const row = canvasRow();
        if (row) row.classList.add('rename-preview-open');
        const btn = el('open-rename-preview-btn');
        if (btn) btn.setAttribute('aria-expanded', 'true');
        const input = el('rename-new-name');
        if (input) input.value = '';
        setOperationControls();
        requestSymbolList();
    }

    function closePanel() {
        if (!_open) return;
        _open = false;
        // Menutup panel MENCABUT hak jawaban yang masih di jalan untuk menggambar
        // apa pun. Tanpa ini, jawaban yang datang sesudahnya akan mengisi panel
        // yang sudah ditinggalkan, lalu terlihat lagi saat panel dibuka kembali
        // seolah itu rencana untuk chapter yang sekarang. Maksudnya ikut berganti,
        // jadi rangkaian Baca Ulang yang masih menunggu daftar juga gugur.
        _requestGeneration++;
        _intentGeneration++;
        _docOwner = null;
        _symbols = [];
        _chapterInfo = null;
        invalidateReview('Panel rename ditutup.');
        _inspection = null;
        const row = canvasRow();
        if (row) row.classList.remove('rename-preview-open');
        const btn = el('open-rename-preview-btn');
        if (btn) btn.setAttribute('aria-expanded', 'false');
        _resultInfo = null;
        clearNode(el('rename-preview-result'));
        clearNode(el('rename-preview-source'));
        renderRecovery(null);
        setStatus('', null);
        setOperationControls();
    }

    // ---- Integrasi workspace ---------------------------------------------

    const openBtn = el('open-rename-preview-btn');
    if (openBtn) {
        openBtn.addEventListener('click', () => {
            if (!currentlyEditing.chapter) {
                showNotification('Buka sebuah chapter dulu untuk melihat rencana rename simbolnya.', 'error');
                return;
            }
            if (_open) closePanel(); else openPanel();
        });
    }

    const closeBtn = el('close-rename-preview');
    if (closeBtn) closeBtn.addEventListener('click', closePanel);

    const previewBtn = el('rename-preview-btn');
    if (previewBtn) previewBtn.addEventListener('click', requestPlan);

    const refreshBtn = el('rename-preview-refresh');
    if (refreshBtn) {
        // Baca Ulang adalah satu rangkaian yang membentang melewati sebuah
        // pembacaan disk: baca daftarnya dulu, baru susun rencananya. Selama jeda
        // itu kreator boleh berpindah chapter, menutup panel, atau mengganti
        // maksudnya, dan tiga hal itu membatalkan kelanjutan yang berbeda-beda.
        // Memeriksa "panel terbuka dan ada owner" saja tidak cukup: keduanya tetap
        // benar untuk dokumen yang SAMA SEKALI LAIN, dan kelanjutannya lalu
        // menyusun rename untuk chapter yang baru dengan maksud yang lama.
        refreshBtn.addEventListener('click', async () => {
            // Setelah commit yang reload-nya gagal, Baca Ulang berpindah tugas: ia
            // memuat ulang dokumen yang basi, bukan menyusun ulang daftar/rencana.
            // Penerapan tidak diulang; transaksinya sudah tercatat layanan.
            if (_reloadRequired) { await retryReloadAfterCommit(); return; }

            // Deklarasi yang sedang dipilih ditangkap SEBELUM daftarnya dibuang.
            // Tanpa ini pilihannya jatuh ke deklarasi pertama daftar baru, dan
            // rencananya disusun untuk simbol yang tidak pernah dipilih kreator.
            // Kegagalan itu tidak terlihat di layar sampai hasilnya sudah tergambar.
            const previous = selectedDeclaration();
            const intent = _intentGeneration;

            // Muat ulang daftarnya dulu, baru rencananya. Daftar yang basi akan
            // menunjuk posisi entri yang isinya sudah lain, dan rencana yang
            // disusun di atasnya ditolak planner dengan alasan yang membingungkan.
            const owner = await requestSymbolList();

            // Tiga syarat, tiga kegagalan yang berbeda. Pemuatannya sendiri gagal
            // atau dibatalkan; daftar lain sudah menggantikannya sesudah itu; atau
            // kreator sudah berpindah maksud selagi daftarnya dibaca. Perbandingan
            // `_docOwner !== owner` memakai owner yang dikembalikan pemuatan INI,
            // bukan owner sebelum pemuatan: pemuatan yang sah memang selalu
            // menghasilkan owner baru, jadi membandingkan dengan yang lama akan
            // menolak setiap refresh.
            if (!owner) return;
            if (!_open || _docOwner !== owner) return;
            if (intent !== _intentGeneration) return;

            const position = rematchDeclaration(previous);
            if (previous && position < 0) {
                // Pilihannya dikosongkan betulan, bukan cuma diberi keterangan.
                // Diagnosis yang meminta kreator memilih ulang sementara dropdown
                // masih menyorot deklarasi pertama adalah undangan untuk menekan
                // Lihat Rencana dan mendapat rename yang tidak pernah diminta.
                clearSelection();
                setStatus('Deklarasi yang tadi dipilih tidak lagi dapat dipastikan ' +
                    'pada isi yang sekarang tersimpan. Pilih ulang deklarasinya, lalu ' +
                    'tekan Lihat Rencana.', 'error');
                return;
            }
            if (position >= 0) el('rename-symbol-select').value = String(position);
            await requestPlan();
        });
    }

    const beginReviewBtn = el('rename-begin-review-btn');
    if (beginReviewBtn) beginReviewBtn.addEventListener('click', () => beginOperation('rename'));
    const applyBtn = el('rename-apply-btn');
    if (applyBtn) applyBtn.addEventListener('click', applyReview);
    const undoRenameBtn = el('rename-undo-btn');
    if (undoRenameBtn) undoRenameBtn.addEventListener('click', () => beginOperation('undo'));
    const redoRenameBtn = el('rename-redo-btn');
    if (redoRenameBtn) redoRenameBtn.addEventListener('click', () => beginOperation('redo'));
    const inspectRenameBtn = el('rename-inspect-btn');
    if (inspectRenameBtn) inspectRenameBtn.addEventListener('click', inspectOperations);
    const decisionInput = el('rename-risk-decision');
    if (decisionInput) decisionInput.addEventListener('change', setOperationControls);

    // Draft yang baru diketik menggugurkan hak penerapan yang lahir dari versi
    // tersimpan sebelumnya. Pemeriksaan ulang di tombol tetap ada sebagai pagar
    // terakhir, tetapi sesi juga dilepas saat perubahan terjadi agar tidak hidup
    // diam-diam sambil kreator mengedit dokumen yang sama.
    document.addEventListener('input', (event) => {
        const target = event.target;
        if (!_review || !target || typeof target.closest !== 'function') return;
        if (target.closest('#script-editor-area, #translation-body')) {
            invalidateReview('Draft dokumen berubah. Tinjau ulang rename dari versi yang sudah disimpan.');
            setOperationControls();
        }
    });

    // `inert` menghentikan interaksi elemen editor, tetapi shortcut global
    // dipasang pada document oleh editor naskah. Tangkap tombol ini lebih awal
    // agar Ctrl+S dan Undo ketikan lama tidak menyelinap saat transaksi berjalan.
    document.addEventListener('keydown', (event) => {
        // Selama operasi menunggu, bekukan semuanya: tidak ada tombol yang boleh
        // masuk di tengah transaksi.
        if (_operationBusy) {
            event.preventDefault();
            event.stopImmediatePropagation();
            return;
        }
        // Setelah commit yang reload-nya gagal, naskah dan tabel basi ditahan.
        // Yang dibekukan cukup shortcut yang dapat MENULIS atau menghidupkan
        // snapshot basi: Ctrl/Cmd+S (simpan), Ctrl/Cmd+Z dan Ctrl/Cmd+Y (Undo/Redo
        // ketikan). Ini diblokir di mana pun fokusnya, TERMASUK dari dalam drawer:
        // Ctrl+S yang lolos lewat drawer sama saja menimpa disk yang sudah berganti.
        // Tombol Baca Ulang dipakai lewat klik, jadi pemblokiran tombol ini tidak
        // menghalangi retry; ketikan biasa di input drawer tetap diteruskan.
        if (!_reloadRequired) return;
        const mod = event.ctrlKey || event.metaKey;
        if (!mod) return;
        const key = (event.key || '').toLowerCase();
        if (key !== 's' && key !== 'z' && key !== 'y') return;
        event.preventDefault();
        event.stopImmediatePropagation();
    }, true);

    const nameInput = el('rename-new-name');
    if (nameInput) {
        nameInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') { e.preventDefault(); requestPlan(); }
        });
        nameInput.addEventListener('input', () => {
            if (!_open) return;
            discardResult('Nama usulan berubah. Tekan Lihat Rencana untuk menyusun ' +
                'rencananya lagi.');
        });
    }

    const symbolSelect = el('rename-symbol-select');
    if (symbolSelect) {
        symbolSelect.addEventListener('change', () => {
            if (!_open) return;
            discardResult('Deklarasi terpilih berubah. Tekan Lihat Rencana untuk ' +
                'rencananya lagi.');
        });
    }

    function syncOpenBtn() {
        if (!openBtn) return;
        openBtn.disabled = !currentlyEditing.chapter;
    }

    if (typeof VN !== 'undefined' && VN.Events) {
        VN.Events.on('documents:dirty-changed', (event) => {
            if (!event || (event.id !== 'script' && event.id !== 'translation')) return;
            if (event.dirty && _review) {
                invalidateReview('Status draft berubah. Tinjau ulang rename setelah dokumen bersih.');
            }
            setOperationControls();
        });
        VN.Events.on('editing:chapter', () => {
            releaseMainDocument();
            syncOpenBtn();
            if (!_open) return;
            if (!currentlyEditing.chapter) { closePanel(); return; }
            requestSymbolList();
        });
    }
    syncOpenBtn();
    setOperationControls();

    // Dibaca test dan diagnosis saja. Handle tetap milik layanan main, tidak
    // tersedia lewat ekspor renderer ini.
    window._renamePreviewDocOwner = () => (_docOwner ? Object.assign({}, _docOwner) : null);
    window._renamePreviewIsOpen = () => _open;

    console.log('[VN RenamePreview] Module dimuat.');
})();
