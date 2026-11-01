// =============================================
// Rin.js — Save/Load System
// Manajemen save slot dan load game
// =============================================

const path = require('path');
const fs = require('fs');
const engineCore = require('./core');
const { normalizeScript } = require('./schema-validator');
// Dulu di sini ada require('./preview-manager') hanya untuk menanyakan "sedang
// preview?". Rantainya mahal: preview-manager me-require electron, jadi save-system
// ikut menyeret Electron ke mana pun ia dimuat, termasuk unit test. Gerbangnya
// sekarang modul tanpa dependensi yang menjawab pertanyaan yang sama.
const progressGate = require('./progress-gate');
const { resolvePlayerSource } = require('./player-source-resolver');
const storyCarry = require('./story-carry');
const rngSesi = require('./rng-sesi');
const { atomicWriteFileSync } = require('./atomic-writer');
const { resolvePathWithinRoot, resolveNovelChapterPath, isSamePath } = require('./path-utils');
// Pembaca naskah bersama (VN-05 C2): naskah yang dipulihkan harus sama urut/isinya
// dengan gameplay untuk bahasa yang sama, jadi restore memakai pembaca yang sama.
const { readChapterScript, summarizeReaderDiagnostics } = require('./chapter-script-reader');
// Posisi save berbasis identitas (VN-05 D1 modul, D2 sambungan). Kontraknya di
// KONTRAK-IDENTITAS-VN.md bagian 14.
const { captureSaveIdentity, planSaveRestore } = require('./progress-identity');
const { validateProjectIdentity } = require('./story-identity');
// Format blok state extension (VN-06 B). Berkasnya milik player karena player juga
// memeriksanya sebelum memulihkan; aturan yang sama harus berlaku di kedua sisi.
const extensionStateFormat = require('../vn-player/js/extension-state');
const legacyTrust = require('./legacy-player-trust');

// Kode penolakan load. Dipakai pemanggil untuk membedakan "berkasnya rusak" dari
// "novelnya bukan milik slot ini", dan dipakai test untuk memastikan penolakannya
// memang keputusan, bukan kebetulan sebuah berkas tidak ditemukan.
const SAVE_DITOLAK = {
    IDENTITAS: 'SAVE_IDENTITAS_TIDAK_VALID',
    PEMILIK: 'SAVE_PEMILIK_BERBEDA',
    INDEKS: 'SAVE_INDEKS_TIDAK_VALID',
    ENVELOPE: 'SAVE_ENVELOPE_TIDAK_VALID',
    NASKAH: 'SAVE_NASKAH_TIDAK_TERBACA',
    VERSI: 'SAVE_VERSI_TIDAK_DIDUKUNG',
    // Kode sendiri, bukan menumpang ENVELOPE atau VERSI. Yang ditolak di sini bukan
    // bentuk berkasnya (envelope-nya sah) dan bukan format save-nya (schema-nya
    // dimengerti), melainkan satu bagian isi yang artinya tidak bisa dipulihkan.
    // Digabung, pesan ke pemain akan menyuruh memperbarui aplikasi padahal yang
    // rusak cuma satu field, atau sebaliknya.
    RNG: 'SAVE_RNG_TIDAK_VALID',
    // Tiga penolakan milik blok `identity` (VN-05 D2), sengaja dipisah karena
    // langkah pemain sesudahnya berbeda: posisi yang tidak terbukti di naskah
    // sekarang, posisi yang terbukti tapi butuh persetujuan yang belum ada di
    // versi ini, dan chapter tujuan yang saat ini tidak bisa diperiksa sama sekali.
    POSISI: 'SAVE_POSISI_TIDAK_TERBUKTI',
    KONFIRMASI: 'SAVE_PERLU_KONFIRMASI',
    TUJUAN: 'SAVE_TUJUAN_TIDAK_TERPERIKSA',
    // Blok `extensionState` (VN-06 B). Dua kode karena langkah pemain berbeda:
    // blok yang rusak atau dari versi lebih baru, dan blok yang sah tetapi chapter
    // tujuannya memakai custom player yang tidak bisa memulihkannya.
    STATE_EXTENSION: 'SAVE_STATE_EXTENSION_TIDAK_VALID',
    STATE_EXTENSION_TIDAK_DIDUKUNG: 'SAVE_STATE_EXTENSION_TIDAK_DIDUKUNG'
};

// Versi FORMAT save. Milik berkas ini, bukan milik aplikasi.
//
// Dinaikkan HANYA ketika bentuk envelope berubah sedemikian rupa sehingga reader
// versi sebelumnya akan salah membacanya. Versi aplikasi bergerak jauh lebih
// sering dan tidak mengatakan apa pun tentang bentuk berkas, jadi memakainya
// sebagai gerbang kompatibilitas berarti menolak save yang sebenarnya baik-baik
// saja setiap kali ada rilis perbaikan kecil.
//
// Versi 0 adalah save sebelum penanda ini ada. Ia dikenali dari ketiadaan
// `saveSchemaVersion`, bukan dari `engineVersion` yang isinya memang tidak pernah
// dapat dipercaya.
const SAVE_SCHEMA_VERSION = 1;

// Sejauh mana "aditif" itu menjamin sesuatu, dan sejauh mana tidak.
//
// `state.rng` ditambahkan tanpa menaikkan angka di atas. Yang didapat dari situ
// cuma satu, dan sebaiknya disebut dengan namanya sendiri: KOMPATIBILITAS
// STRUKTUR. Reader lama tetap bisa membuka envelope-nya karena field yang tidak
// dikenalnya tidak membuatnya gagal. Itu saja. Ia tidak menjalankan urutan undian
// yang tersimpan, jadi jangan pernah membacanya sebagai jaminan determinisme.
//
// Yang TIDAK dijanjikan, dan sudah diketahui bisa terjadi: save baru dibuka
// reader lama, dimainkan, lalu ditimpa. Berkas hasilnya masih membawa `rng` dari
// titik simpan sebelumnya sementara variabelnya sudah maju, dan reader baru yang
// membukanya akan melanjutkan dari posisi yang basi, artinya mengulang undian
// yang sudah pernah keluar. Tidak ada yang bisa mendeteksi itu dari isi berkas:
// posisi basi bentuknya sah, dan reader lama tidak menuliskan apa pun yang bisa
// dipakai membedakannya. Jadi jalur buka-main-timpa-lintas-versi bukan round-trip
// yang didukung, bukan sesuatu yang lulus diam-diam.
//
// Menaikkan nomor schema TIDAK memperbaiki ini dan jangan dipakai sebagai
// obatnya. Binary lama yang sudah beredar tidak punya guard versi yang menolak
// angka lebih tinggi, jadi yang berubah cuma satu: save baru ikut tertutup dari
// reader lama yang sebenarnya membacanya baik-baik saja. Kalau downgrade memang
// harus ditolak, yang dibutuhkan matriks reader konkret plus mekanisme yang
// benar-benar diperiksa reader tersebut, dan itu keputusan format yang memutus
// kompatibilitas: dibicarakan dulu dengan pemilik repo, dengan contoh envelope.

// Format tertua yang masih dimengerti reader ini. Selama masih 0, seluruh save
// lama tetap dapat dibuka. Menaikkannya adalah keputusan kompatibilitas yang
// harus disengaja, bukan efek samping refactor.
const SAVE_SCHEMA_MIN_READABLE = 0;

// Versi aplikasi yang menulis save, dibaca dari manifest rilis. Dicatat untuk
// diagnosis, BUKAN sebagai gerbang: yang menentukan bisa-tidaknya sebuah save
// dibaca adalah saveSchemaVersion.
let _runtimeVersionCache = null;
function runtimeVersion() {
    if (_runtimeVersionCache !== null) return _runtimeVersionCache;
    const appDir = path.dirname(__dirname);
    for (const [berkas, ambil] of [
        ['versions.json', (data) => data.app && data.app.version],
        ['package.json', (data) => data.version]
    ]) {
        try {
            const nilai = ambil(JSON.parse(fs.readFileSync(path.join(appDir, berkas), 'utf-8')));
            if (typeof nilai === 'string' && nilai) {
                _runtimeVersionCache = nilai;
                return _runtimeVersionCache;
            }
        } catch (e) { /* coba sumber berikutnya */ }
    }
    // Lebih baik mengaku tidak tahu daripada menuliskan angka yang dikarang.
    _runtimeVersionCache = 'tidak diketahui';
    return _runtimeVersionCache;
}

/**
 * Tentukan format sebuah envelope, dan tolak yang di luar jangkauan reader ini.
 * @returns {number} versi format yang dinyatakan berkasnya
 */
function _versiFormatSave(saveData) {
    const versi = saveData.saveSchemaVersion;
    if (versi === undefined || versi === null) return 0;
    if (!Number.isInteger(versi) || versi < 0) {
        throw _tolakSave(SAVE_DITOLAK.ENVELOPE,
            'Penanda format di dalam berkas save tidak dapat dibaca.');
    }
    if (versi > SAVE_SCHEMA_VERSION) {
        // Menebak isi format yang belum ada adalah cara paling halus untuk
        // merusak progres: field yang artinya berubah akan dibaca dengan arti lama
        // dan tidak ada yang terlihat salah sampai jauh kemudian.
        const penulis = typeof saveData.runtimeVersion === 'string' && saveData.runtimeVersion
            ? saveData.runtimeVersion
            : 'yang lebih baru';
        throw _tolakSave(SAVE_DITOLAK.VERSI,
            'Berkas save ini dibuat aplikasi versi lebih baru (' + penulis + '). ' +
            'Perbarui aplikasinya dulu; berkasnya tidak diubah dan tidak dihapus.');
    }
    if (versi < SAVE_SCHEMA_MIN_READABLE) {
        throw _tolakSave(SAVE_DITOLAK.VERSI,
            'Format berkas save ini (versi ' + versi + ') sudah tidak didukung aplikasi ini.');
    }
    return versi;
}

/**
 * Bawa envelope lama ke bentuk yang dimengerti reader ini, TANPA memutasi input.
 *
 * Berkas save di disk tidak ikut ditulis ulang saat dibaca. Migrasi baru mendarat
 * di disk ketika pemain menyimpan lagi, sehingga save lama tetap dapat dibuka
 * aplikasi versi sebelumnya selama pemain belum menimpanya.
 *
 * @returns {{ data: object, dariVersi: number, perubahan: string[] }}
 */
function migrateSaveEnvelope(saveData) {
    const dariVersi = _versiFormatSave(saveData);
    const perubahan = [];
    if (dariVersi === SAVE_SCHEMA_VERSION) {
        return { data: saveData, dariVersi, perubahan };
    }

    const data = _salinLepas(saveData);

    // 0 -> 1. Bentuk envelope-nya sendiri tidak berubah; yang baru cuma penandanya.
    // Ditulis apa adanya, bukan dikarang jadi daftar panjang: migrasi palsu membuat
    // laporan perubahan berhenti dipercaya persis ketika ia mulai penting.
    if (dariVersi < 1) {
        perubahan.push('Ditandai sebagai format save versi 1; susunan datanya tidak diubah.');
        // Satu-satunya penyesuaian isi yang nyata: format awal menyimpan musik
        // terakhir sebagai `bgmState`, carry canonical sekarang `lastBgmState`.
        // Bentuk lamanya sengaja dipertahankan berdampingan supaya pembaca lama
        // tidak kehilangan apa pun.
        if (data.state && data.state.bgmState && !data.state.lastBgmState) {
            data.state.lastBgmState = _salinLepas(data.state.bgmState);
            perubahan.push('bgmState lama dipetakan ke lastBgmState.');
        }
    }

    data.saveSchemaVersion = SAVE_SCHEMA_VERSION;
    return { data, dariVersi, perubahan };
}


function _tolakSave(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
}

function _objekBiasa(nilai) {
    return !!nilai && typeof nilai === 'object' && !Array.isArray(nilai);
}

/**
 * Periksa bentuk envelope save tanpa menyentuh disk maupun sesi hidup.
 *
 * Yang diperiksa di sini cuma yang dapat dijawab dari isi berkasnya sendiri.
 * Kecocokan indeks dengan panjang naskah menunggu naskahnya benar-benar terbaca,
 * dan itu tetap terjadi sebelum setState.
 */
function _periksaEnvelopeSave(saveData) {
    if (!_objekBiasa(saveData)) {
        throw _tolakSave(SAVE_DITOLAK.ENVELOPE, 'Isi berkas save bukan data save yang dikenal.');
    }
    for (const kunci of ['storyTitle', 'chapter']) {
        if (typeof saveData[kunci] !== 'string' || !saveData[kunci].trim()) {
            throw _tolakSave(SAVE_DITOLAK.IDENTITAS,
                'Berkas save tidak menyebut ' + (kunci === 'storyTitle' ? 'novel' : 'chapter') + ' asalnya.');
        }
    }

    // Indeks WAJIB bilangan bulat non-negatif. Bukan kerewelan tipe: string "1"
    // membuat aritmetika indeks berubah jadi penggabungan teks ("1" + 1 = "11"),
    // dan pecahan tidak pernah cocok dengan entri mana pun sehingga cerita berhenti
    // di tempat yang tidak ada.
    if (!Number.isInteger(saveData.index) || saveData.index < 0) {
        throw _tolakSave(SAVE_DITOLAK.INDEKS,
            'Posisi cerita di dalam berkas save tidak valid (indeks ' + JSON.stringify(saveData.index) + ').');
    }

    if (saveData.history !== undefined && saveData.history !== null) {
        if (!Array.isArray(saveData.history) || saveData.history.some(baris => !_objekBiasa(baris))) {
            throw _tolakSave(SAVE_DITOLAK.ENVELOPE,
                'Riwayat percakapan di dalam berkas save rusak.');
        }
    }

    if (saveData.state !== undefined && saveData.state !== null) {
        if (!_objekBiasa(saveData.state)) {
            throw _tolakSave(SAVE_DITOLAK.ENVELOPE, 'State cerita di dalam berkas save rusak.');
        }
        const { variables, callStack } = saveData.state;
        if (variables !== undefined && variables !== null && !_objekBiasa(variables)) {
            throw _tolakSave(SAVE_DITOLAK.ENVELOPE, 'Daftar variabel di dalam berkas save rusak.');
        }
        if (callStack !== undefined && callStack !== null) {
            // Bentuknya ARRAY ANGKA, mengikuti core.js apa adanya:
            // `callStack.push(currentVNIndex + 1)` saat call, lalu
            // `currentVNIndex = callStack.pop()` saat return. Tidak ada pembungkus
            // objek di mana pun, dan memperkenalkan satu di sini akan membuat
            // `return` memasang sebuah objek sebagai indeks cerita.
            //
            // Call stack menentukan ke mana cerita KEMBALI sesudah label selesai,
            // jadi isian yang salah tidak terlihat sampai pemain benar-benar sampai
            // ke `return`, jauh sesudah save-nya dimuat.
            const titikKembaliSah = (titik) => Number.isInteger(titik) && titik >= 0;
            if (!Array.isArray(callStack) || !callStack.every(titikKembaliSah)) {
                throw _tolakSave(SAVE_DITOLAK.ENVELOPE,
                    'Call stack di dalam berkas save rusak: isinya harus daftar titik kembali berupa angka.');
            }
        }

        // State RNG cuma boleh dua bentuk: tidak ada sama sekali (save lama, punya
        // jalur fallback sendiri), atau state yang benar-benar bisa melanjutkan
        // urutan. Bentuk ketiga, "ada tapi tak terbaca", sengaja TIDAK disamakan
        // dengan tidak ada. Menyamakannya berarti save dari aplikasi lebih baru
        // diam-diam turun pangkat jadi save lama, lalu cerita berjalan dengan
        // undian berbeda tanpa satu pun tanda yang sampai ke pemain.
        //
        // "Tidak ada" artinya `undefined`, dan cuma itu. null adalah nilai yang
        // DISERTAKAN penulisnya, jadi tempatnya di kelompok rusak. Kontrak presence
        // yang sama persis dipakai jalur restore di bawah, dan penyeragaman itu
        // bukan kerapian: dua tempat yang menghitung "ada" dengan cara berbeda
        // adalah cara bug ini lahir. Validator melewatkan null lewat `!== null`,
        // restore membaca `!state.rng` sebagai save lama, dan RNG yang rusak masuk
        // diam-diam sebagai berkas lama. Berkas di disk sendiri cuma bisa jatuh ke
        // salah satu dari dua bentuk sah itu karena JSON tidak punya undefined;
        // objek JS yang menulis `rng: undefined` dibaca sama dengan yang tidak
        // menulis field-nya sama sekali.
        const { rng } = saveData.state;
        if (rng !== undefined) {
            const nilaiRng = rngSesi.periksaState(rng);
            if (!nilaiRng.ok) {
                throw _tolakSave(SAVE_DITOLAK.RNG, nilaiRng.alasan === 'versi-asing'
                    ? 'Urutan undian di dalam berkas save memakai algoritma versi ' + nilaiRng.versi +
                      ' yang belum dikenal aplikasi ini. Perbarui aplikasinya dulu; berkasnya tidak diubah.'
                    : 'Urutan undian di dalam berkas save rusak, jadi hasil undian sesudah titik simpan ' +
                      'tidak dapat diulang dengan benar.');
            }
        }

        // pendingJump menyimpan tujuan choice yang lompatannya ditunda, dan nilainya
        // selalu berasal dari `choice.jump` yang berupa string.
        // `commitChoiceTarget()` hanya melompat untuk string tak kosong; bentuk lain
        // jatuh ke cabang "maju satu baris". Jadi tipe yang salah tidak gagal dengan
        // berisik, melainkan diam-diam mengubah arti navigasi.
        const { pendingJump } = saveData.state;
        if (pendingJump !== undefined && pendingJump !== null && typeof pendingJump !== 'string') {
            throw _tolakSave(SAVE_DITOLAK.ENVELOPE,
                'Tujuan lompatan tertunda di dalam berkas save rusak: bentuknya harus teks.');
        }
    }
}

/**
 * Blok `extensionState` yang sudah diperiksa dan disalin lepas, atau undefined.
 *
 * Kontrak presence-nya sama dengan `state.rng`: cuma `undefined` yang berarti
 * "save ini tidak membawa state extension" (save lama, atau sesi tanpa extension
 * yang menyatakan state), dan extension memulai dari state awal yang ia nyatakan.
 * null dan bentuk lain adalah blok rusak. Menyamakannya dengan tidak ada berarti
 * state extension pemain diganti state awal tanpa satu pun pesan.
 *
 * Yang bisa dinilai di sini cuma bentuknya. Cocok-tidaknya dengan extension yang
 * terpasang (namespace tersedia, versi, migrasi) hanya bisa dinilai player saat
 * boot, sesudah kode extension-nya berjalan.
 */
function _checkExtensionState(saveData) {
    if (saveData.extensionState === undefined) return undefined;
    const checked = extensionStateFormat.checkBlock(saveData.extensionState);
    if (!checked.ok) {
        throw _tolakSave(SAVE_DITOLAK.STATE_EXTENSION, checked.future
            ? 'State extension di dalam berkas save ini dibuat aplikasi versi lebih baru (' + checked.reason +
              '). Perbarui aplikasinya dulu; berkasnya tidak diubah.'
            : 'State extension di dalam berkas save rusak (' + checked.reason +
              '). Save tidak dimuat dan berkasnya tidak diubah.');
    }
    return checked.block;
}

/**
 * Save lama sering hanya membawa sebagian state. Lengkapi carry-state melalui
 * factory canonical tanpa membuang field runtime lain (variables, callStack,
 * pendingJump, dan field extension) yang sudah ada di save.
 */
function normalizeLoadedState(seed) {
    const original = seed && typeof seed === 'object' && !Array.isArray(seed) ? seed : {};
    // Save versi awal memakai `bgmState`; carry canonical sekarang memakai
    // `lastBgmState`. Jembatani sekali saat load agar musik tidak hilang, tetapi
    // pertahankan bgmState asli untuk kompatibilitas pembaca lama.
    const carrySeed = (!original.lastBgmState && original.bgmState)
        ? { ...original, lastBgmState: original.bgmState }
        : original;
    return {
        ...original,
        ...storyCarry.stateAwal(carrySeed),
        variables: original.variables && typeof original.variables === 'object' && !Array.isArray(original.variables)
            ? { ...original.variables }
            : {},
        callStack: Array.isArray(original.callStack) ? [...original.callStack] : []
    };
}

/**
 * Urutan undian untuk save yang dibuat sebelum posisi RNG ikut disimpan.
 *
 * Riwayat undian sebelum titik simpan memang tidak bisa direkonstruksi, dan itu
 * batas yang diakui, bukan yang ditutupi. Yang masih bisa dijamin: berkas yang sama
 * selalu memberi urutan yang sama. Tanpa itu, memuat ulang save lama menjadi cara
 * termurah mengocok hasil undian, dan pemain akan menemukannya jauh lebih cepat
 * daripada yang enak dibayangkan.
 *
 * Bahannya identitas berkasnya sendiri, bukan jam saat dibuka.
 */
function _rngSaveLegacy(saveData) {
    const identitas = [
        saveData.storyTitle,
        saveData.chapter,
        saveData.index,
        typeof saveData.timestamp === 'string' ? saveData.timestamp : ''
    ].join('\u0000');
    return rngSesi.buatState(rngSesi.semaiDariTeks(identitas));
}

/**
 * Resolver tunggal resource saat load. Urutannya harus identik dengan new game:
 * chapter player -> novel player -> engine global, dan script mengikuti bahasa
 * aplikasi aktif dengan fallback ke script.json.
 */
function resolveSavedChapterResources(state, options = {}) {
    const root = options.root || path.dirname(__dirname);
    // Akar data novel boleh dioper terpisah dari akar aplikasi: player global dan
    // bridge tetap milik aplikasi, sedangkan naskah harus dibaca dari akar yang
    // sama dengan berkas save dan pembaca identitas. Tanpa ini handler load
    // membaca slot dari akar injeksi tetapi naskahnya dari akar aplikasi.
    const novelsBase = options.visualNovelsRoot || path.join(root, 'aset', 'game', 'visual_novels');
    // Identitas di dalam berkas save datang dari luar dan harus diperlakukan
    // begitu. Dulu path-nya dirakit dengan path.join telanjang, sehingga judul
    // atau nama chapter berisi ".." menghasilkan folder di luar root novel.
    // Resolver bersama ini menutup itu sekaligus menerima satu-satunya bentuk
    // bertingkat yang sah, `SideStories/<nama>`.
    let novelPath;
    let chapterPath;
    try {
        const jalur = resolveNovelChapterPath(
            novelsBase,
            state.currentStoryTitle,
            state.currentChapter
        );
        novelPath = jalur.novelDir;
        chapterPath = jalur.chapterDir;
    } catch (e) {
        throw _tolakSave(SAVE_DITOLAK.IDENTITAS, 'Identitas novel atau chapter di dalam berkas save tidak valid.');
    }
    if (!chapterPath) {
        throw _tolakSave(SAVE_DITOLAK.IDENTITAS, 'Berkas save tidak menyebut chapter asalnya.');
    }
    const globalPlayerPath = path.join(root, 'vn-player', 'player.html');
    const language = options.language === undefined ? engineCore.getLanguage() : options.language;
    return {
        root,
        novelPath,
        chapterPath,
        globalPlayerPath,
        language,
        source: resolvePlayerSource(chapterPath, globalPlayerPath, novelPath),
        // Tetap disediakan untuk jalur custom player (bridge) yang memakai jalur
        // legacy; naskah yang digerakkan engine dibaca lewat readChapterScript().
        scriptPath: engineCore.resolveLocalizedScriptPath(chapterPath, language)
    };
}

/**
 * Muat player yang sesuai untuk chapter dari sebuah save, lalu kirim context.
 * Player-source-aware: jika chapter punya player.html custom → muat itu + bridge
 * VNPlayer + `set-player-context` (termasuk savedState dari save). Selain itu →
 * player global + `set-chapter-context` (engine server-side menggerakkan tampilan).
 */
function loadPlayerForChapter(mainWindow, state, saveData, options = {}) {
    if (!mainWindow) return;
    const resources = options.resources || resolveSavedChapterResources(state, options);
    const { root, chapterPath, novelPath, globalPlayerPath, source, scriptPath } = resources;
    // engine-shim/custom = kode proyek ber-Node (VN-06 D2). Tanpa izin sekali pakai
    // dari pintu muat, tidak ada berkas yang dimuat dan host tidak ditutup.
    if (legacyTrust.isLegacySource(source) &&
        !legacyTrust.consumeGrant(options.legacyTrust, state.currentStoryTitle, state.currentChapter, source)) {
        console.warn('[Security] Player ' + state.currentStoryTitle + ' / ' + state.currentChapter + ' tidak dimuat: ' +
            source.kind + ' butuh persetujuan kode proyek yang sah.');
        return false;
    }
    engineCore.setPlayerAuthorityMode(source.useBridge ? 'legacy-custom' : 'engine');
    const basePathNorm = chapterPath.replace(/\\/g, '/');
    const novelPathNorm = novelPath.replace(/\\/g, '/');
    const savedState = (saveData && saveData.playerPreferences) || null;
    // Hasil pemeriksaan restoreEngineStateFromSave(), bukan isi berkas mentah. Ikut
    // context, jadi Coba Lagi (yang mengirim ulang catatan context main) memulihkan
    // blok yang sama ke dokumen baru.
    const extensionState = options.extensionState;

    // Player global milik host terisolasi; custom dan shim tetap di jendela utama.
    if (_globalPlayerHost) {
        if (!source.useBridge && source.kind !== 'engine-shim') {
            _globalPlayerHost.openChapter({
                storyTitle: state.currentStoryTitle,
                chapter: state.currentChapter,
                playerPreferences: savedState,
                extensionState,
                reason: 'load'
            });
            return;
        }
        _globalPlayerHost.close(source.useBridge ? 'custom-player' : 'engine-shim');
    }

    if (source.useBridge) {
        mainWindow.loadFile(source.filePath);
        mainWindow.webContents.once('did-finish-load', () => {
            try {
                const bridgeCode = fs.readFileSync(path.join(root, 'vn-player', 'js', 'vn-player-api.js'), 'utf-8');
                mainWindow.webContents.executeJavaScript(bridgeCode).then(() => {
                    let script = [];
                    try { script = JSON.parse(fs.readFileSync(scriptPath, 'utf-8')); } catch (e) { /* biarkan kosong */ }
                    mainWindow.webContents.send('vn-engine:set-player-context', {
                        storyTitle: state.currentStoryTitle,
                        chapter: state.currentChapter,
                        basePath: basePathNorm,
                        novelPath: novelPathNorm,
                        script: script,
                        savedState: savedState
                    });
                }).catch(() => {});
            } catch (e) {
                console.error('[Save System] Gagal inject VNPlayer bridge saat load:', e);
            }
        });
        return;
    }

    const isShim = source.kind === 'engine-shim';
    mainWindow.loadFile(isShim ? source.filePath : globalPlayerPath);
    mainWindow.webContents.once('did-finish-load', () => {
        const context = {
            storyTitle: state.currentStoryTitle,
            chapter: state.currentChapter,
            basePath: basePathNorm,
            novelPath: novelPathNorm,
            enginePath: path.join(root, 'vn-player'),
            playerPreferences: savedState
        };
        if (extensionState !== undefined) context.extensionState = extensionState;
        engineCore.sendChapterContext(mainWindow.webContents, context);
    });
}

/**
 * Periksa seluruhnya dulu, baru ganti sesi.
 *
 * Urutannya yang penting, bukan sekadar daftar pemeriksaannya. Dulu setState()
 * dipanggil dengan isi save apa adanya, jadi save yang tidak sah tetap menimpa
 * posisi yang sedang dimainkan pemain sebelum ada yang sempat mengeluh. Yang
 * hilang bukan cuma save yang gagal dimuat, melainkan sesi yang tadinya sehat.
 *
 * @param {object} [options.expectedStoryTitle] novel pemilik slot ini. Diisi
 *   pemanggil yang tahu berkas save-nya diambil dari folder novel mana, sehingga
 *   berkas yang isinya mengaku novel lain tidak dapat memindahkan sesi diam-diam.
 */
function restoreEngineStateFromSave(saveData, options = {}) {
    return planEngineStateFromSave(saveData, options).commit();
}

/**
 * Seluruh pemeriksaan restoreEngineStateFromSave() TANPA mengganti sesi. Penolakan
 * apa pun dilempar dari sini. `commit()` baru mengganti sesi dan mengembalikan hasil
 * yang sama dengan restore.
 *
 * Dipisah untuk pintu muat yang harus menunggu persetujuan kode proyek sebelum
 * chapter engine-shim/custom dimuat (VN-06 D2): pemain yang membatalkan tidak boleh
 * mendapati sesinya sudah diganti isi save. `resources.source` di rencana adalah
 * sumber player yang akan dimuat, dari resolver yang sama dengan titik muat.
 */
function planEngineStateFromSave(saveData, options = {}) {
    if (!_objekBiasa(saveData)) {
        throw _tolakSave(SAVE_DITOLAK.ENVELOPE, 'Isi berkas save bukan data save yang dikenal.');
    }
    // Versi diperiksa dan dimigrasikan LEBIH DULU. Memeriksa isi memakai aturan
    // format sekarang atas berkas yang bentuknya format lain adalah cara termudah
    // menghasilkan penolakan yang menyesatkan.
    const migrasi = migrateSaveEnvelope(saveData);
    saveData = migrasi.data;

    _periksaEnvelopeSave(saveData);
    const extensionState = _checkExtensionState(saveData);

    // Dua jalur, dan penentunya cuma ada-tidaknya blok `identity` (undefined saja
    // yang berarti tidak ada; null itu blok rusak dan ditolak perencana).
    //
    // Save tanpa blok tetap dimuat per indeks seperti sebelumnya, dengan status
    // tidak terverifikasi. Save dengan blok dipetakan dulu ke naskah sekarang, dan
    // kepemilikannya dibuktikan lewat projectId, bukan nama folder: novel yang
    // di-rename tetap memuat save-nya, salinan novel lain tetap ditolak.
    //
    // Keduanya membaca naskah dan konteks identitas sesi dalam satu potret
    // (readChapterSession), supaya save BERIKUTNYA dari sesi ini menerangkan naskah
    // yang benar-benar dimuat.
    let resources;
    let naskah;
    let identitasSesi;
    let pemetaan = null;
    if (saveData.identity === undefined) {
        if (options.expectedStoryTitle !== undefined && saveData.storyTitle !== options.expectedStoryTitle) {
            throw _tolakSave(SAVE_DITOLAK.PEMILIK,
                'Berkas save ini milik novel lain (' + saveData.storyTitle + '), bukan novel yang sedang dibuka.');
        }
        resources = resolveSavedChapterResources({
            currentStoryTitle: saveData.storyTitle,
            currentChapter: saveData.chapter
        }, options);
        const sesi = engineCore.readChapterSession(saveData.storyTitle, saveData.chapter,
            resources.chapterPath, resources.language,
            dir => readChapterScript({ chapterDir: dir, language: resources.language, fsImpl: fs }));
        naskah = sesi.read;
        identitasSesi = sesi.identity;
    } else {
        pemetaan = _planIdentityRestore(saveData, options);
        resources = pemetaan.resources;
        naskah = pemetaan.read;
        identitasSesi = pemetaan.identity;
        // Kandidat utuh dari perencana: posisi dan nama folder tujuan sudah diganti,
        // sisanya (variabel, RNG, history, carry) dibawa apa adanya.
        saveData = pemetaan.plan.candidate;
    }

    // Naskah dibaca lewat pembaca bersama (overlay-aware) agar sama urut/isinya
    // dengan gameplay untuk bahasa yang sama. Penolakan terjadi SEBELUM sesi aktif
    // berubah: setState() baru dipanggil di bawah setelah seluruh pemeriksaan lolos.
    if (!naskah.ok) {
        throw _tolakSave(SAVE_DITOLAK.NASKAH,
            'Naskah chapter "' + saveData.chapter + '" tidak dapat dibaca, jadi save ini tidak bisa dilanjutkan.');
    }
    // Diagnosis overlay sampai ke pemakai lewat log, sama seperti gameplay: restore
    // yang jatuh ke teks sumber (overlay versi asing/bahasa salah) tidak boleh diam.
    summarizeReaderDiagnostics(naskah).forEach(d => console[d.level](`[Save System] ${d.message}`));
    const currentVNScript = naskah.script;

    // Indeks baru bisa dinilai sesudah naskahnya terbaca. Sama dengan panjang
    // naskah SAH dan berarti chapternya sudah tamat: autosave sesudah baris
    // terakhir memang menghasilkan angka itu, dan core membacanya sebagai selesai.
    // Lebih dari itu tidak menunjuk apa pun.
    if (saveData.index > currentVNScript.length) {
        throw _tolakSave(SAVE_DITOLAK.INDEKS,
            'Posisi cerita di dalam berkas save (indeks ' + saveData.index + ') berada di luar naskah ' +
            'chapter ini yang panjangnya ' + currentVNScript.length + ' entri.');
    }

    // Titik kembali ikut dinilai terhadap naskah yang sama. Batas atasnya sama
    // dengan indeks: `call` pada entri terakhir menghasilkan titik kembali sebesar
    // panjang naskah, dan itu berarti chapter selesai sesudah return.
    const tumpukan = (saveData.state && saveData.state.callStack) || [];
    const titikLuar = tumpukan.find(titik => titik > currentVNScript.length);
    if (titikLuar !== undefined) {
        throw _tolakSave(SAVE_DITOLAK.INDEKS,
            'Call stack di dalam berkas save menunjuk titik kembali ' + titikLuar + ' yang berada ' +
            'di luar naskah chapter ini.');
    }

    // Custom player penuh tidak memuat SDK extension, jadi tidak ada yang bisa
    // memulihkan blok ini. Memuatnya tetap berarti state extension pemain hilang
    // tanpa pesan, lalu save berikutnya menulis ulang slot tanpa blok itu.
    if (extensionState !== undefined && resources.source && resources.source.useBridge) {
        throw _tolakSave(SAVE_DITOLAK.STATE_EXTENSION_TIDAK_DIDUKUNG,
            'Save ini membawa state extension, tetapi chapter "' + saveData.chapter + '" sekarang memakai ' +
            'custom player yang tidak dapat memulihkannya. Save tidak dimuat dan berkasnya tidak diubah.');
    }

    // Salinan lepas, arah sebaliknya dari bangunSaveData(): cerita yang berjalan
    // sesudah load tidak boleh diam-diam ikut mengubah objek yang masih dipegang
    // pemanggil sebagai "isi berkas save".
    const stateDimuat = normalizeLoadedState(_salinLepas(saveData.state));
    // Presence-nya dihitung sama persis dengan validator di atas: cuma `undefined`
    // yang berarti "berkas ini memang tidak membawa posisi undian". Bentuk lain
    // sudah ditolak sebelum sampai kemari, jadi cabang ini benar-benar milik save
    // lama saja. Jangan dikembalikan jadi `!stateDimuat.rng`: null akan lolos lagi
    // dan RNG rusak kembali menyamar sebagai berkas lama.
    if (stateDimuat.rng === undefined) {
        stateDimuat.rng = _rngSaveLegacy(saveData);
        console.log('[Save System] Save tanpa posisi undian: urutan diturunkan dari identitas berkas ' +
            '(semai ' + stateDimuat.rng.semai + '). Undian sebelum titik simpan tidak dapat direkonstruksi.');
    }

    const nextState = {
        currentStoryTitle: saveData.storyTitle,
        currentChapter: saveData.chapter,
        currentVNIndex: saveData.index,
        vnDialogueHistory: Array.isArray(saveData.history) ? _salinLepas(saveData.history) : [],
        currentVNState: stateDimuat,
        currentVNScript,
        currentVNIdentity: identitasSesi
    };
    const identitas = pemetaan
        ? { status: pemetaan.plan.status, basis: pemetaan.plan.basis, relocation: pemetaan.plan.relocation,
            issues: pemetaan.plan.issues }
        : { status: 'legacy', confidence: 'unverified' };

    return {
        resources,
        extensionState,
        target: { storyTitle: nextState.currentStoryTitle, chapter: nextState.currentChapter },
        commit() {
            engineCore.setState(nextState);

            if (migrasi.perubahan.length > 0) {
                console.log('[Save System] Save format v' + migrasi.dariVersi + ' dimigrasikan: ' +
                    migrasi.perubahan.join(' '));
            }
            if (pemetaan) {
                console.log('[Save System] Posisi save terbukti lewat ' + identitas.basis +
                    (identitas.relocation ? ' (folder berubah: ' + JSON.stringify(identitas.relocation) + ')' : '') + '.');
            } else {
                console.log('[Save System] Save tanpa blok identitas: dimuat per indeks, posisinya tidak terverifikasi.');
            }
            return { state: engineCore.getState(), resources, migrasi, identitas, extensionState };
        }
    };
}

/**
 * Chapter yang dibaca untuk memetakan save beridentitas.
 *
 * Folder di save dipakai bila ia masih memegang chapterId-nya. Kalau tidak, chapter
 * dicari lewat chapterId di novel yang DIPILIH saja (folder tempat slot itu
 * dibaca), bukan di seluruh akar novel. Hasilnya cuma petunjuk folder mana yang
 * dibaca: kepemilikan, keunikan, dan isinya tetap diputuskan planSaveRestore.
 */
function _identityTargetChapter(reader, storyTitle, saveData) {
    const record = saveData.identity;
    if (!_objekBiasa(record) || typeof record.chapterId !== 'string') return saveData.chapter;
    let index;
    try {
        index = reader.readNovelChapterIndex(storyTitle);
    } catch (e) {
        return saveData.chapter;
    }
    if (!index || !index.ok) return saveData.chapter;
    const holders = index.entries.filter(item => item.chapterId === record.chapterId).map(item => item.chapter);
    if (holders.length === 0 || holders.includes(saveData.chapter)) return saveData.chapter;
    // Lebih dari satu pemegang tetap diteruskan ke perencana, yang menolaknya
    // sebagai CHAPTER_ID_TIDAK_UNIK. Memilih salah satu di sini sama dengan menebak.
    return holders[0];
}

function _firstErrorMessage(issues) {
    const issue = (issues || []).find(item => item && item.severity === 'error');
    return issue ? issue.message : 'alasannya tidak tercatat';
}

/**
 * Rencana pemulihan untuk save yang membawa blok `identity`. Seluruhnya terjadi
 * SEBELUM state, preview, atau player disentuh; penolakan apa pun meninggalkan sesi
 * yang sedang berjalan persis seperti sebelumnya.
 *
 * Status selain `siap` ditolak, termasuk `perlu-konfirmasi`: kandidatnya ada,
 * tetapi kandidat bukan izin. Versi ini belum punya layar persetujuan, jadi save
 * semacam itu ditahan dengan penjelasan, tidak dimuat diam-diam.
 */
function _planIdentityRestore(saveData, options) {
    const reader = engineCore.getIdentityReader();
    if (!reader || typeof reader.readNovelChapterIndex !== 'function') {
        throw _tolakSave(SAVE_DITOLAK.TUJUAN,
            'Save ini mencatat posisinya berdasarkan identitas cerita, tetapi pemeriksanya tidak tersedia, jadi ' +
            'posisinya tidak dapat dibuktikan. Save tidak dimuat dan berkasnya tidak diubah.');
    }
    const storyTitle = options.expectedStoryTitle !== undefined ? options.expectedStoryTitle : saveData.storyTitle;
    const chapter = _identityTargetChapter(reader, storyTitle, saveData);
    const resources = resolveSavedChapterResources({ currentStoryTitle: storyTitle, currentChapter: chapter }, options);
    const language = resources.language;

    let target;
    try {
        target = reader.readProgressIdentity({ storyTitle, chapter }, {
            includeChapterIndex: true,
            readScript: dir => (isSamePath(dir, resources.chapterPath)
                ? readChapterScript({ chapterDir: dir, language, fsImpl: fs }) : null)
        });
    } catch (err) {
        target = { ok: false, issues: [{ severity: 'error', code: 'PEMBACA_IDENTITAS_MELEMPAR', message: err.message }] };
    }
    if (!target.ok || !target.script) {
        const sebab = target.ok
            ? 'folder yang diperiksa bukan folder chapter yang akan dimuat.'
            : _firstErrorMessage(target.issues);
        throw _tolakSave(SAVE_DITOLAK.TUJUAN,
            'Chapter tujuan save ini tidak dapat diperiksa saat ini: ' + sebab +
            ' Save tidak dimuat dan berkasnya tidak diubah.');
    }
    if (!target.script.ok) {
        throw _tolakSave(SAVE_DITOLAK.NASKAH,
            'Naskah chapter "' + chapter + '" tidak dapat dibaca, jadi save ini tidak bisa dilanjutkan.');
    }

    const plan = planSaveRestore(saveData, {
        storyTitle,
        chapter,
        script: target.script.script,
        projectMeta: target.projectMeta,
        chapterMeta: target.chapterMeta,
        chapters: target.chapters,
        language
    });
    if (plan.status === 'perlu-konfirmasi') {
        throw _tolakSave(SAVE_DITOLAK.KONFIRMASI,
            'Naskah chapter ini berubah di bagian yang menentukan kelanjutan save (' +
            plan.confirmations.map(item => item.message).join(' ') + ') Memuatnya butuh persetujuan yang ' +
            'belum tersedia di versi ini, jadi save tidak dimuat dan berkasnya tidak diubah.');
    }
    if (plan.status !== 'siap' || !plan.candidate) {
        throw _tolakSave(SAVE_DITOLAK.POSISI,
            'Posisi save ini tidak dapat dibuktikan pada naskah sekarang: ' + _firstErrorMessage(plan.issues) +
            ' Save tidak dimuat dan berkasnya tidak diubah.');
    }
    return {
        plan,
        resources,
        read: target.script,
        identity: {
            available: true,
            language,
            projectMeta: target.projectMeta,
            chapterMeta: target.chapterMeta,
            issues: target.issues
        }
    };
}

// getMainWindow akan diterima via parameter, hindari circular dependency
let _getMainWindow = () => null;

// Host player global terisolasi (VN-06 C2), disuntik perakit dengan alasan yang
// sama seperti di core.js. Tanpa host, muat save membuka player global di jendela
// utama seperti sebelumnya.
let _globalPlayerHost = null;

function setGlobalPlayerHost(host) {
    _globalPlayerHost = (host && typeof host.openChapter === 'function') ? host : null;
}

// Dialog persetujuan kode proyek (VN-06 D2), disuntik perakit lewat registerHandlers.
// Tanpa dialog, muat ke chapter engine-shim/custom dibatalkan, bukan dijalankan
// tanpa bertanya.
let _trustDialog = null;

// Save queue untuk mencegah concurrent writes
let _saveQueue = Promise.resolve();
const MAX_SAVE_SLOT = 99;

// Dua slot yang bukan milik nomor mana pun.
//
//   auto   ditulis engine sendiri di batas fase dan sesudah tiap pilihan.
//   quick  ditulis pemain lewat F5.
//
// Sengaja BUKAN slot 0 dan slot 98 atau angka cadangan lain. Nomor selalu bisa
// dipakai orang lain: kreator yang menulis novel dengan tombol save kustom
// (VNHub API) tidak punya cara tahu nomor mana yang sudah "dipesan", dan
// autosave pertama akan menimpa save pemain tanpa peringatan. Nama bukan angka
// tidak bisa bertabrakan dengan hitungan siapa pun.
const SLOT_AUTO = 'auto';
const SLOT_QUICK = 'quick';
const SLOT_KHUSUS = [SLOT_AUTO, SLOT_QUICK];

/**
 * Samakan slotId dari mana pun (renderer, hub, autosave) jadi satu bentuk kunci
 * berkas. Mengembalikan null bila tidak sah, sehingga pemanggil tinggal menolak.
 */
function normalkanSlot(slotId) {
    if (typeof slotId === 'string' && SLOT_KHUSUS.indexOf(slotId) >= 0) return slotId;
    const n = parseInt(slotId, 10);
    if (Number.isNaN(n) || n < 0 || n > MAX_SAVE_SLOT) return null;
    return String(n);
}

/** Balikkan kunci berkas jadi nilai yang dipakai UI: nomor jadi number lagi. */
function slotUntukUI(kunci) {
    return SLOT_KHUSUS.indexOf(kunci) >= 0 ? kunci : parseInt(kunci, 10);
}

// Akar data novel. Diisi perakit lewat registerHandlers; selama belum diisi,
// jawabannya lokasi bawaan aplikasi yang sama persis seperti sebelumnya.
//
// Ada supaya penulis save yang SESUNGGUHNYA bisa dijalankan di atas direktori
// sementara, bukan cuma dimata-matai lewat penulis tiruan. Yang dimata-matai
// membuktikan fungsi tertentu dipanggil; yang menulis membuktikan berkasnya
// memang lahir di tempat yang benar, lengkap dengan validasi path yang sama.
let _novelsRoot = null;

function novelsRoot() {
    return _novelsRoot || path.join(path.dirname(__dirname), 'aset', 'game', 'visual_novels');
}

function folderSave(storyTitle) {
    // Guard traversal terpusat (audit T8). Dulu path di modul ini dirakit dengan
    // path.join telanjang dari storyTitle kiriman renderer. Akar boleh berpindah;
    // penjaganya tidak, dan itu yang membuat pemindahan akar aman dipakai test.
    return resolvePathWithinRoot(novelsRoot(), storyTitle, 'saves');
}

function berkasSave(storyTitle, kunci) {
    return path.join(folderSave(storyTitle), 'save_slot_' + kunci + '.json');
}

/**
 * Lepaskan nilai dari state hidup sebelum ia masuk ke save.
 *
 * Lewat JSON, bukan structuredClone, dan itu disengaja: yang akhirnya ditulis ke
 * berkas memang hasil JSON.stringify, jadi salinan ini menghasilkan potret yang
 * persis sama dengan yang akan tersimpan. Nilai yang tidak dapat diserialkan pun
 * hilang di titik yang sama seperti nanti, bukan diam-diam berbeda.
 *
 * Kalau isinya tidak dapat diserialkan sama sekali (mis. referensi melingkar dari
 * sebuah extension), lemparannya terjadi DI SINI, saat permintaan simpan, bukan di
 * dalam antrean tempat errornya cuma tercatat di console dan pemain tidak pernah
 * diberi tahu simpanannya gagal.
 */
function _salinLepas(nilai) {
    if (nilai === undefined || nilai === null) return nilai;
    return JSON.parse(JSON.stringify(nilai));
}

/**
 * Potret state engine saat ini, bentuknya sama untuk save manual maupun otomatis.
 *
 * Potretnya WAJIB lepas dari state hidup. Fungsi ini berjalan saat permintaan
 * simpan tiba, tapi penulisannya baru terjadi ketika antrean sampai ke gilirannya,
 * dan di antara dua titik itu cerita terus berjalan. Selama `history` dan `state`
 * masih berupa referensi, yang tertulis adalah isi saat antrean jalan sementara
 * indeks dan timestamp-nya milik waktu permintaan: save yang isinya tidak
 * konsisten dengan posisinya sendiri, dan pemain mendapat variabel dari masa depan
 * pada baris dialog yang lama.
 */
function bangunSaveData(extra) {
    const {
        currentStoryTitle, currentChapter, currentVNIndex, vnDialogueHistory, currentVNState,
        currentVNScript, currentVNIdentity, playerAuthorityMode
    } = engineCore.getState();
    if (!currentStoryTitle || !currentChapter) return null;
    const tambahan = extra || {};
    const data = {
        saveSchemaVersion: SAVE_SCHEMA_VERSION,
        runtimeVersion: runtimeVersion(),
        storyTitle: currentStoryTitle,
        chapter: currentChapter,
        index: currentVNIndex,
        history: _salinLepas(vnDialogueHistory) || [],
        state: _salinLepas(currentVNState),
        timestamp: new Date().toISOString(),
        previewType: tambahan.previewType || 'image',
        previewImage: tambahan.previewImage || '',
        // Autosave tidak membawa preferensi pemain, dan itu disengaja. Preferensi
        // hidup di localStorage player dan sudah berlaku di sesi mana pun; save
        // yang membawanya justru MENGEMBALIKAN volume lama pemain saat ia memuat
        // save berumur seminggu.
        playerPreferences: tambahan.playerPreferences || null,
        savedBy: tambahan.savedBy || 'manual'
    };
    // Ditangkap dari potret yang SAMA: indeks dan state di atas, naskah yang
    // diindeksnya, dan konteks identitas yang dibaca bersama naskah itu. Sesudah
    // titik ini naskahnya bisa berganti, dan blok yang ditangkap belakangan akan
    // menerangkan naskah lain.
    const identity = _captureIdentity(data, currentVNScript, currentVNIdentity, playerAuthorityMode);
    if (identity) data.identity = identity;
    return data;
}

/**
 * Blok `identity` untuk save ini, atau null: save ditulis tanpa blok dan terbaca
 * legacy (dimuat per indeks, tidak terverifikasi).
 *
 * Gagal di sini tidak menggagalkan simpan. Yang tidak boleh terjadi adalah blok
 * pengganti: blok tanpa jangkar adalah klaim "chapter ini memang belum punya
 * identitas", dan klaim itu dipakai sebagai bukti saat dimuat. Konteks yang tidak
 * tersedia atau metadata yang rusak bukan bukti semacam itu.
 */
function _captureIdentity(save, script, identity, authorityMode) {
    // Custom player menjalankan interpreternya sendiri; indeks engine bukan
    // posisinya, jadi tidak ada yang bisa diklaim.
    if (authorityMode === 'legacy-custom') return null;
    if (!identity || !identity.available) {
        console.warn('[Save System] Save ditulis tanpa blok identitas: konteks identitas sesi ' +
            (identity ? 'tidak terbaca' : 'tidak tersedia') + '.');
        return null;
    }
    let result;
    try {
        result = captureSaveIdentity(save, {
            script,
            projectMeta: identity.projectMeta,
            chapterMeta: identity.chapterMeta,
            language: identity.language
        });
    } catch (err) {
        console.warn('[Save System] Save ditulis tanpa blok identitas: penangkapan melempar (' + err.message + ').');
        return null;
    }
    if (!result.record) {
        console.warn('[Save System] Save ditulis tanpa blok identitas (' +
            result.issues.filter(i => i.severity === 'error').map(i => i.code).join(', ') + ').');
        return null;
    }
    return result.record;
}

function queueSaveOperation(fn) {
    _saveQueue = _saveQueue.then(fn).catch(err => {
        console.error('[Save System] Queued operation failed:', err);
    });
    return _saveQueue;
}

// Jawaban ke pemain bisa jatuh sesudah jendelanya ditutup (potret state extension
// menunggu player, antrean menunggu giliran). Kirim ke webContents yang sudah
// hancur melempar, dan lemparan itu tidak boleh menjadi alasan antrean berhenti.
function _sendTo(sender, channel, payload) {
    try {
        if (!sender || (typeof sender.isDestroyed === 'function' && sender.isDestroyed())) return;
        sender.send(channel, payload);
    } catch (err) {
        console.warn('[Save System] Jawaban ' + channel + ' tidak terkirim:', err.message);
    }
}

/**
 * Tulis satu slot pemain lewat antrean; save-success baru sesudah berkasnya tertulis.
 * @param {function(string, *): void} notify penyampai jawaban ke pemain, `(kanal, isi)`
 */
function _queueSlotWrite(notify, kunci, saveData) {
    queueSaveOperation(() => {
        try {
            const savePath = berkasSave(saveData.storyTitle, kunci);
            fs.mkdirSync(path.dirname(savePath), { recursive: true });
            atomicWriteFileSync(savePath, JSON.stringify(saveData, null, 2));
            console.log(`[Save System] Game disimpan ke ${savePath}`);
            notify('vn-engine:save-success', slotUntukUI(kunci));
        } catch (err) {
            console.error('[Save System] Gagal menyimpan game:', err);
            notify('vn-engine:save-error', { slotId: slotUntukUI(kunci), error: err.message });
        }
    });
}

/**
 * Save manual/quick dari player. Badan handler `vn-engine:save-game`, dipisah supaya
 * player terisolasi (VN-06 C2) memakai pemeriksaan, potret, dan antrean yang sama.
 *
 * @param {object} request
 * @param {*} request.slotId
 * @param {number|null} request.senderId webContents peminta, untuk gerbang preview
 * @param {function(string, *): void} request.notify jawaban ke pemain `(kanal, isi)`;
 *   kanalnya kanal lama (`vn-engine:save-success`/`-save-error`)
 * @param {object} request.snapshot potret state extension yang memegang dokumen itu
 * @param {object} request.player webContents yang state extension-nya dipotret
 */
function requestPlayerSave(request) {
    const { slotId, previewType, previewImage, playerPreferences, senderId, notify, snapshot, player } = request;
    // DUA syarat, dan keduanya benar-benar berbeda.
    //
    // Pengirimnya: tombol simpan yang ditekan di dalam jendela preview jelas
    // bukan permintaan pemain. Sesinya: kalau preview sedang memegang
    // currentVNState (preview label atau chapter), maka apa pun yang dipotret
    // bangunSaveData() adalah isi preview, dan menuliskannya atas nama pemain
    // justru bentuk kerusakan yang paling mahal di seluruh paket ini.
    //
    // Sebaliknya, jendela hub preview yang terbuka TIDAK memenuhi satu pun dari
    // keduanya: pemain di window utama tetap berhak menyimpan. Dulu save-nya
    // ikut ditolak, dan pesan yang muncul menyalahkan preview untuk sesuatu
    // yang tidak ada hubungannya.
    //
    // Ini juga satu-satunya penolakan progres yang sengaja tetap berbunyi ke
    // pemakainya: yang menekan tombol simpan itu orang, dan orang yang menekan
    // tombol berhak tahu bahwa tidak ada yang tersimpan. Sisanya (autosave,
    // seen, flags) berjalan di latar dan cukup dicatat gerbang ke log.
    if (!progressGate.canWriteFromSender(senderId) || !progressGate.canWriteFromSession()) {
        console.warn('[Save System] Save diblokir: permintaannya berasal dari preview.');
        notify('vn-engine:save-error', { slotId, error: 'Tidak bisa menyimpan saat preview.' });
        return;
    }

    // Slot 'auto' milik engine. Pemain menimpanya berarti membuang satu-satunya
    // jaring pengaman yang tidak pernah ia sadari sedang bekerja.
    if (slotId === SLOT_AUTO) {
        notify('vn-engine:save-error', { slotId, error: 'Slot otomatis tidak bisa ditimpa manual.' });
        return;
    }

    const kunci = normalkanSlot(slotId);
    if (!kunci) {
        console.error(`[Save System] SlotId tidak valid: ${slotId}`);
        notify('vn-engine:save-error', { slotId, error: 'Slot ID tidak valid.' });
        return;
    }

    const extra = {
        previewType, previewImage, playerPreferences,
        savedBy: kunci === SLOT_QUICK ? 'quick' : 'manual'
    };
    const captureFailed = (err) => {
        console.error('[Save System] Gagal memotret state untuk disimpan:', err);
        notify('vn-engine:save-error', {
            slotId: slotUntukUI(kunci),
            error: 'State cerita saat ini tidak dapat disimpan: ' + err.message
        });
    };

    // Player yang menyatakan state extension (VN-06 B): potret engine dan potret
    // extension diambil di satu titik lewat jabat tangan dengan player, lalu baru
    // masuk antrean tulis yang sama. Gagal di sini berarti tidak ada yang ditulis
    // dan slot lama tetap utuh; save tanpa sebagian state extension bukan save.
    if (snapshot && snapshot.needsSnapshot(player)) {
        snapshot.request(player, () => bangunSaveData(extra)).then((result) => {
            if (result.empty) return;
            if (result.captureError) {
                captureFailed(result.captureError);
                return;
            }
            if (!result.ok) {
                console.error(`[Save System] Save slot ${kunci} dibatalkan, slot tidak diubah: ${result.reason}.`);
                notify('vn-engine:save-error', {
                    slotId: slotUntukUI(kunci),
                    error: 'State extension tidak dapat disimpan: ' + result.reason + '. Slot ini tidak diubah.'
                });
                return;
            }
            result.value.extensionState = result.block;
            _queueSlotWrite(notify, kunci, result.value);
        });
        return;
    }

    // Potret diambil di sini, sebelum antrean, dan itu memang disengaja. Tapi
    // pengambilannya sendiri bisa gagal: data extension dengan referensi
    // melingkar membuat penyalinan JSON melempar. Tanpa penangkap di batas ini
    // exception-nya keluar dari handler IPC, dan pemain tidak pernah menerima
    // save-error maupun save-success: tombol Simpan seolah tidak melakukan apa
    // pun. Yang gagal juga tidak boleh masuk antrean.
    let saveData;
    try {
        saveData = bangunSaveData(extra);
    } catch (err) {
        captureFailed(err);
        return;
    }
    if (!saveData) return;
    _queueSlotWrite(notify, kunci, saveData);
}

/**
 * Ganti sesi dengan rencana muat yang sudah lolos pemeriksaan, lalu muat player-nya.
 *
 * Tujuan engine-shim/custom (VN-06 D2) menunggu persetujuan kode proyek DULU; sesi
 * baru diganti sesudah pemain menyetujui. Maksud muat ini diikat sekarang: nomor
 * maksud navigasi, penanda sesi, jendela game, dan `request.isIntentCurrent` milik
 * pintu (dokumen peminta). Jawaban yang tiba sesudah salah satunya berganti dibuang
 * tanpa efek dan tanpa notice; batal menyisakan sesi apa adanya dan cuma memberi
 * notice ke peminta.
 *
 * @returns {boolean|Promise<boolean>} true bila sesi diganti
 */
function _applyPlannedLoad(plan, saveData, request) {
    const latestNavigation = legacyTrust.beginNavigation();
    const source = plan.resources.source;
    if (!legacyTrust.isLegacySource(source)) {
        _commitPlannedLoad(plan, saveData, request, _getMainWindow());
        return true;
    }

    const { slotId, notify } = request;
    const win = _getMainWindow();
    const session = engineCore.sessionMarker();
    const { storyTitle, chapter } = plan.target;
    const resources = plan.resources;
    const intentCurrent = () => latestNavigation() && engineCore.sessionMarker() === session &&
        !!win && !win.isDestroyed() && _getMainWindow() === win &&
        (typeof request.isIntentCurrent !== 'function' || request.isIntentCurrent() === true);
    return legacyTrust.requestTrust({
        dialog: _trustDialog, window: win, storyTitle, chapter, source,
        isIntentCurrent: intentCurrent,
        resolveSource: () => resolvePlayerSource(resources.chapterPath, resources.globalPlayerPath, resources.novelPath)
    }).then((decision) => {
        if (decision.outcome === 'proceed') {
            return _commitPlannedLoad(plan, saveData, request, win, decision.grant) !== false;
        }
        if (decision.outcome === 'cancel') {
            notify('vn-engine:load-error', { slotId, error: 'Memuat save dibatalkan: kode proyek novel tidak dijalankan.' });
        } else if (decision.outcome === 'source-changed') {
            notify('vn-engine:load-error', { slotId, error: 'Berkas player chapter tujuan berubah selama menunggu ' +
                'persetujuan. Muat save ini lagi untuk meninjau ulang.' });
        }
        return false;
    });
}

function _commitPlannedLoad(plan, saveData, request, win, grant) {
    const restored = plan.commit();
    const state = restored.state;
    console.log(`[Save System] ${request.label || 'Load game'}: ${state.currentStoryTitle} - ${state.currentChapter} at index ${state.currentVNIndex}`);
    // Player-source-aware: custom player (player.html) atau global.
    return loadPlayerForChapter(win, state, saveData,
        { resources: restored.resources, extensionState: restored.extensionState, legacyTrust: grant });
}

/**
 * Muat slot milik novel yang sedang dimainkan. Badan handler `vn-engine:load-game`.
 * Sukses berarti sesi diganti dan player chapter tujuan dimuat ulang; gagal
 * dijawab lewat `notify('vn-engine:load-error', ...)` tanpa menyentuh sesi.
 * Tujuan engine-shim/custom menunggu persetujuan kode proyek (lihat _applyPlannedLoad).
 * @param {function(): boolean} [request.isIntentCurrent] pemilik maksud dari pintu
 * @returns {boolean|Promise<boolean>} true bila sesi diganti
 */
function loadSlotForPlayer(request) {
    const { slotId, notify } = request;
    const currentStoryTitle = request.storyTitle;
    if (!currentStoryTitle) {
        notify('vn-engine:load-error', { slotId, error: 'Tidak ada novel yang aktif.' });
        return false;
    }

    const kunci = normalkanSlot(slotId);
    if (!kunci) {
        notify('vn-engine:load-error', { slotId, error: 'Slot ID tidak valid.' });
        return false;
    }
    // resolvePathWithinRoot melempar untuk nama yang tak sah. Judul di sini
    // datang dari state engine (bukan dari renderer), jadi ini pagar terakhir,
    // bukan jalur yang diharapkan terpakai.
    let savePath;
    try {
        savePath = berkasSave(currentStoryTitle, kunci);
    } catch (e) {
        notify('vn-engine:load-error', { slotId, error: 'Nama novel tidak valid.' });
        return false;
    }

    if (!fs.existsSync(savePath)) {
        console.log('[Save System] File save tidak ditemukan.');
        notify('vn-engine:load-error', { slotId, error: 'File save tidak ditemukan.' });
        return false;
    }

    try {
        const rawContent = fs.readFileSync(savePath, 'utf-8');
        let saveData;
        try {
            saveData = JSON.parse(rawContent);
        } catch (parseErr) {
            console.error('[Save System] File save corrupt (JSON invalid):', parseErr);
            notify('vn-engine:load-error', { slotId, error: 'File save rusak. Data tidak bisa dibaca.' });
            return false;
        }

        // Validasi minimal struktur save data
        if (!saveData.storyTitle || !saveData.chapter || saveData.index == null) {
            notify('vn-engine:load-error', { slotId, error: 'File save tidak lengkap, data kritis hilang.' });
            return false;
        }

        // Berkasnya diambil dari folder novel yang sedang aktif, jadi isinya juga
        // harus mengaku novel itu. Tanpa ini, berkas yang disalin dari novel lain
        // memindahkan sesi pemain ke cerita yang sama sekali berbeda.
        const plan = planEngineStateFromSave(saveData,
            { expectedStoryTitle: currentStoryTitle, visualNovelsRoot: novelsRoot() });
        const applied = _applyPlannedLoad(plan, saveData, { slotId, notify, isIntentCurrent: request.isIntentCurrent });
        if (applied === true) return true;
        return applied.catch((err) => {
            console.error('[Save System] Gagal load game:', err);
            notify('vn-engine:load-error', { slotId, error: 'Gagal memuat save: ' + err.message });
            return false;
        });
    } catch (err) {
        console.error('[Save System] Gagal load game:', err);
        notify('vn-engine:load-error', { slotId, error: 'Gagal memuat save: ' + err.message });
        return false;
    }
}

/** Daftar slot novel ini untuk panel save/load. Badan handler `vn-engine:get-save-slots`. */
function listSaveSlots(storyTitle) {
    const state = engineCore.getState();
    const targetTitle = storyTitle || state.currentStoryTitle;
    if (!targetTitle) return [];

    let saveDir;
    try {
        saveDir = folderSave(targetTitle);
    } catch (e) {
        return [];
    }
    if (!fs.existsSync(saveDir)) return [];

    const slots = [];
    const files = fs.readdirSync(saveDir).filter(f => f.startsWith('save_slot_') && f.endsWith('.json'));

    // Folder chapter sekarang untuk save beridentitas yang chapternya sudah
    // di-rename. Tanpa ini slot tetap tampil, tapi dengan nama folder lama dan
    // thumbnail yang dirakit dari folder yang sudah tidak ada. Yang ditampilkan
    // cuma pemegang tunggal chapterId di novel ini, dengan projectId yang sama;
    // inventaris yang tidak terbaca utuh tidak dipakai menebak. Muat tetap
    // membuktikan posisinya sendiri.
    let chapterIndex;
    const currentChapterOf = (data) => {
        const record = data.identity;
        if (!_objekBiasa(record) || typeof record.chapterId !== 'string' ||
            typeof record.projectId !== 'string') return null;
        const reader = engineCore.getIdentityReader();
        if (!reader || typeof reader.readNovelChapterIndex !== 'function') return null;
        if (chapterIndex === undefined) {
            try { chapterIndex = reader.readNovelChapterIndex(targetTitle); } catch (e) { chapterIndex = null; }
        }
        if (!chapterIndex || !chapterIndex.ok || chapterIndex.issues.length > 0) return null;
        if (validateProjectIdentity(chapterIndex.projectMeta).projectId !== record.projectId) return null;
        const holders = chapterIndex.entries.filter(item => item.chapterId === record.chapterId);
        return holders.length === 1 ? holders[0].chapter : null;
    };

    for (const file of files) {
        try {
            const content = fs.readFileSync(path.join(saveDir, file), 'utf-8');
            const data = JSON.parse(content);
            // Dulu selalu parseInt: berkas save_slot_auto.json terbaca NaN, dan
            // slot khusus lenyap dari daftar tanpa jejak apa pun.
            const kunci = file.replace('save_slot_', '').replace('.json', '');
            if (!normalkanSlot(kunci)) continue;
            const slotId = slotUntukUI(kunci);

            let previewImage = null;
            let previewType = 'image';

            if (data.state && data.state.backgroundStack && data.state.backgroundStack.length > 0) {
                const lastBg = data.state.backgroundStack[data.state.backgroundStack.length - 1];
                if (lastBg && lastBg.src) {
                    previewImage = lastBg.src;
                    if (lastBg.type) {
                        previewType = lastBg.type;
                    } else {
                        const lowerSrc = lastBg.src.toLowerCase();
                        if (lowerSrc.endsWith('.mp4') || lowerSrc.endsWith('.webm')) {
                            previewType = 'video';
                        }
                    }
                }
            }

            const slot = {
                slotId: slotId,
                timestamp: data.timestamp,
                chapter: data.chapter,
                previewImage: previewImage,
                previewType: previewType,
                storyTitle: data.storyTitle,
                savedBy: data.savedBy || 'manual'
            };
            // Penunjuk tampilan saja: kegagalannya tidak boleh ikut menghilangkan slot.
            let currentChapter = null;
            try { currentChapter = currentChapterOf(data); } catch (e) { currentChapter = null; }
            if (currentChapter && currentChapter !== data.chapter) {
                slot.chapter = currentChapter;
                slot.savedChapter = data.chapter;
            }
            slots.push(slot);
        } catch (e) {
            console.error('Error membaca save slot', file, e);
        }
    }
    // Slot khusus di depan, dalam urutan tetap; sisanya menurut nomor.
    // Membandingkan 'auto' dengan angka lewat pengurangan menghasilkan NaN dan
    // urutannya jadi bergantung pada urutan readdir.
    const peringkat = (id) => {
        const i = SLOT_KHUSUS.indexOf(id);
        return i >= 0 ? i - SLOT_KHUSUS.length : id;
    };
    return slots.sort((a, b) => peringkat(a.slotId) - peringkat(b.slotId));
}

/** Hapus satu slot. Badan handler `vn-engine:delete-save-slot`. */
function deleteSaveSlot(storyTitle, slotId) {
    try {
        const state = engineCore.getState();
        const targetTitle = storyTitle || state.currentStoryTitle;
        const kunci = normalkanSlot(slotId);
        if (!targetTitle || !kunci) return { success: false, error: 'storyTitle/slotId tidak valid' };
        // Guard traversal dari path-utils, bukan perbandingan prefix string
        // sendiri: yang lama meloloskan folder bertetangga yang berbagi awalan
        // nama (audit T8/K1).
        const savePath = berkasSave(targetTitle, kunci);
        if (!fs.existsSync(savePath)) return { success: false, error: 'slot tidak ada' };
        fs.unlinkSync(savePath);
        console.log(`[Save System] Slot ${kunci} (${targetTitle}) dihapus.`);
        return { success: true };
    } catch (err) {
        console.error('[Save System] Gagal hapus slot:', err);
        return { success: false, error: err.message };
    }
}

function _queueAutoWrite(saveData, alasan) {
    queueSaveOperation(() => {
        try {
            const savePath = berkasSave(saveData.storyTitle, SLOT_AUTO);
            fs.mkdirSync(path.dirname(savePath), { recursive: true });
            atomicWriteFileSync(savePath, JSON.stringify(saveData, null, 2));
            console.log(`[Save System] Autosave (${alasan || 'tanpa alasan'}) di ${saveData.chapter} index ${saveData.index}.`);
        } catch (err) {
            console.error('[Save System] Autosave gagal:', err.message);
        }
    });
}

/**
 * @param {object} [deps] perakitan opsional. `visualNovelsDirectory` memindahkan
 *   akar data novel; tanpa itu lokasinya tetap folder bawaan aplikasi.
 */
/**
 * Kanal lama selama sesi dipegang player global terisolasi (VN-06 C2). Dokumen itu
 * menyimpan dan memuat lewat host; pengirim kanal lama berarti dokumen lain (shim
 * yang kirimannya masih di jalan, jendela preview). Membiarkannya menyimpan berarti
 * slot ditulis tanpa potret state extension milik dokumen terisolasi, dan memuat
 * berarti sesi dokumen itu diganti dari luar.
 */
function _refusedForIsolatedSession(event, channel, errorChannel, slotId) {
    if (typeof engineCore.hasSessionSink !== 'function' || !engineCore.hasSessionSink()) return false;
    console.warn('[Save System] ' + channel + ' diabaikan: sesi yang berjalan milik player global terisolasi.');
    _sendTo(event && event.sender, errorChannel, { slotId, error: 'Sesi ini dimainkan di player lain.' });
    return true;
}

function registerHandlers(ipcMain, getMainWindow, deps) {
    _getMainWindow = getMainWindow;
    if (deps && deps.visualNovelsDirectory) _novelsRoot = deps.visualNovelsDirectory;
    _trustDialog = (deps && deps.dialog) || null;
    // Simpan game ke slot
    ipcMain.on('vn-engine:save-game', (event, { slotId, previewType, previewImage, playerPreferences }) => {
        if (_refusedForIsolatedSession(event, 'vn-engine:save-game', 'vn-engine:save-error', slotId)) return;
        requestPlayerSave({
            slotId, previewType, previewImage, playerPreferences,
            senderId: event && event.sender && event.sender.id,
            notify: (channel, payload) => _sendTo(event.sender, channel, payload),
            snapshot: engineCore.extensionStateSnapshot,
            player: event.sender
        });
    });

    // Load game dari slot (in-game)
    ipcMain.on('vn-engine:load-game', (event, { slotId }) => {
        if (_refusedForIsolatedSession(event, 'vn-engine:load-game', 'vn-engine:load-error', slotId)) return;
        loadSlotForPlayer({
            storyTitle: engineCore.getState().currentStoryTitle,
            slotId,
            notify: (channel, payload) => event.sender.send(channel, payload),
            isIntentCurrent: legacyTrust.senderDocumentOwner(event && event.sender)
        });
    });

    // Load game dari novel hub
    ipcMain.on('vn-engine:load-game-from-hub', (event, { storyTitle, slotId }) => {
        const kunci = normalkanSlot(slotId);
        if (!kunci) {
            event.sender.send('vn-engine:load-error', { slotId, error: 'Slot ID tidak valid.' });
            return;
        }
        let savePath;
        try {
            savePath = berkasSave(storyTitle, kunci);
        } catch (e) {
            event.sender.send('vn-engine:load-error', { slotId, error: 'Nama novel tidak valid.' });
            return;
        }
        if (!fs.existsSync(savePath)) {
            event.sender.send('vn-engine:load-error', { slotId, error: 'File save tidak ditemukan.' });
            return;
        }

        try {
            const rawContent = fs.readFileSync(savePath, 'utf-8');
            let saveData;
            try {
                saveData = JSON.parse(rawContent);
            } catch (parseErr) {
                event.sender.send('vn-engine:load-error', { slotId, error: 'File save rusak.' });
                return;
            }

            if (!saveData.storyTitle || !saveData.chapter || saveData.index == null) {
                event.sender.send('vn-engine:load-error', { slotId, error: 'File save tidak lengkap.' });
                return;
            }

            const plan = planEngineStateFromSave(saveData,
                { expectedStoryTitle: storyTitle, visualNovelsRoot: novelsRoot() });
            const applied = _applyPlannedLoad(plan, saveData, {
                slotId,
                label: 'Load dari hub',
                notify: (channel, payload) => event.sender.send(channel, payload),
                isIntentCurrent: legacyTrust.senderDocumentOwner(event && event.sender)
            });
            if (applied !== true) {
                applied.catch((err) => {
                    console.error('[Save System] Gagal load dari hub:', err);
                    event.sender.send('vn-engine:load-error', { slotId, error: 'Gagal memuat save: ' + err.message });
                });
            }
        } catch (err) {
            console.error('[Save System] Gagal load dari hub:', err);
            event.sender.send('vn-engine:load-error', { slotId, error: 'Gagal memuat save: ' + err.message });
        }
    });

    // Ambil daftar save slots
    ipcMain.handle('vn-engine:get-save-slots', (event, storyTitle) => listSaveSlots(storyTitle));

    // Hapus satu save slot (2026-07-10, findings §9/§11 — dulu tak ada API-nya:
    // pola "hapus save" ala meta-mechanic maupun tombol hapus slot di hub custom
    // tidak mungkin tanpa menyentuh file langsung).
    ipcMain.handle('vn-engine:delete-save-slot', (event, { storyTitle, slotId }) => deleteSaveSlot(storyTitle, slotId));
}

/**
 * Tulis slot 'auto'. Dipanggil core lewat penyuntikan (lihat setAutoSaver), bukan
 * lewat IPC: yang tahu kapan cerita menyeberangi batas fase atau menuntaskan
 * pilihan adalah state machine, bukan layar.
 *
 * Diam-diam tidak melakukan apa pun bila tak ada cerita aktif atau sedang preview.
 * Ini jaring pengaman yang berjalan di latar; kegagalannya tidak boleh pernah
 * menghentikan cerita, dan keberhasilannya tidak perlu diberitahukan siapa pun.
 */
function autoSave(alasan) {
    if (!progressGate.allowSessionWrite('save slot auto')) return;

    // Player yang menyatakan state extension: potretnya lewat jabat tangan yang sama
    // dengan save manual. Permintaannya dikirim SEKARANG, di tengah engine loop dan
    // sebelum baris berikutnya dikirim, jadi player menjawabnya sebelum menjalankan
    // baris itu. Gagal = slot auto lama dibiarkan, cerita jalan terus.
    //
    // Sesi milik player terisolasi (VN-06 C2) dipotret lewat potret milik host:
    // dokumennya tidak menerima kanal lama, dan jendela utama bukan player-nya.
    const isolated = (_globalPlayerHost && typeof _globalPlayerHost.autosaveTarget === 'function')
        ? _globalPlayerHost.autosaveTarget() : null;
    const snapshot = isolated ? isolated.snapshot : engineCore.extensionStateSnapshot;
    const win = isolated ? null
        : ((typeof engineCore.getTargetWindow === 'function' && engineCore.getTargetWindow()) || _getMainWindow());
    const player = isolated ? isolated.player : (win && win.webContents);
    if (snapshot && player && snapshot.needsSnapshot(player)) {
        snapshot.request(player, () => bangunSaveData({ savedBy: 'auto' })).then((result) => {
            if (result.empty) return;
            if (!result.ok) {
                console.error(`[Save System] Autosave (${alasan || 'tanpa alasan'}) dibatalkan, slot auto tidak diubah: ` +
                    (result.captureError ? result.captureError.message : result.reason) + '.');
                return;
            }
            result.value.extensionState = result.block;
            _queueAutoWrite(result.value, alasan);
        });
        return;
    }

    // Pengambilan potretnya sendiri bisa melempar (mis. data extension dengan
    // referensi melingkar). Ditangkap DI SINI, bukan dititipkan ke pemanggil:
    // fungsi ini menjanjikan tidak pernah menjatuhkan cerita, dan janji yang
    // bergantung pada penangkap orang lain akan lepas begitu ada pemanggil kedua.
    let saveData;
    try {
        saveData = bangunSaveData({ savedBy: 'auto' });
    } catch (err) {
        console.error('[Save System] Autosave gagal memotret state:', err.message);
        return;
    }
    if (!saveData) return;
    _queueAutoWrite(saveData, alasan);
}

module.exports = {
    registerHandlers,
    autoSave,
    setGlobalPlayerHost,
    requestPlayerSave,
    loadSlotForPlayer,
    listSaveSlots,
    deleteSaveSlot,
    SLOT_AUTO,
    SLOT_QUICK,
    loadPlayerForChapter,
    normalizeLoadedState,
    resolveSavedChapterResources,
    restoreEngineStateFromSave,
    migrateSaveEnvelope,
    runtimeVersion,
    SAVE_DITOLAK,
    SAVE_SCHEMA_VERSION,
    SAVE_SCHEMA_MIN_READABLE
};
