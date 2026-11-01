// ============================================================================
// Penerapan identitas chapter lama (VN-05 C7): penyusun transaksinya. Berkas ini
// sendiri tidak memasang IPC; pintu editornya (C8) ada di rename-editor-ipc.js dan
// cuma memanggil renameOperations.
//
// Berkas ini menjembatani tiga hal yang sudah ada, tanpa menyalin satu pun:
//
//   1. Pembaca bahan dan penyusun rencana C6 (identity-setup-preview.js). Lock
//      chapter, resolver, akar fisik, validateScript, dan planIdentityMigration
//      paket A dipakai apa adanya.
//   2. Gerbang yang memang khusus penerapan, karena di sinilah id calon menjadi
//      resmi: identitas novel wajib sudah ada, keunikan yang belum terpastikan
//      bukan "unik", dan kandidat lewat gerbang produk sekali lagi karena yang
//      ditulis nanti BYTE-nya, bukan rencananya.
//   3. Executor transaksi chapter (rename-executor.js 4.12): jurnal, backup,
//      receipt, discovery, dan recovery yang sama dengan rename. Sesi, handle,
//      umur, dan pemilik dokumen dipegang rename-operations.js bagian 7.
//
// Batas yang disengaja: novel-meta.json harus SUDAH menyimpan projectId sah.
// Penulis novel-meta.json (rename novel, onboarding, update meta) belum memakai
// koordinator chapter, dan menerbitkan id proyek dari lock satu chapter berarti
// dua chapter di novel legacy yang sama bisa menerbitkan dua id yang berbeda.
// Novel tanpa id ditolak dengan diagnosis; menyiapkannya pekerjaan terpisah.
// ============================================================================

const { composePreview, listedIssues } = require('./identity-setup-preview');
const { validateScript } = require('./schema-validator');
const { lintScriptParity, lintTranslationFields } = require('./translation-parity');
const {
    validateScriptIdentity,
    validateChapterIdentity,
    validateChapterIdentitySet,
    validateProjectIdentity
} = require('./story-identity');

const SCRIPT_FILE = 'script.json';
const CHAPTER_META_FILE = 'chapter-meta.json';

// Peringatan pratinjau yang menjadi penolakan di sini. Pratinjau boleh jujur
// mengaku belum memeriksa; penerapan menjadikan id resmi, dan "belum diperiksa"
// bukan bukti tidak ada yang memakainya.
const UNVERIFIED_UNIQUENESS = ['KEUNIKAN_ID_NOVEL_TIDAK_TERPASTIKAN', 'KEUNIKAN_ID_CHAPTER_TIDAK_TERPASTIKAN'];

function problem(code, message, extra) {
    return Object.assign({ severity: 'error', code, message }, extra || {});
}

function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isError(item) {
    return !!item && item.severity === 'error';
}

function promoted(item) {
    return UNVERIFIED_UNIQUENESS.includes(item.code) ? Object.assign({}, item, { severity: 'error' }) : item;
}

// Bentuk serialisasi yang sama dengan save-script-content, i18n:save-translation,
// dan executor rename. Konsekuensinya juga sama: berkas yang tersimpan dengan
// indentasi lain ikut diformat ulang, dan revisi byte di receipt mencatatnya.
function serialize(value) {
    return Buffer.from(JSON.stringify(value, null, 2), 'utf8');
}

function translationLanguages(files) {
    return files.filter(file => file.kind === 'translation').map(file => file.lang).sort();
}

function documentFile(role, lang) {
    if (role === 'source') return SCRIPT_FILE;
    if (role === 'chapter-meta') return CHAPTER_META_FILE;
    return 'script.' + lang + '.json';
}

// ============================================================================
// 1. GERBANG PENERAPAN
// ============================================================================

// Kandidat dijalankan lewat gerbang produk lagi, persis seperti kandidat rename.
// Planner sudah memeriksanya, tetapi yang menerima berkas ini nanti adalah
// validator, lint parity, dan pembaca identitas yang sama.
function candidateIssues(plan, material) {
    const issues = [];
    const candidate = plan.candidate;
    validateScript(candidate.script).issues.filter(isError).forEach((item) => {
        issues.push(Object.assign({}, item, { scope: 'script', message: 'Kandidat script.json: ' + item.message }));
    });
    if (validateScriptIdentity(candidate.script).status !== 'stable') {
        issues.push(problem('KANDIDAT_IDENTITAS_TIDAK_LENGKAP',
            'Kandidat script.json masih memuat entri tanpa identitas yang sah.', { scope: 'script' }));
    }
    translationLanguages(material.files).forEach((lang) => {
        const translation = candidate.translations[lang];
        if (!Array.isArray(translation)) {
            issues.push(problem('KANDIDAT_BAHASA_HILANG',
                'Kandidat terjemahan "' + lang + '" tidak ada di rencana.', { scope: 'translation', lang }));
            return;
        }
        validateScript(translation).issues.filter(isError).forEach((item) => {
            issues.push(Object.assign({}, item, { scope: 'translation', lang,
                message: 'Kandidat terjemahan "' + lang + '": ' + item.message }));
        });
        const parity = lintScriptParity(candidate.script, translation)
            .concat(lintTranslationFields(candidate.script, translation));
        if (parity.length > 0) {
            issues.push(problem('KANDIDAT_TIDAK_SEJAJAR',
                'Kandidat terjemahan "' + lang + '" tidak sejajar dengan kandidat dasarnya: ' + parity.join(' '),
                { scope: 'translation', lang }));
        }
    });
    const chapter = validateChapterIdentity(candidate.chapterMeta);
    if (!isPlainObject(candidate.chapterMeta) || !chapter.chapterId || chapter.writable !== true) {
        issues.push(problem('KANDIDAT_CHAPTER_META_TIDAK_SAH',
            'Kandidat chapter-meta.json tidak menyimpan chapterId yang sah dan boleh ditulis versi ini.',
            { scope: 'chapter' }));
    }
    return issues;
}

// chapterId (lama maupun calon) terhadap chapter lain di novel yang sama. Indeks
// dibaca pembaca C6 di bawah batas fisik yang sama dengan pemindaian novel saudara.
// Bentrok antar-chapter LAIN bukan urusan chapter ini, jadi yang dinilai cuma
// chapter yang memakai id yang sama dengan id kita.
function chapterIdIssues(material, chapterId, chapterLabel) {
    const index = material.chapterIndex;
    if (!index) {
        return [problem('KEUNIKAN_ID_CHAPTER_TIDAK_TERPASTIKAN',
            'Daftar chapter lain tidak dibaca, jadi keunikan identitas chapter ini belum dipastikan.',
            { scope: 'chapter' })];
    }
    const issues = index.issues.map(promoted);
    const same = index.entries.filter(entry => entry.chapterId === chapterId);
    if (same.length > 0) {
        validateChapterIdentitySet([{ chapter: chapterLabel, meta: { chapterId } }]
            .concat(same.map(entry => ({ chapter: entry.chapter, meta: entry.meta })))).issues
            .filter(item => item.code === 'CHAPTER_ID_BENTROK')
            .forEach(item => issues.push(Object.assign({ scope: 'chapter' }, item)));
    }
    return issues;
}

/**
 * Nilai rencana C6 untuk penerapan, lalu tentukan dokumen yang berubah beserta
 * byte kandidatnya. Dokumen yang tidak berubah TIDAK ditulis; mereka tetap bahan
 * baca-saja yang revisinya diperiksa ulang saat apply.
 */
function assess(material, composed, chapterLabel) {
    const issues = composed.issues.map(promoted);
    const plan = composed.plan;
    const projectFile = material.files.find(file => file.kind === 'project-meta');
    const projectMeta = material.documents.projectMeta;
    const project = isPlainObject(projectMeta) ? validateProjectIdentity(projectMeta) : null;
    if ((projectFile && projectFile.state === 'absent') || (project && project.status === 'legacy')) {
        issues.push(problem('IDENTITAS_NOVEL_BELUM_ADA',
            'Novel ini belum menyimpan identitas tetap di novel-meta.json. Penyiapan identitas novel ' +
            'belum tersedia pada versi ini, jadi identitas chapter-nya juga belum diterapkan.',
            { scope: 'project' }));
    }

    const result = { issues, documents: [], projectId: project ? project.projectId : null, chapterId: null };
    if (!plan || !plan.candidate || issues.some(isError)) return result;

    const candidate = plan.candidate;
    candidateIssues(plan, material).forEach(item => issues.push(item));
    const chapterId = isPlainObject(candidate.chapterMeta) ? candidate.chapterMeta.chapterId : null;
    if (typeof chapterId === 'string') {
        result.chapterId = chapterId;
        chapterIdIssues(material, chapterId, chapterLabel).forEach(item => issues.push(item));
    }
    if (issues.some(isError)) return result;

    const fileOf = name => material.files.find(file => file.file === name);
    const add = (role, lang, content) => {
        const file = fileOf(documentFile(role, lang));
        result.documents.push({
            role, lang,
            file: documentFile(role, lang),
            sourceByteRevision: file && file.state === 'present' ? file.revision : null,
            candidateBytes: serialize(content)
        });
    };
    if (plan.changes.some(change => change.kind === 'ENTRY_ID_DIBUAT')) add('source', null, candidate.script);
    translationLanguages(material.files).forEach((lang) => {
        if (plan.changes.some(change => change.kind === 'TERJEMAHAN_ID_DISALIN' && change.lang === lang)) {
            add('translation', lang, candidate.translations[lang]);
        }
    });
    if (plan.changes.some(change => change.kind === 'CHAPTER_ID_DIBUAT')) {
        add('chapter-meta', null, candidate.chapterMeta);
    }
    return result;
}

// ============================================================================
// 2. PEMERIKSAAN ULANG DI DALAM LOCK APPLY
// ============================================================================

/**
 * Bandingkan bahan yang dibaca SEKARANG (di bawah lock executor) dengan bahan
 * yang ditinjau. Semua berkas ikut, termasuk yang tidak akan ditulis: terjemahan
 * yang sudah ber-id menentukan kesejajaran, dan novel-meta.json menentukan novel
 * mana yang memiliki id ini.
 *
 * Revisi yang sama berarti dokumen yang sama, jadi planner TIDAK dijalankan lagi;
 * menjalankannya akan membuat id calon baru. Yang dinilai ulang cuma yang bisa
 * berubah tanpa menyentuh bahan chapter ini: novel dan chapter lain yang kebetulan
 * memakai id yang sama sesudah peninjauan.
 */
function compareMaterial(reviewed, fresh, chapterLabel) {
    const issues = [];
    fresh.issues.filter(isError).forEach(item => issues.push(item));
    if (fresh.chapterKey !== reviewed.chapterKey) {
        issues.push(problem('OWNER_CHAPTER_BERPINDAH',
            'Chapter ini sekarang menunjuk folder fisik yang berbeda dari yang ditinjau.'));
    }
    if (fresh.novelKey !== reviewed.novelKey) {
        issues.push(problem('NOVEL_BERPINDAH',
            'Folder novel chapter ini sekarang menunjuk lokasi fisik yang berbeda dari yang ditinjau.'));
    }

    const languages = translationLanguages(fresh.files);
    if (languages.join('|') !== reviewed.languages.join('|')) {
        issues.push(problem('DAFTAR_BAHASA_BERUBAH',
            'Daftar terjemahan chapter ini berubah sejak ditinjau (ditinjau: ' +
            (reviewed.languages.join(', ') || 'tidak ada') + '; sekarang: ' + (languages.join(', ') || 'tidak ada') +
            '). Bahasa yang ditambah akan tertinggal tanpa id, dan yang dihapus akan lahir kembali.',
            { planned: reviewed.languages, current: languages }));
    }

    reviewed.files.forEach((before) => {
        const after = fresh.files.find(file => file.file === before.file);
        if (!after || (after.state === before.state && after.revision === before.revision)) return;
        let code = 'BAHAN_BERUBAH';
        let message = '"' + before.file + '" berubah sejak identitasnya ditinjau.';
        if (before.kind === 'chapter-meta' && before.state === 'absent') {
            code = 'CHAPTER_META_MUNCUL';
            message = 'chapter-meta.json dibuat pihak lain sejak identitasnya ditinjau.';
        } else if (before.kind === 'project-meta') {
            code = 'NOVEL_META_BERUBAH';
            message = 'novel-meta.json berubah sejak identitasnya ditinjau.';
        }
        issues.push(problem(code, message + ' Tidak ada yang ditulis; tinjau ulang dari isi yang sekarang.',
            { file: before.file }));
    });

    const projectMeta = fresh.documents.projectMeta;
    const projectId = isPlainObject(projectMeta) ? validateProjectIdentity(projectMeta).projectId : null;
    if (projectId !== reviewed.projectId) {
        issues.push(problem('IDENTITAS_NOVEL_BERUBAH',
            'Identitas novel berubah sejak ditinjau, jadi chapter ini tidak diberi id atas nama novel yang lain.',
            { scope: 'project' }));
    }
    fresh.projectConflicts.map(promoted).forEach(item => issues.push(item));
    chapterIdIssues(fresh, reviewed.chapterId, chapterLabel).forEach(item => issues.push(item));
    return { ok: !issues.some(isError), issues };
}

// ============================================================================
// 3. LAYANAN
// ============================================================================

/**
 * @param {object} options
 * @param {object} options.identityReader pembaca C6 dari `createChapterServices()`
 * @param {object} options.renameExecutor executor transaksi chapter dari perakitan yang sama
 */
function createIdentitySetupTransactions(options) {
    const opts = options || {};
    const identityReader = opts.identityReader;
    const executor = opts.renameExecutor;
    if (!identityReader || typeof identityReader.readChapterMaterial !== 'function') {
        throw new Error('createIdentitySetupTransactions: identityReader wajib dioper perakitan engine.');
    }
    if (!executor || typeof executor.prepareIdentityTransaction !== 'function') {
        throw new Error('createIdentitySetupTransactions: renameExecutor wajib dioper perakitan engine.');
    }

    /**
     * Baca, nilai, dan siapkan transaksi identitas satu chapter. Id calon lahir
     * SEKALI di sini (planner C6), dan byte kandidatnya langsung dititipkan ke
     * executor. Yang kembali ke pemanggil cuma tiket untuk rename-operations dan
     * proyeksi lepas untuk ditinjau.
     *
     * @param {{storyTitle:string, chapter:string, canonicalKey:string}} request
     *   `canonicalKey` identitas fisik chapter dari penjaga pemilik, bukan dari renderer
     */
    function prepareReview(request) {
        const req = request || {};
        const issues = [];
        const fail = () => ({ ok: false, issues, noop: false, transaction: null, projection: null });
        if (typeof req.canonicalKey !== 'string' || req.canonicalKey === '') {
            issues.push(problem('KONTEKS_PEMILIK_TIDAK_SAH',
                'Peninjauan identitas harus membawa identitas fisik chapter dari penjaga pemiliknya.'));
            return fail();
        }

        const target = { storyTitle: req.storyTitle, chapter: req.chapter };
        let material;
        try {
            material = identityReader.readChapterMaterial(target, { includeChapterIndex: true });
        } catch (error) {
            issues.push(problem('BAHAN_TIDAK_TERBACA', 'Bahan chapter tidak dapat dibaca: ' + error.message));
            return fail();
        }
        if (!material || !material.ok) {
            ((material && material.issues) || []).forEach(item => issues.push(item));
            return fail();
        }
        if (material.chapterKey !== req.canonicalKey) {
            issues.push(problem('OWNER_CHAPTER_BERPINDAH',
                'Bahan yang terbaca milik folder fisik yang berbeda dari chapter pemilik peninjauan ini.'));
            return fail();
        }

        const composed = composePreview(material);
        const assessed = assess(material, composed, req.chapter);
        assessed.issues.forEach(item => issues.push(item));
        if (issues.some(isError)) return fail();
        if (assessed.documents.length === 0) {
            return {
                ok: true, issues, noop: true, transaction: null, projection: null,
                message: 'Seluruh identitas chapter ini sudah ada, jadi tidak ada yang diterapkan.'
            };
        }

        const reviewed = {
            chapterKey: material.chapterKey,
            novelKey: material.novelKey,
            languages: translationLanguages(material.files),
            files: material.files.map(file => ({
                file: file.file, kind: file.kind, lang: file.lang, state: file.state, revision: file.revision
            })),
            projectId: assessed.projectId,
            chapterId: assessed.chapterId
        };
        const chapterLabel = req.chapter;
        const prepared = executor.prepareIdentityTransaction({
            storyTitle: req.storyTitle,
            chapter: req.chapter,
            canonicalKey: material.chapterKey,
            languages: reviewed.languages,
            documents: assessed.documents.map(doc => ({
                role: doc.role, lang: doc.lang,
                sourceByteRevision: doc.sourceByteRevision, candidateBytes: doc.candidateBytes
            })),
            // Ikut sidik jari transaksi. Bahan yang tidak ditulis tetap mengikat:
            // persetujuan atas rencana ini bukan persetujuan atas novel-meta.json
            // atau himpunan terjemahan yang lain.
            prerequisites: {
                novelKey: reviewed.novelKey,
                projectId: reviewed.projectId,
                chapterId: reviewed.chapterId,
                files: reviewed.files
            },
            verifyMaterial: (lock) => {
                let fresh;
                try {
                    fresh = identityReader.readChapterMaterial(target, { heldLock: lock, includeChapterIndex: true });
                } catch (error) {
                    return { ok: false, issues: [problem('BAHAN_TIDAK_TERBACA',
                        'Bahan chapter tidak dapat dibaca ulang: ' + error.message)] };
                }
                if (!fresh || !fresh.ok) return { ok: false, issues: (fresh && fresh.issues) || [] };
                return compareMaterial(reviewed, fresh, chapterLabel);
            }
        });
        prepared.issues.forEach(item => issues.push(item));
        if (!prepared.ok) return fail();

        const view = composed.view;
        return {
            ok: true,
            issues,
            noop: false,
            transaction: prepared.transaction,
            // Proyeksi lepas. Byte kandidat, path, dan kunci fisik tidak ikut.
            projection: {
                storyTitle: req.storyTitle,
                chapter: req.chapter,
                applied: false,
                status: 'siap',
                projectId: reviewed.projectId,
                chapterId: reviewed.chapterId,
                entries: view.entries,
                chapterIdentity: view.chapter,
                projectIdentity: view.project,
                files: view.files,
                translations: view.translations,
                ignoredFiles: view.ignoredFiles,
                documents: prepared.transaction.documents.map(doc => ({
                    file: documentFile(doc.role, doc.lang),
                    role: doc.role,
                    lang: doc.lang,
                    action: doc.sourceByteRevision === null ? 'dibuat' : 'diubah',
                    sourceByteRevision: doc.sourceByteRevision,
                    candidateByteRevision: doc.candidateByteRevision
                })),
                issues: listedIssues(issues)
            }
        };
    }

    return { prepareReview };
}

module.exports = { createIdentitySetupTransactions };
