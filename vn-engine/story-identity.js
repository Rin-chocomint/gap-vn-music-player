// ============================================================================
// Story Identity: bentuk dan pemeriksaan identitas proyek, chapter, dan entri.
// Kontrak lengkapnya ada di KONTRAK-IDENTITAS-VN.md (VN-05 A).
//
// Modul ini MURNI. Ia tidak menyentuh disk, tidak memutasi apa pun yang
// diberikan kepadanya, dan tidak pernah membuat id atas inisiatifnya sendiri.
// Pembuatan id ada di createEntryId()/createChapterId() yang harus dipanggil
// dengan sengaja, dan penulisannya urusan pemanggil.
// ============================================================================

const crypto = require('crypto');

// ============================================================================
// 1. BENTUK IDENTITAS
// Pola valid sengaja longgar, generator sengaja sempit. Yang longgar menerima
// UUID lama, id buatan kreator, dan id milik extension; yang sempit memastikan
// id yang kita buat tidak pernah tertukar dengan teks cerita.
// ============================================================================

const IDENTITY_FORMAT_VERSION = 1;

// Nama field aditif di script.json. `id` sengaja dihindari: hub scene,
// achievement, dan node extension semuanya sudah memakai `id` untuk maksud
// masing-masing, dan entri custom milik kreator sangat mungkin ikut memakainya.
const ENTRY_ID_FIELD = 'entryId';

const PROJECT_ID_PATTERN = /^[A-Za-z0-9_.:-]{8,128}$/;
const CHAPTER_ID_PATTERN = /^[A-Za-z0-9_.:-]{4,128}$/;
const ENTRY_ID_PATTERN = /^[A-Za-z0-9_.:-]{4,128}$/;

function isValidProjectId(value) {
    return typeof value === 'string' && PROJECT_ID_PATTERN.test(value);
}

function isValidChapterId(value) {
    return typeof value === 'string' && CHAPTER_ID_PATTERN.test(value);
}

function isValidEntryId(value) {
    return typeof value === 'string' && ENTRY_ID_PATTERN.test(value);
}

// Sumber acaknya dipisah supaya test bisa menyuntik urutan yang deterministik
// tanpa menambal crypto global.
function _randomHex(bytes) {
    return crypto.randomBytes(bytes).toString('hex');
}

/**
 * @param {function(number):string} [randomHex] pengganti sumber acak untuk test.
 */
function createEntryId(randomHex) {
    return 'e_' + (randomHex || _randomHex)(8);
}

function createChapterId(randomHex) {
    return 'c_' + (randomHex || _randomHex)(8);
}

// Identitas proyek memakai bentuk yang SUDAH dipakai novel-crud.js
// (createNovelInstanceId), bukan bentuk baru. Novel yang sudah ada di disk
// membawa UUID v4, dan dua generator berbeda untuk satu kunci yang sama cuma
// membuat pembaca berikutnya menebak mana yang canonical.
function createProjectId(randomUuid) {
    const make = randomUuid || (typeof crypto.randomUUID === 'function' ? crypto.randomUUID : null);
    if (make) return make();
    return `${Date.now()}-${_randomHex(8)}`;
}

// ============================================================================
// 2. REVISI KONTEN
// Bukan pengganti _revisiBerkas() di novel-crud.js, dan tidak boleh dipakai
// untuk pertanyaannya. Yang itu menjawab "byte berkas ini berubah?" dan memang
// harus peka pada indentasi. Yang di sini menjawab "ceritanya berubah?", jadi
// naskah yang cuma dirapikan formatnya wajib menghasilkan nilai yang sama.
// ============================================================================

// Kunci diurutkan rekursif supaya urutan penulisan kunci di berkas tidak
// berpengaruh. Array TIDAK diurutkan: urutan entri adalah bagian dari cerita.
//
// Objek hasilnya WAJIB tanpa prototype. `{}` punya setter `__proto__` bawaan,
// jadi `salinan[kunci] = nilai` untuk kunci bernama `__proto__` memanggil setter
// itu alih-alih membuat properti data, dan JSON.stringify tidak pernah melihatnya
// lagi. Akibatnya sebuah entri extension yang menyimpan datanya di bawah kunci
// JSON `__proto__` bisa berubah isinya tanpa mengubah revisi sama sekali: naskah
// yang sudah bergeser dinyatakan masih sama dengan save lama. Object.create(null)
// tidak punya setter itu, jadi kuncinya lolos sebagai properti data biasa.
function _canonicalize(value) {
    if (Array.isArray(value)) return value.map(_canonicalize);
    if (value && typeof value === 'object') {
        const out = Object.create(null);
        for (const key of Object.keys(value).sort()) {
            out[key] = _canonicalize(value[key]);
        }
        return out;
    }
    return value;
}

/**
 * Sidik jari isi naskah, lepas dari format berkasnya.
 *
 * Prefiks `sha256-` bukan hiasan: nilainya tersimpan di save dan mapping, dan
 * penggantian algoritma nanti tidak boleh diam-diam dibandingkan dengan nilai
 * lama yang panjangnya kebetulan sama.
 *
 * @param {Array} scriptArray isi script.json
 * @returns {string|null} null bila bukan array, karena dokumen yang rusak tidak
 *   punya revisi konten yang bermakna.
 */
function contentRevision(scriptArray) {
    if (!Array.isArray(scriptArray)) return null;
    const canonical = JSON.stringify(_canonicalize(scriptArray));
    return 'sha256-' + crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

// ============================================================================
// 3. PEMERIKSAAN IDENTITAS NASKAH
// Bentuk masalahnya sengaja sama dengan validateScript() di schema-validator.js
// ({severity, code, index, field, message}) supaya editor cuma perlu satu
// perender diagnosis, bukan dua.
// ============================================================================

/**
 * @typedef {object} IdentityIssue
 * @property {'error'|'warning'} severity
 * @property {string} code
 * @property {number} [index] posisi entri dalam array naskah
 * @property {string} [field]
 * @property {string} message kalimat untuk kreator, register pengguna
 */

function _reporter(issues) {
    return (severity, code, message, extra) => {
        issues.push(Object.assign({ severity, code, message }, extra || {}));
    };
}

/**
 * Periksa identitas entri sebuah naskah tanpa mengubahnya.
 *
 * Tidak ada id yang dibuat di sini, dan tidak ada satu pun keputusan yang
 * diambil sendiri. Naskah legacy tanpa id BUKAN naskah rusak: itu keadaan
 * normal setiap novel yang dibuat sebelum kontrak ini ada.
 *
 * @param {*} scriptArray isi script.json apa adanya
 * @returns {{status:'legacy'|'stable'|'mixed'|'invalid', valid:boolean,
 *   issues:IdentityIssue[], total:number, identified:number}}
 */
function validateScriptIdentity(scriptArray) {
    const issues = [];
    const report = _reporter(issues);

    if (!Array.isArray(scriptArray)) {
        report('error', 'ROOT_BUKAN_ARRAY',
            'Isi script.json harus berupa daftar entri (array).');
        return { status: 'invalid', valid: false, issues, total: 0, identified: 0 };
    }

    const owner = new Map();   // entryId -> indeks pertama yang memakainya
    let identified = 0;

    scriptArray.forEach((entry, index) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
            report('error', 'ENTRI_BUKAN_OBJEK',
                'Entri nomor ' + index + ' bukan objek entri, jadi ia tidak bisa membawa identitas.',
                { index });
            return;
        }

        const value = entry[ENTRY_ID_FIELD];

        if (value === undefined) {
            report('warning', 'ENTRI_TANPA_ID',
                'Entri nomor ' + index + ' belum mempunyai identitas tetap.',
                { index, field: ENTRY_ID_FIELD });
            return;
        }

        // Nilai bukan-string hampir pasti milik pihak lain: tidak ada jalur di
        // aplikasi ini yang pernah menulis angka atau objek ke situ. Menimpanya
        // dengan dugaan kepemilikan sama saja membuang data kreator.
        if (typeof value !== 'string') {
            report('error', 'ENTRY_ID_MILIK_LAIN',
                'Entri nomor ' + index + ' sudah memakai field entryId untuk keperluan lain, ' +
                'jadi identitas cerita tidak dapat dipasang di situ tanpa menghapus isinya.',
                { index, field: ENTRY_ID_FIELD });
            return;
        }

        if (!ENTRY_ID_PATTERN.test(value)) {
            report('error', 'ENTRY_ID_RUSAK',
                'Entri nomor ' + index + ' mempunyai identitas yang bentuknya tidak sah: "' + value + '".',
                { index, field: ENTRY_ID_FIELD });
            return;
        }

        identified++;
        if (owner.has(value)) {
            // Dua entri, satu identitas. Dari luar tidak ada cara mengetahui mana
            // yang asli, jadi yang benar adalah melapor, bukan memilih.
            report('error', 'ENTRY_ID_BENTROK',
                'Entri nomor ' + index + ' memakai identitas yang sama dengan entri nomor ' +
                owner.get(value) + '. Salah satunya harus diberi identitas baru secara sengaja.',
                { index, field: ENTRY_ID_FIELD });
            return;
        }
        owner.set(value, index);
    });

    const valid = !issues.some(issue => issue.severity === 'error');
    let status;
    if (!valid) status = 'invalid';
    else if (identified === 0) status = 'legacy';
    else if (identified === scriptArray.length) status = 'stable';
    else status = 'mixed';

    return { status, valid, issues, total: scriptArray.length, identified };
}

// ============================================================================
// 4. PEMERIKSAAN IDENTITAS PROYEK DAN CHAPTER
// ============================================================================

/**
 * Periksa `novel-meta.json`. Yang dibaca cuma `id`; sisanya urusan
 * validateNovelMeta() di schema-validator.js.
 */
function validateProjectIdentity(meta) {
    const issues = [];
    const report = _reporter(issues);

    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
        report('error', 'META_BUKAN_OBJEK', 'Isi novel-meta.json bukan objek.');
        return { status: 'invalid', valid: false, issues, projectId: null };
    }

    if (meta.id === undefined || meta.id === null || meta.id === '') {
        report('warning', 'PROYEK_TANPA_ID',
            'Novel ini belum mempunyai identitas tetap. Novel yang dibuat sebelum ' +
            'identitas diperkenalkan memang begitu.', { field: 'id' });
        return { status: 'legacy', valid: true, issues, projectId: null };
    }

    if (!isValidProjectId(meta.id)) {
        report('error', 'PROYEK_ID_RUSAK',
            'Identitas novel di novel-meta.json bentuknya tidak sah.', { field: 'id' });
        return { status: 'invalid', valid: false, issues, projectId: null };
    }

    return { status: 'stable', valid: true, issues, projectId: meta.id };
}

/**
 * Bentrok identitas antar-novel di satu workspace.
 *
 * Aplikasi ini tidak punya operasi duplicate maupun import novel, jadi salinan
 * selalu lahir dari kreator menyalin folder sendiri, dan dua folder ber-id sama
 * adalah keadaan yang wajar. Yang tidak wajar adalah aplikasi memilih salah satu
 * lalu memberi yang lain id baru: yang "lain" itu bisa saja backup yang sengaja
 * dibuat, dan mengganti identitasnya memutus save yang menempel padanya.
 *
 * @param {Array<{title:string, meta:object}>} novels
 */
function validateProjectIdentitySet(novels) {
    const issues = [];
    const report = _reporter(issues);
    const list = Array.isArray(novels) ? novels : [];
    const owner = new Map();   // projectId -> judul novel pertama

    list.forEach((novel) => {
        const title = (novel && novel.title) || '(tanpa nama)';
        const result = validateProjectIdentity(novel && novel.meta);
        result.issues.forEach(issue => issues.push(Object.assign({ novel: title }, issue)));
        if (!result.projectId) return;

        if (owner.has(result.projectId)) {
            report('error', 'PROYEK_ID_BENTROK',
                'Novel "' + title + '" memakai identitas yang sama dengan "' +
                owner.get(result.projectId) + '". Kalau salah satunya memang salinan baru, ' +
                'berikan identitas baru padanya dengan sengaja; kalau salah satunya backup, ' +
                'biarkan apa adanya.',
                { novel: title, field: 'id' });
            return;
        }
        owner.set(result.projectId, title);
    });

    return { valid: !issues.some(issue => issue.severity === 'error'), issues };
}

/**
 * Periksa `<chapter>/chapter-meta.json`.
 *
 * Dua izin yang berbeda dikembalikan terpisah, dan membedakannya penting.
 * `chapterId` menjawab "boleh membaca identitasnya?"; `writable` menjawab
 * "boleh menulis ulang berkasnya?". Berkas dari versi aplikasi yang lebih baru
 * tetap boleh dibaca, karena bentuk chapterId tidak berubah, tetapi TIDAK boleh
 * dirakit ulang dari sini: field yang belum dimengerti versi ini akan lenyap
 * begitu berkasnya ditulis kembali. Menggabungkan dua izin ini menjadi satu
 * boolean adalah persis cara metadata versi asing lolos ke rencana tulis.
 *
 * Berkasnya boleh belum ada; itu keadaan setiap chapter hari ini.
 */
function validateChapterIdentity(chapterMeta) {
    const issues = [];
    const report = _reporter(issues);

    if (chapterMeta === undefined || chapterMeta === null) {
        report('warning', 'CHAPTER_TANPA_ID',
            'Chapter ini belum mempunyai identitas tetap, jadi ia masih dikenali lewat nama foldernya.',
            { field: 'chapterId' });
        return { status: 'legacy', valid: true, writable: true, issues, chapterId: null };
    }

    if (typeof chapterMeta !== 'object' || Array.isArray(chapterMeta)) {
        report('error', 'CHAPTER_META_BUKAN_OBJEK', 'Isi chapter-meta.json bukan objek.');
        return { status: 'invalid', valid: false, writable: false, issues, chapterId: null };
    }

    // Versi diperiksa lebih dulu, sebelum chapterId, dan hasilnya berlaku untuk
    // KEDUA cabang di bawah. Menaruhnya sesudah guard chapterId membuat berkas
    // versi asing yang sudah punya chapterId lolos tanpa peringatan apa pun.
    let writable = true;
    const version = chapterMeta.identityFormatVersion;
    if (version !== undefined && version !== null) {
        if (!Number.isInteger(version) || version < 1) {
            // Bentuk yang tidak sah bukan sekadar kotor. Selama pemeriksaannya
            // berbunyi "angka dan lebih besar dari versi kita", nilai "99" berupa
            // string atau 1.5 berupa pecahan lolos sebagai "bukan versi baru", dan
            // itu jalan pintas melewati seluruh kebijakan kompatibilitas.
            report('error', 'CHAPTER_META_VERSI_TIDAK_SAH',
                'identityFormatVersion pada chapter-meta.json harus bilangan bulat mulai dari 1.',
                { field: 'identityFormatVersion' });
            writable = false;
        } else if (version > IDENTITY_FORMAT_VERSION) {
            report('warning', 'CHAPTER_META_VERSI_BARU',
                'chapter-meta.json dibuat versi aplikasi yang lebih baru (' + version + '). ' +
                'Identitasnya tetap terbaca, tetapi berkas ini tidak boleh ditulis ulang dari sini.',
                { field: 'identityFormatVersion' });
            writable = false;
        }
    }

    if (chapterMeta.chapterId === undefined || chapterMeta.chapterId === null || chapterMeta.chapterId === '') {
        report('warning', 'CHAPTER_TANPA_ID',
            'chapter-meta.json ada tetapi tidak menyebut chapterId.', { field: 'chapterId' });
        return { status: 'legacy', valid: issues.every(i => i.severity !== 'error'), writable,
            issues, chapterId: null };
    }

    if (!isValidChapterId(chapterMeta.chapterId)) {
        report('error', 'CHAPTER_ID_RUSAK',
            'chapterId pada chapter-meta.json bentuknya tidak sah.', { field: 'chapterId' });
        return { status: 'invalid', valid: false, writable: false, issues, chapterId: null };
    }

    return {
        status: 'stable',
        valid: issues.every(issue => issue.severity !== 'error'),
        writable,
        issues,
        chapterId: chapterMeta.chapterId
    };
}

/**
 * Bentrok chapterId DALAM SATU proyek. Lintas proyek tidak diperiksa karena
 * penyebutan chapter selalu membawa proyeknya lebih dulu.
 *
 * @param {Array<{chapter:string, meta:object|null}>} chapters
 */
function validateChapterIdentitySet(chapters) {
    const issues = [];
    const report = _reporter(issues);
    const list = Array.isArray(chapters) ? chapters : [];
    const owner = new Map();

    list.forEach((item) => {
        const name = (item && item.chapter) || '(tanpa nama)';
        const result = validateChapterIdentity(item && item.meta);
        result.issues.forEach(issue => issues.push(Object.assign({ chapter: name }, issue)));
        if (!result.chapterId) return;

        if (owner.has(result.chapterId)) {
            report('error', 'CHAPTER_ID_BENTROK',
                'Chapter "' + name + '" memakai identitas yang sama dengan "' +
                owner.get(result.chapterId) + '" dalam satu novel.',
                { chapter: name, field: 'chapterId' });
            return;
        }
        owner.set(result.chapterId, name);
    });

    return { valid: !issues.some(issue => issue.severity === 'error'), issues };
}

// ============================================================================
// 5. DUPLICATE YANG DISENGAJA
// Berbeda betul dari ENTRY_ID_BENTROK. Bentrok adalah keadaan yang ditemukan
// dan tidak dapat dipecahkan sendiri; duplicate adalah perintah kreator, dan di
// situ id baru memang jawabannya.
// ============================================================================

/**
 * @param {object} entry entri sumber, TIDAK dimutasi
 * @param {{generateEntryId?: function():string}} [options]
 */
function duplicateEntry(entry, options) {
    const opts = options || {};
    const makeId = opts.generateEntryId || (() => createEntryId());
    const copy = JSON.parse(JSON.stringify(entry));
    copy[ENTRY_ID_FIELD] = makeId();
    return copy;
}

module.exports = {
    IDENTITY_FORMAT_VERSION,
    ENTRY_ID_FIELD,
    PROJECT_ID_PATTERN,
    CHAPTER_ID_PATTERN,
    ENTRY_ID_PATTERN,
    isValidProjectId,
    isValidChapterId,
    isValidEntryId,
    createEntryId,
    createChapterId,
    createProjectId,
    contentRevision,
    validateScriptIdentity,
    validateProjectIdentity,
    validateProjectIdentitySet,
    validateChapterIdentity,
    validateChapterIdentitySet,
    duplicateEntry
};
