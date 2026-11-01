// Pemuat modul vn-engine untuk test tanpa Electron dan tanpa menyentuh disk.
//
// `core.js` dipakai apa adanya: ia cuma butuh sebuah "jendela" yang bisa menerima
// send(). `save-system.js` dimuat lewat Module tersendiri supaya dependensinya bisa
// diganti: penulisan file dialihkan ke array, dan pembacaan script.json dijawab
// naskah fixture. Tanpa itu test akan menulis ke folder save pengguna, yang jelas
// tidak boleh terjadi.
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { engineDir } = require('./paths');
const { createChapterCoordinator } = require(path.join(engineDir, 'chapter-coordinator.js'));

function jendelaTiruan() {
    return { isDestroyed: () => false, webContents: { send() {} } };
}

/**
 * Instance progress-gate SENDIRI, lepas dari cache require.
 *
 * Gerbangnya menyimpan probe preview di tingkat modul, jadi satu test yang
 * memasang probe akan mewarisi jawabannya ke test berikutnya kalau semuanya
 * memakai singleton yang sama.
 *
 * Instance yang sama harus dioper ke SEMUA modul yang ikut diuji dalam satu
 * skenario (lihat opsi `gate`). Kalau core memuat gerbangnya sendiri sementara
 * preview-manager memuat yang lain, probe yang dipasang tidak akan pernah
 * terlihat oleh core, dan test akan lulus karena alasan yang salah.
 */
function muatProgressGate() {
    const berkas = path.join(engineDir, 'progress-gate.js');
    const modul = new Module(berkas, module);
    modul.filename = berkas;
    modul.paths = Module._nodeModulePaths(path.dirname(berkas));
    modul.require = (id) => require(id.startsWith('.') ? path.resolve(engineDir, id) : id);
    modul._compile(fs.readFileSync(berkas, 'utf8'), berkas);
    return modul.exports;
}

function muatCore() {
    const core = require(path.join(engineDir, 'core.js'));
    const jendela = jendelaTiruan();
    core.init(() => jendela, '');
    return { core, jendela };
}

/**
 * Instance core SENDIRI, terlepas dari cache require dan dari disk.
 *
 * `muatCore()` mengembalikan singleton yang sama untuk semua pemanggil, jadi ia
 * tidak bisa dipakai menguji apa pun yang menyentuh pembuatan sesi: satu test yang
 * memulai chapter akan mewarisi state test sebelumnya. Yang di sini punya modul
 * sendiri, `fs` yang dijawab naskah fixture, dan `electron` tiruan, sehingga
 * `proceedToPlayChapter()` yang asli bisa dijalankan tanpa menyentuh novel pemain
 * dan tanpa menulis story-vars.json ke folder mana pun.
 *
 * @param {object[]} [opsi.naskah] naskah yang dijawab saat core membaca script.json
 * @param {string} [opsi.appRoot] akar aplikasi tiruan. Core merakit path chapter dan
 *   player global dari `__dirname`-nya sendiri, jadi resolver player core (shim/custom)
 *   cuma membaca player.html fixture bila core dirakit seolah berkasnya ada di
 *   `<appRoot>/vn-engine/core.js`. Kodenya tetap core.js produk; tanpa ini fixture
 *   harus ditaruh di akar novel aplikasi, dan test tidak boleh menyentuh sana.
 * @returns {{ core: object, jendela: object, dimuat: string[] }} `dimuat` mencatat
 *   berkas player yang diminta loadFile, urut pemanggilan.
 */
function muatCoreTerisolasi(opsi = {}) {
    const naskahJson = JSON.stringify(opsi.naskah || [{ type: 'dialogue', text: 'fixture' }]);
    const dimuat = [];
    const terkirim = [];
    const tulisanBerkas = [];

    const sumber = path.join(engineDir, 'core.js');
    const berkas = opsi.appRoot ? path.join(opsi.appRoot, 'vn-engine', 'core.js') : sumber;
    const modul = new Module(berkas, module);
    modul.filename = berkas;
    modul.paths = Module._nodeModulePaths(engineDir);
    modul.require = (id) => {
        // Cukup `dialog`: core memanggilnya di jalur gagal-muat-chapter, dan tanpa
        // ini kegagalan naskah berubah jadi TypeError yang menyamarkan sebabnya.
        if (id === 'electron') return { dialog: { showErrorBox() {} } };
        if (id === './progress-gate' && opsi.gate) return opsi.gate;
        if (id === 'fs') {
            return Object.assign({}, fs, {
                readFileSync: (p, ...sisa) => String(p).endsWith('script.json')
                    ? naskahJson
                    : fs.readFileSync(p, ...sisa),
                // persistStoryVars menulis ke dalam folder novel. Dicatat, bukan
                // dijalankan: kalau dibiarkan lewat, test akan menimpa data pemain.
                // Dicatat dan bukan sekadar ditelan karena "tidak menulis apa pun"
                // itu sendiri yang perlu dibuktikan sebagian test (isolasi preview).
                writeFileSync: (p, data) => { tulisanBerkas.push({ jalur: String(p), data: String(data) }); },
                // persistStoryVars berhenti lebih dulu kalau folder novelnya tidak
                // ada di disk. Test yang justru ingin membuktikan penulisannya
                // TERJADI perlu melewati penjaga itu tanpa membuat folder sungguhan.
                existsSync: (p) => opsi.novelExists && String(p).indexOf('visual_novels') >= 0
                    ? true
                    : fs.existsSync(p),
                mkdirSync() {}
            });
        }
        return require(id.startsWith('.') ? path.resolve(engineDir, id) : id);
    };
    modul._compile(fs.readFileSync(sumber, 'utf8'), berkas);

    const core = modul.exports;
    const jendela = {
        isDestroyed: () => false,
        loadFile: (p) => { dimuat.push(String(p)); },
        webContents: {
            send: (kanal, muatan) => { terkirim.push({ kanal, muatan }); },
            once() {}
        },
        terkirim
    };
    core.init(() => jendela, path.join(engineDir, '..', 'aset', 'game', 'visual_novels'));
    return { core, jendela, dimuat, tulisanBerkas };
}

/**
 * @param {object} opsi.core instance core yang sudah di-init
 * @param {string|null} [opsi.naskahJson] isi yang dijawab saat save-system membaca
 *   script.json. Isi `null` untuk membaca dari disk sungguhan, dipakai test yang
 *   menyiapkan pohon novel sendiri di direktori temp.
 * @param {string} [opsi.rootData] akar data novel sementara. Diisi berarti save
 *   ditulis SUNGGUHAN ke sana lewat atomic-writer asli, dengan validasi path
 *   produksi yang sama. `tulisan` tetap kosong di mode ini: buktinya berkas di
 *   disk, bukan catatan pemanggilan.
 * @param {function} [opsi.getMainWindow] jendela untuk handler load. Bawaannya
 *   jendela tiruan tanpa loadFile; test yang memuat save lewat handler sampai ke
 *   pemuatan player harus memberi jendela yang mencatat loadFile.
 * @param {object} [opsi.dialog] dialog persetujuan kode proyek untuk muat ke chapter
 *   engine-shim/custom (VN-06 D2). Tanpa ini muat ke sana dibatalkan.
 * @returns {{ save: object, tulisan: object[], handlers: Record<string, Function> }}
 */
function muatSaveSystem(opsi = {}) {
    const core = opsi.core;
    const bacaDariDisk = opsi.naskahJson === null;
    const naskahJson = opsi.naskahJson || '[{"type":"dialogue","text":"fixture"}]';
    const tulisan = [];
    const handlers = {};

    const berkas = path.join(engineDir, 'save-system.js');
    const modul = new Module(berkas, module);
    modul.filename = berkas;
    modul.paths = Module._nodeModulePaths(path.dirname(berkas));
    modul.require = (id) => {
        if (id === './core') return core;
        if (id === './progress-gate' && opsi.gate) return opsi.gate;
        if (id === './atomic-writer') {
            // Penulis boleh diganti test yang menguji perilaku antrean saat penulisan
            // gagal. Yang diuji di situ bukan atomic-writer-nya (itu punya testnya
            // sendiri terhadap disk sungguhan), melainkan apa yang dilakukan
            // save-system sesudah penulisannya melempar.
            //
            // `rootData` mematikan penggantian ini sepenuhnya: yang diuji di sana
            // justru berkasnya benar-benar lahir di tempat yang benar, dan penulis
            // tiruan tidak bisa membuktikan itu.
            if (opsi.rootData && !opsi.atomicWriter) return require(path.join(engineDir, 'atomic-writer'));
            return { atomicWriteFileSync: opsi.atomicWriter || ((_p, data) => { tulisan.push(JSON.parse(data)); }) };
        }
        if (id === 'fs') {
            if (opsi.rootData) {
                // fs sungguhan: yang dijaga bukan "jangan menulis", melainkan
                // "menulis ke direktori sementara, bukan ke data pemain".
                return bacaDariDisk ? fs : Object.assign({}, fs, {
                    readFileSync: (p, ...sisa) => String(p).endsWith('script.json')
                        ? naskahJson
                        : fs.readFileSync(p, ...sisa)
                });
            }
            return Object.assign({}, fs, {
                mkdirSync() {},
                writeFileSync() {},
                readFileSync: (p, ...sisa) => (!bacaDariDisk && String(p).endsWith('script.json'))
                    ? naskahJson
                    : fs.readFileSync(p, ...sisa)
            });
        }
        return require(id.startsWith('.') ? path.resolve(engineDir, id) : id);
    };
    modul._compile(fs.readFileSync(berkas, 'utf8'), berkas);

    const save = modul.exports;
    const deps = {};
    if (opsi.rootData) deps.visualNovelsDirectory = opsi.rootData;
    if (opsi.dialog) deps.dialog = opsi.dialog;
    save.registerHandlers({
        on: (kunci, fn) => { handlers[kunci] = fn; },
        handle: (kunci, fn) => { handlers[kunci] = fn; }
    }, opsi.getMainWindow || (() => jendelaTiruan()), Object.keys(deps).length ? deps : undefined);

    return { save, tulisan, handlers };
}

/**
 * preview-manager yang memakai core yang diberikan, bukan singleton require.
 *
 * `registerHandlers` sengaja TIDAK dipanggil: jalur yang menarik di sini
 * (`startEmbeddedPlaythrough`/`stopEmbeddedPlaythrough`) diekspor langsung dan
 * menggerakkan engine loop asli lewat setTargetWindow, jadi ipcMain tiruan cuma
 * akan menambah lapisan yang tidak diuji siapa pun.
 *
 * @param {object} opsi.core instance dari muatCoreTerisolasi()
 * @param {object[]} [opsi.naskah] naskah yang dijawab saat preview membaca script.json
 */
function muatPreviewManager(opsi = {}) {
    const naskahJson = JSON.stringify(opsi.naskah || [{ type: 'dialogue', text: 'preview' }]);
    const berkas = path.join(engineDir, 'preview-manager.js');
    const modul = new Module(berkas, module);
    modul.filename = berkas;
    modul.paths = Module._nodeModulePaths(path.dirname(berkas));
    modul.require = (id) => {
        if (id === './core') return opsi.core;
        // Sengaja TIDAK ada penyuntikan progress-gate di sini: preview-manager cuma
        // menyediakan jawabannya lewat isAnyPreviewActive(), tidak pernah bertanya.
        // Modul aslinya men-destructure BrowserWindow/ipcMain di tingkat atas, dan
        // keduanya cuma dipakai di jalur yang membuat window sungguhan.
        if (id === 'electron') return { BrowserWindow: null, ipcMain: null };
        if (id === 'fs') {
            return Object.assign({}, fs, {
                readFileSync: (p, ...sisa) => String(p).endsWith('script.json')
                    ? naskahJson
                    : fs.readFileSync(p, ...sisa),
                writeFileSync() {},
                mkdirSync() {}
            });
        }
        return require(id.startsWith('.') ? path.resolve(engineDir, id) : id);
    };
    modul._compile(fs.readFileSync(berkas, 'utf8'), berkas);
    return modul.exports;
}

/**
 * Handler IPC runtime ASLI, dirakit seperti index.js merakitnya.
 *
 * Dipakai test yang harus melewati keputusan yang hidup DI DALAM handler, bukan di
 * dalam core: komit pendingJump ada di `request-next-line`, dan penahanan tujuan
 * choice ber-autoDialogue ada di `choice-made`. Memanggil core langsung akan
 * melewati keduanya dan mendarat di entri yang salah.
 *
 * @param {object} opsi.core instance core yang sudah di-init
 * @param {object} [opsi.jendela] jendela tiruan untuk getMainWindow()
 * @param {string} [opsi.rootData] direktori novel; isi dengan folder yang memang
 *   tidak ada bila test tidak boleh menyentuh disk.
 * @param {object} [opsi.previewManager] jawaban preview-manager yang ditimpa test,
 *   mis. `isEmbeddedPlaythroughSender` untuk permukaan preview Live.
 * @returns {Record<string, Function>} handler per nama channel
 */
function muatIpcHandlers(opsi = {}) {
    return loadIpcRuntime(opsi).handlers;
}

/**
 * Perakitan yang sama dengan muatIpcHandlers, ditambah layanan yang dikembalikan
 * registerHandlers: pintu yang dipanggil host player terisolasi langsung (index.js).
 *
 * @param {object} [opsi.dialog] dialog Electron tiruan. Bawaannya objek kosong, sama
 *   dengan muatIpcHandlers; test yang menahan dialog keamanan mengisinya.
 * @param {object} [opsi.hubScaffolder] pengganti hub-scaffolder.js. returnToNovelHub
 *   membaca novel di rootData. Materialisasi hub di sana sudah ditahan koordinator
 *   harness (lihat di bawah); tiruan ini untuk test yang melewati scaffolder sama sekali.
 * @returns {{ handlers: Record<string, Function>, services: object }}
 */
function loadIpcRuntime(opsi = {}) {
    const handlers = {};
    const berkas = path.join(engineDir, 'ipc-handlers.js');
    const modul = new Module(berkas, module);
    modul.filename = berkas;
    modul.paths = Module._nodeModulePaths(path.dirname(berkas));
    modul.require = (id) => {
        if (id === 'electron') {
            return {
                ipcMain: {
                    on: (nama, fn) => { handlers[nama] = fn; },
                    handle: (nama, fn) => { handlers[nama] = fn; }
                },
                dialog: opsi.dialog || {}, shell: {}
            };
        }
        if (id === './hub-scaffolder' && opsi.hubScaffolder) return opsi.hubScaffolder;
        if (id === './core') return opsi.core;
        if (id === './preview-manager') {
            return Object.assign({
                acceptsContinuation: () => true,
                isInPreviewMode: () => false,
                isInChapterPreviewMode: () => false,
                currentSessionId: () => 0,
                isEmbeddedPlaythroughSender: () => false
            }, opsi.previewManager);
        }
        return require(id.startsWith('.') ? path.resolve(engineDir, id) : id);
    };
    modul._compile(fs.readFileSync(berkas, 'utf8'), berkas);
    const services = modul.exports.registerHandlers({
        getMainWindow: () => opsi.jendela || null,
        visualNovelsDirectory: opsi.rootData || path.join(engineDir, '__tidak-pernah-ditulis__'),
        // Wajib sejak VN-07 C3D. Koordinator tanpa layanan transaksi menahan setiap
        // materialisasi hub novel lama, jadi jalur kembali-hub harness tidak pernah
        // menulis scaffold. Bukti materialisasinya lewat perakitan index.js.
        chapterCoordinator: createChapterCoordinator({}),
        versionsManifest: {}
    });
    return { handlers, services };
}

/** webContents tiruan berbentuk yang dituntut engine loop: send() + isDestroyed(). */
function webContentsTiruan() {
    const terkirim = [];
    return {
        terkirim,
        isDestroyed: () => false,
        send: (kanal, muatan) => { terkirim.push({ kanal, muatan }); }
    };
}

module.exports = {
    muatCore,
    muatCoreTerisolasi,
    muatSaveSystem,
    muatPreviewManager,
    muatIpcHandlers,
    loadIpcRuntime,
    muatProgressGate,
    jendelaTiruan,
    webContentsTiruan
};
