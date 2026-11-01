// Editor naskah di atas DOM sungguhan (jsdom), bukan elemen tiruan.
//
// Bedanya dengan `editor-sandbox.js`: di sini kartu entri benar-benar ditumbuhkan
// oleh `renderGroupedScriptEditor()`, dan `collectScriptDataFromEditor()` menyisir
// hasilnya seperti di aplikasi. Jadi jalur yang paling gampang diam-diam menjatuhkan
// field ikut terjaga, bukan cuma kontrak simpannya.
//
// Kerangka halamannya diambil dari `vnManager.html` ASLI supaya id elemen yang
// dicari modul memang ada. Yang dibuang cuma tag <script>-nya: berkasnya dimuat
// manual di sini dengan urutan yang sama seperti di halaman, dan inline script
// halaman tidak bisa dijalankan tanpa Electron.
const fs = require('node:fs');
const path = require('node:path');
const { productRoot } = require('./paths');

const { JSDOM, VirtualConsole } = require(path.join(productRoot, 'node_modules', 'jsdom'));

const MODUL = [
    'shared/utils.js',
    'shared/node-registry.js',
    'editor/editorInspector.js',
    // Graph ikut dimuat supaya pembentukan edge-nya bisa diuji lewat kode produk,
    // bukan lewat tiruan. Top-level flowViz cuma deklarasi; cytoscape baru
    // disentuh di dalam visualisasiAlur(), yang tidak dipanggil test.
    'editor/flowViz.js',
    'editor/editorCanvas.js',
    'editor/entryEditorCard.js',
    'editor/editorToolbar.js',
    'editor/scriptDocumentStore.js',
    'editor/scriptEditor.js'
];

// Global yang aslinya dibuat inline script vnManager.html. Daftarnya sengaja
// eksplisit: kalau suatu saat modul editor mulai membaca global lain, test-nya
// gagal dengan "X is not defined" dan yang menambahnya harus memutuskan apakah
// stand-in-nya masuk akal, bukan dijawab diam-diam oleh Proxy.
function pasangStandIn(win) {
    const tombol = (id) => win.document.getElementById(id) || win.document.createElement('button');
    win.closeEditorBtn = tombol('close-editor-btn');
    win.backToNovelSelectionBtn = tombol('back-to-novel-selection-btn');
    win.saveScriptBtn = tombol('save-script-btn');
    win.closePreviewBtn = tombol('close-preview-btn');
    win.hideAssetPreview = () => {};
    win.updateExtraOffsetY = () => {};
}

function refsDari(naskah) {
    const label = [];
    const fase = [];
    for (const entri of naskah) {
        if (!entri || typeof entri !== 'object') continue;
        if (entri.type === 'label' && entri.name) label.push(entri.name);
        if (entri.type === 'phase' && entri.name) fase.push(entri.name);
    }
    return { label: [...new Set(label)], fase: [...new Set(fase)] };
}

function buatEditorDom(opsi = {}) {
    const novel = opsi.novel || 'Novel Uji';
    const chapter = opsi.chapter || 'Chapter 1';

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
    const toast = [];
    const permintaanIpc = [];
    let savePending = null;

    Object.assign(win, {
        currentlyEditing: { novel, chapter },
        scriptEditorArea: win.document.getElementById('script-editor-area'),
        ipcRenderer: {
            // Hanya penyimpanan yang digantung, karena jendela "save sedang berjalan"
            // itu yang mau diisi kejadian lain. Channel lain dijawab seadanya supaya
            // jalur yang kebetulan melewatinya (mis. lint aset sesudah simpan) tidak
            // ikut menggantung dan membuat test kelihatan hang.
            invoke(channel, payload) {
                permintaanIpc.push({ channel, payload });
                if (channel === 'save-script-content') {
                    return new Promise((resolve, reject) => { savePending = { resolve, reject }; });
                }
                return Promise.resolve({ success: true, data: [], missing: [] });
            },
            on() {}, send() {}, removeListener() {}
        },
        switchWorkspaceView() {}
    });
    // `path` dan `__dirname` aslinya dibuat inline script vnManager.html, yang
    // dibuang di sini bersama seluruh tag <script>-nya. Keduanya dipasang manual
    // supaya modul editor yang memuat modul engine secara lazy (pola
    // entryEditorCard -> story-carry, editorToolbar -> story-navigation) menempuh
    // jalur yang sama seperti di Electron, bukan jalur fallback-nya.
    win.path = path;
    win.__dirname = path.join(productRoot, 'aset', 'game');

    // Yang boleh dimuat tetap dibatasi dan tetap eksplisit. Bedanya dengan versi
    // sebelumnya: modul di bawah vn-engine/ ikut diizinkan, karena kalau ia
    // ditutup, test lint dan graph akan menguji jalur fallback dan menyatakan
    // pemakai sudah tersambung padahal tidak.
    const engineDir = path.join(productRoot, 'vn-engine');
    win.require = (nama) => {
        if (nama === 'electron') return { ipcRenderer: win.ipcRenderer };
        if (typeof nama === 'string' && path.isAbsolute(nama)
            && path.resolve(nama).startsWith(engineDir + path.sep)) {
            return require(nama);
        }
        throw new Error('Modul tak tersedia di editor DOM uji: ' + nama);
    };
    pasangStandIn(win);

    // assetManager.js memasang listener klik delegasi di document (tombol Duplikat
    // Entri, tombol aset), jadi cuma dimuat untuk test yang memintanya. Posisinya
    // mengikuti urutan tag <script> halaman: tepat sesudah entryEditorCard.js.
    const modules = opsi.withAssetManager
        ? MODUL.flatMap(berkas => berkas === 'editor/entryEditorCard.js'
            ? [berkas, 'editor/assetManager.js'] : [berkas])
        : MODUL;
    if (opsi.withAssetManager && typeof win.Element.prototype.scrollIntoView !== 'function') {
        // jsdom tidak punya layout, jadi scrollIntoView memang tidak ada. Tombol
        // duplikat memanggilnya sesudah kartu salinan disisipkan.
        win.Element.prototype.scrollIntoView = function () {};
    }

    for (const berkas of modules) {
        win.eval(fs.readFileSync(path.join(productRoot, 'aset', 'game', 'vnModules', berkas), 'utf8'));
    }
    // utils.js memasang showNotification aslinya yang menyentuh DOM notifikasi.
    win.showNotification = (pesan, jenis) => { notifikasi.push({ pesan, jenis }); };
    win.showConfirmation = async () => true;
    // VN.Toast aslinya milik shared/state.js, yang menarik separuh workspace editor
    // ikut serta dan memasang poller yang tidak pernah berhenti. Yang dibutuhkan di
    // sini cuma show(), dan aksinya disimpan supaya test bisa menekannya.
    win.VN.Toast = {
        show(ringkasan, opsi) { toast.push({ ringkasan, opsi: opsi || {} }); }
    };

    return {
        win, notifikasi, permintaanIpc, toast,

        /** Tekan satu aksi pada toast terakhir, mis. Lihat Detail milik panel lint. */
        tekanAksiToast(label) {
            const terakhir = toast[toast.length - 1];
            const aksi = terakhir && (terakhir.opsi.actions || []).find(a => a.label === label);
            if (!aksi) throw new Error('Tidak ada aksi toast berlabel ' + label);
            aksi.onClick();
        },

        /**
         * Buka satu naskah di editor persis seperti loadChapterScript menutup rendernya:
         * dokumen naskah dibuka dari kanvas yang barusan dirender (baseline bersih,
         * history kosong), lalu latch dan revisi disk dipasang.
         */
        buka(naskah, revisi) {
            const refs = refsDari(naskah);
            win.renderGroupedScriptEditor(win.groupScriptByPhase(naskah), refs.label, refs.fase);
            win.initializeEditorHistoryForChapter();
            win._scriptLoadedChapter = win.currentlyEditing.chapter;
            // Versi berkas yang barusan dibaca. Handler simpan menuntutnya untuk
            // memastikan payload ini tidak menimpa perubahan dari luar editor.
            win._scriptDiskRevision = revisi === undefined ? 'revisi-saat-dibuka' : revisi;
        },

        revisiDipegang() { return win._scriptDiskRevision; },

        /**
         * Hasil ekstraksi dibawa kembali ke realm Node lewat JSON. Objek yang lahir
         * di dalam jsdom punya Object.prototype sendiri, dan deepStrictEqual menolak
         * dua objek berisi sama yang prototipenya beda realm. Yang mau dibandingkan
         * di test adalah isinya, bukan asal realmnya.
         */
        kumpulkan() { return JSON.parse(JSON.stringify(win.collectScriptDataFromEditor())); },

        /**
         * Ketik di kolom yang sekarang berisi `nilaiLama`. Event `input`-nya dilepas
         * sungguhan supaya penanda epoch di scriptEditor.js ikut jalan, sama seperti
         * kreator mengetik.
         */
        ketikDi(nilaiLama, nilaiBaru) {
            const area = win.scriptEditorArea;
            const kolom = [...area.querySelectorAll('input, textarea')]
                .find(el => el.value === nilaiLama);
            if (!kolom) throw new Error('Tidak ada kolom berisi ' + JSON.stringify(nilaiLama));
            kolom.value = nilaiBaru;
            kolom.dispatchEvent(new win.Event('input', { bubbles: true }));
            return kolom;
        },

        /**
         * Editor melepas chapter tanpa memuat penggantinya: persis yang terjadi saat
         * masuk mode preview, saat pemuatan gagal, dan saat pemuatan dibatalkan.
         */
        lepaskanChapter() {
            win.cancelPendingChapterLoad();
            win.scriptEditorArea.innerHTML = '';
        },

        dirty() { return win._scriptIsDirty(); },
        mulaiSimpan() { return win.saveScriptChanges(); },

        payloadTerkirim() {
            const terakhir = permintaanIpc[permintaanIpc.length - 1];
            return terakhir ? terakhir.payload : null;
        },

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

        tutup() { win.close(); }
    };
}

module.exports = { buatEditorDom, refsDari };
