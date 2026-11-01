// Panel rencana rename di atas DOM sungguhan (jsdom), memakai markup vnManager.html
// dan modul produknya sendiri.
//
// Yang dikendalikan test cuma WAKTU jawaban IPC-nya, bukan isinya: jawaban disusun
// saat permintaan datang, persis seperti handler yang membaca disk saat dipanggil.
// Menyusunnya belakangan membuat jawaban "lama" ikut membawa perubahan yang terjadi
// sesudahnya, dan test keusangan berubah jadi tidak menguji apa pun.
//
// Tiga jendela yang bisa dibuka dengan ini, dan ketiganya jendela yang benar-benar
// terbuka dalam pemakaian biasa: daftar deklarasi yang lambat, rencana yang belum
// kembali sementara chapter berganti, dan dua usulan yang jawabannya tiba terbalik.
const fs = require('node:fs');
const path = require('node:path');
const { productRoot } = require('./paths');

const { JSDOM, VirtualConsole } = require(path.join(productRoot, 'node_modules', 'jsdom'));

function buatPanelRename(opsi = {}) {
    const novel = opsi.novel || 'Novel Uji';
    const chapter = opsi.chapter || 'Chapter 1';
    // Daftar simbol per chapter: yang membuat kebocoran lintas chapter kelihatan.
    const simbolPerChapter = Object.assign({
        [chapter]: [
            { kind: 'phase', index: 0, name: 'Pembuka', entryId: null },
            { kind: 'label', index: 1, name: 'Kota', entryId: null },
            { kind: 'label', index: 3, name: 'Kota.Pasar', entryId: null }
        ]
    }, opsi.simbolPerChapter);
    const bahasaPerChapter = Object.assign({ [chapter]: ['en'] }, opsi.bahasaPerChapter);
    const pendingPerChapter = Object.assign({}, opsi.pendingPerChapter);
    // Revisi dan keadaan transaksi per chapter, dapat diubah di tengah jalan.
    // Itulah yang membuat "kepala panel menerangkan snapshot yang mana" bisa diuji:
    // daftar dibaca sekali, lalu disknya berubah sebelum rencananya diminta.
    const revisiPerChapter = Object.assign({}, opsi.revisiPerChapter);
    const blockedPerChapter = Object.assign({}, opsi.blockedPerChapter);
    const revisiDari = (nama) => revisiPerChapter[nama] || ('rev-' + nama);
    const blockedDari = (nama) => (Object.prototype.hasOwnProperty.call(blockedPerChapter, nama)
        ? blockedPerChapter[nama] : !!opsi.blocked);
    const pendingDari = (nama) => pendingPerChapter[nama] || [];

    const html = fs.readFileSync(path.join(productRoot, 'aset', 'game', 'vnManager.html'), 'utf8')
        .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
    const dom = new JSDOM(html, {
        url: 'file:///novel/vnManager.html',
        runScripts: 'outside-only',
        pretendToBeVisual: true,
        virtualConsole: new VirtualConsole()
    });
    const win = dom.window;

    const notifikasi = [];
    const permintaanDaftar = [];
    const permintaanRencana = [];
    const permintaanOperasi = [];
    const channelTerpakai = [];
    const clipboardTexts = [];
    let nomorReview = 0;
    let posisiRiwayat = 0;
    let panjangRiwayat = 0;
    let daftarTergantung = false;
    let rencanaTergantung = false;
    let penerapanTergantung = !!opsi.penerapanTergantung;
    const daftarPending = [];
    const rencanaPending = [];
    const penerapanPending = [];

    function jawabanDaftar(payload) {
        const simbol = simbolPerChapter[payload.chapterName] || [];
        return {
            success: true,
            issues: [],
            chapter: {
                storyTitle: payload.storyTitle,
                chapterName: payload.chapterName,
                languages: (bahasaPerChapter[payload.chapterName] || []).slice(),
                sourceRevision: revisiDari(payload.chapterName),
                blocked: blockedDari(payload.chapterName),
                symbols: JSON.parse(JSON.stringify(simbol))
            }
        };
    }

    function jawabanRencana(payload) {
        const simbol = (simbolPerChapter[payload.chapterName] || [])
            .find(s => s.index === payload.selection.index);
        return {
            success: true,
            issues: [],
            preview: {
                storyTitle: payload.storyTitle,
                chapterName: payload.chapterName,
                chapter: payload.chapterName,
                languages: (bahasaPerChapter[payload.chapterName] || []).slice(),
                blocked: blockedDari(payload.chapterName),
                selection: {
                    kind: payload.selection.kind,
                    index: payload.selection.index,
                    name: simbol ? simbol.name : null,
                    requestedName: payload.selection.name
                },
                newName: payload.newName,
                status: 'siap',
                safeToApply: true,
                verification: 'terverifikasi-penuh',
                changes: [{
                    kind: 'DEKLARASI_DIGANTI', scope: 'script', lang: null,
                    index: payload.selection.index, field: 'name',
                    from: simbol ? simbol.name : '', to: payload.newName, reason: 'dipilih'
                }],
                declarationMap: [{
                    index: payload.selection.index, kind: payload.selection.kind,
                    from: simbol ? simbol.name : '', to: payload.newName,
                    role: 'dipilih', entryId: null
                }],
                references: { changed: [], preserved: [], unverifiable: [] },
                limits: [],
                documents: [{ role: 'source', lang: null,
                    byteRevision: revisiDari(payload.chapterName), changeCount: 1 }]
            }
        };
    }

    const currentlyEditing = { novel, chapter };
    Object.assign(win, {
        currentlyEditing,
        ipcRenderer: {
            invoke(channel, payload) {
                channelTerpakai.push(channel);
                if (channel === 'rename:list-symbols') {
                    permintaanDaftar.push(payload);
                    const jawaban = jawabanDaftar(payload);
                    if (!daftarTergantung) return Promise.resolve(jawaban);
                    daftarTergantung = false;
                    return new Promise(resolve => daftarPending.push({ resolve, payload, jawaban }));
                }
                if (channel === 'rename:preview-symbol') {
                    permintaanRencana.push(payload);
                    const jawaban = jawabanRencana(payload);
                    if (!rencanaTergantung) return Promise.resolve(jawaban);
                    rencanaTergantung = false;
                    return new Promise(resolve => rencanaPending.push({ resolve, payload, jawaban }));
                }
                if (channel === 'rename:bind-editor-document') {
                    return Promise.resolve({ success: true, document: {
                        storyTitle: payload.storyTitle, chapterName: payload.chapterName, generation: 1
                    } });
                }
                if (channel === 'rename:inspect-editor-document') {
                    return Promise.resolve({ success: true, history: {
                        position: posisiRiwayat, entries: Array.from({ length: panjangRiwayat }),
                        limit: 50, canUndo: posisiRiwayat > 0, canRedo: posisiRiwayat < panjangRiwayat
                    }, pending: JSON.parse(JSON.stringify(pendingDari(currentlyEditing.chapter))) });
                }
                if (channel === 'rename:begin-review') {
                    const review = jawabanRencana(payload).preview;
                    review.handle = 'review-' + (++nomorReview);
                    review.planFingerprint = 'fingerprint-' + nomorReview;
                    review.requiresDecision = false;
                    permintaanOperasi.push({ channel, payload, review });
                    return Promise.resolve({ success: true, review, issues: [] });
                }
                if (channel === 'rename:begin-undo-review' || channel === 'rename:begin-redo-review') {
                    const operation = channel === 'rename:begin-undo-review' ? 'undo' : 'redo';
                    const review = {
                        handle: 'review-' + (++nomorReview), operation,
                        planFingerprint: 'fingerprint-' + nomorReview,
                        historyPosition: posisiRiwayat,
                        entry: { selection: { name: 'Kota' }, newName: 'Ibukota' },
                        documents: [{ role: 'source', lang: null, byteRevision: 'rev', candidateByteRevision: 'candidate' }]
                    };
                    permintaanOperasi.push({ channel, payload, review });
                    return Promise.resolve({ success: true, review, issues: [] });
                }
                if (channel === 'rename:apply-reviewed') {
                    permintaanOperasi.push({ channel, payload });
                    if (payload.approval && payload.approval.direction === 'undo') posisiRiwayat--;
                    else if (payload.approval && payload.approval.direction === 'redo') posisiRiwayat++;
                    else { panjangRiwayat++; posisiRiwayat = panjangRiwayat; }
                    const jawaban = { success: true, result: { committed: true } };
                    if (!penerapanTergantung) return Promise.resolve(jawaban);
                    penerapanTergantung = false;
                    return new Promise(resolve => penerapanPending.push({ resolve, payload, jawaban }));
                }
                if (channel === 'rename:recover-pending') {
                    permintaanOperasi.push({ channel, payload });
                    return Promise.resolve({ success: true });
                }
                if (channel === 'rename:cancel-review' || channel === 'rename:release-editor-document') {
                    permintaanOperasi.push({ channel, payload });
                    return Promise.resolve({ success: true });
                }
                return Promise.resolve({ success: true });
            },
            on() {}, send() {}, removeListener() {}
        },
        switchWorkspaceView() {}
    });
    Object.defineProperty(win.navigator, 'clipboard', {
        configurable: true,
        value: { writeText(text) { clipboardTexts.push(text); return Promise.resolve(); } }
    });
    win._scriptLoadedChapter = chapter;
    win.confirm = () => true;
    win.require = (nama) => {
        if (nama === 'electron') return { ipcRenderer: win.ipcRenderer };
        throw new Error('Modul tak tersedia di panel rename uji: ' + nama);
    };

    win.eval(fs.readFileSync(path.join(productRoot, 'aset/game/vnModules/shared/utils.js'), 'utf8'));
    win.showNotification = (pesan, jenis) => { notifikasi.push({ pesan, jenis }); };
    win.VN.Workspace = { current: 'script' };
    // Event bus kecil yang benar-benar mengirim, bukan stub diam: pergantian chapter
    // pada aplikasi sungguhan sampai ke panel ini lewat sini.
    const pendengar = {};
    win.VN.Events = {
        on(nama, cb) { (pendengar[nama] = pendengar[nama] || []).push(cb); },
        emit(nama, data) { (pendengar[nama] || []).forEach(cb => cb(data)); }
    };
    // Penanda draft milik jendela ini. Panel membacanya, dan tidak boleh menyentuhnya.
    win._scriptIsDirty = () => !!opsi.naskahKotor;
    win._translationIsDirty = () => !!opsi.terjemahanKotor;
    win.collectScriptDataFromEditor = () => [{ type: 'label', name: 'DraftLokal' }];
    win.eval(fs.readFileSync(path.join(productRoot, 'aset/game/vnModules/editor/renamePreview.js'), 'utf8'));

    const el = (id) => win.document.getElementById(id);
    const teksDari = (node) => (node ? node.textContent : '');

    return {
        win, notifikasi, permintaanDaftar, permintaanRencana, permintaanOperasi, channelTerpakai, clipboardTexts,

        async ikatDokumenTransaksi() {
            await win._renameEditorDocumentLoaded({ storyTitle: novel, chapterName: currentlyEditing.chapter });
            await this.tenang();
        },

        /** Tekan tombol "Rename Simbol" di header chapter, seperti kreator. */
        klikBuka() { el('open-rename-preview-btn').click(); },
        klikTutup() { el('close-rename-preview').click(); },
        klikLihatRencana() { el('rename-preview-btn').click(); },
        klikTinjauPenerapan() { el('rename-begin-review-btn').click(); },
        klikTerapkanRename() { el('rename-apply-btn').click(); },
        klikUndoRename() { el('rename-undo-btn').click(); },
        klikRedoRename() { el('rename-redo-btn').click(); },
        klikPeriksaRiwayat() { el('rename-inspect-btn').click(); },
        klikBacaUlang() { el('rename-preview-refresh').click(); },
        klikSalinDraft() { [...el('rename-recovery-panel').querySelectorAll('button')]
            .find(button => button.textContent === 'Salin draft lokal')?.click(); },
        selesaikanPenerapan() {
            const pending = penerapanPending.shift();
            if (!pending) throw new Error('Tidak ada penerapan tertunda untuk diselesaikan.');
            pending.resolve(pending.jawaban);
        },

        terbuka() { return win._renamePreviewIsOpen(); },
        pemilikDokumen() { return win._renamePreviewDocOwner(); },
        drawerTampil() {
            const row = el('script-canvas-row');
            return !!row && row.classList.contains('rename-preview-open');
        },
        teksRecovery() { return teksDari(el('rename-recovery-panel')); },

        pilihanTersedia() {
            return [...el('rename-symbol-select').options].map(o => o.textContent);
        },
        // Keduanya memancarkan event yang sama dengan yang dipancarkan browser saat
        // kreator benar-benar memilih atau mengetik. Menyetel `value` saja melewati
        // seluruh penjaga yang memang dipasang pada event itu.
        pilihSimbol(posisi) {
            const pilih = el('rename-symbol-select');
            pilih.value = String(posisi);
            pilih.dispatchEvent(new win.Event('change', { bubbles: true }));
        },

        ketikNamaBaru(nilai) {
            const input = el('rename-new-name');
            input.value = nilai;
            input.dispatchEvent(new win.Event('input', { bubbles: true }));
        },

        /** Ubah keadaan "disk" sebuah chapter di antara dua permintaan. */
        ubahChapter(nama, keadaan) {
            if (Object.prototype.hasOwnProperty.call(keadaan, 'simbol')) {
                simbolPerChapter[nama] = keadaan.simbol;
            }
            if (Object.prototype.hasOwnProperty.call(keadaan, 'bahasa')) {
                bahasaPerChapter[nama] = keadaan.bahasa;
            }
            if (Object.prototype.hasOwnProperty.call(keadaan, 'revisi')) {
                revisiPerChapter[nama] = keadaan.revisi;
            }
            if (Object.prototype.hasOwnProperty.call(keadaan, 'blocked')) {
                blockedPerChapter[nama] = keadaan.blocked;
            }
        },

        /** Posisi deklarasi yang sedang terpilih pada dropdown. */
        posisiTerpilih() { return el('rename-symbol-select').value; },

        status() { return teksDari(el('rename-preview-status')); },
        hasil() { return teksDari(el('rename-preview-result')); },
        sumber() { return teksDari(el('rename-preview-source')); },
        adaHasil() { return el('rename-preview-result').childNodes.length > 0; },
        teksOperasi() { return teksDari(el('rename-operation-summary')); },
        tombolAktif(id) { return !el(id).disabled; },

        /** Elemen apa saja yang benar-benar lahir di dalam area hasil. */
        tagHasil() {
            return [...el('rename-preview-result').querySelectorAll('*')]
                .map(node => node.tagName.toLowerCase());
        },

        /** Pemuatan daftar berikutnya digantung sampai dilepas. */
        tundaDaftarBerikutnya() { daftarTergantung = true; },
        tundaRencanaBerikutnya() { rencanaTergantung = true; },

        lepasDaftar(urutan = 0, hasil) {
            const pending = daftarPending.splice(urutan, 1)[0];
            if (!pending) throw new Error('Tidak ada pemuatan daftar yang tergantung.');
            pending.resolve(hasil || pending.jawaban);
        },

        lepasRencana(urutan = 0, hasil) {
            const pending = rencanaPending.splice(urutan, 1)[0];
            if (!pending) throw new Error('Tidak ada permintaan rencana yang tergantung.');
            pending.resolve(hasil || pending.jawaban);
        },

        rencanaTergantungBanyak() { return rencanaPending.length; },

        /**
         * Ganti chapter TANPA memancarkan event, jadi tombolnya tetap hidup.
         * Yang dibuka dengan ini penjaga di dalam handler tombolnya sendiri, bukan
         * penjaga 'disabled' yang lebih dulu menghentikan kliknya.
         */
        gantiChapterDiam(nama) { currentlyEditing.chapter = nama; },

        /** Ganti chapter yang sedang dibuka, lewat event yang dipakai aplikasi. */
        gantiChapter(nama) {
            currentlyEditing.chapter = nama;
            win.VN.Events.emit('editing:chapter', { chapter: nama });
        },

        async tenang(putaran = 5) {
            for (let i = 0; i < putaran; i++) await new Promise(r => setTimeout(r, 0));
        },

        pesanTerakhir() { return notifikasi[notifikasi.length - 1] || null; },

        tutup() { win.close(); }
    };
}

module.exports = { buatPanelRename };
