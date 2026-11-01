// === translationOverlayPanel.js ===
// Pertukaran overlay terjemahan berbasis ID (VN-05 C5) di view Terjemahan: pilih
// bahasa, ekspor bahan, impor JSON hasil penerjemah, tinjau diagnosis, lalu simpan
// overlay lewat tombol Simpan di panel ini. Backend: IPC translation-overlay:* di
// vn-engine/translation-overlay-ipc.js.
//
// Main yang memegang handle pembacaan, revisi, kandidat, dan pemilihan berkas.
// Panel ini cuma menyebut generasi dokumen dan id kandidat, jadi tidak ada path atau
// revisi yang bisa disetir dari sini.
//
// Tabel legacy di bawah panel tidak disentuh: draft, revisi, dan tombol simpannya
// milik translationEditor.js. Panel ini juga sengaja TIDAK terdaftar di
// VN.Documents. "Simpan semua" dan Ctrl+S tidak boleh memasang overlay yang belum
// disetujui lewat tombol Simpan di sini.
//
// Chapter tanpa ID mendapat aksi "Tinjau penyiapan ID" (VN-05 C6): proyeksi rencana
// dari IPC identity-setup:preview di vn-engine/identity-setup-preview.js, baca-saja.
//
// Penerapannya (VN-05 C8) langkah terpisah dan tidak pernah memakai previewId.
// "Siapkan penerapan" meminta rencana TRANSAKSI baru dari layanan C7 lewat
// identity-setup:begin-review (vn-engine/rename-editor-ipc.js), proyeksinya
// menggantikan pratinjau karena ID calon pratinjau memang belum resmi, lalu
// "Terapkan ID" cuma menyetujui handle dan sidik jari rencana itu. Rencana tidak
// pernah disusun ulang diam-diam saat Terapkan ditekan. Pemulihan transaksi tertunda
// memakai pintu rename:inspect/recover yang sudah ada, dan sengaja bisa dicapai
// walau overlay atau pratinjaunya sendiri ditolak karena transaksi itu.

(function () {
    'use strict';

    const el = (id) => document.getElementById(id);
    const LANGUAGE_PATTERN = /^[a-z]{2,5}$/;

    const STATUS_LABEL = {
        valid: 'Siap dipakai',
        stale: 'Basi: sumber berubah, teks sumber dipakai',
        missing: 'Belum diterjemahkan, teks sumber dipakai',
        invalid: 'Tidak sah, teks sumber dipakai',
        'source-no-id': 'Sumber tanpa ID, teks sumber dipakai'
    };

    const SETUP_STATUS_TEXT = {
        siap: 'rencananya dapat disusun tanpa masalah.',
        'tidak-perlu': 'chapter ini sudah memiliki seluruh identitasnya, jadi tidak ada yang perlu disiapkan.',
        'tidak-aman': 'rencana ini tidak aman diterapkan. Masalah di bawah harus dibereskan lebih dulu.'
    };
    const FILE_STATE_LABEL = {
        present: 'Ada',
        absent: 'Belum ada',
        unreadable: 'Tidak dapat dibaca',
        corrupt: 'Bukan JSON yang sah'
    };
    const FILE_ACTION_LABEL = {
        diubah: 'Diubah',
        dibuat: 'Dibuat baru',
        tetap: 'Tidak berubah',
        ditolak: 'Ditolak',
        'tidak-ikut': 'Tidak termasuk rencana',
        'belum-diperiksa': 'Belum diperiksa',
        'tidak-dapat-dipakai': 'Tidak dapat dipakai'
    };
    const ORIGIN_LABEL = {
        dipertahankan: 'ID lama dipertahankan',
        'calon-baru': 'Calon ID baru'
    };
    const REVIEW_ORIGIN_LABEL = {
        dipertahankan: 'ID lama dipertahankan',
        'calon-baru': 'ID baru bila disetujui'
    };
    const DOCUMENT_ACTION_LABEL = {
        dibuat: 'Dibuat baru',
        diubah: 'Diubah'
    };
    // Kode yang berarti chapter ditahan transaksi tertunda. Begitu salah satunya
    // terlihat, jalan ke pemulihan dibuka di panel ini juga.
    const PENDING_CODES = ['CHAPTER_MENUNGGU_RECOVERY', 'ARTEFAK_TIDAK_DAPAT_DIPERIKSA'];
    const NOTICE_TITLE = {
        berhasil: 'ID chapter diterapkan.',
        noop: 'Tidak ada yang diterapkan: seluruh identitas chapter ini sudah ada.',
        ditolak: 'Penerapan ID ditolak. Tidak ada berkas yang berubah.',
        dipulihkan: 'Penerapan ID berhenti di tengah dan sudah dipulihkan di tempat. Berkas chapter kembali ' +
            'seperti sebelum penerapan, dan tidak ada ID yang diterapkan.',
        'perlu-recovery': 'Penerapan ID berhenti di tengah dan belum dapat dipulihkan otomatis. Chapter ini ' +
            'ditahan sampai transaksi tertundanya dipulihkan.',
        'tidak-dapat-dipastikan': 'Hasil penerapan ID tidak dapat dipastikan dari editor ini.',
        'sedang-berjalan': 'Penerapan ID untuk rencana ini masih berjalan. Tunggu hasilnya.',
        pulih: 'Transaksi tertunda dipulihkan.'
    };

    // ---- State -------------------------------------------------------------
    //
    // `_doc` adalah dokumen overlay yang sedang dipegang panel: novel, chapter,
    // bahasa, dan generasi yang diterbitkan main. Setiap jawaban async dicocokkan
    // dengan IDENTITAS objek ini, bukan dengan nama chapter/bahasa. Menutup lalu
    // membuka lagi chapter dan bahasa yang sama menghasilkan objek baru, jadi
    // jawaban milik pembukaan lama tidak bisa mengaku sebagai miliknya.
    //
    // Kandidat juga objek. Simpan yang selesai cuma mengubah kandidat yang memang
    // dikirim; kalau kreator sudah mengimpor berkas lain selagi simpan berjalan,
    // kandidat baru itu tetap ditinjau apa adanya.
    let _openToken = 0;
    let _doc = null;
    let _material = null;
    let _candidate = null;
    let _rejected = null;
    let _lastSave = null;
    let _mainBound = false;

    // Pratinjau penyiapan ID ikut dokumen yang membukanya. Dokumen yang ditutup
    // menggugurkan pratinjaunya, dan token membedakan Baca ulang dari permintaan
    // sebelumnya pada dokumen yang sama: jawaban yang kalah tidak dipasang.
    let _setup = null;
    let _setupToken = 0;

    // Hasil penerapan identitas dan jalan pemulihannya hidup LEBIH LAMA dari dokumen
    // overlay. Pemuatan ulang sesudah commit memakai loader naskah produk, dan loader
    // itu berpindah view lalu menutup dokumen overlay; kalau hasilnya ikut `_doc`,
    // laporan commit hilang tepat saat editor sedang membuktikannya. Keduanya diikat
    // ke chapter (novel + nama) dan gugur saat chapter atau novel berganti.
    let _notice = null;
    let _recovery = null;
    // Transaksi sedang berjalan di main (apply/recovery) atau hasilnya sedang dimuat
    // ulang. Selama terisi, layar editor inert, shortcut ditelan, dan hold dokumen
    // produk (VN.Documents.holdForTransaction) menahan simpan dan navigasi.
    let _busy = null;

    function owns(doc) {
        return !!doc && _doc === doc &&
            currentlyEditing.novel === doc.novel && currentlyEditing.chapter === doc.chapter;
    }

    function setStatus(text, kind) {
        const status = el('trans-overlay-status');
        if (!status) return;
        status.textContent = text || '';
        status.classList.toggle('trans-error', kind === 'error');
    }

    function node(tag, props, children) {
        const n = document.createElement(tag);
        Object.keys(props || {}).forEach((key) => {
            const value = props[key];
            if (key === 'text') n.textContent = value;
            else if (key === 'class') n.className = value;
            else if (key === 'disabled') n.disabled = !!value;
            else n.setAttribute(key, value);
        });
        (children || []).forEach((child) => { if (child) n.appendChild(child); });
        return n;
    }

    function scriptDraftDirty() {
        try {
            return typeof window._scriptIsDirty === 'function' && !!window._scriptIsDirty();
        } catch (_) {
            return true;
        }
    }

    function translationDraftDirty() {
        try {
            return typeof window._translationIsDirty === 'function' && !!window._translationIsDirty();
        } catch (_) {
            return true;
        }
    }

    function invoke(channel, payload) {
        return Promise.resolve()
            .then(() => ipcRenderer.invoke(channel, payload))
            .catch(error => ({ success: false, message: error && error.message ? error.message : String(error),
                issues: [] }));
    }

    // ---- Penahan penerapan identitas (VN-05 C8) -----------------------------

    function onChapter(target) {
        return !!target && currentlyEditing.novel === target.novel && currentlyEditing.chapter === target.chapter;
    }

    /**
     * Apa saja yang MENAHAN persiapan dan penerapan ID, sebagai kalimat.
     *
     * Kotor dan tidak-dapat-dipastikan sama-sama menahan, persis pagar rename:
     * pemeriksaan draft yang melempar atau belum terpasang bukan bukti bersih. Naskah
     * sumber selalu punya pemeriksaan begitu chapter terbuka, jadi yang hilang dihitung
     * tidak diketahui; tabel legacy boleh memang belum memegang dokumen. Kandidat
     * overlay ikut menahan karena diagnosisnya disusun dari sumber tanpa ID.
     *
     * Penahanan ini tidak menyimpan, membuang, atau menggabung apa pun. Kreator
     * menyelesaikan draftnya lewat alur editor yang sudah ada.
     */
    function identityHolds() {
        const holds = [];
        const probe = (name, label, missingIsUnknown) => {
            const check = window[name];
            if (typeof check !== 'function') {
                if (missingIsUnknown) holds.push(label + ' (statusnya belum dapat diperiksa)');
                return;
            }
            try {
                if (check()) holds.push(label + ' yang belum disimpan');
            } catch (_) {
                holds.push(label + ' (statusnya tidak dapat dipastikan)');
            }
        };
        probe('_scriptIsDirty', 'draft naskah', true);
        probe('_translationIsDirty', 'draft tabel terjemahan legacy', false);
        if (_candidate) holds.push('kandidat overlay "' + _candidate.fileName + '" yang belum disimpan');
        if (typeof VN !== 'undefined' && VN.Documents && VN.Documents._saveAllPromise) {
            holds.push('penyimpanan dokumen yang sedang berjalan');
        }
        return holds;
    }

    function holdMessage(holds, action) {
        return action + ' ditahan karena ada ' + holds.join(', ') + '. Simpan atau batalkan lewat alur editor ' +
            'yang biasa, lalu coba lagi. Penerapan selalu memakai versi yang tersimpan di disk.';
    }

    function pendingIssue(issues) {
        return (issues || []).some(item => item && PENDING_CODES.includes(item.code));
    }

    function armRecovery(novel, chapter, reason) {
        if (_recovery && _recovery.novel === novel && _recovery.chapter === chapter) {
            if (reason) _recovery.reason = reason;
            return _recovery;
        }
        _recovery = { novel, chapter, reason: reason || null, busy: false, pending: null, message: null };
        return _recovery;
    }

    function documentsApi() {
        return typeof VN !== 'undefined' && VN.Documents && typeof VN.Documents.holdForTransaction === 'function'
            ? VN.Documents : null;
    }

    function freezeEditor(on) {
        const screen = el('editor-main-screen');
        if (!screen) return;
        screen.inert = on;
        screen.classList.toggle('rename-operation-busy', on);
    }

    function beginBusy(phase, reason) {
        const docs = documentsApi();
        _busy = { phase, hold: docs ? docs.holdForTransaction(reason) : null };
        freezeEditor(true);
    }

    // Fase pemuatan ulang: loader naskah produk berpindah view sendiri, jadi hold
    // membuka perpindahan view untuk pemegangnya. Simpan dan dialog draft tetap ditahan.
    function busyReloading() {
        if (!_busy) return;
        _busy.phase = 'reload';
        const docs = documentsApi();
        if (docs && _busy.hold && typeof docs.allowViewSwitch === 'function') docs.allowViewSwitch(_busy.hold, true);
    }

    function endBusy() {
        const docs = documentsApi();
        if (_busy && _busy.hold && docs) docs.releaseTransactionHold(_busy.hold);
        _busy = null;
        freezeEditor(false);
    }

    // ---- Render ------------------------------------------------------------

    function summaryText(diagnosis) {
        const s = diagnosis.stats || {};
        const parts = [
            'valid ' + (s.valid || 0),
            'basi ' + (s.stale || 0),
            'belum diterjemahkan ' + (diagnosis.missingTranslatable || 0),
            'tidak sah ' + (s.invalid || 0),
            'orphan ' + (s.orphan || 0)
        ];
        if (s.sourceWithoutId) parts.push('sumber tanpa ID ' + s.sourceWithoutId);
        return parts.join(' · ');
    }

    function textsNode(texts) {
        const wrap = node('div');
        if (!texts) return wrap;
        if (texts.speaker !== null) wrap.appendChild(node('div', { class: 'trans-field-label', text: 'Pembicara: ' + texts.speaker }));
        if (texts.text !== null) wrap.appendChild(node('div', { text: texts.text }));
        (texts.choices || []).forEach((choice, i) => {
            if (choice !== null) wrap.appendChild(node('div', { text: 'Opsi ' + (i + 1) + ': ' + choice }));
        });
        return wrap;
    }

    function diagnosisTable(diagnosis) {
        const body = node('tbody');
        diagnosis.rows.forEach((row) => {
            body.appendChild(node('tr', { 'data-status': row.status }, [
                node('td', { class: 'trans-col-idx', text: String(row.index) }),
                node('td', { text: row.entryId || '' }),
                node('td', { text: STATUS_LABEL[row.status] || row.status }),
                node('td', { class: 'trans-col-src' }, [textsNode(row.source)]),
                node('td', {}, [textsNode(row.candidate)])
            ]));
        });
        return node('table', { class: 'trans-table' }, [
            node('thead', {}, [node('tr', {}, [
                node('th', { class: 'trans-col-idx', text: '#' }),
                node('th', { text: 'ID' }),
                node('th', { text: 'Status' }),
                node('th', { text: 'Sumber (tersimpan)' }),
                node('th', { text: 'Terjemahan kandidat' })
            ])]),
            body
        ]);
    }

    function errorBox(title, errors, extraLines) {
        const box = node('div', { class: 'trans-parity-warn' }, [node('div', { text: title })]);
        (errors || []).forEach((item) => {
            const where = item.entryId ? ' (' + item.entryId + ')' : (item.index !== null && item.index !== undefined
                ? ' (entri ' + item.index + ')' : '');
            box.appendChild(node('div', { text: item.code + where + ': ' + item.message }));
        });
        (extraLines || []).forEach(line => box.appendChild(node('div', { text: line })));
        return box;
    }

    function simpleTable(headers, rows) {
        const body = node('tbody');
        rows.forEach(cells => body.appendChild(node('tr', {}, cells.map(text => node('td', { text: text })))));
        return node('table', { class: 'trans-table' }, [
            node('thead', {}, [node('tr', {}, headers.map(text => node('th', { text: text })))]),
            body
        ]);
    }

    function setupIdentityLines(p) {
        const lines = [];
        const chapter = p.chapter || {};
        if (chapter.state === 'unreadable' || chapter.state === 'corrupt') {
            lines.push('Identitas chapter: chapter-meta.json tidak dapat dipakai, lihat masalah di atas.');
        } else if (chapter.origin === 'calon-baru') {
            lines.push('Identitas chapter: calon ' + chapter.chapterId + ' (baru, ditulis ke chapter-meta.json saat ' +
                'diterapkan).');
        } else if (chapter.chapterId) {
            lines.push('Identitas chapter: ' + chapter.chapterId + ' (dipertahankan)' + (chapter.writable ? '.'
                : '. chapter-meta.json dibuat versi aplikasi lain dan tidak boleh ditulis ulang dari sini.'));
        } else if (!p.planned) {
            lines.push('Identitas chapter: belum diperiksa karena bahan chapter belum dapat dipakai.');
        }
        const project = p.project || {};
        if (project.state === 'absent') {
            lines.push('Identitas novel: novel-meta.json tidak ada, jadi novel ini belum menyimpan ID proyek.');
        } else if (project.state === 'unreadable' || project.state === 'corrupt') {
            lines.push('Identitas novel: novel-meta.json tidak dapat dipakai, lihat masalah di atas.');
        } else if (project.origin === 'calon-baru') {
            // Planner mengusulkan id proyek, tetapi penerapan versi ini tidak menulis
            // novel-meta.json sama sekali. Menyebut "ditulis saat diterapkan" di sini
            // menjanjikan sesuatu yang tombol Terapkan-nya tidak akan pernah lakukan.
            lines.push('Identitas novel: novel-meta.json belum menyimpan ID proyek. Planner mengusulkan calon ' +
                project.projectId + ', tetapi versi ini tidak membuat ID novel.');
        } else if (project.projectId) {
            lines.push('Identitas novel: ' + project.projectId + ' (dipertahankan).');
        }
        const e = p.entries || {};
        lines.push('Entri naskah: ' + (e.total || 0) + ' entri, ' + (e.retained || 0) + ' ID lama dipertahankan, ' +
            (e.created || 0) + ' calon ID baru.');
        return lines;
    }

    function setupPreviewView(p) {
        const wrap = node('div', { id: 'trans-setup-result', 'data-status': p.status });
        wrap.appendChild(node('p', { class: 'trans-note', text: 'Pratinjau penyiapan ID untuk chapter "' +
            p.chapterName + '": ' + (SETUP_STATUS_TEXT[p.status] || p.status) }));
        wrap.appendChild(node('p', { class: 'trans-note', text: 'Belum diterapkan. Pratinjau ini tidak menulis apa pun. ' +
            'ID calon di bawah belum resmi dan berganti setiap kali pratinjau dibaca ulang. Penerapan menyusun ' +
            'rencana transaksinya sendiri dari isi disk saat itu, dan ID di rencana itulah yang ditawarkan untuk ' +
            'disetujui.' }));
        if (scriptDraftDirty() || translationDraftDirty()) {
            wrap.appendChild(node('p', { class: 'trans-note trans-error', text: 'Rencana ini disusun dari versi yang ' +
                'tersimpan di disk. Perubahan naskah atau terjemahan yang belum disimpan tidak ikut di dalamnya dan ' +
                'tidak disentuh pratinjau ini. Setelah perubahan itu disimpan, baca ulang pratinjaunya.' }));
        }
        const issues = p.issues || [];
        const errors = issues.filter(item => item.severity === 'error');
        if (p.errorCount > 0) {
            wrap.appendChild(errorBox('Masalah yang menahan rencana' + (p.errorCount > errors.length
                ? ' (' + p.errorCount + ' masalah, sebagian ditampilkan)' : '') + ':', errors));
        }
        setupIdentityLines(p).forEach(line => wrap.appendChild(node('p', { class: 'trans-note', text: line })));

        wrap.appendChild(simpleTable(['Berkas', 'Keadaan di disk', 'Rencana'], (p.files || []).map(file => [
            file.file,
            FILE_STATE_LABEL[file.state] || file.state,
            FILE_ACTION_LABEL[file.action] || file.action
        ])));

        const translations = p.translations || [];
        if (translations.length > 0) {
            translations.forEach((t) => {
                let text = t.file + ': ';
                if (t.action === 'diubah' || t.action === 'tetap') {
                    text += 'dipasangkan per posisi, ' + t.copied + ' ID disalin dari naskah dasar, ' + t.retained +
                        ' sudah sama.';
                } else if (t.action === 'ditolak') {
                    text += 'tidak dipasangkan, lihat masalah di atas.';
                } else {
                    text += (FILE_ACTION_LABEL[t.action] || t.action) + '.';
                }
                wrap.appendChild(node('p', { class: 'trans-note', text: text }));
            });
            wrap.appendChild(node('p', { class: 'trans-note', text: 'Pasangan terjemahan legacy ditentukan per posisi: ' +
                'entri ke-n terjemahan dianggap terjemahan entri ke-n naskah dasar. Pemeriksaan struktur dan field di ' +
                'luar teks hanya menangkap pergeseran yang masih berbekas. Dua entri berbentuk sama yang pernah ' +
                'tertukar tidak dapat dideteksi, jadi pasangan ini bukan bukti riwayat penerjemahan.' }));
        }
        if ((p.ignoredFiles || []).length > 0) {
            wrap.appendChild(node('p', { class: 'trans-note', text: 'Tidak dibaca runtime sebagai terjemahan, jadi tidak ' +
                'termasuk rencana: ' + p.ignoredFiles.join(', ') + '.' }));
        }
        const warnings = issues.filter(item => item.severity !== 'error');
        if (warnings.length > 0) {
            wrap.appendChild(errorBox('Catatan:', warnings));
        }

        const e = p.entries || {};
        wrap.appendChild(simpleTable(['#', 'Tipe', 'ID', 'Asal', 'Ringkasan'], (e.rows || []).map(row => [
            String(row.index), row.type, row.entryId || '', ORIGIN_LABEL[row.origin] || '', row.summary
        ])));
        if (e.truncated) {
            wrap.appendChild(node('p', { class: 'trans-note', text: 'Tabel entri dipotong; ringkasan di atas menghitung semua entri.' }));
        }
        return wrap;
    }

    function shortRevision(value) {
        return typeof value === 'string' && value.length > 12 ? value.slice(0, 12) : (value || '');
    }

    // Tawaran penerapan di bawah pratinjau. Batas yang memang belum didukung
    // dijelaskan di sini tanpa tombol, bukan dibiarkan jadi penolakan setelah klik.
    function applyOfferView(setup) {
        const p = setup.result;
        const wrap = node('div', { id: 'trans-setup-apply-offer' });
        wrap.appendChild(node('p', { class: 'trans-note', text: 'Penerapan ID' }));
        const project = p.project || {};
        if (p.status === 'tidak-perlu') {
            wrap.appendChild(node('p', { class: 'trans-note', text: 'Tidak ada yang perlu diterapkan.' }));
            return wrap;
        }
        if (!(project.origin === 'dipertahankan' && project.projectId)) {
            wrap.appendChild(node('p', { class: 'trans-note trans-error', text: 'Penerapan belum tersedia untuk ' +
                'chapter ini karena novelnya belum menyimpan ID proyek yang sah di novel-meta.json. Versi ini tidak ' +
                'membuat ID novel, jadi ID chapter juga belum diterapkan. Pratinjau di atas tetap boleh dibaca.' }));
            return wrap;
        }
        if (p.status !== 'siap') {
            wrap.appendChild(node('p', { class: 'trans-note trans-error', text: 'Penerapan belum dapat disiapkan: ' +
                'bereskan masalah di atas, lalu baca ulang pratinjaunya.' }));
            return wrap;
        }
        const holds = identityHolds();
        if (holds.length > 0) {
            wrap.appendChild(node('p', { class: 'trans-note trans-error',
                text: holdMessage(holds, 'Persiapan penerapan ID') }));
        } else {
            wrap.appendChild(node('p', { class: 'trans-note', text: 'Siapkan penerapan menyusun rencana transaksi ' +
                'baru dari isi disk sekarang, lengkap dengan ID yang akan ditulis. Belum ada yang ditulis sampai ' +
                'rencana itu disetujui.' }));
        }
        wrap.appendChild(node('div', { class: 'trans-actions' }, [
            node('button', { type: 'button', id: 'trans-setup-begin', class: 'trans-confirm-btn',
                text: 'Siapkan penerapan', disabled: holds.length > 0 || !!_busy })
        ]));
        return wrap;
    }

    // Proyeksi transaksi C7 yang menunggu persetujuan. Semua teks lewat textContent.
    function transactionView(setup) {
        const r = setup.review;
        const wrap = node('div', { id: 'trans-setup-review', 'data-status': r.status || '' });
        wrap.appendChild(node('p', { class: 'trans-note', text: 'Rencana penerapan ID untuk chapter "' + r.chapter +
            '", disusun dari isi disk saat Siapkan penerapan ditekan. Rencana ini menggantikan pratinjau: ID di ' +
            'bawah adalah ID yang ditulis bila disetujui. Belum ada yang ditulis.' }));
        const chapterIdentity = r.chapterIdentity || {};
        wrap.appendChild(node('p', { class: 'trans-note', text: 'Identitas chapter: ' + r.chapterId +
            (chapterIdentity.origin === 'calon-baru' ? ' (baru, ditulis ke chapter-meta.json).' : ' (dipertahankan).') }));
        wrap.appendChild(node('p', { class: 'trans-note', text: 'Identitas novel: ' + r.projectId +
            ' (dipertahankan; novel-meta.json tidak ditulis).' }));
        const e = r.entries || {};
        wrap.appendChild(node('p', { class: 'trans-note', text: 'Entri naskah: ' + (e.total || 0) + ' entri, ' +
            (e.retained || 0) + ' ID lama dipertahankan, ' + (e.created || 0) + ' ID baru.' }));

        wrap.appendChild(simpleTable(['Berkas yang ditulis', 'Tindakan', 'Revisi sekarang', 'Revisi sesudah'],
            (r.documents || []).map(doc => [
                doc.file,
                DOCUMENT_ACTION_LABEL[doc.action] || doc.action,
                doc.sourceByteRevision ? shortRevision(doc.sourceByteRevision) : 'belum ada',
                shortRevision(doc.candidateByteRevision)
            ])));
        wrap.appendChild(node('p', { class: 'trans-note', text: 'Berkas lain tidak ditulis. Saat Terapkan ditekan, ' +
            'revisi seluruh bahan (termasuk berkas yang tidak ditulis, novel-meta.json, dan daftar bahasa) ' +
            'diperiksa ulang; bila ada yang bergeser, penerapan ditolak tanpa menulis apa pun.' }));
        (r.translations || []).forEach((t) => {
            wrap.appendChild(node('p', { class: 'trans-note', text: t.file + ': ' + t.copied +
                ' ID disalin dari naskah dasar per posisi, ' + t.retained + ' sudah sama.' }));
        });
        const warnings = (r.issues || []).filter(item => item.severity !== 'error');
        if (warnings.length > 0) wrap.appendChild(errorBox('Catatan:', warnings));
        wrap.appendChild(simpleTable(['#', 'Tipe', 'ID', 'Asal', 'Ringkasan'], (e.rows || []).map(row => [
            String(row.index), row.type, row.entryId || '', REVIEW_ORIGIN_LABEL[row.origin] || '', row.summary
        ])));
        if (e.truncated) {
            wrap.appendChild(node('p', { class: 'trans-note', text: 'Tabel entri dipotong; ringkasan di atas menghitung semua entri.' }));
        }
        wrap.appendChild(node('p', { class: 'trans-note', text: 'Sidik jari rencana: ' + shortRevision(r.planFingerprint) +
            '. Penerapan ID tidak punya Undo; ID yang sudah terbit dipakai seterusnya.' }));

        const holds = identityHolds();
        if (holds.length > 0) {
            wrap.appendChild(node('p', { class: 'trans-note trans-error', text: holdMessage(holds, 'Penerapan ID') }));
        }
        const approve = node('input', { type: 'checkbox', id: 'trans-setup-approve',
            disabled: !!setup.applying || !!_busy });
        approve.checked = !!setup.approved;
        wrap.appendChild(node('div', { class: 'trans-actions' }, [
            approve,
            node('label', { for: 'trans-setup-approve', text: 'Saya sudah meninjau rencana ini dan menyetujui penerapannya.' })
        ]));
        wrap.appendChild(node('div', { class: 'trans-actions' }, [
            node('button', { type: 'button', id: 'trans-setup-apply', class: 'trans-save-btn',
                text: setup.applying ? 'Menerapkan…' : 'Terapkan ID',
                disabled: !setup.approved || holds.length > 0 || !!setup.applying || !!_busy }),
            node('button', { type: 'button', id: 'trans-setup-cancel', class: 'trans-cancel-btn',
                text: 'Batalkan peninjauan', disabled: !!setup.applying || !!_busy })
        ]));
        return wrap;
    }

    function reloadLine(reload) {
        if (!reload) return null;
        if (reload.state === 'berjalan') return 'Memuat ulang naskah, tabel legacy, dan overlay dari disk…';
        if (reload.state === 'berhasil') {
            return 'Naskah, tabel legacy, dan overlay sudah dimuat ulang dari disk. Simpan berikutnya memakai versi ber-ID ini.';
        }
        if (reload.state === 'konflik') {
            return 'Editor TIDAK dimuat ulang karena ada ' + reload.holds.join(', ') + '. Draft itu disusun dari versi ' +
                'sebelum perubahan ini dan tidak ditimpa; menyimpannya akan ditolak karena berkas di disk sudah ' +
                'berganti. Salin bagian yang masih diperlukan, batalkan draft itu lewat alur editor, lalu tekan Muat ' +
                'ulang dokumen. Jangan menerapkan ulang.';
        }
        if (reload.state === 'dilewati') {
            return 'Chapter lain sudah terbuka, jadi chapter ini tidak dimuat ulang di sini. Buka lagi chapter ini ' +
                'untuk memuat versi terbarunya.';
        }
        return 'Perubahan di disk tetap berlaku, tetapi editor gagal memuat ulang: ' + (reload.message || 'alasan tidak ' +
            'diketahui') + '. Tekan Muat ulang dokumen; jangan menerapkan ulang.';
    }

    function renderNotice(box) {
        if (!_notice || !onChapter(_notice)) return;
        const n = _notice;
        const calm = n.kind === 'berhasil' || n.kind === 'noop' || n.kind === 'pulih';
        const wrap = node('div', { id: 'trans-setup-notice', 'data-outcome': n.kind,
            class: calm ? 'trans-note' : 'trans-parity-warn' });
        wrap.appendChild(node('div', { text: n.title }));
        (n.lines || []).forEach(line => wrap.appendChild(node('div', { text: line })));
        (n.issues || []).forEach(item => wrap.appendChild(node('div', { text: item.code + ': ' + item.message })));
        const line = reloadLine(n.reload);
        if (line) wrap.appendChild(node('div', { 'data-reload': n.reload.state, text: line }));
        if (n.reload && (n.reload.state === 'gagal' || n.reload.state === 'konflik')) {
            wrap.appendChild(node('div', { class: 'trans-actions' }, [
                node('button', { type: 'button', id: 'trans-setup-reload', class: 'trans-add-btn',
                    text: 'Muat ulang dokumen', disabled: !!_busy })
            ]));
        }
        box.appendChild(wrap);
        const reload = el('trans-setup-reload');
        if (reload) reload.addEventListener('click', retryReload);
    }

    function renderRecovery(box) {
        if (!_recovery || !onChapter(_recovery)) return;
        const r = _recovery;
        const wrap = node('div', { id: 'trans-setup-recovery', class: 'trans-parity-warn' });
        wrap.appendChild(node('div', { text: 'Chapter ini menunggu pemulihan transaksi. Selama itu pembacaan, ' +
            'pratinjau, dan penulisan chapter ini ditahan. Pemulihan memakai jurnal dan backup transaksi yang sama ' +
            'dengan panel Rename Simbol: ia mengembalikan berkas ke keadaan sebelum transaksi yang tertunda, bukan ' +
            'membatalkan transaksi yang sudah selesai.' }));
        if (r.reason) wrap.appendChild(node('div', { text: r.reason }));
        if (r.message) wrap.appendChild(node('div', { text: r.message }));
        wrap.appendChild(node('div', { class: 'trans-actions' }, [
            node('button', { type: 'button', id: 'trans-setup-inspect', class: 'trans-add-btn',
                text: r.busy ? 'Memeriksa…' : 'Periksa transaksi tertunda', disabled: !!r.busy || !!_busy })
        ]));
        (r.pending || []).forEach((item) => {
            const row = node('div', { class: 'trans-setup-pending', 'data-transaction-id': item.transactionId });
            row.appendChild(node('span', { text: 'Transaksi ' + item.transactionId + ' (' + (item.kind || 'rename') +
                ', ' + item.state + '). ' }));
            if (!item.ownedByThisChapter || !item.stateKnown) {
                row.appendChild(node('span', { text: 'Pemilik atau keadaannya belum terbukti, jadi tidak dipulihkan ' +
                    'dari dokumen ini.' }));
            } else {
                const button = node('button', { type: 'button', class: 'trans-cancel-btn trans-setup-recover',
                    text: 'Pulihkan transaksi ini', disabled: !!r.busy || !!_busy });
                button.addEventListener('click', () => recoverPending(item.transactionId));
                row.appendChild(button);
            }
            wrap.appendChild(row);
        });
        box.appendChild(wrap);
        el('trans-setup-inspect').addEventListener('click', inspectPending);
    }

    function renderSetup(box) {
        const setup = _setup && _setup.doc === _doc ? _setup : null;
        const busy = !!(setup && setup.busy);
        const working = !!(setup && (setup.reviewing || setup.applying)) || !!_busy;
        const shown = !!(setup && !busy && (setup.result || setup.failure || setup.review));
        box.appendChild(node('div', { class: 'trans-actions' }, [
            node('button', { type: 'button', id: 'trans-setup-preview', class: 'trans-add-btn',
                text: busy ? 'Membaca pratinjau…' : (shown ? 'Baca ulang pratinjau' : 'Tinjau penyiapan ID'),
                disabled: busy || working }),
            shown ? node('button', { type: 'button', id: 'trans-setup-close', class: 'trans-cancel-btn',
                text: 'Tutup pratinjau', disabled: working }) : null
        ]));
        el('trans-setup-preview').addEventListener('click', previewSetup);
        const close = el('trans-setup-close');
        if (close) close.addEventListener('click', () => {
            if (_busy || (_setup && _setup.applying)) return;
            closeSetup();
            setStatus('Pratinjau penyiapan ID ditutup. Tidak ada yang diterapkan.', null);
            render();
        });
        if (!setup || busy) return;
        if (setup.reviewing) {
            box.appendChild(node('p', { class: 'trans-note', text: 'Menyusun rencana penerapan dari isi disk…' }));
            return;
        }
        if (setup.failure) {
            const title = setup.failure.stage === 'penerapan'
                ? 'Rencana penerapan ID tidak dapat disusun: '
                : 'Pratinjau penyiapan ID tidak dapat disusun: ';
            box.appendChild(errorBox(title + setup.failure.message, setup.failure.issues));
        } else if (setup.review) {
            box.appendChild(transactionView(setup));
            el('trans-setup-approve').addEventListener('change', (event) => {
                if (_setup !== setup || setup.applying) return;
                setup.approved = !!event.target.checked;
                render();
            });
            el('trans-setup-apply').addEventListener('click', applyIdentity);
            el('trans-setup-cancel').addEventListener('click', () => {
                if (_setup !== setup || setup.applying || _busy) return;
                dropReview(setup);
                setStatus('Peninjauan penerapan ID dibatalkan. Tidak ada yang ditulis.', null);
                render();
            });
        } else if (setup.result) {
            box.appendChild(setupPreviewView(setup.result));
            box.appendChild(applyOfferView(setup));
            const begin = el('trans-setup-begin');
            if (begin) begin.addEventListener('click', beginApplyReview);
        }
    }

    function renderControls() {
        const hasChapter = !!(currentlyEditing.novel && currentlyEditing.chapter);
        const busy = _doc ? _doc.busy : {};
        const exchangeReady = !!(_doc && _material && _material.exchange && _material.exchange.ready);
        const openBtn = el('trans-overlay-open');
        const exportBtn = el('trans-overlay-export');
        const importBtn = el('trans-overlay-import');
        if (openBtn) openBtn.disabled = !hasChapter || !!_busy;
        if (exportBtn) exportBtn.disabled = !exchangeReady || !!busy.export || !!_busy;
        if (importBtn) importBtn.disabled = !exchangeReady || !!busy.import || !!_busy;
    }

    function renderState() {
        const box = el('trans-overlay-state');
        if (!box) return;
        box.textContent = '';
        if (!currentlyEditing.novel || !currentlyEditing.chapter) {
            box.appendChild(node('p', { class: 'trans-empty', text: 'Buka sebuah chapter dulu. Overlay selalu terikat pada satu chapter.' }));
            return;
        }
        // Hasil penerapan dan jalan pemulihan tampil SEBELUM pemeriksaan dokumen
        // overlay. Chapter yang tertahan transaksi justru tidak bisa membuka overlay,
        // dan tombol pemulihan yang menunggu overlay terbuka tidak akan pernah muncul.
        renderNotice(box);
        renderRecovery(box);
        if (!_doc) {
            box.appendChild(node('p', { class: 'trans-empty', text: 'Pilih kode bahasa lalu tekan Buka overlay.' }));
            return;
        }
        const lang = _doc.lang;
        if (scriptDraftDirty()) {
            box.appendChild(node('p', { class: 'trans-note', text: 'Naskah chapter ini punya perubahan yang belum ' +
                'disimpan. Panel overlay memakai versi tersimpan di disk dan tidak menyimpan draft tersebut.' }));
        }
        if (!_material) {
            box.appendChild(node('p', { class: 'trans-note trans-error', text: 'Keadaan overlay "' + lang +
                '" belum terbaca. Buka overlay lagi untuk membacanya.' }));
            return;
        }
        const state = _material.overlayState;
        if (state === 'absent') {
            box.appendChild(node('p', { class: 'trans-note', text: 'Overlay "' + lang + '" belum ada untuk chapter ' +
                'ini. Sampai overlay disimpan, engine memakai berkas legacy script.' + lang + '.json bila ada, ' +
                'lalu naskah sumber.' }));
        } else if (state === 'present' && _material.current) {
            box.appendChild(node('p', { class: 'trans-note', text: 'Overlay "' + lang + '" di disk aktif untuk player ' +
                'global dan engine-shim: ' + summaryText(_material.current) + '. Menyunting tabel legacy "' + lang +
                '" di bawah tidak mengubah teks yang mereka tampilkan.' }));
            if (_material.current.errorCount > 0) {
                box.appendChild(errorBox('Overlay di disk memuat entri yang tidak sah. Entri itu menampilkan teks sumber.',
                    _material.current.errors));
            }
        } else if (state === 'unreadable') {
            box.appendChild(errorBox('Overlay "' + lang + '" di disk tidak dapat dibaca sebagai JSON. Engine ' +
                'menampilkan naskah sumber untuknya, dan panel ini tidak akan menimpanya.'));
        } else if (state === 'foreign-version') {
            box.appendChild(errorBox('Overlay "' + lang + '" di disk memakai format yang tidak dikenal versi ini. ' +
                'Engine menampilkan naskah sumber untuknya, dan panel ini tidak akan menimpanya.'));
        }
        const exchange = _material.exchange || {};
        if (!exchange.ready && exchange.message) {
            box.appendChild(errorBox(exchange.message, exchange.identityRequired ? [] : exchange.issues));
        }
        if (!exchange.ready && exchange.identityRequired) renderSetup(box);
        if (_lastSave) {
            const reader = _lastSave.reader;
            const readerText = reader && reader.overlayUsed && reader.stats
                ? 'Pembacaan engine sesudah simpan memakai overlay ini (valid ' + reader.stats.valid +
                    ', basi ' + reader.stats.stale + ', tidak sah ' + reader.stats.invalid + ').'
                : 'Pembacaan engine sesudah simpan TIDAK memakai overlay ini (' +
                    (reader ? reader.provenance : 'tidak terbaca') + '); naskah sumber yang tampil.';
            box.appendChild(node('p', { class: 'trans-note', text: 'Tersimpan dari "' + _lastSave.fileName + '". ' + readerText }));
        }
    }

    function renderReview() {
        const box = el('trans-overlay-review');
        if (!box) return;
        box.textContent = '';
        if (!_doc) return;

        if (_candidate) {
            const c = _candidate;
            const d = c.diagnosis;
            box.appendChild(node('p', { class: 'trans-note', text: 'Kandidat dari "' + c.fileName + '": format sah, ' +
                'bahasa "' + _doc.lang + '" cocok. ' + summaryText(d) + '. Entri basi, belum diterjemahkan, dan tidak ' +
                'sah tetap menampilkan teks sumber; sidik sumbernya tidak disegarkan. Belum ada yang disimpan.' }));
            if (c.failure) {
                const lines = c.failure.needsReread
                    ? ['Kandidat ini tetap dipegang. Tekan Baca ulang untuk meninjau diagnosisnya terhadap versi ' +
                        'terbaru di disk, lalu tekan Simpan lagi.']
                    : [];
                box.appendChild(errorBox('Overlay tidak disimpan: ' + c.failure.message, c.failure.issues, lines));
            }
            if (d.orphans.length > 0) {
                box.appendChild(node('p', { class: 'trans-note', text: 'Orphan (tidak punya entri sumber, tidak dipakai): ' +
                    d.orphans.join(', ') }));
            }
            box.appendChild(diagnosisTable(d));
            if (d.truncated) box.appendChild(node('p', { class: 'trans-note', text: 'Tabel dipotong; ringkasan di atas menghitung semua entri.' }));
            if (_material && _material.overlayState === 'absent') {
                box.appendChild(node('p', { class: 'trans-note', text: 'Setelah overlay ini disimpan, player global dan ' +
                    'engine-shim memakai overlay untuk bahasa "' + _doc.lang + '". Berkas legacy script.' + _doc.lang +
                    '.json tetap dipakai custom player penuh.' }));
            }
            const needsReread = !!(c.failure && c.failure.needsReread);
            const actions = node('div', { class: 'trans-actions' }, [
                node('button', { type: 'button', id: 'trans-overlay-save', class: 'trans-save-btn',
                    text: c.state === 'saving' ? 'Menyimpan…' : 'Simpan overlay (' + _doc.lang + ')',
                    disabled: c.state === 'saving' || needsReread }),
                needsReread ? node('button', { type: 'button', id: 'trans-overlay-reread', class: 'trans-add-btn',
                    text: 'Baca ulang dan tinjau ulang', disabled: !!_doc.busy.reread }) : null,
                node('button', { type: 'button', id: 'trans-overlay-discard', class: 'trans-cancel-btn',
                    text: 'Batal', disabled: c.state === 'saving' })
            ]);
            box.appendChild(actions);
            const save = el('trans-overlay-save');
            if (save) save.addEventListener('click', saveCandidate);
            const reread = el('trans-overlay-reread');
            if (reread) reread.addEventListener('click', rereadCandidate);
            const discard = el('trans-overlay-discard');
            if (discard) discard.addEventListener('click', discardCandidate);
            return;
        }

        if (_rejected) {
            const d = _rejected.diagnosis;
            const title = '"' + _rejected.fileName + '" tidak dapat dipakai sebagai overlay "' + _doc.lang + '"' +
                (d.errorCount > d.errors.length ? ' (' + d.errorCount + ' masalah, sebagian ditampilkan)' : '') +
                '. Overlay di disk tidak berubah.';
            box.appendChild(errorBox(title, d.errors));
            box.appendChild(node('p', { class: 'trans-note', text: summaryText(d) }));
            box.appendChild(node('div', { class: 'trans-actions' }, [
                node('button', { type: 'button', id: 'trans-overlay-discard', class: 'trans-cancel-btn', text: 'Tutup diagnosis' })
            ]));
            el('trans-overlay-discard').addEventListener('click', discardCandidate);
        }
    }

    function render() {
        renderControls();
        renderState();
        renderReview();
    }

    // ---- Dokumen -----------------------------------------------------------

    // Penutupan dokumen: chapter/novel berganti, panel ditutup, atau bahasa lain
    // dibuka. Kandidat yang belum disimpan ikut ditutup tanpa ditulis. Ia lahir dari
    // berkas JSON yang tetap ada di tempatnya, jadi yang hilang cuma tinjauannya,
    // dan kreator diberi tahu supaya tidak mengira overlay-nya sudah terpasang.
    function closeDocument(reason) {
        const doc = _doc;
        const candidate = _candidate;
        closeSetup();
        _openToken++;
        _doc = null;
        _material = null;
        _candidate = null;
        _rejected = null;
        _lastSave = null;
        if (_mainBound) {
            _mainBound = false;
            invoke('translation-overlay:close');
        }
        // Simpan yang sudah terkirim tidak dibatalkan oleh penutupan ini; main mungkin
        // sudah menulis. Menyebutnya "ditutup tanpa disimpan" akan berbohong.
        if (doc && candidate && candidate.state === 'saving') {
            showNotification('Panel berpindah (' + reason + ') selagi overlay "' + doc.lang + '" untuk chapter "' +
                doc.chapter + '" disimpan. Hasilnya dilaporkan begitu permintaan itu selesai.', 'info');
        } else if (doc && candidate) {
            showNotification('Kandidat overlay "' + doc.lang + '" untuk chapter "' + doc.chapter + '" ditutup tanpa ' +
                'disimpan (' + reason + '). Berkas "' + candidate.fileName + '" tidak berubah; impor lagi bila masih ' +
                'diperlukan.', 'info');
        }
        setStatus('', null);
        render();
    }

    function openLanguage() {
        if (_busy) return Promise.resolve({ ok: false, message: 'transaksi chapter sedang berjalan' });
        const input = el('trans-overlay-lang');
        return openOverlay(String(input ? input.value : '').trim().toLowerCase());
    }

    // Dipakai tombol Buka overlay dan pemuatan ulang sesudah transaksi. Yang kedua
    // berjalan selagi `_busy` terisi, jadi penjaga busy ada di pemanggil tombolnya.
    async function openOverlay(code) {
        const novel = currentlyEditing.novel;
        const chapter = currentlyEditing.chapter;
        if (!novel || !chapter) {
            setStatus('Buka sebuah chapter dulu.', 'error');
            return { ok: false, message: 'belum ada chapter yang terbuka' };
        }
        if (!LANGUAGE_PATTERN.test(code)) {
            setStatus('Kode bahasa harus 2 sampai 5 huruf kecil (mis. en, ja, ko).', 'error');
            return { ok: false, message: 'kode bahasa tidak sah' };
        }
        closeDocument('bahasa lain dibuka');
        const token = ++_openToken;
        _mainBound = true;
        setStatus('Membaca overlay "' + code + '"…', null);
        const res = await invoke('translation-overlay:open', { storyTitle: novel, chapterName: chapter, lang: code });
        // Pembukaan yang sudah digantikan (bahasa lain dibuka, chapter berganti, panel
        // ditutup) tidak memasang apa pun.
        if (token !== _openToken || currentlyEditing.novel !== novel || currentlyEditing.chapter !== chapter) {
            return { ok: false, superseded: true, message: 'pembukaan ini sudah digantikan' };
        }
        if (!res || !res.success) {
            const message = (res && res.message) || 'alasan tidak diketahui.';
            setStatus('Overlay tidak dapat dibuka: ' + message, 'error');
            if (pendingIssue(res && res.issues)) {
                armRecovery(novel, chapter, 'Overlay tidak dapat dibuka karena chapter menunggu pemulihan transaksi.');
            }
            render();
            return { ok: false, message };
        }
        _doc = {
            novel, chapter,
            lang: res.document.lang,
            generation: res.document.generation,
            busy: {}
        };
        _material = res.material;
        setStatus('', null);
        render();
        return { ok: true };
    }

    async function exportMaterial() {
        const doc = _doc;
        if (!doc || doc.busy.export || _busy) return;
        doc.busy.export = true;
        renderControls();
        setStatus('Menunggu lokasi ekspor…', null);
        const res = await invoke('translation-overlay:export', { generation: doc.generation });
        doc.busy.export = false;
        if (!owns(doc)) return;
        if (res && res.success) {
            setStatus('Bahan terjemahan "' + doc.lang + '" diekspor ke "' + res.fileName + '" (' + res.records +
                ' entri). Overlay belum berubah: kirim berkas itu ke penerjemah, lalu impor hasilnya.', null);
        } else if (res && res.canceled) {
            setStatus(res.message, null);
        } else {
            setStatus((res && res.message) || 'Ekspor gagal.', 'error');
        }
        render();
    }

    async function importResult() {
        const doc = _doc;
        if (!doc || doc.busy.import || _busy) return;
        doc.busy.import = true;
        renderControls();
        setStatus('Menunggu berkas hasil terjemahan…', null);
        const res = await invoke('translation-overlay:import', { generation: doc.generation });
        doc.busy.import = false;
        if (!owns(doc)) return;
        if (res && res.canceled) {
            setStatus(res.message, null);
        } else if (!res || !res.success) {
            setStatus((res && res.message) || 'Impor gagal.', 'error');
        } else if (res.candidate) {
            _candidate = {
                id: res.candidate.id,
                readingId: res.candidate.readingId,
                fileName: res.fileName,
                diagnosis: res.diagnosis,
                state: 'review',
                failure: null
            };
            _rejected = null;
            setStatus('Hasil terjemahan "' + res.fileName + '" siap ditinjau. Overlay belum disimpan.', null);
        } else {
            _candidate = null;
            _rejected = { fileName: res.fileName, diagnosis: res.diagnosis };
            setStatus('Hasil terjemahan "' + res.fileName + '" ditolak. Overlay tidak berubah.', 'error');
        }
        render();
    }

    async function saveCandidate() {
        const doc = _doc;
        const candidate = _candidate;
        if (!doc || !candidate || candidate.state === 'saving' || _busy) return;
        candidate.state = 'saving';
        candidate.failure = null;
        render();
        const res = await invoke('translation-overlay:save', { generation: doc.generation, candidateId: candidate.id });
        candidate.state = 'review';
        // Simpan yang selesai sesudah dokumennya ditutup tidak menyentuh tampilan
        // dokumen berikutnya. Hasilnya tetap dilaporkan, karena byte-nya memang
        // sudah mendarat di chapter yang disebut.
        if (!owns(doc)) {
            if (res && res.success) {
                showNotification('Overlay "' + doc.lang + '" untuk chapter "' + doc.chapter + '" tersimpan, tetapi ' +
                    'panel sudah berpindah dokumen. Buka lagi overlay itu untuk melihat hasilnya.', 'success');
            } else {
                showNotification('Overlay "' + doc.lang + '" untuk chapter "' + doc.chapter + '" tidak disimpan: ' +
                    ((res && res.message) || 'alasan tidak diketahui.'), 'error');
            }
            return;
        }
        if (res && res.success) {
            _material = res.material || null;
            _lastSave = { fileName: candidate.fileName, reader: res.reader || null };
            if (_candidate === candidate) {
                _candidate = null;
                setStatus('Overlay "' + doc.lang + '" tersimpan dari "' + candidate.fileName + '".', null);
            } else {
                setStatus('Overlay "' + doc.lang + '" tersimpan dari "' + candidate.fileName + '". Hasil impor yang ' +
                    'sedang ditinjau belum disimpan.', null);
            }
            if (!res.material) {
                setStatus('Overlay tersimpan, tetapi keadaannya belum dapat dibaca ulang. Buka overlay lagi.', 'error');
            }
        } else if (_candidate === candidate) {
            candidate.failure = {
                message: (res && res.message) || 'alasan tidak diketahui.',
                issues: (res && res.issues ? res.issues : []).filter(item => item && item.severity === 'error'),
                needsReread: !!(res && res.needsReread)
            };
            setStatus('Overlay tidak disimpan.', 'error');
        } else {
            setStatus('Kandidat sebelumnya ("' + candidate.fileName + '") tidak disimpan: ' +
                ((res && res.message) || 'alasan tidak diketahui.'), 'error');
        }
        render();
    }

    async function rereadCandidate() {
        const doc = _doc;
        const candidate = _candidate;
        if (!doc || doc.busy.reread || _busy) return;
        doc.busy.reread = true;
        render();
        const res = await invoke('translation-overlay:reread', {
            generation: doc.generation,
            candidateId: candidate ? candidate.id : undefined
        });
        doc.busy.reread = false;
        if (!owns(doc)) return;
        if (!res || !res.success) {
            setStatus('Baca ulang gagal: ' + ((res && res.message) || 'alasan tidak diketahui.'), 'error');
            render();
            return;
        }
        _material = res.material;
        if (candidate && _candidate === candidate) {
            if (res.candidate) {
                candidate.readingId = res.candidate.readingId;
                candidate.diagnosis = res.diagnosis;
                candidate.failure = null;
                setStatus('Diagnosis kandidat diperbarui terhadap versi terbaru di disk. Tinjau lalu tekan Simpan.', null);
            } else {
                _candidate = null;
                _rejected = { fileName: candidate.fileName, diagnosis: res.diagnosis };
                setStatus('Kandidat tidak lagi lolos validasi terhadap versi terbaru. Overlay tidak berubah.', 'error');
            }
        }
        render();
    }

    // Rencana selalu disusun ulang dari disk. Pratinjau yang sedang tampil gugur
    // SEBELUM jawabannya datang, supaya pembacaan baru yang gagal tidak meninggalkan
    // rencana lama yang tampak masih berlaku.
    async function previewSetup() {
        const doc = _doc;
        if (!doc || _busy) return;
        if (_setup && _setup.doc === doc && (_setup.busy || _setup.reviewing || _setup.applying)) return;
        // Baca ulang pratinjau juga melepas rencana penerapan yang sedang ditinjau:
        // persetujuan atasnya lahir dari pembacaan yang sekarang digantikan.
        dropReview(_setup);
        const token = ++_setupToken;
        _setup = { doc, token, busy: true, result: null, failure: null, review: null };
        setStatus('Membaca bahan chapter untuk pratinjau penyiapan ID…', null);
        render();
        const res = await invoke('identity-setup:preview', { storyTitle: doc.novel, chapterName: doc.chapter });
        if (!owns(doc) || !_setup || _setup.token !== token) return;
        _setup.busy = false;
        if (res && res.success && res.preview) {
            _setup.result = res.preview;
            setStatus('Pratinjau penyiapan ID disusun dari versi di disk. Belum ada yang diterapkan.', null);
        } else {
            _setup.failure = {
                stage: 'pratinjau',
                message: (res && res.message) || 'alasan tidak diketahui.',
                issues: (res && res.issues ? res.issues : []).filter(item => item && item.severity === 'error')
            };
            if (pendingIssue(res && res.issues)) {
                armRecovery(doc.novel, doc.chapter, 'Pratinjau ditahan karena chapter menunggu pemulihan transaksi.');
            }
            setStatus('Pratinjau penyiapan ID tidak dapat disusun.', 'error');
        }
        render();
    }

    // Rencana calon ID di main ikut dilepas. Permintaan yang masih di jalan selesai
    // lebih dulu di main (urutan IPC), jadi pelepasan ini tidak mendahuluinya.
    function closeSetup() {
        if (!_setup) return;
        const setup = _setup;
        _setup = null;
        _setupToken++;
        dropReview(setup);
        invoke('identity-setup:discard');
    }

    // ---- Penerapan identitas (VN-05 C8) --------------------------------------

    // Melepas izin penerapan di main. Rencana yang sedang diterapkan dibiarkan:
    // jawabannya tetap dilaporkan apa pun yang terjadi pada panel sesudahnya.
    function dropReview(setup) {
        if (!setup || !setup.review || setup.applying) return;
        const handle = setup.review.handle;
        setup.review = null;
        setup.approved = false;
        invoke('identity-setup:cancel-review', { handle });
    }

    // Draft atau dokumen yang berubah selagi rencana menunggu jawaban/persetujuan
    // menggugurkan izinnya SEBELUM Terapkan bisa ditekan, bukan baru saat ditekan.
    function invalidateReview(message) {
        const setup = _setup;
        if (!setup || setup.applying || !(setup.review || setup.reviewing)) return;
        if (setup.reviewing) {
            // Jawaban yang masih di jalan gugur lewat token; handle-nya dilepas di sana.
            setup.token = ++_setupToken;
            setup.reviewing = false;
        }
        dropReview(setup);
        setup.failure = { stage: 'penerapan', message, issues: [] };
        setStatus(message, 'error');
        render();
    }

    async function beginApplyReview() {
        const doc = _doc;
        const setup = _setup;
        if (!doc || !setup || setup.doc !== doc || !setup.result || setup.reviewing || setup.applying || _busy) return;
        const holds = identityHolds();
        if (holds.length > 0) {
            setStatus(holdMessage(holds, 'Persiapan penerapan ID'), 'error');
            render();
            return;
        }
        const token = ++_setupToken;
        setup.token = token;
        setup.reviewing = true;
        setup.failure = null;
        // Proyeksi pratinjau gugur SEKARANG, sebelum jawabannya datang. ID calonnya
        // tidak resmi dan tidak dipakai rencana transaksi; menampilkannya di samping
        // rencana itu mengundang persetujuan atas ID yang tidak akan ditulis.
        setup.result = null;
        invoke('identity-setup:discard');
        if (_notice && onChapter(_notice)) _notice = null;
        setStatus('Menyusun rencana penerapan dari isi disk…', null);
        render();

        const res = await invoke('identity-setup:begin-review', { storyTitle: doc.novel, chapterName: doc.chapter });
        const review = res && res.review;
        if (!owns(doc) || _setup !== setup || setup.token !== token) {
            // Jawaban untuk dokumen atau permintaan yang sudah digantikan. Izinnya
            // dilepas supaya tidak menunggu di main tanpa pernah tampil.
            if (review && review.handle) invoke('identity-setup:cancel-review', { handle: review.handle });
            return;
        }
        setup.reviewing = false;
        if (!res || !res.success) {
            setup.failure = {
                stage: 'penerapan',
                message: (res && res.message) || 'alasan tidak diketahui.',
                issues: (res && res.issues ? res.issues : []).filter(item => item && item.severity === 'error')
            };
            if (pendingIssue(res && res.issues)) {
                armRecovery(doc.novel, doc.chapter, 'Rencana penerapan ditahan karena chapter menunggu pemulihan transaksi.');
            }
            setStatus('Rencana penerapan ID tidak dapat disusun.', 'error');
            render();
            return;
        }
        if (res.noop || !review) {
            _notice = { novel: doc.novel, chapter: doc.chapter, kind: 'noop', title: NOTICE_TITLE.noop,
                lines: res.message ? [res.message] : [] };
            setStatus('Tidak ada yang diterapkan.', null);
            render();
            return;
        }
        const late = identityHolds();
        if (late.length > 0) {
            invoke('identity-setup:cancel-review', { handle: review.handle });
            setup.failure = { stage: 'penerapan', message: holdMessage(late, 'Rencana penerapan ID'), issues: [] };
            setStatus('Rencana penerapan ID dibatalkan karena draft berubah selagi menunggu.', 'error');
            render();
            return;
        }
        setup.review = review;
        setup.document = res.document || null;
        setup.approved = false;
        setStatus('Rencana penerapan ID siap ditinjau. Belum ada yang ditulis.', null);
        render();
    }

    async function applyIdentity() {
        const doc = _doc;
        const setup = _setup;
        if (!doc || !setup || setup.doc !== doc || !setup.review || setup.applying || _busy) return;
        const review = setup.review;
        // Pagar terakhir, sinkron, sebelum apa pun dikirim. IPC tetap memeriksa
        // pemiliknya sendiri; yang dijaga di sini persetujuan yang lahir dari dokumen
        // atau draft yang sudah bukan keadaan sekarang.
        if (!owns(doc) || review.storyTitle !== doc.novel || review.chapter !== doc.chapter) {
            invalidateReview('Dokumen yang terbuka sudah bukan dokumen rencana ini. Izin penerapannya dibatalkan.');
            return;
        }
        const holds = identityHolds();
        if (holds.length > 0) {
            invalidateReview(holdMessage(holds, 'Penerapan ID'));
            return;
        }
        if (!setup.approved) {
            setStatus('Centang persetujuan atas rencana ini dulu sebelum menerapkan.', 'error');
            return;
        }
        const target = { novel: doc.novel, chapter: doc.chapter, lang: doc.lang };
        setup.applying = true;
        beginBusy('apply', 'Penerapan ID chapter "' + doc.chapter + '" sedang berjalan. Simpan dan perpindahan ' +
            'dokumen ditahan sampai hasilnya kembali.');
        setStatus('Menerapkan ID chapter. Editor ditahan sampai hasilnya kembali…', null);
        render();

        let res;
        let unknown = false;
        try {
            res = await ipcRenderer.invoke('identity-setup:apply-reviewed', {
                handle: review.handle,
                planFingerprint: review.planFingerprint,
                generation: setup.document ? setup.document.generation : null,
                approval: { direction: 'identity', planFingerprint: review.planFingerprint }
            });
        } catch (error) {
            unknown = true;
            res = { success: false, message: error && error.message ? error.message : String(error), issues: [] };
        }
        setup.applying = false;
        // Handle ini sudah dipakai atau ditolak. Tidak ada yang mengulanginya dari
        // panel: rencana berikutnya selalu disusun ulang lewat Siapkan penerapan.
        setup.review = null;
        setup.approved = false;
        // Penolakan pintu (dokumen berganti, pemanggil, layanan) belum menyentuh
        // layanan dan tidak membawa `outcome`; jawaban yang tidak pernah tiba bukan
        // penolakan, melainkan keadaan yang harus diperiksa dari bukti di disk.
        const outcome = res && res.outcome ? res.outcome : (unknown ? 'tidak-dapat-dipastikan' : 'ditolak');
        try {
            await finishApply(target, review, res || {}, outcome);
        } finally {
            // Pengecualian tak terduga saat melaporkan hasil tidak boleh meninggalkan
            // editor beku dan hold dokumen terpasang selamanya.
            if (_busy) endBusy();
        }
    }

    async function finishApply(target, review, res, outcome) {
        const issues = (res.issues || []).filter(item => item && item.severity === 'error');
        if (outcome === 'berhasil') {
            const receipt = res.result && res.result.receipt;
            const files = receipt && Array.isArray(receipt.documents)
                ? receipt.documents.map(doc => doc.role === 'source' ? 'script.json'
                    : (doc.role === 'chapter-meta' ? 'chapter-meta.json' : 'script.' + doc.lang + '.json'))
                : [];
            _notice = Object.assign({}, target, {
                kind: 'berhasil',
                title: 'ID chapter "' + target.chapter + '" diterapkan.',
                lines: [
                    'Receipt transaksi ' + (res.result && res.result.transactionId) + ' mencatat ' + files.length +
                        ' berkas: ' + files.join(', ') + '. ID chapter: ' + review.chapterId + '.',
                    'Penerapan ID tidak punya Undo. ID yang sudah terbit dipakai seterusnya oleh ekspor dan impor overlay.'
                ].concat(res.repeated ? ['Jawaban ini mengulang hasil penerapan yang sama; tidak ada transaksi kedua.'] : []),
                reload: { state: 'berjalan' }
            });
            if (_recovery && onChapter(_recovery)) _recovery = null;
            setStatus('ID chapter diterapkan. Memuat ulang dokumen dari disk…', null);
            await reloadAfterWrite(target);
            return;
        }

        endBusy();
        _notice = Object.assign({}, target, {
            kind: outcome,
            title: NOTICE_TITLE[outcome] || NOTICE_TITLE.ditolak,
            lines: [res.message || ''].filter(Boolean),
            issues
        });
        // Sesi di main dilepas: membatalkan tidak pernah menyentuh disk, dan artefak
        // transaksi yang perlu dipulihkan tetap ada di tempatnya. Yang masih berjalan
        // dibiarkan selesai sendiri.
        if (outcome !== 'sedang-berjalan') {
            invoke('identity-setup:cancel-review', { handle: review.handle });
        }
        if (outcome === 'ditolak' || outcome === 'dipulihkan') {
            _notice.lines.push('Rencana ini sudah dilepas. Baca ulang pratinjau untuk menyusun rencana dari isi yang sekarang.');
        }
        if (outcome === 'perlu-recovery' || outcome === 'tidak-dapat-dipastikan' || pendingIssue(issues)) {
            armRecovery(target.novel, target.chapter, outcome === 'tidak-dapat-dipastikan'
                ? 'Periksa transaksi tertunda sebelum mencoba lagi; jawaban penerapan tidak sampai ke editor.'
                : 'Penerapan berhenti di tengah. Pulihkan transaksinya sebelum chapter ini dipakai lagi.');
        }
        setStatus(_notice.title, outcome === 'dipulihkan' ? null : 'error');
        render();
        if (_recovery && onChapter(_recovery) && onChapter(target)) await inspectPending();
    }

    /**
     * Muat ulang naskah, tabel legacy, dan overlay sesudah disk berubah (commit atau
     * pemulihan). Loader naskah produk yang dipakai, bukan salinan; ia juga mengatur
     * ulang riwayat Undo ketikan, jadi snapshot pra-ID tidak bisa ditulis balik.
     *
     * Draft yang muncul lewat jalan lain selama transaksi TIDAK ditimpa. Commit tetap
     * berhasil; yang dilaporkan konflik pemuatan ulang. Kegagalan memuat ulang juga
     * cuma kegagalan editor, bukan kegagalan transaksi disk.
     */
    async function reloadAfterWrite(target) {
        const notice = _notice;
        if (!onChapter(target)) {
            endBusy();
            if (notice) notice.reload = { state: 'dilewati' };
            showNotification(NOTICE_TITLE[notice ? notice.kind : 'berhasil'] + ' Chapter "' + target.chapter +
                '" sudah tidak terbuka; buka lagi untuk memuat versi terbarunya.', 'info');
            render();
            return;
        }
        const holds = identityHolds();
        if (holds.length > 0) {
            endBusy();
            if (notice) notice.reload = { state: 'konflik', holds };
            setStatus('Perubahan di disk berhasil, tetapi editor tidak dimuat ulang karena ada draft.', 'error');
            render();
            return;
        }
        if (!_busy) beginBusy('reload', 'Dokumen chapter "' + target.chapter + '" sedang dimuat ulang dari disk.');
        busyReloading();
        if (notice) notice.reload = { state: 'berjalan' };
        render();
        const result = await reloadDocuments(target);
        endBusy();
        if (notice && _notice === notice) {
            notice.reload = result.ok ? { state: 'berhasil' }
                : (result.skipped ? { state: 'dilewati' } : { state: 'gagal', message: result.message });
        }
        if (result.ok) setStatus('Dokumen chapter dimuat ulang dari disk.', null);
        else if (!result.skipped) setStatus('Editor gagal memuat ulang sesudah perubahan di disk.', 'error');
        render();
    }

    async function reloadDocuments(target) {
        try {
            if (typeof window.loadChapterScript !== 'function') throw new Error('pemuat naskah tidak tersedia');
            await window.loadChapterScript(target.chapter);
            if (!onChapter(target)) return { ok: false, skipped: true };
            // Loader produk menelan kegagalan render-nya sendiri lalu mengosongkan
            // penanda ini, jadi janji yang selesai tanpa exception belum bukti termuat.
            if (window._scriptLoadedChapter !== target.chapter) throw new Error('naskah tidak termuat ulang');
            if (typeof switchWorkspaceView === 'function') switchWorkspaceView('translation');
            if (typeof window.renderTranslationView === 'function') await window.renderTranslationView();
            if (!onChapter(target)) return { ok: false, skipped: true };
            if (target.lang) {
                const input = el('trans-overlay-lang');
                if (input) input.value = target.lang;
                const opened = await openOverlay(target.lang);
                if (opened.superseded || !onChapter(target)) return { ok: false, skipped: true };
                if (!opened.ok) throw new Error('overlay "' + target.lang + '" tidak dapat dibuka ulang: ' + opened.message);
            }
            return { ok: true };
        } catch (error) {
            return { ok: false, message: error && error.message ? error.message : String(error) };
        }
    }

    async function retryReload() {
        const notice = _notice;
        if (!notice || !onChapter(notice) || _busy) return;
        const target = { novel: notice.novel, chapter: notice.chapter, lang: notice.lang || null };
        try {
            await reloadAfterWrite(target);
        } finally {
            if (_busy) endBusy();
        }
    }

    async function inspectPending() {
        const r = _recovery;
        if (!r || !onChapter(r) || r.busy) return;
        r.busy = true;
        r.message = null;
        render();
        const res = await invoke('rename:inspect-editor-document');
        if (_recovery !== r) return;
        r.busy = false;
        if (!res || !res.success) {
            const codes = (res && res.issues ? res.issues : []).map(item => item && item.code);
            r.pending = null;
            r.message = 'Transaksi tertunda tidak dapat diperiksa: ' + ((res && res.message) || 'alasan tidak diketahui.') +
                (codes.includes('KONTEKS_EDITOR_BELUM_TERIKAT')
                    ? ' Buka ulang chapter ini dari daftar chapter supaya dokumennya terikat lagi.' : '');
        } else {
            r.pending = res.pending || [];
            r.message = r.pending.length === 0
                ? 'Tidak ada transaksi tertunda untuk chapter ini. Buka overlay atau baca ulang pratinjau lagi.'
                : null;
        }
        render();
    }

    async function recoverPending(transactionId) {
        const r = _recovery;
        if (!r || !onChapter(r) || r.busy || _busy) return;
        const input = el('trans-overlay-lang');
        const typed = String(input ? input.value : '').trim().toLowerCase();
        const target = { novel: r.novel, chapter: r.chapter,
            lang: _doc ? _doc.lang : (LANGUAGE_PATTERN.test(typed) ? typed : null) };
        r.busy = true;
        r.message = null;
        beginBusy('recover', 'Pemulihan transaksi chapter "' + r.chapter + '" sedang berjalan. Simpan dan ' +
            'perpindahan dokumen ditahan sampai hasilnya kembali.');
        render();
        let res;
        try {
            res = await ipcRenderer.invoke('rename:recover-pending', { transactionId });
        } catch (error) {
            res = { success: false, message: error && error.message ? error.message : String(error) };
        }
        r.busy = false;
        if (!res || !res.success) {
            endBusy();
            r.message = 'Pemulihan belum berhasil: ' + ((res && res.message) || 'alasan tidak diketahui.') +
                ' Tidak ada transaksi baru yang dimulai.';
            render();
            return;
        }
        if (_recovery === r) _recovery = null;
        _notice = Object.assign({}, target, {
            kind: 'pulih',
            title: NOTICE_TITLE.pulih,
            lines: ['Transaksi ' + transactionId + ' kembali ke keadaan sebelum ia mulai (' + (res.state || 'dipulihkan') +
                '). Ini bukan Undo atas penerapan yang sudah selesai; transaksi yang sudah committed tidak pernah ' +
                'dipulihkan dari sini.'],
            reload: { state: 'berjalan' }
        });
        try {
            await reloadAfterWrite(target);
        } finally {
            if (_busy) endBusy();
        }
    }

    function discardCandidate() {
        if (_candidate && _candidate.state === 'saving') return;
        const name = _candidate ? _candidate.fileName : (_rejected ? _rejected.fileName : null);
        _candidate = null;
        _rejected = null;
        if (name) setStatus('Tinjauan "' + name + '" ditutup. Overlay di disk tidak berubah.', null);
        render();
    }

    async function refreshKnownLanguages() {
        const list = el('trans-overlay-known-langs');
        const novel = currentlyEditing.novel;
        const chapter = currentlyEditing.chapter;
        if (!list || !novel || !chapter) return;
        const res = await invoke('i18n:list-languages', { storyTitle: novel, chapterName: chapter });
        if (currentlyEditing.novel !== novel || currentlyEditing.chapter !== chapter) return;
        if (!res || !res.success) return;
        const codes = [];
        (res.known || []).forEach(item => { if (item && !codes.includes(item.code)) codes.push(item.code); });
        (res.languages || []).forEach(code => { if (!codes.includes(code)) codes.push(code); });
        list.textContent = '';
        codes.filter(code => LANGUAGE_PATTERN.test(code))
            .forEach(code => list.appendChild(node('option', { value: code })));
    }

    // ---- Integrasi ---------------------------------------------------------

    const openBtn = el('trans-overlay-open');
    if (openBtn) openBtn.addEventListener('click', openLanguage);
    const langInput = el('trans-overlay-lang');
    if (langInput) {
        langInput.addEventListener('keydown', (event) => {
            if (event.key === 'Enter') { event.preventDefault(); openLanguage(); }
        });
    }
    const exportBtn = el('trans-overlay-export');
    if (exportBtn) exportBtn.addEventListener('click', exportMaterial);
    const importBtn = el('trans-overlay-import');
    if (importBtn) importBtn.addEventListener('click', importResult);

    // Hasil dan jalan pemulihan milik chapter lain tidak ikut pindah.
    function forgetOtherChapters() {
        if (_notice && !onChapter(_notice)) _notice = null;
        if (_recovery && !onChapter(_recovery)) _recovery = null;
    }

    if (typeof VN !== 'undefined' && VN.Events) {
        VN.Events.on('editing:chapter', () => { forgetOtherChapters(); closeDocument('chapter berganti'); });
        VN.Events.on('editing:novel', () => { forgetOtherChapters(); closeDocument('novel berganti'); });
        VN.Events.on('workspace:viewChanged', (info) => {
            if (!info) return;
            if (info.from === 'translation' && info.to !== 'translation') closeDocument('panel Terjemahan ditutup');
            if (info.to === 'translation') {
                refreshKnownLanguages();
                render();
            }
        });
        VN.Events.on('documents:dirty-changed', (event) => {
            if (event && event.dirty) {
                invalidateReview('Ada dokumen yang berubah selagi rencana penerapan menunggu persetujuan. Izin ' +
                    'penerapannya dibatalkan; simpan atau batalkan perubahan itu, lalu siapkan penerapan lagi.');
            }
        });
    }

    // Ketikan di naskah atau tabel legacy menggugurkan izin penerapan yang lahir dari
    // versi tersimpan sebelumnya. Klik Terapkan tetap memeriksa ulang draft sebagai
    // pagar terakhir; ini supaya izinnya tidak hidup diam-diam selama kreator mengetik.
    document.addEventListener('input', (event) => {
        const target = event.target;
        if (!_setup || !(_setup.review || _setup.reviewing) || !target || typeof target.closest !== 'function') return;
        if (!target.closest('#script-editor-area, #translation-body')) return;
        invalidateReview('Draft berubah selagi rencana penerapan menunggu persetujuan. Izin penerapannya ' +
            'dibatalkan; simpan atau batalkan draft itu, lalu siapkan penerapan lagi.');
    }, true);

    // `inert` menutup klik, tetapi shortcut editor dipasang di document. Selama
    // transaksi atau pemuatan ulangnya berjalan, tidak ada tombol yang diteruskan:
    // Ctrl+S, Undo ketikan, dan pindah dokumen semuanya bisa membuang hasilnya.
    document.addEventListener('keydown', (event) => {
        if (!_busy) return;
        event.preventDefault();
        event.stopImmediatePropagation();
    }, true);

    // Dibaca saja, untuk test dan smoke: tanpa ini satu-satunya cara mengetahui
    // jawaban async sudah terpasang adalah menebak lewat timer.
    window._translationOverlayState = () => ({
        doc: _doc ? { novel: _doc.novel, chapter: _doc.chapter, lang: _doc.lang, generation: _doc.generation } : null,
        overlayState: _material ? _material.overlayState : null,
        readingId: _material ? _material.readingId : null,
        candidate: _candidate ? { id: _candidate.id, fileName: _candidate.fileName, state: _candidate.state,
            ready: !!_candidate.diagnosis.ready, readingId: _candidate.readingId,
            needsReread: !!(_candidate.failure && _candidate.failure.needsReread) } : null,
        rejected: _rejected ? { fileName: _rejected.fileName } : null,
        lastSave: _lastSave ? { fileName: _lastSave.fileName, reader: _lastSave.reader } : null,
        busy: _doc ? Object.assign({}, _doc.busy) : {},
        // Handle penerapan sengaja tidak dibuka di sini; ia milik layanan main.
        setup: _setup ? { busy: !!_setup.busy, failed: !!_setup.failure,
            failureStage: _setup.failure ? (_setup.failure.stage || 'pratinjau') : null,
            previewId: _setup.result ? _setup.result.previewId : null,
            status: _setup.result ? _setup.result.status : null,
            reviewing: !!_setup.reviewing,
            applying: !!_setup.applying,
            review: _setup.review ? {
                chapterId: _setup.review.chapterId,
                files: (_setup.review.documents || []).map(doc => doc.file),
                approved: !!_setup.approved
            } : null } : null,
        notice: _notice ? { novel: _notice.novel, chapter: _notice.chapter, kind: _notice.kind,
            reload: _notice.reload ? _notice.reload.state : null } : null,
        recovery: _recovery ? { novel: _recovery.novel, chapter: _recovery.chapter, busy: !!_recovery.busy,
            pending: _recovery.pending ? _recovery.pending.map(item => item.transactionId) : null } : null,
        transactionBusy: _busy ? _busy.phase : null
    });

    render();
    console.log('[VN TranslationOverlay] Module dimuat.');
})();
