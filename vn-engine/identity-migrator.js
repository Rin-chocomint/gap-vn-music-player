// ============================================================================
// Identity Migrator: merencanakan pemasangan identitas tetap pada naskah lama.
// Kontraknya di KONTRAK-IDENTITAS-VN.md (VN-05 A).
//
// Modul ini TIDAK menulis apa pun dan tidak dipanggil dari mana pun di aplikasi.
// Ia menghasilkan dokumen rencana yang bisa ditinjau: kandidat naskah, mapping
// indeks lama ke identitas baru, daftar perubahan, dan diagnosis. Jalur tulisnya
// sengaja belum dipasang; paket A berhenti di rencana.
//
// Kesehatan naskah (kondisi, operator, bentuk choice) tetap urusan
// validateScript() di schema-validator.js, dan pemanggil wajib menjalankan
// keduanya. Yang TIDAK boleh dipisahkan dari sini adalah kesejajaran terjemahan:
// menentukan pasangan entri adalah pekerjaan planner sendiri, jadi lintnya
// dipanggil di sini juga. Lihat bagian 1.
// ============================================================================

const path = require('path');
const { isPathSafe, isSamePath, validatePathComponent } = require('./path-utils');
const { lintScriptParity, lintTranslationFields } = require('./translation-parity');
const {
    IDENTITY_FORMAT_VERSION,
    ENTRY_ID_FIELD,
    isValidEntryId,
    isValidChapterId,
    isValidProjectId,
    createEntryId,
    createChapterId,
    createProjectId,
    contentRevision,
    validateScriptIdentity,
    validateChapterIdentity,
    validateProjectIdentity
} = require('./story-identity');

function _reporter(issues) {
    return (severity, code, message, extra) => {
        issues.push(Object.assign({ severity, code, message }, extra || {}));
    };
}

function _copy(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

// Kode bahasa yang sah, disalin dari kontrak `_validateI18nLanguage` di
// novel-crud.js. Nilainya menjadi bagian nama berkas, jadi longgar di sini
// berarti nama berkas yang bisa menunjuk ke luar folder chapter.
const LANGUAGE_CODE_PATTERN = /^[a-z]{2,5}$/;

// ============================================================================
// 1. PERENCANAAN
// ============================================================================

/**
 * @typedef {object} MigrationSource
 * @property {Array} script isi script.json
 * @property {Object<string,Array>} [translations] script.<lang>.json per kode bahasa
 * @property {object} [projectMeta] isi novel-meta.json, kalau identitas proyek ikut direncanakan
 * @property {object} [chapterMeta] isi chapter-meta.json, kalau sudah ada
 */

// Terjemahan dipasangkan per posisi, dan panjang array yang sama TIDAK
// membuktikan pasangannya benar. Dua entri yang tertukar tempatnya, atau satu
// jump yang berubah tujuan di berkas terjemahan, tetap menghasilkan panjang yang
// sama persis. Memberi pasangan seperti itu identitas resmi justru lebih buruk
// daripada membiarkannya tanpa identitas: yang tadinya kesalahan yang masih bisa
// dilihat lint berubah menjadi hubungan yang tampak sudah disahkan.
//
// Karena itu lint parity dan allowlist produk dipanggil di sini, bukan diserahkan
// ke pemanggil. Batasnya harus dinyatakan: keduanya memeriksa STRUKTUR dan field
// nonterjemahan, bukan riwayat. Dua entri dialogue yang bentuknya sama persis dan
// pernah tertukar sebelum berkasnya sampai ke sini tidak akan tertangkap oleh
// pemeriksaan mana pun, karena memang tidak ada bukti apa pun yang tersisa.
//
// entryId dibuang dulu dari kedua sisi sebelum dilint. Tanpa itu, dokumen yang
// dasarnya sudah bermigrasi sementara terjemahannya belum akan ditolak oleh
// allowlist gara-gara field `entryId` "berbeda", padahal ketidaksamaan itulah
// yang justru sedang diperbaiki. Kecocokan id ditangani terpisah di bawah.
//
// Salinannya WAJIB tanpa prototype, dan alasannya sama persis dengan yang ada di
// _canonicalize(): `Object.assign({}, entry)` memanggil setter `__proto__` bawaan
// untuk kunci JSON bernama `__proto__`, jadi properti data itu lenyap dari salinan.
// Di sini akibatnya lebih halus daripada di hash. Yang dibuang bukan isi kandidat
// melainkan bahan pemeriksaan, jadi lint tidak pernah melihat field itu, dan
// terjemahan yang mengubahnya lolos sebagai "tidak ada bedanya". Kandidatnya
// sendiri tetap utuh, yang berarti perubahan alur milik extension diberi identitas
// resmi tanpa satu pun diagnosis.
//
// Cuma tingkat teratas yang disalin. Objek bersarang ikut lewat referensi, jadi
// `__proto__` yang berada lebih dalam memang tidak pernah tersentuh.
function _withoutEntryIds(entries) {
    return entries.map((entry) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
        const copy = Object.create(null);
        for (const key of Object.keys(entry)) {
            if (key === ENTRY_ID_FIELD) continue;
            copy[key] = entry[key];
        }
        return copy;
    });
}

/**
 * Susun rencana identitas untuk satu chapter.
 *
 * Sumbernya disalin lebih dulu dan tidak pernah disentuh sesudahnya. Yang
 * dikembalikan adalah kandidat terpisah, jadi pemanggil bisa membandingkan
 * keduanya sebelum memutuskan apa-apa.
 *
 * @param {MigrationSource} source
 * @param {{generateEntryId?:function():string, generateChapterId?:function():string,
 *   generateProjectId?:function():string}} [options] penyuntik id untuk test
 */
function planIdentityMigration(source, options) {
    const opts = options || {};
    const makeEntryId = opts.generateEntryId || (() => createEntryId());
    const makeChapterId = opts.generateChapterId || (() => createChapterId());
    const makeProjectId = opts.generateProjectId || (() => createProjectId());

    const issues = [];
    const report = _reporter(issues);
    const changes = [];

    const src = source || {};
    const sourceScript = src.script;

    const identity = validateScriptIdentity(sourceScript);
    identity.issues
        .filter(issue => issue.severity === 'error')
        .forEach(issue => issues.push(Object.assign({ scope: 'script' }, issue)));

    if (!identity.valid) {
        return {
            identityFormatVersion: IDENTITY_FORMAT_VERSION,
            status: 'tidak-aman',
            safeToApply: false,
            issues,
            changes,
            candidate: null,
            mapping: null
        };
    }

    const sourceRevision = contentRevision(sourceScript);
    const candidateScript = _copy(sourceScript);

    // Id yang SUDAH terpakai ikut dijaga supaya generator yang disuntik test (atau
    // generator yang suatu saat bocor determinismenya) tidak menghasilkan tabrakan
    // yang justru dibuat oleh migrasinya sendiri.
    const used = new Set();
    candidateScript.forEach((entry) => {
        if (entry && typeof entry === 'object' && isValidEntryId(entry[ENTRY_ID_FIELD])) {
            used.add(entry[ENTRY_ID_FIELD]);
        }
    });

    let generatorFailed = false;
    candidateScript.forEach((entry, index) => {
        if (isValidEntryId(entry[ENTRY_ID_FIELD])) return;

        const fresh = makeEntryId();
        if (!isValidEntryId(fresh)) {
            report('error', 'ID_BARU_TIDAK_SAH',
                'Identitas yang dihasilkan untuk entri nomor ' + index + ' bentuknya tidak sah.',
                { scope: 'script', index, field: ENTRY_ID_FIELD });
            generatorFailed = true;
            return;
        }
        if (used.has(fresh)) {
            report('error', 'ID_BARU_BENTROK',
                'Identitas yang dihasilkan untuk entri nomor ' + index + ' sudah dipakai entri lain.',
                { scope: 'script', index, field: ENTRY_ID_FIELD });
            generatorFailed = true;
            return;
        }
        used.add(fresh);
        entry[ENTRY_ID_FIELD] = fresh;
        changes.push({
            kind: 'ENTRY_ID_DIBUAT', scope: 'script', index,
            field: ENTRY_ID_FIELD, from: null, to: fresh
        });
    });

    // --- Terjemahan ---
    const sourceTranslations = src.translations && typeof src.translations === 'object'
        ? src.translations : {};
    const candidateTranslations = {};

    Object.keys(sourceTranslations).forEach((lang) => {
        const content = sourceTranslations[lang];
        if (!Array.isArray(content)) {
            report('error', 'TERJEMAHAN_BUKAN_ARRAY',
                'Terjemahan "' + lang + '" bukan daftar entri.', { scope: 'translation', lang });
            return;
        }

        const bareBase = _withoutEntryIds(candidateScript);
        const bareTranslation = _withoutEntryIds(content);

        const parityErrors = lintScriptParity(bareBase, bareTranslation);
        if (parityErrors.length > 0) {
            report('error', 'TERJEMAHAN_TIDAK_SEJAJAR',
                'Terjemahan "' + lang + '" tidak sejajar dengan naskah dasarnya, jadi pasangan ' +
                'entrinya tidak dapat dipastikan: ' + parityErrors.join(' '),
                { scope: 'translation', lang, details: parityErrors });
            return;
        }

        // Struktur sejajar belum berarti isinya sah. Satu jump yang berbeda di
        // berkas terjemahan benar-benar dijalankan runtime, dan pemain bahasa itu
        // pergi ke cabang cerita yang lain.
        const fieldErrors = lintTranslationFields(bareBase, bareTranslation);
        if (fieldErrors.length > 0) {
            report('error', 'TERJEMAHAN_MENGUBAH_ALUR',
                'Terjemahan "' + lang + '" mengubah field di luar teks, jadi ia bukan terjemahan ' +
                'dari entri yang sama: ' + fieldErrors.join(' '),
                { scope: 'translation', lang, details: fieldErrors });
            return;
        }

        const copy = _copy(content);
        let failed = false;
        copy.forEach((entry, index) => {
            if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
                report('error', 'TERJEMAHAN_ENTRI_BUKAN_OBJEK',
                    'Entri nomor ' + index + ' pada terjemahan "' + lang + '" bukan objek entri.',
                    { scope: 'translation', lang, index });
                failed = true;
                return;
            }
            const baseId = candidateScript[index][ENTRY_ID_FIELD];
            const existingId = entry[ENTRY_ID_FIELD];
            if (existingId === undefined) {
                entry[ENTRY_ID_FIELD] = baseId;
                changes.push({
                    kind: 'TERJEMAHAN_ID_DISALIN', scope: 'translation', lang, index,
                    field: ENTRY_ID_FIELD, from: null, to: baseId
                });
                return;
            }
            if (existingId !== baseId) {
                report('error', 'TERJEMAHAN_ID_BERBEDA',
                    'Entri nomor ' + index + ' pada terjemahan "' + lang + '" sudah membawa identitas ' +
                    'yang berbeda dari entri dasarnya. Menimpanya berarti memutuskan sendiri mana yang benar.',
                    { scope: 'translation', lang, index, field: ENTRY_ID_FIELD });
                failed = true;
            }
        });
        if (!failed) candidateTranslations[lang] = copy;
    });

    // --- Identitas chapter ---
    let candidateChapterMeta = null;
    let chapterId = null;
    const hasChapterMeta = src.chapterMeta !== undefined && src.chapterMeta !== null;
    const chapterResult = validateChapterIdentity(hasChapterMeta ? src.chapterMeta : null);
    chapterResult.issues
        .filter(issue => issue.severity === 'error')
        .forEach(issue => issues.push(Object.assign({ scope: 'chapter' }, issue)));

    if (chapterResult.status === 'invalid') {
        candidateChapterMeta = null;
    } else if (!chapterResult.writable) {
        // Izin membaca id dan izin menulis dokumen adalah dua hal berbeda, dan di
        // sinilah bedanya menentukan. Berkas dari versi yang lebih baru tetap
        // memberikan chapterId-nya, tetapi seluruh rencana dibatalkan: versi itu
        // sangat mungkin punya skema identitasnya sendiri, dan menambahkan entryId
        // versi ini ke naskahnya berarti dua skema saling menimpa di satu chapter.
        chapterId = chapterResult.chapterId;
        report('error', 'CHAPTER_META_TAK_BOLEH_DITULIS',
            'chapter-meta.json chapter ini tidak boleh ditulis ulang oleh versi aplikasi ini, ' +
            'jadi identitasnya tidak dapat dimigrasikan dari sini. Identitas yang sudah ada tetap ' +
            'terbaca dan tidak diubah.',
            { scope: 'chapter', field: 'identityFormatVersion' });
    } else if (chapterResult.chapterId) {
        chapterId = chapterResult.chapterId;
        candidateChapterMeta = _copy(src.chapterMeta);
    } else {
        const fresh = makeChapterId();
        if (!isValidChapterId(fresh)) {
            report('error', 'ID_BARU_TIDAK_SAH',
                'Identitas chapter yang dihasilkan bentuknya tidak sah.',
                { scope: 'chapter', field: 'chapterId' });
            generatorFailed = true;
        } else {
            chapterId = fresh;
            candidateChapterMeta = Object.assign(
                {},
                hasChapterMeta ? _copy(src.chapterMeta) : {},
                { identityFormatVersion: IDENTITY_FORMAT_VERSION, chapterId: fresh }
            );
            changes.push({
                kind: 'CHAPTER_ID_DIBUAT', scope: 'chapter',
                field: 'chapterId', from: null, to: fresh
            });
        }
    }

    // --- Identitas proyek ---
    // Tidak menyertakan projectMeta berarti "identitas proyek bukan bagian rencana
    // ini", bukan "proyeknya tidak punya identitas".
    let candidateProjectMeta;
    let projectId = null;
    if (src.projectMeta !== undefined && src.projectMeta !== null) {
        const projectResult = validateProjectIdentity(src.projectMeta);
        projectResult.issues
            .filter(issue => issue.severity === 'error')
            .forEach(issue => issues.push(Object.assign({ scope: 'project' }, issue)));

        if (projectResult.status === 'invalid') {
            candidateProjectMeta = null;
        } else if (projectResult.projectId) {
            projectId = projectResult.projectId;
            candidateProjectMeta = _copy(src.projectMeta);
        } else {
            const fresh = makeProjectId();
            if (!isValidProjectId(fresh)) {
                report('error', 'ID_BARU_TIDAK_SAH',
                    'Identitas novel yang dihasilkan bentuknya tidak sah.',
                    { scope: 'project', field: 'id' });
                generatorFailed = true;
            } else {
                projectId = fresh;
                candidateProjectMeta = Object.assign({}, _copy(src.projectMeta), { id: fresh });
                changes.push({
                    kind: 'PROYEK_ID_DIBUAT', scope: 'project',
                    field: 'id', from: null, to: fresh
                });
            }
        }
    }

    const hasError = issues.some(issue => issue.severity === 'error');
    const safeToApply = !hasError && !generatorFailed && changes.length > 0;
    let status;
    if (hasError || generatorFailed) status = 'tidak-aman';
    else if (changes.length === 0) status = 'tidak-perlu';
    else status = 'siap';

    const mapping = hasError ? null : {
        identityFormatVersion: IDENTITY_FORMAT_VERSION,
        chapterId,
        projectId,
        sourceRevision,
        candidateRevision: contentRevision(candidateScript),
        entries: candidateScript.map((entry, index) => ({
            index,
            entryId: entry[ENTRY_ID_FIELD],
            type: typeof entry.type === 'string' ? entry.type : null
        }))
    };

    return {
        identityFormatVersion: IDENTITY_FORMAT_VERSION,
        status,
        safeToApply,
        issues,
        changes,
        candidate: {
            script: candidateScript,
            translations: candidateTranslations,
            chapterMeta: candidateChapterMeta,
            projectMeta: candidateProjectMeta
        },
        mapping
    };
}

// ============================================================================
// 2. MAPPING POSISI SAVE
// Bagian yang paling gampang diklaim berlebihan. Mapping cuma menjawab "kalau
// naskahnya masih persis yang dilihat saat rencana dibuat, indeks sekian itu
// entri yang mana". Ia TIDAK menjawab apakah save lama masih menunjuk entri yang
// dimaksud pemain, dan save legacy tidak menyimpan revisi apa pun untuk dicek.
// ============================================================================

function _resolvePosition(mapping, index) {
    const total = mapping.entries.length;
    if (!Number.isInteger(index) || index < 0) {
        return { kind: 'invalid', index };
    }
    // Indeks tepat sama dengan panjang dokumen BUKAN kesalahan: itu keadaan akhir
    // chapter yang memang dicapai runtime (currentVNIndex >= panjang skrip lalu
    // sinyal end-of-chapter). Titik kembali call yang menunjuk ke situ juga sah,
    // karena isinya currentVNIndex + 1.
    if (index === total) {
        return { kind: 'end-of-chapter', index };
    }
    if (index > total) {
        return { kind: 'out-of-range', index };
    }
    const entry = mapping.entries[index];
    return { kind: 'entry', index, entryId: entry.entryId, type: entry.type };
}

/**
 * Petakan posisi-posisi yang tersimpan dalam sebuah save ke identitas entri.
 *
 * @param {object} mapping hasil planIdentityMigration().mapping
 * @param {object} save bentuk save_slot_*.json:
 *   {index, contentRevision?, state:{callStack, pendingJump}}
 * @returns {{confidence:string, reason:string, complete:boolean, current:object|null,
 *   callStack:Array, pendingChoice:object|null, pendingJump:object|null, issues:Array}}
 *   `complete` berarti seluruh posisi dalam save ini sudah terpetakan. Rencana
 *   pemulihan tidak boleh dinyatakan siap selama nilainya false.
 */
function mapSavedPosition(mapping, save) {
    const issues = [];
    const report = _reporter(issues);

    if (!mapping || !Array.isArray(mapping.entries)) {
        report('error', 'MAPPING_TIDAK_SAH', 'Mapping identitas tidak tersedia atau bentuknya salah.');
        return { confidence: 'unverified', reason: 'mapping-tidak-sah', complete: false,
            current: null, callStack: [], pendingChoice: null, pendingJump: null, issues };
    }

    const data = save || {};
    let confidence;
    let reason;
    if (typeof data.contentRevision !== 'string' || !data.contentRevision) {
        confidence = 'unverified';
        reason = 'tanpa-revisi';
        report('warning', 'SAVE_TANPA_REVISI',
            'Save ini tidak menyebut revisi naskah, jadi tidak ada cara membuktikan naskahnya ' +
            'belum diedit sejak save dibuat. Padanan di bawah perlu konfirmasi sebelum dipakai.');
    } else if (data.contentRevision !== mapping.sourceRevision) {
        confidence = 'unverified';
        reason = 'revisi-berbeda';
        report('warning', 'SAVE_REVISI_BERBEDA',
            'Naskah sudah berubah sejak save ini dibuat. Padanan indeks ke identitas tidak dapat ' +
            'dipastikan, dan menebaknya dari kemiripan teks bukan pilihan.');
    } else {
        confidence = 'verified';
        reason = 'revisi-cocok';
    }

    const current = _resolvePosition(mapping, data.index);
    if (current.kind === 'invalid' || current.kind === 'out-of-range') {
        report('error', 'POSISI_DI_LUAR_DOKUMEN',
            'Posisi tersimpan (' + JSON.stringify(data.index) + ') tidak ada dalam naskah ini.',
            { field: 'index' });
    }

    // Bentuk `state` dan `callStack` mengikuti reader save apa adanya
    // (_periksaEnvelopeSave di save-system.js): tidak ada berarti sah, ada tetapi
    // bentuknya salah berarti rusak. Bedanya penting. Fallback diam-diam
    // `Array.isArray(x) ? x : []` mengubah stack yang tidak terbaca menjadi stack
    // kosong yang tampak sehat, lalu hasilnya menyatakan seluruh posisi sudah
    // terpetakan padahal sumbernya barusan dibuang.
    let state = {};
    if (data.state !== undefined && data.state !== null) {
        if (typeof data.state !== 'object' || Array.isArray(data.state)) {
            report('error', 'STATE_RUSAK',
                'State cerita di dalam save bentuknya bukan objek.', { field: 'state' });
        } else {
            state = data.state;
        }
    }

    let callStack = [];
    const rawStack = state.callStack;
    if (rawStack !== undefined && rawStack !== null) {
        if (!Array.isArray(rawStack)) {
            report('error', 'CALL_STACK_RUSAK',
                'Call stack di dalam save bukan daftar titik kembali, jadi tidak ada yang bisa dipetakan ' +
                'darinya. Ini berbeda dari stack kosong, yang memang sah.',
                { field: 'state.callStack' });
        } else {
            callStack = rawStack.map((point, depth) => {
                const result = _resolvePosition(mapping, point);
                if (result.kind === 'invalid' || result.kind === 'out-of-range') {
                    report('error', 'TITIK_KEMBALI_DI_LUAR_DOKUMEN',
                        'Titik kembali ke-' + depth + ' (' + JSON.stringify(point) +
                        ') tidak ada dalam naskah ini.',
                        { field: 'state.callStack[' + depth + ']' });
                }
                return Object.assign({ depth }, result);
            });
        }
    }

    // Indeks yang menunjuk entri choice PUNYA DUA ARTI, dan membedakannya tidak
    // bisa ditunda ke paket lain.
    //
    // Arti pertama: pilihannya belum dijawab. Token pilihan hidup di modul core
    // dan mati bersama sesinya, jadi yang tersisa di save memang cuma posisinya.
    //
    // Arti kedua: pilihannya SUDAH dijawab. Untuk choice ber-autoDialogue,
    // handler `vn-engine:choice-made` menaruh tujuan yang belum dikomit di
    // `state.pendingJump` lalu berhenti di entri yang sama supaya teks pilihannya
    // sempat ditampilkan. Indeksnya tidak bergerak sedikit pun. Kalau pendingJump
    // diabaikan, dua save yang keadaannya benar-benar berbeda dipetakan menjadi
    // hasil yang identik, dan pemulihan berbasis mapping ini akan mengembalikan
    // pemain ke pilihan yang sebenarnya sudah ia jawab.
    //
    // Targetnya nama label/phase, dan penerjemahannya menjadi identitas entri
    // adalah pekerjaan resolver VN-05 B. Yang benar di sini bukan menebaknya dan
    // bukan pula membuangnya, melainkan membawanya apa adanya sambil mengaku
    // belum terpetakan.
    const rawPendingJump = state.pendingJump;
    let pendingJump = null;
    let pendingChoice = null;

    if (rawPendingJump === undefined || rawPendingJump === null) {
        if (current.kind === 'entry' && current.type === 'choice') {
            pendingChoice = { index: current.index, entryId: current.entryId };
        }
    } else if (typeof rawPendingJump !== 'string') {
        report('error', 'PENDING_JUMP_RUSAK',
            'Tujuan lompatan tertunda di dalam save bentuknya bukan teks.',
            { field: 'state.pendingJump' });
    } else if (rawPendingJump === '') {
        // Teks kosong BUKAN nilai rusak, dan memperlakukannya begitu berarti
        // menyebut save yang sah sebagai korup. `commitChoiceTarget()` melompat
        // hanya untuk string tak kosong; selain itu ia menaikkan indeks satu. Jadi
        // pilihan ber-autoDialogue yang opsinya tidak punya tujuan menyimpan ""
        // di sini, dan artinya persis: pilihan sudah dijawab, kelanjutannya linear.
        // Itu keadaan yang justru terpetakan penuh, tidak perlu resolver mana pun.
        pendingJump = {
            target: '',
            resolution: 'kelanjutan-linear',
            next: current.kind === 'entry' ? _resolvePosition(mapping, current.index + 1) : null
        };
    } else {
        pendingJump = { target: rawPendingJump, resolution: 'belum-dipetakan' };
        report('warning', 'PENDING_JUMP_BELUM_DIPETAKAN',
            'Save ini memegang tujuan lompatan "' + rawPendingJump + '" yang sudah dipilih pemain ' +
            'tetapi belum dijalankan. Penerjemahan nama target menjadi identitas entri belum ada ' +
            'di paket ini, jadi posisinya belum terpetakan seluruhnya.',
            { field: 'state.pendingJump' });
    }

    const complete = !issues.some(issue =>
        issue.severity === 'error' || issue.code === 'PENDING_JUMP_BELUM_DIPETAKAN');

    return { confidence, reason, complete, current, callStack, pendingChoice, pendingJump, issues };
}

// ============================================================================
// 3. RENCANA APPLY
// Dokumen rencana, bukan eksekutor. Tidak ada satu pun pemanggil di aplikasi.
//
// Pemeriksaan path di sini LEKSIKAL, dan itu memang batasnya. Symlink, junction,
// realpath, kepemilikan folder backup, dan revisi pada saat commit tetap urusan
// executor kelak. Yang bisa dijamin dari modul murni adalah rencananya sendiri
// tidak menyuruh menimpa sumber, menulis ke luar chapter, atau menabrakkan dua
// berkas ke satu sasaran.
// ============================================================================

const SCRIPT_FILE = 'script.json';
const CHAPTER_META_FILE = 'chapter-meta.json';
const PROJECT_META_FILE = 'novel-meta.json';

function _translationFileName(lang) {
    return 'script.' + lang + '.json';
}

/**
 * Rakit rencana penerapan dari hasil planIdentityMigration().
 *
 * @param {object} plan hasil planIdentityMigration()
 * @param {object} context lokasi dan revisi disk yang DIBACA PEMANGGIL:
 *   {chapterDir, novelDir, backupDir, sourceDiskRevisions: {<nama berkas>: sha|null}}
 */
function buildApplyPlan(plan, context) {
    const issues = [];
    const report = _reporter(issues);
    const ctx = context || {};
    const sourceRevisions = ctx.sourceDiskRevisions || {};

    const empty = () => ({
        identityFormatVersion: IDENTITY_FORMAT_VERSION, safeToApply: false,
        chapterId: null, sourceRevision: null,
        preconditions: [], backups: [], writes: [], recovery: [], issues
    });

    if (!plan || !plan.candidate) {
        report('error', 'RENCANA_TIDAK_SAH', 'Rencana migrasi tidak menghasilkan kandidat.');
        return empty();
    }
    if (!plan.safeToApply) {
        report('error', 'RENCANA_BELUM_AMAN',
            'Rencana ini belum dinyatakan aman diterapkan, jadi tidak ada langkah tulis yang dirakit.');
        return empty();
    }
    if (!ctx.chapterDir) {
        report('error', 'KONTEKS_TIDAK_LENGKAP', 'Rencana apply membutuhkan lokasi folder chapter.');
        return empty();
    }
    // Akar novel WAJIB, bukan cuma saat novel-meta.json ikut ditulis.
    //
    // Jaminan "backup tidak berada di dalam novel" tidak bisa diberikan tanpa tahu
    // di mana novelnya berakhir. Selama novelDir opsional, konteks chapterDir
    // `<Novel>/Bab` dengan backupDir `<Novel>` melewati pemeriksaan itu tanpa
    // dijalankan sama sekali, dan rencananya menyebut dirinya aman sambil
    // mencadangkan ke dalam novel yang sedang dimigrasikan.
    //
    // Akarnya tidak boleh ditebak dari induk chapterDir: side story tinggal satu
    // tingkat lebih dalam (`<Novel>/SideStories/<nama>`), jadi tebakan itu akan
    // menyebut `<Novel>/SideStories` sebagai akar novel dan justru menyatakan
    // backup di dalam novel sebagai aman.
    if (!ctx.novelDir) {
        report('error', 'KONTEKS_TIDAK_LENGKAP',
            'Rencana apply membutuhkan akar novel. Tanpa itu, jaminan bahwa backup berada di luar ' +
            'novel tidak dapat diberikan.');
        return empty();
    }
    if (!isPathSafe(ctx.chapterDir, ctx.novelDir)) {
        report('error', 'CHAPTER_DI_LUAR_NOVEL',
            'Folder chapter tidak berada di dalam akar novel yang diberikan, jadi konteksnya ambigu.',
            { chapterDir: ctx.chapterDir, novelDir: ctx.novelDir });
        return empty();
    }

    const preconditions = [];
    const backups = [];
    const writes = [];

    // --- Susun daftar berkas, tolak nama yang tidak sah sebelum menjadi path ---
    const files = [];

    function addFile(entry) {
        // Satu komponen nama berkas, bukan path. Guard yang sama dipakai seluruh
        // handler IPC; menuliskan varian sendiri di sini persis cara `en/../..`
        // berubah menjadi berkas di luar chapter.
        try {
            validatePathComponent(entry.file, 'Nama berkas rencana migrasi');
        } catch (err) {
            report('error', 'NAMA_BERKAS_TIDAK_SAH',
                'Rencana menghasilkan nama berkas yang tidak sah: "' + entry.file + '".',
                { file: entry.file });
            return;
        }
        const base = entry.kind === 'project-meta' ? ctx.novelDir : ctx.chapterDir;
        const target = path.join(base, entry.file);
        if (!isPathSafe(target, base)) {
            report('error', 'TARGET_DI_LUAR_FOLDER',
                'Rencana menghasilkan target di luar folder yang diizinkan: "' + target + '".',
                { file: entry.file });
            return;
        }
        files.push(Object.assign({ target }, entry));
    }

    addFile({ file: SCRIPT_FILE, kind: 'script', content: plan.candidate.script, mustExist: true });

    Object.keys(plan.candidate.translations || {}).sort().forEach((lang) => {
        if (!LANGUAGE_CODE_PATTERN.test(lang)) {
            report('error', 'KODE_BAHASA_TIDAK_SAH',
                'Kode bahasa "' + lang + '" tidak sah. Gunakan 2-5 huruf kecil (contoh: en, ja, fr).',
                { lang });
            return;
        }
        addFile({
            file: _translationFileName(lang), kind: 'translation', lang,
            content: plan.candidate.translations[lang], mustExist: true
        });
    });

    // Urutannya bukan selera. Naskah dan terjemahan lebih dulu, chapter-meta.json
    // paling akhir dari sisi chapter: berkas itulah penanda "chapter ini sudah
    // bermigrasi", dan penanda yang ditulis sebelum isinya adalah penanda yang
    // berbohong kalau penulisan berikutnya gagal.
    if (plan.candidate.chapterMeta) {
        const existedBefore = Object.prototype.hasOwnProperty.call(sourceRevisions, CHAPTER_META_FILE)
            && sourceRevisions[CHAPTER_META_FILE] !== null;
        addFile({
            file: CHAPTER_META_FILE, kind: 'chapter-meta',
            content: plan.candidate.chapterMeta, mustExist: existedBefore
        });
    }
    if (plan.candidate.projectMeta) {
        addFile({
            file: PROJECT_META_FILE, kind: 'project-meta',
            content: plan.candidate.projectMeta, mustExist: true
        });
    }

    // --- Backup harus benar-benar terpisah dari yang dicadangkannya ---
    if (!ctx.backupDir) {
        report('error', 'BACKUP_TIDAK_DITENTUKAN',
            'Rencana menyentuh naskah kreator, jadi lokasi backup wajib ditentukan lebih dulu.');
    } else {
        // Backup di dalam folder chapter atau folder novel bukan backup. Yang
        // paling gampang terjadi: backupDir disamakan dengan chapterDir, sehingga
        // backupPath script.json PERSIS target tulisnya. Recovery lalu membaca
        // berkas yang barusan ditimpa sebagai "salinan lama", dan kegagalan di
        // tengah tidak bisa dibalik sama sekali.
        if (isPathSafe(ctx.backupDir, ctx.chapterDir)) {
            report('error', 'BACKUP_DI_DALAM_SUMBER',
                'Folder backup berada di dalam folder chapter yang sedang dimigrasikan.',
                { backupDir: ctx.backupDir });
        } else if (isPathSafe(ctx.backupDir, ctx.novelDir)) {
            report('error', 'BACKUP_DI_DALAM_SUMBER',
                'Folder backup berada di dalam folder novel yang sedang dimigrasikan.',
                { backupDir: ctx.backupDir });
        }
    }

    files.forEach((file, order) => {
        const revision = Object.prototype.hasOwnProperty.call(sourceRevisions, file.file)
            ? sourceRevisions[file.file] : undefined;
        if (revision === undefined) {
            report('error', 'REVISI_SUMBER_TIDAK_DISERTAKAN',
                'Rencana tidak dapat menjamin apa pun tentang "' + file.file + '" karena revisi ' +
                'berkas itu saat rencana dibuat tidak disertakan.', { file: file.file });
        }
        preconditions.push({
            file: file.file,
            path: file.target,
            mustExist: file.mustExist,
            expectedDiskRevision: revision === undefined ? null : revision
        });

        if (file.mustExist && ctx.backupDir) {
            // Nama berkas dipakai apa adanya. Dulu separatornya diganti `__`, dan
            // itu diam-diam bisa memetakan dua nama berbeda ke satu berkas backup.
            // Sekarang nama yang bisa memuat separator sudah ditolak di addFile(),
            // jadi tidak ada yang perlu disamarkan.
            const backupPath = path.join(ctx.backupDir, file.file);
            if (isSamePath(backupPath, file.target)) {
                report('error', 'BACKUP_MENIMPA_SUMBER',
                    'Salinan cadangan "' + file.file + '" menunjuk berkas yang sama dengan target tulisnya.',
                    { file: file.file });
            }
            backups.push({ file: file.file, path: file.target, backupPath });
        }

        writes.push({
            order, file: file.file, path: file.target,
            kind: file.kind, lang: file.lang, content: file.content
        });
    });

    // Dua langkah tulis yang bermuara ke satu berkas berarti salah satunya hilang
    // tanpa suara, dan rencana yang isinya saling menimpa tidak bisa ditinjau.
    writes.forEach((a, i) => {
        for (let j = i + 1; j < writes.length; j++) {
            if (isSamePath(a.path, writes[j].path)) {
                report('error', 'TARGET_BERTABRAKAN',
                    'Dua langkah tulis menunjuk berkas yang sama: "' + a.file + '" dan "' +
                    writes[j].file + '".', { file: a.file });
            }
        }
    });
    backups.forEach((a, i) => {
        for (let j = i + 1; j < backups.length; j++) {
            if (isSamePath(a.backupPath, backups[j].backupPath)) {
                report('error', 'BACKUP_BERTABRAKAN',
                    'Dua berkas dicadangkan ke lokasi yang sama: "' + a.file + '" dan "' +
                    backups[j].file + '".', { file: a.file });
            }
        }
    });

    // atomicWriteFileSync menjamin SATU berkas tidak pernah setengah tertulis. Ia
    // tidak menjamin apa pun tentang lima berkas. Gagal di berkas ketiga
    // meninggalkan sebagian chapter ber-id dan sebagian tidak, dan itu keadaan yang
    // harus bisa dibalik langkah demi langkah, dari yang paling akhir ditulis.
    const recovery = writes.slice().reverse().map((write, order) => {
        const backup = backups.find(b => b.file === write.file) || null;
        return {
            order,
            file: write.file,
            path: write.path,
            action: backup ? 'kembalikan-dari-backup' : 'hapus-berkas-baru',
            backupPath: backup ? backup.backupPath : null
        };
    });

    const hasError = issues.some(issue => issue.severity === 'error');

    return {
        identityFormatVersion: IDENTITY_FORMAT_VERSION,
        safeToApply: !hasError,
        chapterId: plan.mapping ? plan.mapping.chapterId : null,
        sourceRevision: plan.mapping ? plan.mapping.sourceRevision : null,
        preconditions,
        backups,
        writes,
        recovery,
        issues
    };
}

/**
 * Bandingkan prasyarat rencana dengan keadaan disk SEKARANG.
 *
 * Rencana yang dibuat lima menit lalu bukan izin menulis sekarang. Satu berkas
 * yang bergeser menggugurkan seluruh rencana, bukan cuma langkahnya sendiri:
 * naskah dan terjemahan harus berakhir dengan identitas yang sejajar, dan
 * menerapkan sebagian dari rencana yang basi justru memisahkan keduanya.
 *
 * @param {object} applyPlan hasil buildApplyPlan()
 * @param {Object<string,string|null>} currentRevisions revisi disk saat ini per nama berkas,
 *   null berarti berkasnya tidak ada
 */
function checkApplyPreconditions(applyPlan, currentRevisions) {
    const issues = [];
    const report = _reporter(issues);
    const now = currentRevisions || {};

    if (!applyPlan || !Array.isArray(applyPlan.preconditions) || applyPlan.preconditions.length === 0) {
        report('error', 'PRASYARAT_KOSONG', 'Rencana ini tidak menyebut prasyarat apa pun.');
        return { ok: false, issues };
    }
    if (applyPlan.safeToApply === false) {
        report('error', 'RENCANA_BELUM_AMAN',
            'Rencana ini sendiri belum dinyatakan aman, jadi keadaan disk tidak perlu diperiksa.');
        return { ok: false, issues };
    }

    applyPlan.preconditions.forEach((requirement) => {
        const value = Object.prototype.hasOwnProperty.call(now, requirement.file)
            ? now[requirement.file] : undefined;

        if (value === undefined) {
            report('error', 'REVISI_SEKARANG_TIDAK_DIBACA',
                'Keadaan "' + requirement.file + '" di disk tidak dibaca, jadi rencana ini tidak dapat ' +
                'dinyatakan masih berlaku.', { file: requirement.file });
            return;
        }

        if (requirement.mustExist) {
            if (value === null) {
                report('error', 'BERKAS_SUMBER_HILANG',
                    'Berkas "' + requirement.file + '" sudah tidak ada sejak rencana dibuat.',
                    { file: requirement.file });
                return;
            }
            if (value !== requirement.expectedDiskRevision) {
                report('error', 'SUMBER_BERUBAH',
                    'Berkas "' + requirement.file + '" sudah berubah sejak rencana dibuat. Susun ulang ' +
                    'rencananya dari isi yang sekarang.', { file: requirement.file });
            }
            return;
        }

        // Berkas yang direncanakan DIBUAT tidak boleh sudah ada: kalau ia muncul
        // di antara rencana dan penerapan, ada penulis lain yang tidak diketahui,
        // dan menimpanya berarti membuang keputusan orang itu.
        if (value !== null) {
            report('error', 'BERKAS_BARU_SUDAH_ADA',
                'Berkas "' + requirement.file + '" sudah dibuat pihak lain sejak rencana dibuat.',
                { file: requirement.file });
        }
    });

    return { ok: !issues.some(issue => issue.severity === 'error'), issues };
}

module.exports = {
    planIdentityMigration,
    mapSavedPosition,
    buildApplyPlan,
    checkApplyPreconditions
};
