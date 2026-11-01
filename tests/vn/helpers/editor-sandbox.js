// Editor naskah untuk test, dirakit dari modul ASLI.
//
// Yang dipakai apa adanya: `shared/utils.js` (kontrak `invokeChecked`),
// `editor/editorToolbar.js` (jalur simpan), `editor/scriptDocumentStore.js`
// (dokumen naskah: revision, baseline, history), dan `editor/scriptEditor.js`
// (sinkron kanvas ke dokumen, penanda kotor, dan penghitung permintaan muat).
//
// Yang ditiru cuma dua, dan keduanya memang bukan yang sedang diuji:
//
//   - IPC. `invoke` digantung sampai test yang memutuskan kapan save selesai,
//     supaya jendela "save sedang berjalan" bisa diisi kejadian lain.
//   - Ekstraksi DOM. `collectScriptDataFromEditor` diganti pembaca dokumen
//     sintetis. Menumbuhkan seluruh #script-editor-area dari HTML asli adalah
//     pekerjaan test round-trip DOM tersendiri, bukan urusan kontrak
//     acknowledgement save.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { editorModulesDir, sharedModulesDir } = require('./paths');
const { buatSandboxLonggar, elemenTiruan } = require('./dom-sandbox');

function jalankanBerkas(sandbox, berkas) {
    vm.runInContext(fs.readFileSync(berkas, 'utf8'), sandbox, { filename: path.basename(berkas) });
}

function buatEditorNaskah(opsi = {}) {
    const novel = opsi.novel || 'Novel Uji';
    const chapter = opsi.chapter || 'Chapter 1';
    let isiEditor = opsi.isiAwal ? JSON.parse(JSON.stringify(opsi.isiAwal)) : [];

    const notifikasi = [];
    const permintaanIpc = [];
    let savePending = null;

    const currentlyEditing = { novel, chapter };
    const { sandbox } = buatSandboxLonggar({
        currentlyEditing,
        scriptEditorArea: elemenTiruan(),
        saveScriptBtn: elemenTiruan('button'),
        ipcRenderer: {
            invoke(channel, payload) {
                permintaanIpc.push({ channel, payload });
                return new Promise((resolve, reject) => { savePending = { resolve, reject }; });
            },
            on() {}, send() {}, removeListener() {}
        },
        switchWorkspaceView() {}
    });

    jalankanBerkas(sandbox, path.join(sharedModulesDir, 'utils.js'));
    jalankanBerkas(sandbox, path.join(editorModulesDir, 'editorToolbar.js'));
    jalankanBerkas(sandbox, path.join(editorModulesDir, 'scriptDocumentStore.js'));
    jalankanBerkas(sandbox, path.join(editorModulesDir, 'scriptEditor.js'));

    // utils.js memasang showNotification aslinya yang menyentuh DOM. Diganti
    // sesudah pemuatan supaya isinya bisa diperiksa test.
    sandbox.showNotification = (pesan, jenis) => { notifikasi.push({ pesan, jenis }); };
    sandbox.showConfirmation = async () => true;
    sandbox.collectScriptDataFromEditor = () => JSON.parse(JSON.stringify(isiEditor));

    // Editor benar-benar memegang chapter ini: latch inilah yang membedakan
    // "chapter memang kosong" dari "editor belum memuatnya".
    sandbox._scriptLoadedChapter = chapter;

    const api = {
        sandbox,
        notifikasi,
        permintaanIpc,

        /** Ganti isi editor seperti kreator mengetik: isi berubah, epoch naik. */
        ketik(data) {
            isiEditor = JSON.parse(JSON.stringify(data));
            sandbox._bumpScriptEpoch();
        },

        isiSekarang() { return JSON.parse(JSON.stringify(isiEditor)); },

        /**
         * Baseline bersih dari isi editor sekarang, seperti sesudah chapter dimuat:
         * loader produk membuka dokumen naskah dari kanvas yang barusan dirender.
         */
        tandaiTersimpan() { sandbox.initializeEditorHistoryForChapter(); },

        dirty() { return sandbox._scriptIsDirty(); },

        /** Mulai save tanpa menunggunya: IPC-nya menggantung sampai diselesaikan. */
        mulaiSimpan() { return sandbox.saveScriptChanges(); },

        payloadTerkirim() {
            const terakhir = permintaanIpc[permintaanIpc.length - 1];
            return terakhir ? terakhir.payload : null;
        },

        saveSedangJalan() { return savePending !== null; },

        selesaikanSave(hasil) {
            const pending = savePending;
            savePending = null;
            pending.resolve(hasil || { success: true, message: 'Tersimpan.' });
        },

        gagalkanSave(pesan) {
            const pending = savePending;
            savePending = null;
            pending.resolve({ success: false, message: pesan || 'Disk penuh.' });
        },

        /** Pindah ke chapter lain selagi save chapter sebelumnya masih menggantung. */
        bukaChapterLain(nama, isi) {
            sandbox.cancelPendingChapterLoad();
            currentlyEditing.chapter = nama;
            isiEditor = JSON.parse(JSON.stringify(isi || []));
            sandbox._bumpScriptEpoch();
            sandbox._scriptLoadedChapter = nama;
            sandbox.initializeEditorHistoryForChapter();
        },

        /** Muat ulang chapter yang sama: identitasnya sama, dokumennya sudah lain. */
        muatUlangChapter(isi) {
            sandbox.cancelPendingChapterLoad();
            isiEditor = JSON.parse(JSON.stringify(isi || []));
            sandbox._bumpScriptEpoch();
            sandbox._scriptLoadedChapter = currentlyEditing.chapter;
            sandbox.initializeEditorHistoryForChapter();
        }
    };

    return api;
}

module.exports = { buatEditorNaskah };
