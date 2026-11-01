// Handler CRUD novel di atas filesystem sungguhan, di direktori sementara.
//
// Yang diuji di sini adalah gerbang tulis, dan pertanyaannya selalu sama: apakah
// berkas lama benar-benar tidak tersentuh saat payloadnya ditolak. Mengintersepsi
// IO justru membuang pertanyaan itu, jadi direktorinya nyata. Yang dijaga adalah
// tempatnya: `fs.mkdtempSync` di bawah direktori temp sistem, tidak pernah di dalam
// folder proyek, dan dihapus hanya setelah path absolutnya diperiksa lagi.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { engineDir } = require('./paths');

const novelCrud = require(path.join(engineDir, 'novel-crud.js'));
const { createChapterServices } = require(path.join(engineDir, 'chapter-services.js'));
const renamePreview = require(path.join(engineDir, 'rename-preview.js'));
const renameEditorIpc = require(path.join(engineDir, 'rename-editor-ipc.js'));
const translationOverlayIpc = require(path.join(engineDir, 'translation-overlay-ipc.js'));
const identitySetupPreview = require(path.join(engineDir, 'identity-setup-preview.js'));
const editorDocumentSession = require(path.join(engineDir, 'editor-document-session.js'));
const { pathToFileURL } = require('node:url');

// Dialog bawaan sandbox selalu batal. Test yang butuh pemilihan berkas menyuntik
// dialognya sendiri lewat `opsi.dialog`; yang diganti cuma pemilihan path, jadi
// penulisan dan pembacaan berkasnya tetap milik handler produk.
const cancelingDialog = {
    showSaveDialog: async () => ({ canceled: true }),
    showOpenDialog: async () => ({ canceled: true, filePaths: [] })
};

function buatWorkspaceNovel(opsi = {}) {
    // Dua akar bersaudara, bukan bersarang. Artefak transaksi di dalam pohon novel
    // akan ikut terbaca sebagai isi novel, dan layanannya memang menolak dirakit
    // seperti itu.
    //
    // `akarPakai` memakai akar yang SUDAH ADA, bukan membuat yang baru. Itu yang
    // dipakai meniru aplikasi yang dimulai ulang: layanan dan seluruh catatan
    // memorinya lahir dari nol, sementara disknya persis seperti yang ditinggalkan
    // proses sebelumnya. Yang membuat akarnya tetap yang menghapusnya.
    const dipinjam = !!opsi.akarPakai;
    const induk = dipinjam ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'vn-uji-novel-'));
    const akar = dipinjam ? opsi.akarPakai.akar : path.join(induk, 'visual_novels');
    const akarArtefak = dipinjam ? opsi.akarPakai.akarArtefak : path.join(induk, 'transaksi');
    if (!dipinjam) fs.mkdirSync(akar, { recursive: true });

    // Dirakit lewat jalur yang sama dengan vn-engine/index.js. Kalau harness
    // merakit koordinatornya sendiri, yang dibuktikan test cuma rakitan harness,
    // dan sambungan yang salah di perakitan produk lolos dengan suite hijau.
    // `fsImpl` cuma dipakai layanan transaksi. Ketiga writer di novel-crud tetap
    // memakai fs asli, jadi kegagalan yang disuntik di sini menjatuhkan transaksi
    // rename tanpa memalsukan apa pun pada jalur penulisan dokumen.
    const layanan = createChapterServices(Object.assign({
        visualNovelsRoot: akar, artifactsRoot: akarArtefak, fsImpl: opsi.fsImpl
    }, opsi.layanan));

    // Jendela editor palsu, tetapi penjaganya penjaga PRODUK. Membuat predikat
    // sendiri di sini berarti yang dibuktikan test cuma predikat test, dan
    // pemanggil asing akan lolos di aplikasi sungguhan tanpa satu pun test merah.
    // Jendela editor palsu yang memuat halaman editor PRODUK yang sebenarnya.
    // URL-nya dirakit dari lokasi yang dipakai penjaga itu sendiri, jadi fixture ini
    // tidak pernah menyebutkan "halaman tepercaya" versinya sendiri.
    const editorContents = { id: 4242 };
    const editorWindow = { isDestroyed: () => false, webContents: editorContents };
    const eventEditor = {
        sender: {
            id: editorContents.id,
            isDestroyed: () => false,
            getURL: () => pathToFileURL(renamePreview.EDITOR_PAGE_PATH).href
        },
        senderFrame: { parent: null, routingId: 1 }
    };

    // Di sandbox ini tidak ada Electron, jadi permintaan boleh datang tanpa event
    // sama sekali: itu fixture yang memanggil handler-nya sendiri. Yang begitu
    // DINORMALKAN menjadi `eventEditor` yang sah, lalu tetap dilewatkan penjaga
    // PRODUK. Menjawabnya `true` langsung akan membuat seluruh jalur positif di
    // sini lulus tanpa satu pun otorisasi benar-benar diperiksa, dan pemanggil
    // asing dapat lolos di aplikasi sungguhan tanpa satu pun test merah.
    const penjagaProduk = renamePreview.createEditorSenderGuard({ getMainWindow: () => editorWindow });
    const penjagaFixture = (event) => penjagaProduk(
        (event === null || event === undefined) ? eventEditor : event);

    const handlers = {};
    // Sesi dokumen editor (VN-07 C3G) dari modul produk, dengan koordinator yang sama.
    // Baseline terikat frame pengirim, jadi permintaan tanpa event TIDAK dinormalkan di
    // sini: simpan Profil/Struktur Chapter dari fixture wajib lewat `eventEditor` dan
    // baseline yang diterbitkan sesi itu (helper `baseline*` di bawah).
    const editorSessions = editorDocumentSession.registerHandlers({
        ipcMain: { handle: (kunci, fn) => { handlers[kunci] = fn; } },
        coordinator: opsi.chapterCoordinator || layanan.coordinator,
        visualNovelsRoot: akar,
        isEditorSender: penjagaFixture,
        getMainWindow: () => editorWindow,
        flushTimeoutMs: opsi.flushTimeoutMs
    });
    novelCrud.registerHandlers({
        ipcMain: {
            handle: (kunci, fn) => { handlers[kunci] = fn; },
            on: (kunci, fn) => { handlers[kunci] = fn; }
        },
        visualNovelsDirectory: akar,
        appDir: path.dirname(engineDir),
        getMainWindow: () => ({ isDestroyed: () => false, webContents: { send() {} } }),
        chapterCoordinator: opsi.chapterCoordinator || layanan.coordinator,
        editorSessions
    });

    // Preview rename memakai executor dari perakitan yang SAMA, seperti di
    // vn-engine/index.js. Merakit executor kedua khusus untuk test berarti yang
    // dibuktikan cuma rakitan test: koordinator yang berbeda tidak menahan satu
    // sama lain, dan diagnosis transaksi tertunda tidak akan pernah muncul.

    renamePreview.registerHandlers({
        ipcMain: { handle: (kunci, fn) => { handlers[kunci] = fn; } },
        renameExecutor: Object.prototype.hasOwnProperty.call(opsi, 'renameExecutor')
            ? opsi.renameExecutor : layanan.renameExecutor,
        isEditorSender: Object.prototype.hasOwnProperty.call(opsi, 'isEditorSender')
            ? opsi.isEditorSender : penjagaFixture
    });

    renameEditorIpc.registerHandlers({
        ipcMain: { handle: (kunci, fn) => { handlers[kunci] = fn; } },
        renameOperations: layanan.renameOperations,
        renameExecutor: layanan.renameExecutor,
        isEditorSender: penjagaFixture,
        getMainWindow: () => editorWindow,
        stopPreview: () => ({ success: true })
    });

    // Pintu overlay VN-05 C5, dengan overlayStore dari perakitan yang sama.
    translationOverlayIpc.registerHandlers({
        ipcMain: { handle: (kunci, fn) => { handlers[kunci] = fn; } },
        overlayStore: layanan.overlayStore,
        isEditorSender: penjagaFixture,
        getMainWindow: () => editorWindow,
        dialog: opsi.dialog || cancelingDialog,
        visualNovelsRoot: akar
    });

    // Pratinjau penyiapan ID VN-05 C6, dengan pembaca dari perakitan yang sama.
    identitySetupPreview.registerHandlers({
        ipcMain: { handle: (kunci, fn) => { handlers[kunci] = fn; } },
        identityReader: layanan.identityReader,
        isEditorSender: penjagaFixture,
        getMainWindow: () => editorWindow
    });

    // Sesi editor fixture: satu frame (eventEditor), satu novel terikat seperti editor
    // produk. Mengikat novel lain menggugurkan sesi sebelumnya beserta baseline-nya.
    let sesiTerikat = null;
    async function sesiEditor(novel) {
        const aktif = editorSessions.sessionOf(editorSessions.frameKey(eventEditor));
        if (sesiTerikat && sesiTerikat.novel === novel && aktif && aktif.generation === sesiTerikat.generation) {
            return sesiTerikat.generation;
        }
        const hasil = await handlers['editor-session:bind'](eventEditor, { novelTitle: novel });
        if (!hasil || !hasil.success) throw new Error('Sesi editor fixture gagal diikat: ' + JSON.stringify(hasil));
        sesiTerikat = { novel, generation: hasil.session.generation };
        return sesiTerikat.generation;
    }

    return {
        akar,
        akarArtefak,
        // Induk sementara milik workspace ini, di luar akar novel. Tempat berkas
        // ekspor/impor test, supaya tidak ada yang mendarat di pohon novel.
        workDir: induk,
        handlers,
        editorSessions,
        sesiEditor,

        /** Baseline Profil seperti editor yang BARU SAJA memuat Profil novel itu. */
        async baselineProfil(novel) {
            const generation = await sesiEditor(novel);
            const dibaca = await handlers['get-hub-details'](eventEditor, novel, { session: { generation } });
            return dibaca && dibaca.profileBaseline ? dibaca.profileBaseline.handle : undefined;
        },

        /** Baseline Struktur Chapter seperti view yang BARU SAJA dirender. */
        async baselineStruktur(novel) {
            const generation = await sesiEditor(novel);
            const dibaca = await handlers['chapter-manifest:get'](eventEditor, { novelTitle: novel, session: { generation } });
            return dibaca && dibaca.baseline ? dibaca.baseline.handle : undefined;
        },

        // Simpan dari editor yang baru memuat dokumennya. Test yang ingin meniru editor
        // basi atau pemanggil lama memanggil handler-nya sendiri dengan baseline lain.
        async simpanProfil(novel, field) {
            return handlers['update-novel-details'](eventEditor, Object.assign({ novelTitle: novel,
                baseline: await this.baselineProfil(novel) }, field || {}));
        },
        async simpanDeskripsi(novel, storyDesc) {
            return handlers['update-story-desc'](eventEditor, { novelTitle: novel, storyDesc,
                baseline: await this.baselineProfil(novel) });
        },
        async simpanStruktur(novel, payload) {
            return handlers['chapter-manifest:save'](eventEditor, Object.assign({ novelTitle: novel,
                baseline: await this.baselineStruktur(novel) }, payload || {}));
        },
        koordinator: layanan.coordinator,
        renameExecutor: layanan.renameExecutor,
        renameOperations: layanan.renameOperations,
        overlayStore: layanan.overlayStore,

        /** Tulis script.json apa adanya, termasuk isi yang sengaja rusak. */
        siapkanChapter(novel, chapter, isi) {
            const dir = path.join(akar, novel, chapter);
            fs.mkdirSync(dir, { recursive: true });
            const berkas = path.join(dir, 'script.json');
            fs.writeFileSync(berkas, typeof isi === 'string' ? isi : JSON.stringify(isi, null, 2), 'utf8');
            return berkas;
        },

        /** Folder chapternya ada, script.json-nya belum: chapter yang baru dibuat. */
        siapkanChapterKosong(novel, chapter) {
            fs.mkdirSync(path.join(akar, novel, chapter), { recursive: true });
        },

        hapusChapter(novel, chapter) {
            fs.rmSync(path.join(akar, novel, chapter, 'script.json'), { force: true });
        },

        bacaMentah(novel, chapter) {
            return fs.readFileSync(path.join(akar, novel, chapter, 'script.json'), 'utf8');
        },

        baca(novel, chapter) {
            return this.handlers['get-script-content'](null, { storyTitle: novel, chapterName: chapter });
        },

        /**
         * Menyimpan seperti editor yang BARU SAJA memuat chapternya: revisi dokumen
         * diambil dari disk detik itu juga. Test yang ingin meniru editor basi
         * mengirim `{ baseRevision }` sendiri, dan yang ingin meniru pemanggil lama
         * mengirim `{ baseRevision: undefined }` secara eksplisit.
         */
        async simpan(novel, chapter, isi, opsi = {}) {
            const baseRevision = Object.prototype.hasOwnProperty.call(opsi, 'baseRevision')
                ? opsi.baseRevision
                : await this.revisiDisk(novel, chapter);
            return this.handlers['save-script-content'](null, {
                storyTitle: novel, chapterName: chapter, scriptContent: isi, baseRevision
            });
        },

        async revisiDisk(novel, chapter) {
            const dibaca = await this.baca(novel, chapter);
            return dibaca && dibaca.success ? dibaca.revision : undefined;
        },

        siapkanTerjemahan(novel, chapter, kode, isi) {
            const dir = path.join(akar, novel, chapter);
            fs.mkdirSync(dir, { recursive: true });
            const berkas = path.join(dir, 'script.' + kode + '.json');
            fs.writeFileSync(berkas, JSON.stringify(isi, null, 2), 'utf8');
            return berkas;
        },

        // Permintaan yang datang dari "editor" fixture ini. Test yang ingin meniru
        // pemanggil asing memanggil handler-nya sendiri dengan event lain.
        eventEditor,

        daftarSimbol(novel, chapter) {
            return this.handlers['rename:list-symbols'](eventEditor, {
                storyTitle: novel, chapterName: chapter
            });
        },

        pratinjauRename(novel, chapter, selection, newName) {
            return this.handlers['rename:preview-symbol'](eventEditor, {
                storyTitle: novel, chapterName: chapter, selection, newName
            });
        },

        bacaTerjemahanMentah(novel, chapter, kode) {
            return fs.readFileSync(path.join(akar, novel, chapter, 'script.' + kode + '.json'), 'utf8');
        },

        adaTerjemahan(novel, chapter, kode) {
            return fs.existsSync(path.join(akar, novel, chapter, 'script.' + kode + '.json'));
        },

        bacaTerjemahan(novel, chapter, kode) {
            return this.handlers['i18n:get-translation'](null, {
                storyTitle: novel, chapterName: chapter, lang: kode
            });
        },

        /**
         * Menyimpan seperti penerjemah yang BARU SAJA membuka tabelnya: kedua
         * revisi diambil dari disk detik itu juga. Test yang ingin meniru editor
         * basi mengirim `{ baseRevision }` atau `{ sourceRevision }` sendiri, dan
         * yang ingin meniru pemanggil lama mengirimnya sebagai `undefined`.
         */
        async simpanTerjemahan(novel, chapter, kode, isi, opsi = {}) {
            const dibaca = await this.bacaTerjemahan(novel, chapter, kode);
            const ambil = (nama, bawaan) => Object.prototype.hasOwnProperty.call(opsi, nama)
                ? opsi[nama] : bawaan;
            return this.handlers['i18n:save-translation'](null, {
                storyTitle: novel, chapterName: chapter, lang: kode, scriptContent: isi,
                baseRevision: ambil('baseRevision', dibaca && dibaca.success ? dibaca.revision : undefined),
                sourceRevision: ambil('sourceRevision',
                    dibaca && dibaca.success ? dibaca.sourceRevision : undefined)
            });
        },

        async hapusTerjemahan(novel, chapter, kode, opsi = {}) {
            const dibaca = await this.bacaTerjemahan(novel, chapter, kode);
            const baseRevision = Object.prototype.hasOwnProperty.call(opsi, 'baseRevision')
                ? opsi.baseRevision
                : (dibaca && dibaca.success ? dibaca.revision : undefined);
            return this.handlers['i18n:delete-translation'](null, {
                storyTitle: novel, chapterName: chapter, lang: kode, baseRevision
            });
        },

        bersihkan() {
            // Akar pinjaman bukan milik workspace ini.
            if (dipinjam) return;
            // Sabuk pengaman terakhir sebelum penghapusan rekursif: pastikan yang
            // dihapus memang direktori yang dibuat mkdtemp tadi.
            const absolut = path.resolve(induk);
            if (!absolut.startsWith(path.resolve(os.tmpdir()))) {
                throw new Error('Menolak menghapus direktori di luar temp: ' + absolut);
            }
            fs.rmSync(absolut, { recursive: true, force: true });
        }
    };
}

// Frame utama halaman editor produk di jendela utama, untuk test yang merakit
// vn-engine/index.js sendiri. Penjaga editor produk dan sesi dokumen (VN-07 C3G) cuma
// melayani frame seperti ini. `contents` berupa emitter karena pintu-pintu editor
// memasang lifecycle navigasi/penutupan jendela lewat webContents.on.
function createEditorFrame(contentsId = 4343) {
    const contents = new EventEmitter();
    contents.id = contentsId;
    contents.send = () => {};
    contents.isDestroyed = () => false;
    const editorWindow = { isDestroyed: () => false, webContents: contents };
    const editorEvent = {
        sender: { id: contents.id, isDestroyed: () => false, getURL: () => pathToFileURL(renamePreview.EDITOR_PAGE_PATH).href },
        senderFrame: { parent: null, routingId: 1 }
    };
    return { editorWindow, editorEvent };
}

/** Baseline Profil seperti editor yang BARU SAJA memuat Profil novel itu lewat `handlers`. */
async function loadProfileBaseline(handlers, editorEvent, novel) {
    const bound = await handlers['editor-session:bind'](editorEvent, { novelTitle: novel });
    if (!bound || !bound.success) throw new Error('Sesi editor gagal diikat: ' + JSON.stringify(bound));
    const loaded = await handlers['get-hub-details'](editorEvent, novel, { session: { generation: bound.session.generation } });
    return loaded && loaded.profileBaseline ? loaded.profileBaseline.handle : undefined;
}

module.exports = { buatWorkspaceNovel, createEditorFrame, loadProfileBaseline };
