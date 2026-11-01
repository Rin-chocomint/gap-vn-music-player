// ============================================================================
// Rename Executor: menerapkan rencana rename planner ke BEBERAPA berkas chapter
// sekaligus, dan memulihkannya kembali ketika penerapannya terhenti di tengah.
// Kontraknya di KONTRAK-NAVIGASI-VN.md bagian 7 (VN-05 B tahap 2B, putaran 1).
//
// Modul ini menulis ke disk sungguhan, tetapi BELUM dipanggil dari mana pun di
// aplikasi: tidak ada handler IPC, tombol editor, atau pemanggil saat aplikasi
// dibuka. Draft yang belum disimpan, Undo/Redo lintas dokumen, dan penyatuan
// dengan writer aplikasi adalah putaran berikutnya. Lihat kontrak bagian 7.9.
//
// Kenapa modul tersendiri, bukan tiga panggilan atomicWriteFileSync:
// `atomicWriteFileSync()` menjamin penggantian SATU berkas. Memanggilnya tiga
// kali menghasilkan tiga commit terpisah, dan proses yang mati di antaranya
// meninggalkan chapter yang naskah dasarnya sudah memakai nama baru sementara
// berkas bahasanya masih memakai nama lama. Pemain bahasa itu lalu dikirim ke
// nama yang sudah tidak ada. Yang membuat rangkaian write menjadi transaksi
// bukan namanya, melainkan backup, jurnal, dan recovery di bawah.
//
// EMPAT BATAS yang menentukan bentuk modul ini, semuanya pelajaran dari review
// putaran pertama. Ketiganya kelihatan seperti detail sampai dilanggar:
//
//   1. Isi dan lokasi dokumen TIDAK PERNAH datang dari pemanggil. Snapshot yang
//      dikembalikan cuma salinan lepas untuk dibaca; catatan aslinya dipegang
//      layanan, dan target diturunkan dari lokasi chapter yang sudah divalidasi
//      plus role/bahasa, bukan diterima sebagai klaim.
//   2. Kemajuan operasi yang masih berjalan dibaca dari hash disk; hak menulis
//      sebuah transaksi diakhiri BUKTI TERMINAL yang tersimpan dan tervalidasi.
//      Menyamakan keduanya membuat arsip transaksi lama membatalkan rename baru
//      yang sudah sah, cuma karena byte-nya kebetulan kembali serupa.
//   3. "Tidak ada transaksi tertunda" dan "keadaan transaksi tidak dapat
//      diperiksa" adalah dua jawaban yang berbeda. Yang kedua bukan izin menulis.
//   4. transactionId adalah SATU komponen path, dan artefak transaksi harus
//      terbukti berada di root layanan sebelum satu byte pun dibaca darinya.
//
// Satu batas yang harus dinyatakan sejak awal, bukan disembunyikan di catatan:
// membaca hash lalu melakukan rename BUKAN compare-and-swap filesystem. Ada
// jendela antara pemeriksaan revisi dan penggantian target yang tidak dapat
// ditutup dari sini. Koordinator per chapter cuma mengatur peserta yang memakai
// layanan ini; editor teks atau proses lain yang menulis tepat di sela itu tidak
// terhalang apa pun. Lihat kontrak bagian 7.6.
//
// Penyiapan identitas chapter (VN-05 C7) memakai jurnal, backup, receipt,
// discovery, dan recovery yang SAMA sebagai transaksi berjenis `identity`. Yang
// berbeda cuma dua: kandidatnya disusun layanan identitas (bukan planner rename),
// dan satu targetnya, chapter-meta.json, boleh belum ada sebelum transaksi. Lihat
// 4.12 dan KONTRAK-IDENTITAS-VN.md bagian 12.
// ============================================================================

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { atomicWriteFileSync } = require('./atomic-writer');
const { isPathSafe, isSamePath, validatePathComponent, resolveNovelChapterPath } =
    require('./path-utils');
const { createChapterCoordinator, realPathSoFar } = require('./chapter-coordinator');
const { planSymbolRename } = require('./rename-planner');
const { ENTRY_ID_FIELD } = require('./story-identity');
const { validateScript } = require('./schema-validator');
const { lintScriptParity, lintTranslationFields } = require('./translation-parity');

const JOURNAL_FORMAT_VERSION = 1;
const RECEIPT_FORMAT_VERSION = 1;

// Jenis transaksi yang dikenal pembaca jurnal. `rename` menulis byte kandidat
// hasil planner; `restore` menulis byte yang sudah pernah ada di chapter ini dan
// tersimpan sebagai backup transaksi lain.
//
// Jurnal lama tidak punya field ini sama sekali, dan ketiadaannya BUKAN
// kerusakan: sebelum pembalikan ada, rename satu-satunya jenis yang pernah
// ditulis. Kebijakan pembacanya ada di _loadJournal().
//
// `identity` (VN-05 C7) menulis id hasil penyiapan identitas ke naskah, seluruh
// terjemahan legacy, dan chapter-meta.json. Pembaca versi sebelum C7 menolaknya
// sebagai jenis asing; kebijakan kompatibilitasnya di KONTRAK-IDENTITAS-VN.md 12.
const RENAME_KIND = 'rename';
const RESTORE_KIND = 'restore';
const IDENTITY_KIND = 'identity';
const JOURNAL_FILE = 'journal.json';
const COMMIT_RECEIPT_FILE = 'receipt.json';
const RECOVERY_RECEIPT_FILE = 'recovery.json';
const SOURCE_FILE = 'script.json';
// Role `chapter-meta` cuma sah pada transaksi identitas, dan cuma role ini yang
// boleh belum ada sebelum transaksi.
const CHAPTER_META_ROLE = 'chapter-meta';
const CHAPTER_META_FILE = 'chapter-meta.json';

// Kontrak nama berkas terjemahan produk (`_I18N_LANGUAGE_CODE_PATTERN` di
// novel-crud.js). Dipakai untuk MENEMUKAN bahasa dari isi folder chapter, bukan
// cuma menerima daftar yang kebetulan sedang terbuka di editor.
const LANGUAGE_CODE_PATTERN = /^[a-z]{2,5}$/;
const TRANSLATION_FILE_PATTERN = /^script\.([a-z]{2,5})\.json$/;

// Bentuk serialisasi yang sama dengan yang dipakai `save-script-content` dan
// `i18n:save-translation`. Konsekuensinya harus disebut: chapter yang di disk
// tersimpan dengan indentasi lain akan ikut diformat ulang oleh rename. Itu
// perubahan byte di luar penggantian nama, dan revisi byte pada receipt sudah
// memperhitungkannya.
function _serialize(scriptArray) {
    return JSON.stringify(scriptArray, null, 2);
}

function _reporter(issues) {
    return (severity, code, message, extra) => {
        issues.push(Object.assign({ severity, code, message }, extra || {}));
    };
}

function _hashBytes(buffer) {
    return crypto.createHash('sha256').update(buffer).digest('hex');
}

function _copy(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function _isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

// ============================================================================
// 1. NAMA BERKAS DITURUNKAN, TIDAK PERNAH DITERIMA
// Satu-satunya tempat nama berkas dokumen dibentuk. Menerima `target` sebagai
// klaim, dari snapshot pemanggil maupun dari jurnal di disk, berarti "berada di
// dalam folder chapter" menjadi satu-satunya syarat, dan berkas tetangga di
// folder yang sama lolos sebagai anggota transaksi.
// ============================================================================

function _documentFileName(role, lang) {
    if (role === 'source') return SOURCE_FILE;
    if (role === CHAPTER_META_ROLE) return CHAPTER_META_FILE;
    return 'script.' + lang + '.json';
}

function _documentTarget(chapterDir, role, lang) {
    return path.join(chapterDir, _documentFileName(role, lang));
}

function _backupFileName(role, lang) {
    return 'backup.' + _documentFileName(role, lang);
}

function _documentLabel(doc) {
    if (doc && doc.role === CHAPTER_META_ROLE) return CHAPTER_META_FILE;
    return doc && doc.lang ? 'terjemahan "' + doc.lang + '"' : 'script.json';
}

// ============================================================================
// 2. PATH YANG BENAR-BENAR ADA DI DISK
// path-utils menjawab pertanyaan LEKSIKAL, dan itu memang tugasnya. Yang tidak
// bisa dijawabnya: apakah sebuah komponen path ternyata symlink atau junction
// yang menunjuk keluar root. Pemeriksaan string tidak pernah melihat itu.
// ============================================================================

// `realPathSoFar()` tinggal di chapter-coordinator.js. Ia primitif di bawah
// identitas chapter, dan identitas itu harus punya SATU rumah: begitu ada dua
// salinan, dua peserta bisa berbeda pendapat soal chapter mana yang sedang
// mereka pegang, dan penahan yang satu tidak berlaku bagi yang lain.

/**
 * Path harus berada di dalam root SETELAH redirect filesystem ikut diperhitungkan.
 *
 * Dua-duanya diperiksa, dan sengaja begitu. Pemeriksaan leksikal menangkap `..`
 * dan root bertetangga yang berbagi awalan nama; pemeriksaan realpath menangkap
 * symlink/junction yang keluar diam-diam. Melewatkan salah satunya berarti salah
 * satu kelas serangan itu lolos.
 */
function _isInsideRoot(fsImpl, target, root) {
    if (!isPathSafe(target, root)) return false;
    try {
        return isPathSafe(realPathSoFar(fsImpl, target), realPathSoFar(fsImpl, root));
    } catch (_) {
        return false;
    }
}

function _isRegularFileOrAbsent(fsImpl, target) {
    let stat;
    try {
        stat = fsImpl.lstatSync(target);
    } catch (error) {
        if (error && error.code === 'ENOENT') return true;
        throw error;
    }
    // lstat, bukan stat: symlink yang menunjuk berkas biasa tetap symlink, dan
    // mengganti isinya lewat rename akan memutus tautannya tanpa pemberitahuan.
    return stat.isFile();
}

// ============================================================================
// 3. PEMBACAAN DOKUMEN
// Hasil parse dan byte yang di-hash HARUS berasal dari satu pembacaan yang sama.
// Membaca dua kali (sekali untuk hash, sekali untuk parse) membuka jendela tempat
// isi berkas berubah di antaranya, dan sesudah itu rencana disusun di atas isi
// yang revisinya milik isi yang lain.
// ============================================================================

function _readDocument(fsImpl, chapterDir, role, lang) {
    const target = _documentTarget(chapterDir, role, lang);
    const bytes = fsImpl.readFileSync(target);
    return {
        role,
        lang: lang || null,
        target,
        bytes,
        byteRevision: _hashBytes(bytes),
        content: JSON.parse(bytes.toString('utf8'))
    };
}

// ============================================================================
// 4. LAYANAN
// ============================================================================

/**
 * @param {object} options
 * @param {string} options.visualNovelsRoot akar novel, DARI PERAKIT yang dipercaya
 * @param {string} options.artifactsRoot akar backup dan jurnal, di luar pohon novel
 * @param {object} [options.fsImpl] pengganti fs untuk fault injection dan uji
 *   kehilangan proses. Jalur penulisannya tetap jalur produk.
 * @param {function():string} [options.now] sumber waktu, disuntik test
 * @param {function():string} [options.newTransactionId]
 * @param {object} [options.coordinator] koordinator chapter bersama, dari
 *   perakitan engine. Tanpa ini layanan membuat koordinatornya sendiri dan hanya
 *   menahan operasinya sendiri.
 */
function createRenameExecutor(options) {
    const opts = options || {};
    const fsImpl = opts.fsImpl || fs;
    const now = opts.now || (() => new Date().toISOString());
    const makeTransactionId = opts.newTransactionId
        || (() => 'rn_' + Date.now().toString(36) + '_' + crypto.randomBytes(6).toString('hex'));

    if (typeof opts.visualNovelsRoot !== 'string' || !opts.visualNovelsRoot) {
        throw new Error('createRenameExecutor: visualNovelsRoot wajib diisi perakit.');
    }
    if (typeof opts.artifactsRoot !== 'string' || !opts.artifactsRoot) {
        throw new Error('createRenameExecutor: artifactsRoot wajib diisi perakit.');
    }

    const visualNovelsRoot = path.resolve(opts.visualNovelsRoot);
    const artifactsRoot = path.resolve(opts.artifactsRoot);

    // Artefak transaksi TIDAK boleh berada di dalam pohon novel. Kalau ia di sana,
    // backup ikut terbaca sebagai isi novel, ikut ter-hash ke manifest updater,
    // lalu ikut dirilis: pemasang lain akan mencoba mengunduh berkas yang cuma ada
    // di mesin ini, dan gagal. Ini bukan kekhawatiran teoretis, sudah pernah kena.
    if (isPathSafe(artifactsRoot, visualNovelsRoot) || isPathSafe(visualNovelsRoot, artifactsRoot)) {
        throw new Error('createRenameExecutor: artifactsRoot tidak boleh berada di dalam ' +
            'visualNovelsRoot, dan sebaliknya.');
    }

    // Catatan OTORITATIF. Yang dikembalikan ke pemanggil cuma salinan lepas untuk
    // dibaca; seluruh keputusan tulis dibuat dari catatan di dua peta ini.
    const snapshots = new Map();
    const prepared = new Map();

    // Koordinator per chapter canonical. Sinkron, jadi yang dijaganya adalah
    // masuk-ulang: fault injection dan hook fs bisa memanggil layanan ini kembali
    // dari dalam operasi yang sedang berjalan.
    //
    // Perakit menyuntiknya supaya writer dokumen di novel-crud.js memakai penahan
    // dan identitas chapter yang SAMA. Instance sendiri hanya untuk pemakai yang
    // memang berdiri sendiri (test modul, pemanggil lama); ia menahan operasi
    // executor terhadap sesamanya, tetapi tidak terhadap writer di luar dirinya.
    const coordinator = opts.coordinator || createChapterCoordinator({ fsImpl });
    // Koordinator milik sendiri cuma punya satu sumber transaksi, yaitu executor ini.
    // Tanpa pendaftaran ini gerbang pending bersama di apply dan recovery akan
    // menjawab "layanan transaksi tidak terpasang" dan menahan semuanya. Koordinator
    // titipan sudah didaftari perakitnya (chapter-services.js); mendaftar lagi di sana
    // berarti menghitung transaksi yang sama dua kali.
    if (!opts.coordinator) {
        coordinator.registerPendingSource('rename', () => findPendingTransactions());
    }

    // Identitas FISIK sebuah chapter, bukan ejaan path-nya. Rumahnya di
    // chapter-coordinator.js; alasannya ditulis di sana.
    //
    // Kunci ini dipakai koordinator, sidik jari rencana, discovery, apply,
    // recovery, dan writer dokumen. Semuanya harus memakai identitas yang sama,
    // kalau tidak salah satunya akan berbeda pendapat soal "chapter yang mana".
    function _chapterKey(chapterDir) {
        return coordinator.chapterKey(chapterDir);
    }

    // ------------------------------------------------------------------------
    // 4.1 Snapshot
    // ------------------------------------------------------------------------

    function _resolveChapter(storyTitle, chapter, report) {
        let resolved;
        try {
            resolved = resolveNovelChapterPath(visualNovelsRoot, storyTitle, chapter);
        } catch (error) {
            report('error', 'LOKASI_CHAPTER_TIDAK_SAH',
                'Lokasi chapter tidak dapat dipakai: ' + error.message, { cause: error.code });
            return null;
        }
        if (!resolved.chapterDir) {
            report('error', 'LOKASI_CHAPTER_TIDAK_SAH', 'Nama chapter wajib disebut.');
            return null;
        }
        if (!_isInsideRoot(fsImpl, resolved.chapterDir, visualNovelsRoot)) {
            report('error', 'CHAPTER_DI_LUAR_ROOT',
                'Folder chapter berada di luar akar novel setelah tautan filesystem ' +
                'diperhitungkan.', { target: resolved.chapterDir });
            return null;
        }
        return resolved.chapterDir;
    }

    /**
     * Baca satu chapter beserta SELURUH berkas bahasanya dari disk.
     *
     * Daftar bahasa ditemukan dari isi folder chapter, bukan diterima dari
     * pemanggil. Bahasa yang kebetulan sedang terbuka di editor bukan daftar
     * lengkap, dan berkas yang tertinggal di luar rencana akan tetap menyebut
     * nama lama sesudah rename.
     *
     * Yang dikembalikan salinan LEPAS untuk dibaca. Catatan aslinya, termasuk
     * byte dan hasil parse yang terikat padanya, disimpan layanan dan dirujuk
     * lewat `snapshotId`.
     */
    function readChapterSnapshot(request) {
        const issues = [];
        const report = _reporter(issues);
        const req = request || {};

        const chapterDir = _resolveChapter(req.storyTitle, req.chapter, report);
        if (!chapterDir) return { ok: false, issues, snapshot: null };

        const canonicalKeyBefore = _chapterKey(chapterDir);
        const sourceTarget = _documentTarget(chapterDir, 'source', null);
        if (!fsImpl.existsSync(sourceTarget)) {
            report('error', 'SUMBER_TIDAK_ADA', 'Chapter ini belum punya script.json.',
                { target: sourceTarget });
            return { ok: false, issues, snapshot: null };
        }

        const documents = [];
        try {
            documents.push(_readDocument(fsImpl, chapterDir, 'source', null));
        } catch (error) {
            report('error', 'SUMBER_TIDAK_TERBACA',
                'script.json tidak dapat dibaca atau bukan JSON yang sah: ' + error.message,
                { target: sourceTarget });
            return { ok: false, issues, snapshot: null };
        }

        let entries;
        try {
            entries = fsImpl.readdirSync(chapterDir);
        } catch (error) {
            report('error', 'CHAPTER_TIDAK_TERBACA',
                'Isi folder chapter tidak dapat dibaca: ' + error.message, { target: chapterDir });
            return { ok: false, issues, snapshot: null };
        }

        const languages = [];
        entries.forEach((entry) => {
            const matched = TRANSLATION_FILE_PATTERN.exec(entry);
            if (matched) languages.push(matched[1]);
        });
        languages.sort();

        // Berkas rusak TIDAK dikeluarkan dari daftar supaya operasinya terlihat
        // lengkap. Itu justru cara paling halus meninggalkan satu bahasa memakai
        // nama lama: berkasnya ada, tidak ikut rencana, dan tidak ada yang
        // mengeluh.
        let broken = false;
        languages.forEach((lang) => {
            try {
                documents.push(_readDocument(fsImpl, chapterDir, 'translation', lang));
            } catch (error) {
                report('error', 'TERJEMAHAN_TIDAK_TERBACA',
                    'Terjemahan "' + lang + '" tidak dapat dibaca atau bukan JSON yang sah: ' +
                    error.message, { lang, target: _documentTarget(chapterDir, 'translation', lang) });
                broken = true;
            }
        });
        if (broken) return { ok: false, issues, snapshot: null };

        // Identitas fisik DITANGKAP di sini, bukan dihitung ulang belakangan.
        // Menghitungnya lagi saat prepare atau apply berarti bertanya "chapter
        // mana yang ditunjuk ejaan ini SEKARANG", dan jawabannya bisa sudah
        // berbeda: sebuah junction dapat dialihkan ke chapter lain di antara dua
        // pemanggilan API. Kalau naskah chapter itu kebetulan identik, seluruh
        // pemeriksaan revisi byte tetap lolos dan rename mendarat di chapter yang
        // salah tanpa satu diagnosis pun.
        //
        // Dibaca dua kali, sebelum dan sesudah dokumennya diambil. Ini
        // mempersempit jendelanya, bukan menutupnya: pengalihan yang terjadi
        // tepat di sela pembacaan tetap di luar jangkauan modul ini, sama seperti
        // batas hash-then-rename di kontrak bagian 7.7.
        const canonicalKeyAfter = _chapterKey(chapterDir);
        if (canonicalKeyAfter !== canonicalKeyBefore) {
            report('error', 'OWNER_BERUBAH_SAAT_DIBACA',
                'Folder yang ditunjuk chapter ini berubah saat isinya sedang dibaca, jadi ' +
                'snapshot-nya tidak dapat dipastikan milik chapter yang mana.',
                { expected: canonicalKeyBefore, current: canonicalKeyAfter });
            return { ok: false, issues, snapshot: null };
        }

        const snapshotId = 'snap_' + crypto.randomBytes(8).toString('hex');
        const record = {
            snapshotId,
            storyTitle: req.storyTitle,
            chapter: req.chapter,
            chapterDir,
            canonicalKey: canonicalKeyAfter,
            languages,
            documents,
            readAt: now()
        };
        snapshots.set(snapshotId, record);

        return {
            ok: true,
            issues,
            snapshot: {
                snapshotId,
                storyTitle: record.storyTitle,
                chapter: record.chapter,
                chapterDir,
                canonicalKey: record.canonicalKey,
                languages: languages.slice(),
                readAt: record.readAt,
                // Salinan untuk dibaca. Menyuntingnya tidak mengubah apa pun:
                // persiapan bekerja dari catatan di `snapshots`, dan target
                // diturunkan dari lokasi chapter, bukan dibaca dari sini.
                documents: documents.map(doc => ({
                    role: doc.role, lang: doc.lang, target: doc.target,
                    byteRevision: doc.byteRevision, content: _copy(doc.content)
                }))
            }
        };
    }

    // ------------------------------------------------------------------------
    // 4.2 Persiapan
    // ------------------------------------------------------------------------

    // Identitas rencana. Mengikat chapter, byte tiap sumber, daftar bahasa,
    // pilihan rename, dan kandidatnya sekaligus. Gunanya dua: menolak tiket basi,
    // dan mengikat keputusan kreator atas tujuan yang tidak dapat dipastikan ke
    // rencana yang benar-benar dilihatnya. Mengganti chapter, tujuan rename, atau
    // salah satu revisi menghasilkan sidik jari yang lain, jadi keputusan lama
    // otomatis gugur.
    function _planFingerprint(record) {
        if (record.kind === IDENTITY_KIND) {
            // Transaksi identitas mengikat SELURUH bahan yang dibaca peninjauannya,
            // termasuk berkas yang tidak ditulis (novel-meta.json, terjemahan yang
            // sudah ber-id) dan daftar nama terjemahan. Role ikut disebut: script.json
            // dan chapter-meta.json sama-sama tidak punya kode bahasa.
            return 'sha256-' + crypto.createHash('sha256').update(JSON.stringify({
                kind: IDENTITY_KIND,
                chapterDir: record.canonicalKey,
                languages: record.languages.slice().sort(),
                documents: record.documents.map(doc => [doc.role, doc.lang || '',
                    doc.sourceByteRevision, doc.candidateByteRevision].join(':')),
                prerequisites: record.prerequisites
            }), 'utf8').digest('hex');
        }
        const material = {
            chapterDir: record.canonicalKey,
            languages: record.languages.slice().sort(),
            selection: record.selection,
            newName: record.newName,
            sourceByteRevisions: record.documents.map(doc => doc.lang + ':' + doc.sourceByteRevision),
            candidateByteRevisions: record.documents.map(
                doc => doc.lang + ':' + doc.candidateByteRevision),
            contentRevisions: record.contentRevisions
        };
        // Transaksi pembalikan tidak punya pilihan rename maupun revisi konten,
        // jadi ketiga field di atas hilang sendiri dari JSON-nya. Yang
        // menggantikannya identitas transaksi yang dibalik: dua pembalikan atas
        // chapter yang sama dengan pasangan byte yang sama pun tetap berbeda kalau
        // yang dibalik bukan transaksi yang sama.
        if (record.kind === RESTORE_KIND) {
            material.kind = RESTORE_KIND;
            material.restoreOf = record.restoreOf;
            material.restoreOfFingerprint = record.restoreOfFingerprint;
        }
        return 'sha256-' + crypto.createHash('sha256')
            .update(JSON.stringify(material), 'utf8').digest('hex');
    }

    function _ticketOf(record) {
        const ticket = {
            transactionId: record.transactionId,
            kind: record.kind,
            planFingerprint: record.planFingerprint,
            storyTitle: record.storyTitle,
            chapter: record.chapter,
            chapterDir: record.chapterDir,
            languages: record.languages,
            status: record.status,
            verification: record.verification,
            requiresDecision: record.requiresDecision,
            documents: record.documents.map(doc => ({
                role: doc.role, lang: doc.lang, target: doc.target,
                sourceByteRevision: doc.sourceByteRevision,
                candidateByteRevision: doc.candidateByteRevision
            }))
        };
        // Transaksi pembalikan tidak punya rencana planner, dan memalsukan satu
        // rencana kosong untuknya cuma akan membuat pemanggil membaca diff yang
        // tidak pernah disusun siapa pun. Yang dibawanya justru transaksi yang
        // dibalik, karena di sanalah keterangan perubahannya berada.
        if (record.kind === RESTORE_KIND) {
            ticket.restoreOf = record.restoreOf;
        } else if (record.kind === IDENTITY_KIND) {
            ticket.identity = record.prerequisites;
        } else {
            ticket.plan = {
                status: record.plan.status,
                safeToApply: record.plan.safeToApply,
                verification: record.plan.verification,
                changes: record.plan.changes,
                declarationMap: record.plan.declarationMap,
                references: record.plan.references,
                issues: record.plan.issues,
                limits: record.plan.limits
            };
        }
        return _copy(ticket);
    }

    /**
     * Susun transaksi dari snapshot yang DIKETAHUI layanan. Belum ada satu byte
     * pun yang ditulis di sini.
     */
    /**
     * Susun rencana rename di atas snapshot yang DIKETAHUI layanan, lengkap dengan
     * seluruh gerbang penerimaan kandidatnya, tanpa membuat transaksi apa pun.
     *
     * Dipakai bersama oleh persiapan transaksi dan preview. Menyalinnya menjadi dua
     * jalur adalah cara paling gampang membuat preview berbohong: ia akan menyatakan
     * rencana yang tampak baik-baik saja, lalu penerapannya ditolak gerbang yang
     * tidak pernah ikut dijalankan saat kreator melihatnya.
     *
     * Tiga hasil, bukan dua. "Ditolak" dan "tidak perlu" bukan hal yang sama: yang
     * pertama kegagalan dengan diagnosis, yang kedua pekerjaan yang memang nol.
     */
    function _composePlan(snapshot, req, issues, report) {
        const source = snapshot.documents.find(doc => doc.role === 'source');
        const translations = Object.create(null);
        snapshot.documents.filter(doc => doc.role === 'translation')
            .forEach(doc => { translations[doc.lang] = doc.content; });

        const plan = planSymbolRename({
            script: source.content,
            translations: snapshot.languages.length > 0 ? translations : undefined,
            selection: req.selection,
            newName: req.newName
        });

        plan.issues.forEach(issue => issues.push(Object.assign({ scope: 'plan' }, issue)));

        if (plan.status === 'tidak-aman') {
            report('error', 'RENCANA_DITOLAK',
                'Rencana rename-nya sendiri ditolak, jadi tidak ada yang diterapkan.');
            return { outcome: 'ditolak' };
        }
        if (plan.status === 'tidak-perlu') {
            // Bukan kesalahan, dan justru karena itu tidak boleh membuat transaksi
            // tulis. Backup, jurnal, dan folder artefak untuk nol perubahan cuma
            // meninggalkan keadaan tertunda yang harus dibereskan orang lain.
            return { outcome: 'tidak-perlu', plan };
        }

        // Kandidat dijalankan lewat gerbang produk sekali lagi di sini. Planner
        // sudah memeriksanya, tetapi yang akan ditulis adalah BYTE hasil
        // serialisasi, dan yang menerima berkas itu nanti adalah validator dan
        // lint yang sama.
        const candidateSource = plan.candidate.script;
        validateScript(candidateSource).issues
            .filter(issue => issue.severity === 'error')
            .forEach((issue) => {
                report('error', issue.code, 'Kandidat script.json: ' + issue.message,
                    { scope: 'script', index: issue.index, field: issue.field });
            });

        snapshot.languages.forEach((lang) => {
            const candidate = plan.candidate.translations[lang];
            if (!Array.isArray(candidate)) {
                report('error', 'KANDIDAT_BAHASA_HILANG',
                    'Kandidat terjemahan "' + lang + '" tidak ada di rencana.',
                    { scope: 'translation', lang });
                return;
            }
            validateScript(candidate).issues
                .filter(issue => issue.severity === 'error')
                .forEach((issue) => {
                    report('error', issue.code,
                        'Kandidat terjemahan "' + lang + '": ' + issue.message,
                        { scope: 'translation', lang, index: issue.index, field: issue.field });
                });
            const parity = lintScriptParity(candidateSource, candidate)
                .concat(lintTranslationFields(candidateSource, candidate));
            if (parity.length > 0) {
                report('error', 'KANDIDAT_TIDAK_SEJAJAR',
                    'Kandidat terjemahan "' + lang + '" tidak sejajar dengan kandidat dasarnya: ' +
                    parity.join(' '), { scope: 'translation', lang, details: parity });
            }
        });

        if (issues.some(issue => issue.severity === 'error')) {
            return { outcome: 'ditolak' };
        }

        // --- Byte kandidat per dokumen ---
        const documents = [];
        let unchangedDocument = null;
        snapshot.documents.forEach((doc) => {
            const candidate = doc.role === 'source'
                ? candidateSource : plan.candidate.translations[doc.lang];
            const candidateBytes = Buffer.from(_serialize(candidate), 'utf8');
            const candidateByteRevision = _hashBytes(candidateBytes);
            if (candidateByteRevision === doc.byteRevision) unchangedDocument = doc;
            documents.push({
                role: doc.role,
                lang: doc.lang,
                // Diturunkan lagi dari lokasi chapter yang sudah divalidasi. Nilai
                // ini tidak pernah berasal dari objek pemanggil mana pun.
                target: _documentTarget(snapshot.chapterDir, doc.role, doc.lang),
                sourceBytes: Buffer.from(doc.bytes),
                sourceByteRevision: doc.byteRevision,
                candidateBytes,
                candidateByteRevision
            });
        });

        if (unchangedDocument) {
            // Byte kandidat yang sama persis dengan byte sumber membuat recovery
            // buta: "sudah diganti" dan "belum diganti" menghasilkan hash yang
            // sama, jadi tidak ada cara memutuskan keadaannya dari disk.
            report('error', 'KANDIDAT_SAMA_DENGAN_SUMBER',
                'Byte kandidat untuk ' + (unchangedDocument.lang
                    ? 'terjemahan "' + unchangedDocument.lang + '"' : 'script.json') +
                ' sama persis dengan byte yang ada di disk, sehingga keadaan penerapannya ' +
                'tidak akan dapat dibedakan saat recovery.',
                { lang: unchangedDocument.lang, target: unchangedDocument.target });
            return { outcome: 'ditolak' };
        }

        return { outcome: 'siap', plan, documents };
    }
    function prepareRenameTransaction(request) {
        const issues = [];
        const report = _reporter(issues);
        const req = request || {};
        const handle = req.snapshot;

        const snapshotId = _isPlainObject(handle) ? handle.snapshotId : handle;
        const snapshot = typeof snapshotId === 'string' ? snapshots.get(snapshotId) : undefined;
        if (!snapshot) {
            report('error', 'SNAPSHOT_TIDAK_DIKENAL',
                'Persiapan membutuhkan snapshot yang dibaca layanan ini lewat ' +
                'readChapterSnapshot(). Isi dan lokasi dokumen tidak diterima dari pemanggil.');
            return { ok: false, issues, transaction: null };
        }

        // Owner dicocokkan lagi sebelum rencana disusun. Pengalihan yang terjadi
        // antara pembacaan snapshot dan penyusunan rencana ditolak di sini, bukan
        // dibiarkan sampai apply: rencana yang lahir dari chapter lain sudah salah
        // sejak byte kandidatnya dihitung.
        const ownerNow = _chapterKey(snapshot.chapterDir);
        if (ownerNow !== snapshot.canonicalKey) {
            report('error', 'OWNER_CHAPTER_BERPINDAH',
                'Ejaan path chapter ini sekarang menunjuk folder yang berbeda dari folder ' +
                'yang dibaca snapshot-nya, jadi rencana tidak dapat disusun di atasnya.',
                { expected: snapshot.canonicalKey, current: ownerNow });
            return { ok: false, issues, transaction: null };
        }

        const disusun = _composePlan(snapshot, req, issues, report);
        if (disusun.outcome === 'ditolak') return { ok: false, issues, transaction: null };
        if (disusun.outcome === 'tidak-perlu') {
            return {
                ok: true, issues, transaction: null, noop: true,
                message: 'Nama barunya sama dengan nama sekarang, jadi tidak ada yang diterapkan.'
            };
        }
        const plan = disusun.plan;
        const documents = disusun.documents;

        const transactionId = makeTransactionId();
        try {
            validatePathComponent(transactionId, 'Id transaksi');
        } catch (error) {
            report('error', 'ID_TRANSAKSI_TIDAK_SAH',
                'Id transaksi yang dihasilkan bukan satu komponen path yang sah.');
            return { ok: false, issues, transaction: null };
        }

        const record = {
            transactionId,
            kind: RENAME_KIND,
            storyTitle: snapshot.storyTitle,
            chapter: snapshot.chapter,
            chapterDir: snapshot.chapterDir,
            // Diwarisi dari snapshot, TIDAK dihitung ulang. Inilah satu-satunya
            // identitas pemilik yang dipakai sidik jari, kunci operasi, dan jurnal.
            canonicalKey: snapshot.canonicalKey,
            languages: snapshot.languages.slice(),
            selection: _copy(req.selection),
            newName: req.newName,
            documents,
            contentRevisions: {
                source: plan.revisions.source,
                candidate: plan.revisions.candidate
            },
            plan,
            status: 'siap',
            verification: plan.verification,
            requiresDecision: plan.verification !== 'terverifikasi-penuh',
            applied: false,
            preparedAt: now()
        };
        record.planFingerprint = _planFingerprint(record);
        prepared.set(transactionId, record);

        return { ok: true, issues, transaction: _ticketOf(record), noop: false };
    }

    // ------------------------------------------------------------------------
    // 4.3 Preview: melihat rencana tanpa menyiapkan apa pun
    //
    // Dua operasi baca-saja untuk editor. Keduanya membaca snapshot segar, memakai
    // catatannya, lalu MELEPASKANNYA lagi. Snapshot yang dibiarkan menumpuk bukan
    // cuma soal memori: tiap handle yang masih hidup adalah bahan yang sah untuk
    // menyiapkan transaksi, dan preview tidak boleh diam-diam menerbitkan izin
    // semacam itu. Tidak satu pun dari keduanya menulis byte, membuat tiket,
    // menyentuh artefak, atau mengambil kepemilikan operasi chapter.
    // ------------------------------------------------------------------------

    /**
     * Baca snapshot, pakai, lepaskan. Handle-nya tidak pernah keluar dari sini.
     */
    function _withReadOnlySnapshot(request, issues, report, kerja) {
        const fresh = readChapterSnapshot({
            storyTitle: (request || {}).storyTitle, chapter: (request || {}).chapter
        });
        fresh.issues.forEach(issue => issues.push(issue));
        if (!fresh.ok) return null;
        try {
            return kerja(snapshots.get(fresh.snapshot.snapshotId), fresh.snapshot);
        } finally {
            snapshots.delete(fresh.snapshot.snapshotId);
        }
    }

    /**
     * Keadaan transaksi yang menyangkut chapter ini, sebagai diagnosis.
     *
     * Preview tidak menahan apa pun, tetapi ia juga tidak boleh menyajikan rencana
     * seolah chapternya dalam keadaan yang diketahui. Chapter yang setengah tertulis
     * menghasilkan rencana yang rapi di atas isi yang belum tentu utuh, dan itu
     * persis rencana yang paling meyakinkan sekaligus paling salah.
     */
    function _previewBlockers(chapterDir, issues) {
        const tertunda = coordinator.pendingFor(coordinator.chapterKey(chapterDir));
        if (tertunda.ok && tertunda.blocking.length === 0) return false;
        tertunda.issues.filter(issue => issue && issue.severity === 'error')
            .forEach(issue => issues.push(issue));
        if (tertunda.blocking.length > 0) {
            const daftar = tertunda.blocking.map(item => item.transactionId).join(', ');
            issues.push({
                severity: 'error', code: 'CHAPTER_MENUNGGU_RECOVERY',
                message: 'Chapter ini masih menunggu pemulihan transaksi yang belum selesai (' +
                    daftar + '), jadi isi yang dibaca preview ini belum tentu utuh.',
                pending: tertunda.blocking.map(item => item.transactionId)
            });
        }
        if (!tertunda.ok) {
            issues.push({
                severity: 'error', code: 'ARTEFAK_TIDAK_DAPAT_DIPERIKSA',
                message: 'Keadaan transaksi chapter ini tidak dapat dipastikan, jadi rencana ' +
                    'di bawah tidak dapat dinyatakan siap diterapkan.'
            });
        }
        return true;
    }

    /** Deklarasi label dan phase pada VERSI TERSIMPAN, beserta posisinya. */
    function listChapterSymbols(request) {
        const issues = [];
        const report = _reporter(issues);
        const hasil = _withReadOnlySnapshot(request, issues, report, (record) => {
            const source = record.documents.find(doc => doc.role === 'source');
            const symbols = [];
            source.content.forEach((entry, index) => {
                if (!_isPlainObject(entry)) return;
                if (entry.type !== 'label' && entry.type !== 'phase') return;
                if (typeof entry.name !== 'string') return;
                symbols.push({
                    kind: entry.type, index, name: entry.name,
                    entryId: typeof entry[ENTRY_ID_FIELD] === 'string' ? entry[ENTRY_ID_FIELD] : null
                });
            });
            return {
                storyTitle: record.storyTitle, chapter: record.chapter,
                languages: record.languages.slice(),
                sourceByteRevision: source.byteRevision,
                blocked: _previewBlockers(record.chapterDir, issues),
                symbols
            };
        });
        if (!hasil) return { ok: false, issues, chapter: null };
        return { ok: true, issues, chapter: hasil };
    }

    /**
     * Rencana rename untuk ditinjau kreator. Tidak ada tiket, tidak ada kandidat.
     *
     * Kandidat sengaja TIDAK ikut keluar. Yang dibutuhkan peninjau daftar perubahan
     * beserta lokasinya, dan mengirim naskah hasil rename ke renderer cuma menambah
     * satu salinan lagi yang bisa disangka otoritatif oleh pemanggil berikutnya.
     *
     * `ok` menjawab "apakah kita berhasil melihat", `status` menjawab "apa yang
     * terlihat". Rencana yang ditolak planner tetap `ok: true` dengan
     * `status: tidak-aman` dan diagnosis lengkap: kreator butuh tahu KENAPA, bukan
     * cuma bahwa sesuatu gagal.
     */
    function previewSymbolRename(request) {
        const issues = [];
        const report = _reporter(issues);
        const req = request || {};
        const hasil = _withReadOnlySnapshot(req, issues, report, (record) => {
            const blocked = _previewBlockers(record.chapterDir, issues);
            const source = record.documents.find(doc => doc.role === 'source');

            // Daftar issue TERPISAH, dan itu bukan kerapian. `_composePlan()` memakai
            // "sudah ada error?" sebagai gerbang terakhirnya, jadi diagnosis keadaan
            // chapter yang barusan dicatat di atas akan dibacanya sebagai kegagalan
            // penyusunan rencana. Rencana yang sehat lalu pulang sebagai tidak-aman
            // tanpa satu pun alasan yang menyebut kenapa.
            const masalahRencana = [];
            const disusun = _composePlan(record, req, masalahRencana, _reporter(masalahRencana));
            masalahRencana.forEach(masalah => issues.push(masalah));
            const plan = disusun.plan || null;

            // Nama lama dibaca dari snapshot, bukan dari klaim renderer. Kalau
            // keduanya berbeda, planner sudah menolaknya lebih dulu; yang ditampilkan
            // di sini tetap harus isi disk, supaya panel tidak mengarang nama yang
            // tidak ada di berkasnya.
            const entry = Number.isInteger(req.selection && req.selection.index)
                ? source.content[req.selection.index] : null;
            const changes = (plan && plan.changes) || [];
            const documents = [{ role: 'source', lang: null, byteRevision: source.byteRevision,
                changeCount: changes.filter(c => c.scope === 'script').length }];
            record.documents.filter(doc => doc.role === 'translation').forEach((doc) => {
                documents.push({ role: 'translation', lang: doc.lang, byteRevision: doc.byteRevision,
                    changeCount: changes.filter(c => c.scope === 'translation' && c.lang === doc.lang).length });
            });

            return {
                storyTitle: record.storyTitle,
                chapter: record.chapter,
                languages: record.languages.slice(),
                blocked,
                selection: {
                    kind: (req.selection && req.selection.kind) || null,
                    index: Number.isInteger(req.selection && req.selection.index)
                        ? req.selection.index : null,
                    name: _isPlainObject(entry) && typeof entry.name === 'string' ? entry.name : null,
                    requestedName: (req.selection && req.selection.name) || null
                },
                newName: typeof req.newName === 'string' ? req.newName : null,
                status: disusun.outcome === 'ditolak' ? 'tidak-aman'
                    : (plan ? plan.status : 'tidak-aman'),
                safeToApply: !!(plan && plan.safeToApply) && !blocked,
                verification: plan ? plan.verification : 'tidak-diperiksa',
                changes,
                declarationMap: (plan && plan.declarationMap) || [],
                references: (plan && plan.references)
                    || { changed: [], preserved: [], unverifiable: [] },
                limits: (plan && plan.limits) || [],
                documents
            };
        });
        if (!hasil) return { ok: false, issues, preview: null };
        return { ok: true, issues: _copy(issues), preview: _copy(hasil) };
    }
    // ------------------------------------------------------------------------
    // 4.4 Pelepasan catatan dalam memori
    //
    // Snapshot dan transaksi tersiap hidup di dalam Map layanan ini, dan sampai
    // sekarang tidak pernah ada yang melepasnya. Untuk pemakai satu kali itu tidak
    // terasa; untuk sesi peninjauan yang dibuka dan ditutup berkali-kali, tiap
    // handle yang masih hidup adalah bahan yang sah untuk menyiapkan atau
    // menerapkan transaksi, dan itu jauh lebih mahal daripada sekadar memori.
    //
    // Keduanya TIDAK menyentuh disk. Artefak transaksi, jurnal, dan backup adalah
    // satu-satunya hal yang dibaca recovery sesudah proses mati, dan melepas
    // catatan memori tidak boleh berarti membuang bukti yang dibutuhkan untuk
    // memulihkan chapter.
    // ------------------------------------------------------------------------

    /**
     * Identitas FISIK sebuah chapter, tanpa membaca satu dokumen pun.
     *
     * Dipakai pemanggil yang perlu membandingkan dua ejaan sebelum memutuskan
     * keduanya dokumen yang sama. Resolvernya resolver PRODUK yang sama dengan
     * snapshot dan apply, dan kuncinya kunci koordinator yang sama: kalau salah
     * satunya berbeda, dua peserta akan berbeda pendapat soal "chapter yang mana"
     * dan penahan yang satu tidak berlaku bagi yang lain.
     */
    function chapterIdentity(request) {
        const issues = [];
        const report = _reporter(issues);
        const req = request || {};
        const chapterDir = _resolveChapter(req.storyTitle, req.chapter, report);
        if (!chapterDir) return { ok: false, issues, chapterDir: null, canonicalKey: null };
        return { ok: true, issues, chapterDir, canonicalKey: _chapterKey(chapterDir) };
    }

    function releaseSnapshot(snapshotId) {
        if (typeof snapshotId !== 'string') return false;
        return snapshots.delete(snapshotId);
    }

    /**
     * Lupakan transaksi tersiap. Artefaknya di disk sengaja dibiarkan.
     *
     * Boleh dipanggil juga untuk transaksi yang sudah diterapkan: yang dilepas
     * cuma haknya untuk diterapkan lagi dari proses ini, dan hak itu memang sudah
     * habis. Keadaan sebenarnya tetap terbaca dari receipt dan jurnal.
     */
    function releasePreparedTransaction(transactionId) {
        if (typeof transactionId !== 'string') return false;
        return prepared.delete(transactionId);
    }

    // ------------------------------------------------------------------------
    // 4.5 Pemeriksaan sebelum menulis
    // ------------------------------------------------------------------------

    // Seluruh dokumen diperiksa ulang, dan hasilnya berlaku untuk semuanya.
    // Menerapkan dokumen yang kebetulan masih cocok sambil melewatkan yang lain
    // adalah cara membuat chapter yang bahasanya saling bertentangan.
    function _recheckDocuments(record, report) {
        const fresh = readChapterSnapshot({
            storyTitle: record.storyTitle, chapter: record.chapter
        });
        if (!fresh.ok) {
            fresh.issues.forEach(issue => report(issue.severity, issue.code, issue.message, issue));
            return false;
        }
        // Snapshot pembanding ini tidak dipakai lagi sesudah pemeriksaan; jangan
        // biarkan ia menumpuk sebagai handle yang bisa dipakai menyiapkan rencana.
        snapshots.delete(fresh.snapshot.snapshotId);

        if (!isSamePath(fresh.snapshot.chapterDir, record.chapterDir)) {
            report('error', 'LOKASI_CHAPTER_BERGESER',
                'Lokasi chapter ini tidak lagi sama dengan lokasi saat rencana disusun.',
                { expected: record.chapterDir, current: fresh.snapshot.chapterDir });
            return false;
        }
        // Ejaan yang sama belum berarti folder yang sama. Perbandingan inilah yang
        // menangkap alias yang dialihkan sesudah rencana disusun, dan tanpa itu
        // dua chapter dengan naskah identik membuat seluruh pemeriksaan revisi
        // byte terlihat aman.
        if (fresh.snapshot.canonicalKey !== record.canonicalKey) {
            report('error', 'OWNER_CHAPTER_BERPINDAH',
                'Ejaan path chapter ini sekarang menunjuk folder yang berbeda dari folder ' +
                'pemilik rencana ini, jadi tidak ada satu pun target yang diubah.',
                { expected: record.canonicalKey, current: fresh.snapshot.canonicalKey });
            return false;
        }

        const plannedLanguages = record.languages.slice().sort().join('|');
        const currentLanguages = fresh.snapshot.languages.slice().sort().join('|');
        if (plannedLanguages !== currentLanguages) {
            report('error', 'DAFTAR_BAHASA_BERUBAH',
                'Daftar bahasa chapter ini berubah sejak rencana disusun (direncanakan: ' +
                (plannedLanguages || 'tidak ada') + '; sekarang: ' +
                (currentLanguages || 'tidak ada') + ').',
                { planned: record.languages, current: fresh.snapshot.languages });
            return false;
        }

        let ok = true;
        record.documents.forEach((doc) => {
            const label = doc.lang ? 'terjemahan "' + doc.lang + '"' : 'script.json';
            const current = fresh.snapshot.documents.find(
                other => other.role === doc.role && other.lang === doc.lang);
            if (!current) {
                report('error', 'DOKUMEN_HILANG',
                    'Berkas ' + label + ' sudah tidak ada sejak rencana disusun.',
                    { lang: doc.lang, target: doc.target });
                ok = false;
                return;
            }
            if (current.byteRevision !== doc.sourceByteRevision) {
                // Indentasi saja yang berubah tetap membatalkan. Revisi konten
                // planner memang mengabaikan format, dan justru karena itu ia
                // tidak boleh dipakai sebagai izin menimpa: berkas yang sudah
                // dirapikan orang lain akan kehilangan perapiannya tanpa jejak.
                report('error', 'DOKUMEN_BERUBAH',
                    'Berkas ' + label + ' sudah berubah di disk sejak ' +
                    (record.kind === RESTORE_KIND
                        ? 'pembalikan ini disiapkan, jadi tidak ada yang ditimpa.'
                        : 'rencana disusun. Susun ulang rencananya dari isi yang sekarang.'),
                    { lang: doc.lang, target: doc.target,
                        expected: doc.sourceByteRevision, current: current.byteRevision });
                ok = false;
                return;
            }
            try {
                if (!_isRegularFileOrAbsent(fsImpl, doc.target)) {
                    report('error', 'TARGET_BUKAN_BERKAS_BIASA',
                        'Berkas ' + label + ' bukan berkas biasa.',
                        { lang: doc.lang, target: doc.target });
                    ok = false;
                }
            } catch (error) {
                report('error', 'TARGET_TIDAK_DAPAT_DIPERIKSA',
                    'Berkas ' + label + ' tidak dapat diperiksa: ' + error.message,
                    { lang: doc.lang, target: doc.target });
                ok = false;
            }
        });
        return ok;
    }

    // ------------------------------------------------------------------------
    // 4.6 Artefak transaksi
    // ------------------------------------------------------------------------

    /**
     * Folder artefak satu transaksi, hanya bila id-nya memang satu komponen path
     * dan hasilnya terbukti berada di root layanan.
     *
     * Menggabungkan id apa adanya ke `artifactsRoot` membuat id seperti
     * `../folder-lain` menghasilkan root pembanding yang sudah berada di luar
     * layanan, dan seluruh pemeriksaan "backup harus di dalam folder transaksi"
     * sesudahnya membandingkan terhadap root yang salah.
     */
    function _artifactDir(transactionId, report) {
        if (typeof transactionId !== 'string' || !transactionId) {
            if (report) {
                report('error', 'ID_TRANSAKSI_TIDAK_SAH', 'Id transaksi wajib berupa teks.');
            }
            return null;
        }
        try {
            validatePathComponent(transactionId, 'Id transaksi');
        } catch (_) {
            if (report) {
                report('error', 'ID_TRANSAKSI_TIDAK_SAH',
                    'Id transaksi "' + transactionId + '" bukan satu komponen path yang sah.',
                    { transactionId });
            }
            return null;
        }
        const dir = path.join(artifactsRoot, transactionId);
        if (!_isInsideRoot(fsImpl, dir, artifactsRoot)) {
            if (report) {
                report('error', 'ARTEFAK_DI_LUAR_ROOT',
                    'Folder artefak transaksi "' + transactionId + '" berada di luar akar ' +
                    'artefak layanan.', { transactionId, target: dir });
            }
            return null;
        }
        return dir;
    }

    function _writeJson(target, value) {
        atomicWriteFileSync(target, JSON.stringify(value, null, 2), { encoding: 'utf8', fsImpl });
    }

    function _buildJournal(record, state) {
        const dir = path.join(artifactsRoot, record.transactionId);
        const journal = {
            journalFormatVersion: JOURNAL_FORMAT_VERSION,
            transactionId: record.transactionId,
            kind: record.kind,
            state,
            createdAt: record.preparedAt,
            updatedAt: now(),
            planFingerprint: record.planFingerprint,
            chapter: {
                storyTitle: record.storyTitle,
                chapter: record.chapter,
                chapterDir: record.chapterDir,
                // Identitas fisik saat transaksi dibuat. Kalau ejaan path ini
                // ternyata alias yang belakangan dialihkan ke direktori lain,
                // pembacaan jurnal akan melihatnya di sini.
                canonicalKey: record.canonicalKey
            },
            documents: record.documents.map(doc => ({
                role: doc.role,
                lang: doc.lang,
                target: doc.target,
                // Berkas yang belum ada sebelum transaksi tidak punya backup, dan
                // jurnal tidak boleh menyebut backup yang memang tidak pernah dibuat.
                backup: doc.sourceByteRevision === null
                    ? null : path.join(dir, _backupFileName(doc.role, doc.lang)),
                sourceByteRevision: doc.sourceByteRevision,
                candidateByteRevision: doc.candidateByteRevision
            })),
            // Kemajuan dicatat untuk DIAGNOSIS saja. Recovery tidak boleh
            // mempercayainya: proses bisa mati tepat di antara rename target dan
            // pencatatannya, dan catatan yang tertinggal satu langkah justru
            // menuntun pemulihan ke kesimpulan yang salah. Yang menjadi bukti
            // kemajuan adalah hash target di disk; yang mengakhiri hak menulis
            // adalah bukti terminal di 4.7.
            progress: record.progress ? record.progress.slice() : []
        };
        if (record.kind === RESTORE_KIND) journal.restoreOf = record.restoreOf;
        return journal;
    }

    /**
     * Baca jurnal dan buktikan ulang SELURUH bentuknya terhadap filesystem.
     *
     * Jurnal yang ditemukan di folder backup bukan jurnal yang dipercaya. Ia
     * berisi path absolut, dan path absolut dari berkas di disk sama tidak
     * tepercayanya dengan payload renderer. JSON yang berhasil di-parse juga
     * belum berarti berbentuk jurnal.
     */
    function _loadJournal(transactionId, report) {
        const dir = _artifactDir(transactionId, report);
        if (!dir) return null;

        let journal;
        try {
            journal = JSON.parse(fsImpl.readFileSync(path.join(dir, JOURNAL_FILE), 'utf8'));
        } catch (error) {
            report('error', 'JURNAL_TIDAK_TERBACA',
                'Jurnal transaksi "' + transactionId + '" tidak dapat dibaca atau bukan JSON ' +
                'yang sah: ' + error.message, { transactionId });
            return null;
        }

        if (!_isPlainObject(journal)) {
            report('error', 'JURNAL_RUSAK',
                'Jurnal transaksi "' + transactionId + '" bukan objek.', { transactionId });
            return null;
        }
        if (journal.journalFormatVersion !== JOURNAL_FORMAT_VERSION) {
            // Versi asing TIDAK dihapus dan TIDAK ditafsirkan sebagai sukses.
            // Versi yang lebih baru sangat mungkin punya aturan pemulihannya
            // sendiri, dan menebaknya dari sini berarti memulihkan dengan aturan
            // yang salah.
            report('error', 'JURNAL_VERSI_ASING',
                'Jurnal transaksi "' + transactionId + '" memakai format versi ' +
                journal.journalFormatVersion + ', bukan ' + JOURNAL_FORMAT_VERSION +
                '. Artefaknya dipertahankan apa adanya.', { transactionId });
            return null;
        }
        // Jenis catatan, dengan kebijakan pembaca yang dinyatakan di sini.
        //
        // Field yang TIDAK ADA berarti rename. Menaikkan versi format supaya
        // jenisnya wajib akan membuat setiap jurnal lama terbaca sebagai versi
        // asing: transaksi yang sedang tertunda saat aplikasi diperbarui akan
        // tertahan selamanya karena tidak seorang pun boleh memulihkannya. Itu
        // migrasi massal dengan biaya yang ditanggung pemasang, bukan kita.
        //
        // Jenis yang tidak dikenal ditolak apa adanya dan artefaknya dipertahankan,
        // dengan alasan yang sama seperti versi format asing: jenis yang lebih baru
        // punya aturan pemulihannya sendiri, dan menebaknya dari sini berarti
        // memulihkan dengan aturan yang salah.
        const kind = journal.kind === undefined || journal.kind === null
            ? RENAME_KIND : journal.kind;
        if (kind !== RENAME_KIND && kind !== RESTORE_KIND && kind !== IDENTITY_KIND) {
            report('error', 'JURNAL_JENIS_ASING',
                'Jurnal transaksi "' + transactionId + '" menyebut jenis "' + kind +
                '" yang tidak dikenal versi ini. Artefaknya dipertahankan apa adanya dan ' +
                'tidak ditafsirkan.', { transactionId, kind });
            return null;
        }
        if (kind === RESTORE_KIND) {
            let restoreOfSah = typeof journal.restoreOf === 'string' && journal.restoreOf !== '';
            if (restoreOfSah) {
                try { validatePathComponent(journal.restoreOf, 'Id transaksi'); }
                catch (_) { restoreOfSah = false; }
            }
            if (!restoreOfSah) {
                report('error', 'JURNAL_RUSAK',
                    'Transaksi pembalikan "' + transactionId + '" tidak menyebut transaksi ' +
                    'yang dibalikkannya dalam bentuk yang dapat dibaca.',
                    { transactionId, restoreOf: journal.restoreOf });
                return null;
            }
        } else if (journal.restoreOf !== undefined) {
            report('error', 'JURNAL_RUSAK',
                'Transaksi ' + (kind === IDENTITY_KIND ? 'identitas' : 'rename') + ' "' + transactionId +
                '" membawa rujukan pembalikan, jadi jenis dan isinya tidak sejalan.',
                { transactionId, restoreOf: journal.restoreOf });
            return null;
        }

        if (journal.transactionId !== transactionId) {
            report('error', 'JURNAL_SALAH_TEMPAT',
                'Jurnal di folder "' + transactionId + '" menyebut transaksi "' +
                journal.transactionId + '".', { transactionId });
            return null;
        }
        if (typeof journal.planFingerprint !== 'string' || !journal.planFingerprint
            || !Array.isArray(journal.documents) || journal.documents.length === 0
            || !_isPlainObject(journal.chapter)) {
            report('error', 'JURNAL_RUSAK',
                'Jurnal transaksi "' + transactionId + '" tidak memuat rencana dan daftar ' +
                'dokumen yang utuh.', { transactionId });
            return null;
        }

        // Chapter diikat lewat resolver PRODUK, bukan lewat chapterDir yang berdiri
        // sendiri. Tanpa ini, sebuah folder yang kebetulan berada di dalam akar
        // novel cukup untuk mengaku sebagai chapter transaksi ini.
        const chapterDir = _resolveChapter(journal.chapter.storyTitle, journal.chapter.chapter,
            (severity, code, message, extra) => report(severity, code,
                'Jurnal transaksi "' + transactionId + '": ' + message,
                Object.assign({ transactionId }, extra)));
        if (!chapterDir) return null;
        if (typeof journal.chapter.chapterDir !== 'string'
            || !isSamePath(journal.chapter.chapterDir, chapterDir)) {
            report('error', 'JURNAL_CHAPTER_TIDAK_COCOK',
                'Folder chapter yang dicatat jurnal tidak sama dengan lokasi yang dihasilkan ' +
                'resolver untuk novel dan chapter itu.',
                { transactionId, expected: chapterDir, recorded: journal.chapter.chapterDir });
            return null;
        }
        // Owner WAJIB ada dan berbentuk benar. Bentuk lamanya, "periksa kalau
        // kebetulan berupa string", menolak owner yang salah tetapi MENERIMA owner
        // yang hilang, null, angka, atau objek. Field yang tidak dapat dibaca
        // karena itu justru mematikan penjaganya sendiri, dan recovery kembali
        // punya izin menulis chapter mana pun yang kebetulan ditunjuk ejaan path
        // itu sekarang. Pola yang sama pernah muncul pada kelayakan pemulihan
        // (7.9): daftar larangan meloloskan apa yang belum terpikir, sedangkan
        // syarat yang harus dipenuhi tidak.
        if (typeof journal.chapter.canonicalKey !== 'string'
            || journal.chapter.canonicalKey === '') {
            report('error', 'JURNAL_OWNER_TIDAK_SAH',
                'Transaksi "' + transactionId + '" tidak mencatat identitas fisik chapter ' +
                'pemiliknya dalam bentuk yang dapat dibaca, jadi kepemilikannya tidak dapat ' +
                'dibuktikan. Artefaknya dipertahankan dan tidak ada yang dipulihkan otomatis.',
                { transactionId, recorded: journal.chapter.canonicalKey });
            return null;
        }
        if (journal.chapter.canonicalKey !== _chapterKey(chapterDir)) {
            report('error', 'JURNAL_CHAPTER_BERPINDAH',
                'Ejaan path chapter pada transaksi "' + transactionId + '" sekarang menunjuk ' +
                'direktori fisik yang berbeda dari saat transaksinya dibuat.',
                { transactionId, expected: journal.chapter.canonicalKey,
                    current: _chapterKey(chapterDir) });
            return null;
        }

        // Himpunan dokumen yang DIPERBOLEHKAN dibangun dari role dan kode bahasa,
        // lalu dicocokkan tepat. Berada di dalam folder chapter tidak membuktikan
        // sebuah berkas anggota transaksi rename: berkas tetangga di folder yang
        // sama juga memenuhi syarat itu.
        let ok = true;
        let sourceCount = 0;
        let chapterMetaCount = 0;
        const seenLanguages = new Set();
        journal.documents.forEach((doc, position) => {
            const label = doc && (doc.lang || doc.role === 'source' || doc.role === CHAPTER_META_ROLE)
                ? _documentLabel(doc) : 'dokumen #' + position;
            // Berkas yang belum ada sebelum transaksi dicatat dengan revisi sumber
            // null DAN backup null, keduanya sekaligus. Salah satu saja berarti
            // catatannya tidak utuh: revisi null dengan backup tertulis menyebut
            // backup yang tidak pernah dibuat, dan sebaliknya membuat recovery
            // menghapus berkas yang sebenarnya punya isi lama.
            const createsFile = _isPlainObject(doc) && doc.sourceByteRevision === null;
            if (!_isPlainObject(doc)
                || (typeof doc.sourceByteRevision !== 'string' && !createsFile)
                || typeof doc.candidateByteRevision !== 'string'
                || typeof doc.target !== 'string'
                || (createsFile ? doc.backup !== null : typeof doc.backup !== 'string')) {
                report('error', 'JURNAL_RUSAK',
                    'Catatan ' + label + ' pada transaksi "' + transactionId + '" tidak lengkap.',
                    { transactionId, lang: doc && doc.lang });
                ok = false;
                return;
            }
            if (createsFile && doc.role !== CHAPTER_META_ROLE) {
                report('error', 'JURNAL_RUSAK',
                    'Catatan ' + label + ' pada transaksi "' + transactionId + '" menyebut berkas yang ' +
                    'belum ada sebelum transaksi, padahal cuma chapter-meta.json yang boleh begitu.',
                    { transactionId, lang: doc.lang });
                ok = false;
                return;
            }
            if (doc.role === CHAPTER_META_ROLE && kind === IDENTITY_KIND) {
                chapterMetaCount++;
                if ((doc.lang !== null && doc.lang !== undefined) || chapterMetaCount > 1) {
                    report('error', 'JURNAL_ROLE_TIDAK_SAH',
                        'chapter-meta.json pada transaksi "' + transactionId + '" membawa kode bahasa ' +
                        'atau tercatat lebih dari sekali.', { transactionId, lang: doc.lang });
                    ok = false;
                    return;
                }
            } else if (doc.role === 'source') {
                sourceCount++;
                if (doc.lang !== null && doc.lang !== undefined) {
                    report('error', 'JURNAL_ROLE_TIDAK_SAH',
                        'Dokumen sumber pada transaksi "' + transactionId + '" tidak boleh ' +
                        'membawa kode bahasa.', { transactionId, lang: doc.lang });
                    ok = false;
                    return;
                }
            } else if (doc.role === 'translation') {
                if (typeof doc.lang !== 'string' || !LANGUAGE_CODE_PATTERN.test(doc.lang)) {
                    report('error', 'JURNAL_KODE_BAHASA_TIDAK_SAH',
                        'Kode bahasa "' + doc.lang + '" pada transaksi "' + transactionId +
                        '" di luar kontrak berkas terjemahan.', { transactionId, lang: doc.lang });
                    ok = false;
                    return;
                }
                if (seenLanguages.has(doc.lang)) {
                    report('error', 'JURNAL_DOKUMEN_GANDA',
                        'Bahasa "' + doc.lang + '" tercatat lebih dari sekali pada transaksi "' +
                        transactionId + '".', { transactionId, lang: doc.lang });
                    ok = false;
                    return;
                }
                seenLanguages.add(doc.lang);
            } else {
                report('error', 'JURNAL_ROLE_TIDAK_SAH',
                    'Role "' + doc.role + '" pada transaksi "' + transactionId + '" tidak dikenal.',
                    { transactionId, role: doc.role });
                ok = false;
                return;
            }

            const expectedTarget = _documentTarget(chapterDir, doc.role, doc.lang);
            if (!isSamePath(doc.target, expectedTarget)) {
                report('error', 'TARGET_BUKAN_ANGGOTA_TRANSAKSI',
                    'Target ' + label + ' pada transaksi "' + transactionId + '" bukan berkas ' +
                    'yang seharusnya dimiliki role itu.',
                    { transactionId, lang: doc.lang, target: doc.target, expected: expectedTarget });
                ok = false;
                return;
            }
            // Berkas yang dibuat transaksi ini tidak punya backup untuk dibuktikan.
            if (!createsFile) {
                const expectedBackup = path.join(dir, _backupFileName(doc.role, doc.lang));
                if (!isSamePath(doc.backup, expectedBackup)) {
                    report('error', 'BACKUP_BUKAN_MILIK_TRANSAKSI',
                        'Backup ' + label + ' pada transaksi "' + transactionId + '" bukan berkas ' +
                        'backup yang seharusnya dimiliki dokumen itu.',
                        { transactionId, lang: doc.lang, target: doc.backup, expected: expectedBackup });
                    ok = false;
                    return;
                }
                if (!_isInsideRoot(fsImpl, doc.backup, dir)) {
                    report('error', 'BACKUP_DI_LUAR_ARTEFAK',
                        'Backup ' + label + ' berada di luar folder artefak transaksi ini.',
                        { transactionId, lang: doc.lang, target: doc.backup });
                    ok = false;
                    return;
                }
                if (isSamePath(doc.backup, doc.target)) {
                    report('error', 'BACKUP_MENIMPA_SUMBER',
                        'Backup ' + label + ' menunjuk berkas yang sama dengan targetnya.',
                        { transactionId, lang: doc.lang, target: doc.target });
                    ok = false;
                    return;
                }
            }
            try {
                if (!_isRegularFileOrAbsent(fsImpl, doc.target)) {
                    report('error', 'TARGET_BUKAN_BERKAS_BIASA',
                        'Target ' + label + ' bukan berkas biasa.',
                        { transactionId, lang: doc.lang, target: doc.target });
                    ok = false;
                }
            } catch (error) {
                report('error', 'TARGET_TIDAK_DAPAT_DIPERIKSA',
                    'Target ' + label + ' tidak dapat diperiksa: ' + error.message,
                    { transactionId, lang: doc.lang, target: doc.target });
                ok = false;
            }
        });

        // Transaksi identitas menulis dokumen yang memang berubah saja, jadi naskah
        // dasar yang sudah ber-id boleh tidak ikut. Lebih dari satu tetap rusak.
        if (kind === IDENTITY_KIND ? sourceCount > 1 : sourceCount !== 1) {
            report('error', 'JURNAL_SUMBER_TIDAK_TUNGGAL',
                'Transaksi "' + transactionId + '" mencatat ' + sourceCount + ' dokumen sumber, ' +
                (kind === IDENTITY_KIND ? 'lebih dari satu.' : 'bukan tepat satu.'), { transactionId });
            ok = false;
        }

        return ok
            ? Object.assign({}, journal, { kind, chapterDir, artifactDir: dir })
            : null;
    }

    // ------------------------------------------------------------------------
    // 4.7 Bukti terminal
    //
    // Ini pemisahan yang paling menentukan di modul ini. Hash disk menjawab
    // "sejauh mana transaksi yang masih berjalan sudah menerapkan kandidatnya".
    // Ia TIDAK menjawab "apakah transaksi ini masih punya hak mengubah dokumen".
    // Isi chapter akan berubah lagi secara sah, dan sebuah rename baru bisa
    // menghasilkan byte yang kebetulan sama dengan kandidat transaksi lama.
    // Kalau hak menulis ikut ditentukan hash, arsip lama akan membatalkan commit
    // baru yang sudah benar.
    //
    // Yang mengakhiri hak itu adalah catatan terminal yang tersimpan dan
    // tervalidasi: receipt commit, atau catatan pemulihan. Keberadaan berkasnya
    // saja tidak cukup; isinya harus terikat ke transaksi, rencana, chapter, dan
    // daftar dokumen yang sama.
    // ------------------------------------------------------------------------

    function _buildReceipt(journalLike, kind, revisionOf) {
        return {
            receiptFormatVersion: RECEIPT_FORMAT_VERSION,
            kind,
            transactionId: journalLike.transactionId,
            planFingerprint: journalLike.planFingerprint,
            recordedAt: now(),
            chapter: {
                storyTitle: journalLike.chapter.storyTitle,
                chapter: journalLike.chapter.chapter
            },
            documents: journalLike.documents.map(doc => ({
                role: doc.role, lang: doc.lang, target: doc.target,
                byteRevision: revisionOf(doc)
            }))
        };
    }

    function _readTerminalRecord(journal, kind, report) {
        const file = kind === 'commit' ? COMMIT_RECEIPT_FILE : RECOVERY_RECEIPT_FILE;
        const target = path.join(journal.artifactDir, file);
        if (!fsImpl.existsSync(target)) return { present: false, valid: false };

        let record;
        try {
            record = JSON.parse(fsImpl.readFileSync(target, 'utf8'));
        } catch (error) {
            report('error', 'CATATAN_TERMINAL_RUSAK',
                'Catatan ' + kind + ' transaksi "' + journal.transactionId + '" ada tetapi ' +
                'bukan JSON yang sah, jadi ia bukan bukti selesai.',
                { transactionId: journal.transactionId, kind });
            return { present: true, valid: false };
        }

        const expectedRevision = (doc) => kind === 'commit'
            ? doc.candidateByteRevision : doc.sourceByteRevision;

        const cocok = _isPlainObject(record)
            && record.receiptFormatVersion === RECEIPT_FORMAT_VERSION
            && record.kind === kind
            && record.transactionId === journal.transactionId
            && record.planFingerprint === journal.planFingerprint
            && _isPlainObject(record.chapter)
            && record.chapter.storyTitle === journal.chapter.storyTitle
            && record.chapter.chapter === journal.chapter.chapter
            && Array.isArray(record.documents)
            && record.documents.length === journal.documents.length
            && journal.documents.every((doc, index) => {
                const entry = record.documents[index];
                return _isPlainObject(entry)
                    && entry.role === doc.role
                    && (entry.lang || null) === (doc.lang || null)
                    && typeof entry.target === 'string'
                    && isSamePath(entry.target, doc.target)
                    && entry.byteRevision === expectedRevision(doc);
            });

        if (!cocok) {
            report('error', 'CATATAN_TERMINAL_TIDAK_COCOK',
                'Catatan ' + kind + ' transaksi "' + journal.transactionId + '" ada tetapi ' +
                'tidak terikat ke transaksi, rencana, chapter, atau daftar dokumen yang sama, ' +
                'jadi ia bukan bukti selesai.', { transactionId: journal.transactionId, kind });
            return { present: true, valid: false };
        }
        return { present: true, valid: true, record };
    }

    // ------------------------------------------------------------------------
    // 4.8 Penerapan
    // ------------------------------------------------------------------------

    /**
     * Terapkan transaksi yang sudah disiapkan.
     *
     * @param {object} ticket hasil prepareRenameTransaction(). Yang dibaca CUMA
     *   `transactionId` dan `planFingerprint`; byte, path, dan daftar dokumen
     *   diambil dari catatan otoritatif layanan.
     * @param {{decision?:{planFingerprint:string, acknowledgedUnverifiable:boolean}}} [applyOptions]
     */
    function applyRenameTransaction(ticket, applyOptions) {
        return _applyPrepared(ticket, applyOptions, [RENAME_KIND, RESTORE_KIND]);
    }

    /**
     * Terapkan transaksi identitas yang disiapkan prepareIdentityTransaction().
     * Pintunya terpisah dari rename: tiket identitas tidak diterima
     * applyRenameTransaction(), dan sebaliknya.
     */
    function applyIdentityTransaction(ticket) {
        return _applyPrepared(ticket, {}, [IDENTITY_KIND]);
    }

    function _applyPrepared(ticket, applyOptions, kinds) {
        const issues = [];
        const report = _reporter(issues);
        const applyOpts = applyOptions || {};

        const transactionId = ticket && ticket.transactionId;
        const record = typeof transactionId === 'string' ? prepared.get(transactionId) : undefined;
        if (!record) {
            report('error', 'TRANSAKSI_TIDAK_DIKENAL',
                'Tidak ada transaksi tersiap dengan id itu pada layanan ini. Transaksi yang ' +
                'disiapkan instance lain tidak dapat diterapkan dari sini.');
            return { ok: false, state: 'ditolak', issues, receipt: null };
        }
        if (!kinds.includes(record.kind)) {
            report('error', 'TRANSAKSI_BUKAN_UNTUK_PINTU_INI',
                'Transaksi "' + transactionId + '" berjenis "' + record.kind + '", jadi tidak ' +
                'diterapkan lewat pintu ini.', { kind: record.kind });
            return { ok: false, state: 'ditolak', issues, receipt: null };
        }
        if (record.applied) {
            report('error', 'TRANSAKSI_SUDAH_DIPAKAI',
                'Transaksi ini sudah pernah diterapkan. Susun rencana baru dari isi yang sekarang.');
            return { ok: false, state: 'ditolak', issues, receipt: null };
        }
        if (ticket.planFingerprint !== record.planFingerprint) {
            report('error', 'TIKET_TIDAK_COCOK', 'Tiket yang diberikan bukan tiket rencana ini.');
            return { ok: false, state: 'ditolak', issues, receipt: null };
        }

        // Keputusan atas tujuan yang tidak dapat dipastikan. Ia WAJIB menyebut
        // sidik jari rencana yang sama: keputusan untuk rencana lain, chapter
        // lain, atau revisi lain bukan keputusan untuk yang ini.
        if (record.requiresDecision) {
            const decision = applyOpts.decision;
            if (!_isPlainObject(decision) || decision.acknowledgedUnverifiable !== true) {
                report('error', 'KEPUTUSAN_BELUM_ADA',
                    'Rencana ini memuat tujuan yang tidak dapat dipastikan (' +
                    record.verification + '), jadi penerapannya ditolak tanpa keputusan ' +
                    'eksplisit dari pemanggil.', { verification: record.verification });
                return { ok: false, state: 'ditolak', issues, receipt: null };
            }
            if (decision.planFingerprint !== record.planFingerprint) {
                report('error', 'KEPUTUSAN_UNTUK_RENCANA_LAIN',
                    'Keputusan yang diberikan terikat ke rencana yang berbeda, jadi ia gugur.');
                return { ok: false, state: 'ditolak', issues, receipt: null };
            }
        }

        const key = record.canonicalKey;
        if (coordinator.isBusy(key)) {
            report('error', 'CHAPTER_SEDANG_DIPAKAI',
                'Chapter ini sedang dipakai operasi lain pada layanan yang sama.');
            return { ok: false, state: 'ditolak', issues, receipt: null };
        }

        // Keadaan artefak yang TIDAK DAPAT DIPERIKSA bukan izin menulis. Discovery
        // membedakan "tidak ada transaksi tertunda" dari "keadaannya tidak
        // diketahui", dan apply wajib menghormati keduanya: transaksi rusak yang
        // pemiliknya belum dapat dibaca tidak boleh disimpulkan milik chapter lain.
        const discovery = findPendingTransactions();
        if (!discovery.ok) {
            discovery.issues.filter(issue => issue.severity === 'error')
                .forEach(issue => issues.push(issue));
            report('error', 'ARTEFAK_TIDAK_DAPAT_DIPERIKSA',
                'Keadaan transaksi yang tertunda tidak dapat dipastikan, jadi penerapan baru ' +
                'ditahan sampai keadaannya diketahui.');
            return { ok: false, state: 'ditolak', issues, receipt: null };
        }
        const blocking = discovery.transactions.filter(
            item => item.chapterKey === key || item.chapterKey === null);
        if (blocking.length > 0) {
            report('error', 'CHAPTER_MENUNGGU_RECOVERY',
                'Masih ada transaksi yang belum selesai dan dapat menyangkut chapter ini (' +
                blocking.map(item => item.transactionId).join(', ') +
                '). Selesaikan pemulihannya dulu.',
                { pending: blocking.map(item => item.transactionId) });
            return { ok: false, state: 'ditolak', issues, receipt: null };
        }
        // Lalu sumber lain di koordinator yang sama (transaksi referensi aset VN-07 C3E).
        // Ini satu-satunya pintu rename, restore, dan identitas, jadi ketiganya ikut.
        // Transaksi ini sendiri belum punya artefak di titik ini (jurnal baru ditulis
        // di bawah lock), jadi tidak ada yang dikecualikan.
        if (_sharedPendingBlocks(key, report, issues, null)) {
            return { ok: false, state: 'ditolak', issues, receipt: null };
        }

        const lock = coordinator.acquire(key);
        try {
            return _applyLocked(record, issues, report, lock);
        } finally {
            lock.release();
        }
    }

    /**
     * Gerbang pending BERSAMA: semua sumber yang didaftarkan ke koordinator, bukan
     * cuma discovery executor ini. Discovery sendiri tetap dibaca lebih dulu oleh
     * pemanggil dan tetap lebih ketat; ini tambahan, bukan pengganti.
     *
     * `own` cuma dipakai recovery: transaksi yang sedang dipulihkan tentu masih
     * tertunda, dan tanpa pengecualian ia menunggu dirinya sendiri. Pengecualiannya
     * sempit dan dicocokkan dari jurnal yang sudah lolos _loadJournal(): id, jenis,
     * dan kunci chapter yang sama sekaligus. Transaksi lain di chapter ini, dari
     * executor ini maupun dari layanan lain, tetap menahan.
     *
     * @returns {boolean} true kalau ditahan; sebabnya sudah dicatat ke `issues`
     */
    function _sharedPendingBlocks(key, report, issues, own) {
        const shared = coordinator.pendingFor(key);
        if (!shared.ok) {
            // Satu transaksi bisa muncul sekali per kunci pemiliknya; diagnosisnya cukup sekali.
            const seen = new Set();
            (shared.issues || []).forEach((issue) => {
                if (!issue || issue.severity !== 'error') return;
                const tanda = issue.code + '\n' + issue.message;
                if (seen.has(tanda)) return;
                seen.add(tanda);
                issues.push(issue);
            });
            report('error', 'ARTEFAK_TIDAK_DAPAT_DIPERIKSA',
                'Keadaan transaksi lain yang dapat menyangkut chapter ini tidak dapat dipastikan, jadi ' +
                'penulisan ditahan sampai keadaannya diketahui.');
            return true;
        }
        const others = shared.blocking.filter(item => !(own && item
            && item.transactionId === own.transactionId && item.kind === own.kind && item.chapterKey === key));
        if (others.length > 0) {
            const ids = [...new Set(others.map(item => item.transactionId).filter(Boolean))];
            report('error', 'CHAPTER_MENUNGGU_RECOVERY',
                'Masih ada transaksi yang belum selesai dan menyangkut chapter ini (' + ids.join(', ') +
                '), termasuk dari layanan transaksi lain. Selesaikan pemulihannya dulu.', { pending: ids });
            return true;
        }
        return false;
    }

    function _applyLocked(record, issues, report, lock) {
        // --- 1. Periksa ulang seluruh dokumen SEBELUM target pertama disentuh ---
        const rechecked = record.kind === IDENTITY_KIND
            ? _recheckIdentity(record, report, lock)
            : _recheckDocuments(record, report);
        if (!rechecked) {
            return { ok: false, state: 'ditolak', issues, receipt: null };
        }

        const dir = _artifactDir(record.transactionId, report);
        if (!dir) return { ok: false, state: 'ditolak', issues, receipt: null };
        const journalPath = path.join(dir, JOURNAL_FILE);

        // --- 2. Backup byte per byte, lalu jurnal ---
        try {
            fsImpl.mkdirSync(dir, { recursive: true });
            record.progress = [];
            // Jurnal ditulis LEBIH DULU, sebelum satu backup pun. Kalau backup
            // yang duluan, sebuah kegagalan di tengahnya meninggalkan folder
            // berisi backup tanpa keterangan apa pun, dan dari luar itu tidak
            // dapat dibedakan dari transaksi yang jurnalnya hilang SESUDAH target
            // diganti. Yang pertama tidak pernah menyentuh target; yang kedua
            // mungkin sudah. Menebaknya berarti salah satu tebakan itu keliru.
            _writeJson(journalPath, _buildJournal(record, 'disiapkan'));
            record.documents.forEach((doc) => {
                // Berkas yang belum ada tidak dicadangkan. Backup kosong buatan
                // sendiri akan terbaca recovery sebagai "isi lama", lalu
                // dikembalikan ke chapter sebagai berkas yang tidak pernah ada.
                if (doc.sourceByteRevision === null) return;
                const backupPath = path.join(dir, _backupFileName(doc.role, doc.lang));
                atomicWriteFileSync(backupPath, doc.sourceBytes, { fsImpl });
                // Dibaca kembali, bukan diasumsikan. Backup yang tidak dapat
                // dibuktikan isinya bukan backup, dan seluruh recovery bergantung
                // padanya.
                const readBackRevision = _hashBytes(fsImpl.readFileSync(backupPath));
                if (readBackRevision !== doc.sourceByteRevision) {
                    const error = new Error('Backup untuk ' + _documentLabel(doc) +
                        ' tidak sama dengan sumbernya.');
                    error.code = 'BACKUP_TIDAK_COCOK';
                    throw error;
                }
            });

            _writeJson(journalPath, _buildJournal(record, 'siap'));
        } catch (error) {
            report('error', 'PERSIAPAN_GAGAL',
                'Backup atau jurnal gagal disiapkan, jadi tidak ada satu pun target yang ' +
                'diubah: ' + error.message, { cause: error.code });
            return { ok: false, state: 'ditolak', issues, receipt: null };
        }

        // --- 3. Ganti target ---
        record.applied = true;
        let writeError = null;
        let writtenCount = 0;
        try {
            _writeJson(journalPath, _buildJournal(record, 'menerapkan'));
            record.documents.forEach((doc) => {
                atomicWriteFileSync(doc.target, doc.candidateBytes, { fsImpl });
                writtenCount++;
                record.progress.push({ role: doc.role, lang: doc.lang, at: now() });
                // Best-effort, dan memang cuma itu. Kalau pencatatan ini gagal,
                // recovery tetap benar karena ia membaca hash target di disk.
                try { _writeJson(journalPath, _buildJournal(record, 'menerapkan')); } catch (_) { }
            });
        } catch (error) {
            writeError = error;
        }

        // --- 4. Bukti dari disk, bukan dari catatan sendiri ---
        if (!writeError) {
            record.documents.forEach((doc) => {
                let currentRevision = null;
                try {
                    currentRevision = _hashBytes(fsImpl.readFileSync(doc.target));
                } catch (error) {
                    writeError = writeError || error;
                    return;
                }
                if (currentRevision !== doc.candidateByteRevision) {
                    const error = new Error('Isi ' + _documentLabel(doc) +
                        ' di disk tidak sama dengan kandidatnya sesudah ditulis.');
                    error.code = 'HASIL_TIDAK_COCOK';
                    writeError = writeError || error;
                }
            });
        }

        if (writeError) {
            report('error', 'PENERAPAN_GAGAL',
                'Penerapan berhenti setelah ' + writtenCount + ' dari ' + record.documents.length +
                ' dokumen: ' + writeError.message, { cause: writeError.code, written: writtenCount });
            // Pemulihan langsung berjalan DI DALAM kunci chapter yang sedang
            // dipegang apply ini, jadi ia tidak boleh menolak dirinya sendiri.
            const recovery = _recoverFromJournal(record.transactionId, report, issues,
                { heldLock: true });
            return {
                ok: false,
                state: recovery.ok ? 'dipulihkan' : 'perlu-recovery',
                issues, receipt: null, recovery
            };
        }

        // --- 5. Commit ---
        // Titik commit-nya SATU: receipt yang tersimpan dan tervalidasi. Penanda
        // jurnal sesudahnya cuma keterangan; kalau ia gagal, transaksinya tetap
        // selesai, dan discovery, inspect, serta recover sama-sama membaca receipt
        // yang sama sehingga keempatnya tidak pernah berbeda pendapat.
        const journalForReceipt = _buildJournal(record, 'committed');
        const receipt = _buildReceipt(journalForReceipt, 'commit', doc => doc.candidateByteRevision);
        try {
            _writeJson(path.join(dir, COMMIT_RECEIPT_FILE), receipt);
        } catch (error) {
            // Targetnya memang sudah benar semua, tetapi tanpa bukti commit yang
            // tersimpan tidak ada cara membedakannya dari transaksi yang mati
            // tepat sebelum menulis buktinya. Melaporkan sukses di sini berarti
            // recovery berikutnya akan membatalkan sesuatu yang disebut berhasil.
            report('error', 'COMMIT_TIDAK_TERCATAT',
                'Seluruh dokumen sudah ditulis, tetapi catatan commit-nya gagal disimpan: ' +
                error.message + ' Transaksi ini ditandai perlu recovery.', { cause: error.code });
            return { ok: false, state: 'perlu-recovery', issues, receipt: null };
        }

        try {
            _writeJson(journalPath, journalForReceipt);
        } catch (error) {
            report('warning', 'JURNAL_COMMIT_TIDAK_DIPERBARUI',
                'Commit-nya sudah tercatat pada receipt, tetapi penanda pada jurnal gagal ' +
                'diperbarui: ' + error.message + ' Keadaan transaksi tetap terbaca dari ' +
                'receipt-nya.', { cause: error.code });
        }

        return { ok: true, state: 'committed', issues, receipt };
    }

    // ------------------------------------------------------------------------
    // 4.9 Pemeriksaan dan penemuan
    // ------------------------------------------------------------------------

    /**
     * Keadaan sebuah transaksi.
     *
     * Urutannya penting. Bukti terminal dibaca LEBIH DULU: transaksi yang sudah
     * selesai tidak lagi punya hak menulis, apa pun isi berkasnya sekarang. Baru
     * sesudah itu kemajuan dibaca dari hash target di disk, karena jurnal dan
     * catatan kemajuan bisa tertinggal satu langkah dari kenyataan saat proses
     * mati.
     */
    function inspectTransaction(transactionId) {
        const issues = [];
        const report = _reporter(issues);
        const journal = _loadJournal(transactionId, report);
        if (!journal) {
            return { ok: false, state: 'tidak-dapat-dipastikan', issues, documents: [],
                transactionId, chapterKey: null, kind: null, restoreOf: null };
        }
        const kind = journal.kind;
        const restoreOf = journal.restoreOf || null;

        // Tanpa fallback. Mengganti owner yang hilang dengan hasil resolusi path
        // terkini berarti menjawab "siapa pemiliknya" dengan "siapa pun yang
        // ditunjuk ejaan itu sekarang". _loadJournal() sudah menjamin field ini
        // ada dan berbentuk benar, jadi tidak ada yang perlu ditebak di sini.
        const chapterKey = journal.chapter.canonicalKey;
        const commit = _readTerminalRecord(journal, 'commit', report);
        const recovery = _readTerminalRecord(journal, 'recovery', report);

        if (commit.present && !commit.valid) {
            return { ok: false, state: 'tidak-dapat-dipastikan', issues, documents: [],
                transactionId, chapterKey, kind, restoreOf };
        }
        if (recovery.present && !recovery.valid) {
            return { ok: false, state: 'tidak-dapat-dipastikan', issues, documents: [],
                transactionId, chapterKey, kind, restoreOf };
        }
        if (commit.valid && recovery.valid) {
            report('error', 'BUKTI_TERMINAL_BERTENTANGAN',
                'Transaksi "' + transactionId + '" punya catatan commit DAN catatan pemulihan ' +
                'sekaligus.', { transactionId });
            return { ok: false, state: 'tidak-dapat-dipastikan', issues, documents: [],
                transactionId, chapterKey, kind, restoreOf };
        }
        if (commit.valid) {
            return { ok: true, state: 'sudah-committed', terminal: true, issues, documents: [],
                transactionId, chapterKey, kind, restoreOf, journalState: journal.state };
        }
        if (recovery.valid) {
            return { ok: true, state: 'sudah-dipulihkan', terminal: true, issues, documents: [],
                transactionId, chapterKey, kind, restoreOf, journalState: journal.state };
        }

        const documents = [];
        let conflict = false;
        let unknown = false;
        let appliedCount = 0;

        journal.documents.forEach((doc) => {
            const label = _documentLabel(doc);
            // Berkas yang belum ada sebelum transaksi (chapter-meta.json baru). Untuk
            // berkas seperti itu "tidak ada" justru keadaan sebelum, bukan berkas
            // yang hilang, dan tidak ada backup yang bisa atau perlu dipakai.
            const createsFile = doc.sourceByteRevision === null;
            let currentRevision = null;
            let missing = false;
            try {
                if (fsImpl.existsSync(doc.target)) {
                    currentRevision = _hashBytes(fsImpl.readFileSync(doc.target));
                } else {
                    missing = true;
                }
            } catch (error) {
                report('error', 'TARGET_TIDAK_TERBACA',
                    'Target ' + label + ' tidak dapat dibaca: ' + error.message,
                    { lang: doc.lang, target: doc.target });
                unknown = true;
                documents.push({ lang: doc.lang, target: doc.target, state: 'tidak-terbaca' });
                return;
            }

            let backupUsable = false;
            if (!createsFile) {
                try {
                    backupUsable = fsImpl.existsSync(doc.backup)
                        && _hashBytes(fsImpl.readFileSync(doc.backup)) === doc.sourceByteRevision;
                } catch (_) { backupUsable = false; }
            }

            let state;
            if (missing) {
                state = createsFile ? 'belum-diganti' : 'hilang';
                if (!createsFile) conflict = true;
            } else if (currentRevision === doc.candidateByteRevision) {
                state = 'sudah-diganti';
                appliedCount++;
            } else if (!createsFile && currentRevision === doc.sourceByteRevision) {
                state = 'belum-diganti';
            } else {
                state = 'versi-ketiga';
                conflict = true;
            }

            if (!createsFile && !backupUsable) {
                report('warning', 'BACKUP_TIDAK_DAPAT_DIPAKAI',
                    'Backup ' + label + ' tidak ada atau isinya tidak sama dengan sumber yang ' +
                    'dicatat jurnal.', { lang: doc.lang, target: doc.backup });
            }

            documents.push({ lang: doc.lang, target: doc.target, state,
                currentByteRevision: currentRevision, backupUsable: createsFile ? null : backupUsable });
        });

        let state;
        if (unknown) state = 'tidak-dapat-dipastikan';
        else if (conflict) state = 'konflik';
        else if (appliedCount === 0) state = 'belum-menerapkan';
        else if (appliedCount === journal.documents.length) state = 'seluruhnya-menerapkan';
        else state = 'sebagian-menerapkan';

        // `ok` berarti KEADAANNYA DIKETAHUI, bukan "tidak ada masalah". Target yang
        // gagal dibaca membuat keadaan transaksi tidak dapat dipastikan, dan
        // pemakainya (discovery, apply, recovery) harus memperlakukannya begitu.
        // Sekadar mencatat issue bertingkat error tidak cukup selama pemanggilnya
        // tetap menerima hasilnya sebagai jawaban.
        return { ok: !unknown, state, terminal: false, issues, documents,
            transactionId, chapterKey, kind, restoreOf, journalState: journal.state };
    }

    /**
     * Transaksi yang masih menahan chapter-nya.
     *
     * `ok: false` berarti keadaan artefak TIDAK DAPAT DIPERIKSA, dan itu jawaban
     * yang berbeda dari "tidak ada transaksi tertunda". Menyamakan keduanya
     * mengubah kegagalan membaca direktori menjadi izin menulis.
     *
     * `failuresScoped` menjawab pertanyaan yang berbeda lagi: SIAPA yang terkena
     * kegagalan itu. Kegagalan membaca target sebuah transaksi punya alamat, yaitu
     * chapter yang tercatat sebagai pemiliknya di jurnal, dan alamat itu ikut pada
     * catatan transaksinya (`chapterKey` beserta `stateKnown: false`). Kegagalan
     * enumerasi tidak punya alamat sama sekali: yang gagal justru pertanyaan
     * "transaksi mana saja yang ada di sini", jadi daftar yang keluar darinya tidak
     * membuktikan apa pun tentang chapter mana pun. Yang pertama `failuresScoped:
     * true`, yang kedua `false`. Pemakainya menahan chapter yang beralamat pada
     * kasus pertama, dan menahan semuanya pada kasus kedua.
     *
     * Transaksi terminal (punya receipt commit atau catatan pemulihan yang sah)
     * tidak pernah masuk daftar: artefaknya sengaja dipertahankan sebagai riwayat,
     * tetapi riwayat tidak menahan pekerjaan baru.
     */
    function findPendingTransactions() {
        const issues = [];
        const report = _reporter(issues);
        const transactions = [];

        if (!fsImpl.existsSync(artifactsRoot)) {
            return { ok: true, failuresScoped: true, transactions, issues };
        }

        let entries;
        try {
            entries = fsImpl.readdirSync(artifactsRoot);
        } catch (error) {
            report('error', 'ARTEFAK_TIDAK_TERBACA',
                'Folder artefak transaksi tidak dapat dibaca: ' + error.message +
                ' Keadaan transaksi tertunda karena itu tidak diketahui.');
            return { ok: false, failuresScoped: false, transactions, issues };
        }

        let ok = true;
        // Kegagalan yang tidak bisa dititipkan pada satu catatan transaksi pun.
        // Folder asing dan folder artefak yang tidak terbaca masuk ke sini: dari
        // luar, keduanya masih bisa menyimpan transaksi milik chapter mana pun.
        let unscoped = false;
        entries.forEach((entry) => {
            const dir = _artifactDir(entry, null);
            if (!dir) {
                report('error', 'ARTEFAK_TIDAK_DIKENAL',
                    'Folder "' + entry + '" di akar artefak bukan folder transaksi yang sah. ' +
                    'Isinya tidak dihapus dan tidak ditafsirkan.', { transactionId: entry });
                ok = false;
                unscoped = true;
                return;
            }
            let isiFolder;
            try {
                isiFolder = fsImpl.readdirSync(dir);
            } catch (error) {
                report('error', 'ARTEFAK_TIDAK_TERBACA',
                    'Folder artefak "' + entry + '" tidak dapat diperiksa: ' + error.message,
                    { transactionId: entry });
                ok = false;
                unscoped = true;
                return;
            }
            if (!isiFolder.includes(JOURNAL_FILE)) {
                // Folder KOSONG dapat dijelaskan: ia dibuat lalu jurnalnya gagal
                // ditulis, dan urutan di 4.6 menjamin belum ada backup maupun
                // target yang disentuh.
                if (isiFolder.length === 0) return;
                // Folder BERISI tanpa jurnal tidak dapat dijelaskan. Ia bisa
                // berarti transaksi yang jurnalnya hilang sesudah target diganti,
                // dan menebaknya sebagai "persiapan yang belum sempat apa-apa"
                // berarti membuka chapter yang mungkin sedang setengah tertulis.
                // Artefaknya TIDAK dihapus; keputusannya harus eksplisit.
                // Pemiliknya tidak diketahui, jadi alamatnya "chapter mana pun":
                // `chapterKey: null` menahan semuanya. Issue-nya dititipkan pada
                // catatannya juga, bukan cuma ke daftar teratas, supaya writer yang
                // ditahan bisa menyebut alasan yang sebenarnya.
                const tanpaJurnal = {
                    severity: 'error', code: 'ARTEFAK_TANPA_JURNAL',
                    message: 'Folder artefak "' + entry + '" berisi ' + isiFolder.length +
                        ' berkas tetapi tidak punya jurnal, jadi pemiliknya dan keadaannya ' +
                        'tidak dapat dipastikan. Periksa isinya lalu putuskan sendiri: ' +
                        'pulihkan dari backup yang ada di sana, atau pindahkan folder itu ' +
                        'keluar akar artefak.',
                    transactionId: entry, target: dir
                };
                issues.push(tanpaJurnal);
                ok = false;
                transactions.push({
                    transactionId: entry, state: 'tidak-dapat-dipastikan',
                    kind: null, restoreOf: null,
                    chapterKey: null, stateKnown: false, issues: [tanpaJurnal]
                });
                return;
            }

            const inspection = inspectTransaction(entry);
            const owner = inspection.chapterKey === undefined ? null : inspection.chapterKey;

            // Issue yang pemiliknya belum terbukti naik ke daftar teratas, karena ia
            // memang menyangkut semua chapter. Yang pemiliknya sudah terbukti tidak,
            // dan bukan demi kerapian: naik ke sana berarti writer chapter lain
            // membaca diagnosis tentang chapter yang tak ada hubungannya dengan
            // permintaannya, lalu ikut ditahan olehnya.
            if (owner === null) {
                inspection.issues.filter(issue => issue.severity === 'error')
                    .forEach(issue => issues.push(issue));
            }

            if (inspection.ok && inspection.terminal) return;
            if (!inspection.ok) ok = false;

            // Pemilik yang belum dapat dibaca dicatat dengan `chapterKey: null`.
            // Apply memperlakukannya sebagai penahan, karena "belum diketahui"
            // bukan berarti "pasti milik chapter lain".
            transactions.push({
                transactionId: entry,
                state: inspection.state,
                kind: inspection.kind === undefined ? null : inspection.kind,
                restoreOf: inspection.restoreOf === undefined ? null : inspection.restoreOf,
                chapterKey: owner,
                // Bedanya dengan transaksi tertunda biasa: yang ini bukan sekadar
                // belum selesai, keadaannya memang tidak terbaca. Pemakainya perlu
                // tahu supaya penolakannya menyebut alasan yang benar.
                stateKnown: inspection.ok,
                issues: inspection.issues
            });
        });

        return { ok, failuresScoped: !unscoped, transactions, issues };
    }

    // ------------------------------------------------------------------------
    // 4.10 Pembalikan: transaksi baru di atas pasangan byte yang sudah terbukti
    //
    // Undo dan Redo di sini bukan recovery, dan bukan rename dengan nama ditukar.
    // Keduanya transaksi tulis penuh seperti rename, lengkap dengan pemeriksaan
    // revisi, backup, jurnal, receipt, dan pemulihan. Yang berbeda cuma dari mana
    // pasangan byte-nya datang: dari artefak transaksi lain yang SUDAH punya
    // receipt commit, bukan dari planner dan bukan dari pemanggil.
    //
    // Backup transaksi itu memuat keadaan SEBELUM, dan target di disk memuat
    // keadaan SESUDAH. Membalikkannya karena itu cuma menukar peran keduanya:
    // sumbernya byte yang sekarang ada di disk, kandidatnya byte dari backup.
    // Karena yang ditulis byte apa adanya, indentasi, field extension, id entri,
    // dan teks terjemahan kembali persis, tanpa satu pun yang perlu ditebak.
    //
    // Menjalankan planner dengan nama ditukar akan terlihat lebih sederhana dan
    // salah dalam dua cara sekaligus. Ia mengarang byte baru, jadi perapian orang
    // lain ikut hilang dan urutan field bisa bergeser. Dan ia gagal total begitu
    // nama lama sudah dipakai deklarasi lain yang muncul sesudah rename, padahal
    // byte sebelumnya masih tersimpan utuh di backup.
    //
    // Yang diterima dari pemanggil cuma ID transaksi sumbernya. Path, byte, revisi,
    // daftar bahasa, dan pemilik chapter semuanya dibaca dari jurnal yang sudah
    // lolos _loadJournal(), jadi tidak ada jalan bagi pemanggil menitipkan sasaran
    // atau isi tulisan sendiri lewat sini.
    // ------------------------------------------------------------------------

    /**
     * Susun transaksi yang mengembalikan seluruh dokumen ke keadaan SEBELUM
     * transaksi `sourceTransactionId`.
     *
     * Arah Undo dan Redo tidak dibedakan di sini, dan itu disengaja. Membalik
     * sebuah pembalikan adalah operasi yang sama persis atas transaksi yang lain:
     * Undo rename R membalik R, lalu Redo-nya membalik transaksi Undo tadi.
     * Urutannya milik riwayat di layanan operasi, bukan milik executor.
     */
    function prepareRestoreTransaction(request) {
        const issues = [];
        const report = _reporter(issues);
        const req = request || {};
        const sourceTransactionId = req.sourceTransactionId;

        const journal = _loadJournal(sourceTransactionId, report);
        if (!journal) return { ok: false, issues, transaction: null };

        // Penerapan identitas bukan bagian riwayat Undo/Redo rename. Membaliknya
        // dari sini akan menghapus id yang sudah resmi tanpa jalur yang pernah
        // ditinjau untuk itu, dan chapter-meta.json barunya tidak punya backup
        // yang bisa ditukar perannya.
        if (journal.kind === IDENTITY_KIND) {
            report('error', 'SUMBER_PEMBALIKAN_BUKAN_RENAME',
                'Transaksi "' + sourceTransactionId + '" adalah penerapan identitas, jadi tidak ' +
                'dibalik lewat pembatalan rename.', { transactionId: sourceTransactionId });
            return { ok: false, issues, transaction: null };
        }

        // Cuma transaksi yang BENAR-BENAR committed yang punya keadaan sesudah.
        // Transaksi tertunda belum tentu sempat menulis apa pun, dan transaksi yang
        // sudah dipulihkan justru sudah dikembalikan: membalik keduanya berarti
        // menulis byte yang tidak pernah sah menjadi isi chapter ini.
        const inspection = inspectTransaction(sourceTransactionId);
        inspection.issues.filter(issue => issue.severity === 'error')
            .forEach(issue => issues.push(issue));
        if (!inspection.ok || inspection.state !== 'sudah-committed') {
            report('error', 'SUMBER_PEMBALIKAN_BUKAN_COMMIT',
                'Transaksi "' + sourceTransactionId + '" tidak terbukti committed (' +
                inspection.state + '), jadi tidak ada keadaan sesudah yang dapat dibalik.',
                { transactionId: sourceTransactionId, state: inspection.state });
            return { ok: false, issues, transaction: null };
        }

        const disusun = _withReadOnlySnapshot({
            storyTitle: journal.chapter.storyTitle, chapter: journal.chapter.chapter
        }, issues, report, (snapshot) => {
            if (snapshot.canonicalKey !== journal.chapter.canonicalKey) {
                report('error', 'OWNER_CHAPTER_BERPINDAH',
                    'Ejaan path chapter transaksi ini sekarang menunjuk folder yang berbeda ' +
                    'dari folder pemiliknya, jadi tidak ada yang dibalikkan.',
                    { expected: journal.chapter.canonicalKey, current: snapshot.canonicalKey });
                return null;
            }

            // Bahasa yang DITAMBAH maupun DIHAPUS sesudah transaksi itu sama-sama
            // membatalkan. Yang ditambah tidak punya pasangan byte sama sekali, dan
            // yang dihapus akan lahir kembali dari backup seolah kreator tidak
            // pernah menghapusnya.
            const bahasaJurnal = journal.documents
                .filter(doc => doc.role === 'translation').map(doc => doc.lang).sort().join('|');
            const bahasaSekarang = snapshot.languages.slice().sort().join('|');
            if (bahasaJurnal !== bahasaSekarang) {
                report('error', 'DAFTAR_BAHASA_BERUBAH',
                    'Daftar bahasa chapter ini berubah sejak transaksi yang hendak dibalik (' +
                    (bahasaJurnal || 'tidak ada') + '; sekarang: ' +
                    (bahasaSekarang || 'tidak ada') + ').',
                    { planned: bahasaJurnal.split('|').filter(Boolean),
                        current: snapshot.languages });
                return null;
            }

            const documents = [];
            let ok = true;
            journal.documents.forEach((doc) => {
                const label = doc.lang ? 'terjemahan "' + doc.lang + '"' : 'script.json';
                const current = snapshot.documents.find(
                    other => other.role === doc.role && (other.lang || null) === (doc.lang || null));
                if (!current) {
                    report('error', 'DOKUMEN_HILANG',
                        'Berkas ' + label + ' sudah tidak ada, jadi tidak ada yang dibalikkan.',
                        { lang: doc.lang, target: doc.target });
                    ok = false;
                    return;
                }
                // Disk WAJIB masih berisi hasil transaksi itu. Perubahan apa pun
                // sesudahnya, termasuk yang cuma menyentuh indentasi, membuat
                // pembalikan ini menimpa pekerjaan yang bukan miliknya. Revisi byte
                // yang dipakai di sini, bukan revisi konten planner, dengan alasan
                // yang sama seperti pada _recheckDocuments().
                if (current.byteRevision !== doc.candidateByteRevision) {
                    report('error', 'DOKUMEN_BERUBAH',
                        'Berkas ' + label + ' tidak lagi berisi hasil transaksi yang hendak ' +
                        'dibalik, jadi membalikkannya akan menimpa perubahan lain.',
                        { lang: doc.lang, target: doc.target,
                            expected: doc.candidateByteRevision, current: current.byteRevision });
                    ok = false;
                    return;
                }

                let backupBytes = null;
                try {
                    if (fsImpl.existsSync(doc.backup)) backupBytes = fsImpl.readFileSync(doc.backup);
                } catch (error) {
                    report('error', 'BACKUP_TIDAK_TERBACA',
                        'Backup ' + label + ' tidak dapat dibaca: ' + error.message,
                        { lang: doc.lang, target: doc.backup });
                    ok = false;
                    return;
                }
                if (backupBytes === null || _hashBytes(backupBytes) !== doc.sourceByteRevision) {
                    report('error', 'BACKUP_TIDAK_DAPAT_DIPAKAI',
                        'Backup ' + label + ' tidak ada atau isinya tidak sama dengan sumber ' +
                        'yang dicatat jurnal, jadi keadaan sebelumnya tidak dapat dibuktikan.',
                        { lang: doc.lang, target: doc.backup });
                    ok = false;
                    return;
                }
                if (doc.sourceByteRevision === doc.candidateByteRevision) {
                    report('error', 'KANDIDAT_SAMA_DENGAN_SUMBER',
                        'Transaksi yang hendak dibalik mencatat byte sebelum dan sesudah yang ' +
                        'sama untuk ' + label + ', jadi keadaan pembalikannya tidak akan dapat ' +
                        'dibedakan saat recovery.', { lang: doc.lang, target: doc.target });
                    ok = false;
                    return;
                }

                documents.push({
                    role: doc.role,
                    lang: doc.lang === undefined ? null : doc.lang,
                    // Diturunkan lagi dari lokasi chapter yang barusan diresolusi,
                    // bukan disalin dari jurnal. _loadJournal() sudah membuktikan
                    // keduanya sama; menurunkannya lagi membuat itu tetap benar
                    // walau kelak ada yang melonggarkan pemeriksaan di sana.
                    target: _documentTarget(snapshot.chapterDir, doc.role, doc.lang),
                    sourceBytes: Buffer.from(current.bytes),
                    sourceByteRevision: doc.candidateByteRevision,
                    candidateBytes: backupBytes,
                    candidateByteRevision: doc.sourceByteRevision
                });
            });
            if (!ok) return null;

            return {
                storyTitle: snapshot.storyTitle,
                chapter: snapshot.chapter,
                chapterDir: snapshot.chapterDir,
                canonicalKey: snapshot.canonicalKey,
                languages: snapshot.languages.slice(),
                documents
            };
        });
        if (!disusun) return { ok: false, issues, transaction: null };

        const transactionId = makeTransactionId();
        try {
            validatePathComponent(transactionId, 'Id transaksi');
        } catch (error) {
            report('error', 'ID_TRANSAKSI_TIDAK_SAH',
                'Id transaksi yang dihasilkan bukan satu komponen path yang sah.');
            return { ok: false, issues, transaction: null };
        }

        const record = {
            transactionId,
            kind: RESTORE_KIND,
            restoreOf: sourceTransactionId,
            restoreOfFingerprint: journal.planFingerprint,
            storyTitle: disusun.storyTitle,
            chapter: disusun.chapter,
            chapterDir: disusun.chapterDir,
            canonicalKey: disusun.canonicalKey,
            languages: disusun.languages,
            documents: disusun.documents,
            status: 'siap',
            // Tidak ada tujuan yang perlu ditebak di sini: yang ditulis byte yang
            // pernah benar-benar ada di chapter ini, bukan hasil penafsiran nama.
            // Gerbang pembalikan bukan keputusan atas rujukan yang meragukan,
            // melainkan persetujuan atas ARAH dan posisi riwayat, dan itu milik
            // layanan operasi.
            verification: 'terverifikasi-penuh',
            requiresDecision: false,
            applied: false,
            preparedAt: now()
        };
        record.planFingerprint = _planFingerprint(record);
        prepared.set(transactionId, record);

        return { ok: true, issues, transaction: _ticketOf(record), noop: false };
    }

    // ------------------------------------------------------------------------
    // 4.11 Recovery
    // ------------------------------------------------------------------------

    /**
     * Pulihkan satu transaksi yang belum punya bukti terminal.
     *
     * Kebijakan putaran ini: kembalikan SELURUH dokumen ke byte sebelum
     * transaksi. Termasuk transaksi yang seluruh targetnya sudah sesuai kandidat
     * tetapi catatan commit-nya tidak tersimpan; keadaan itu tidak dapat
     * dibedakan dari transaksi yang mati tepat sebelum menulis buktinya.
     *
     * Recovery ini BUKAN Undo kreator. Ia memulihkan kegagalan transaksi, bukan
     * membatalkan perubahan yang sudah sah tercatat.
     *
     * Yang sering keliru dibaca: memulihkan transaksi PEMBALIKAN mengembalikan
     * keadaan sebelum pembalikan itu, bukan keadaan sebelum rename yang dahulu
     * dibalikkannya. Rename yang sudah committed tetap berlaku, dan memang harus:
     * receipt-nya bukti bahwa ia selesai. Undo yang gagal cuma berarti Undo itu
     * yang tidak jadi. Ini keluar sendiri dari byte yang dicatat jurnalnya, bukan
     * dari cabang khusus, dan itu justru alasan pasangannya ditukar di 4.10 dan
     * bukan ditandai dengan bendera arah.
     */
    function recoverTransaction(transactionId) {
        const issues = [];
        const report = _reporter(issues);
        const result = _recoverFromJournal(transactionId, report, issues, {});
        return Object.assign({ issues }, result);
    }

    /**
     * @param {{heldLock?:boolean}} [recoveryOptions] `heldLock` dipakai pemanggil
     *   yang SUDAH memegang kunci chapter ini, yaitu pemulihan langsung sesudah
     *   penerapan gagal.
     */
    function _recoverFromJournal(transactionId, report, sharedIssues, recoveryOptions) {
        const issues = sharedIssues || [];
        const heldLock = !!(recoveryOptions && recoveryOptions.heldLock);

        const inspection = inspectTransaction(transactionId);
        inspection.issues.filter(issue => issue.severity === 'error')
            .forEach(issue => issues.push(issue));

        if (!inspection.ok) {
            return { ok: false, state: inspection.state, restored: [],
                message: 'Keadaan transaksi tidak dapat dipastikan, jadi tidak ada yang diubah.' };
        }
        // Transaksi yang sudah selesai tidak punya hak menulis lagi, apa pun isi
        // berkasnya sekarang. Perubahan eksternal sesudah commit yang sah bukan
        // alasan rollback, dan pemulihan yang sudah pernah tuntas tidak boleh
        // dijalankan lagi cuma karena byte-nya kebetulan serupa dengan kandidat
        // lamanya.
        if (inspection.terminal) {
            return { ok: true, state: inspection.state, restored: [],
                message: 'Transaksi ini sudah selesai (' + inspection.state +
                    '); tidak ada yang perlu dipulihkan.' };
        }

        const journal = _loadJournal(transactionId, report);
        if (!journal) {
            return { ok: false, state: 'tidak-dapat-dipastikan', restored: [],
                message: 'Jurnalnya sendiri tidak dapat dipercaya, jadi tidak ada yang diubah.' };
        }

        const key = _chapterKey(journal.chapterDir);
        if (!heldLock && coordinator.isBusy(key)) {
            report('error', 'CHAPTER_SEDANG_DIPAKAI',
                'Chapter ini sedang dipakai operasi lain pada layanan yang sama.');
            return { ok: false, state: inspection.state, restored: [],
                message: 'Chapter sedang dipakai.' };
        }
        // Pemulihan eksplisit ikut gerbang bersama, dengan transaksinya sendiri
        // dikecualikan. Menulis chapter ini selagi transaksi lain tertunda di sini
        // membuat pemulihan transaksi itu berhadapan dengan versi ketiga. Pemulihan
        // langsung sesudah apply gagal (heldLock) tidak bertanya lagi: apply yang sama
        // sudah melewati gerbangnya, dan lock-nya belum pernah lepas sejak itu.
        if (!heldLock && _sharedPendingBlocks(key, report, issues, { transactionId, kind: journal.kind })) {
            return { ok: false, state: inspection.state, restored: [],
                message: 'Transaksi lain yang menyangkut chapter ini masih tertunda atau keadaannya ' +
                    'tidak dapat dipastikan, jadi tidak ada yang diubah.' };
        }

        // --- Kelayakan SELURUH pemulihan diperiksa lebih dulu ---
        // Mengembalikan sebagian lalu berhenti di tengah meninggalkan chapter yang
        // lebih kacau daripada saat ditemukan.
        // DAFTAR IZIN, bukan daftar larangan. Menolak beberapa keadaan buruk yang
        // sudah terpikir berarti keadaan yang belum terpikir, dan keadaan baru yang
        // ditambahkan nanti, lolos sebagai izin menulis secara diam-diam. Cuma dua
        // keadaan yang benar-benar terbukti aman dipulihkan.
        const DAPAT_DIPULIHKAN = ['belum-diganti', 'sudah-diganti'];
        const plan = [];
        let feasible = true;
        journal.documents.forEach((doc) => {
            const label = _documentLabel(doc);
            const catatan = inspection.documents.find(
                item => isSamePath(item.target, doc.target));
            const state = catatan ? catatan.state : null;

            if (!DAPAT_DIPULIHKAN.includes(state)) {
                report('error', 'TARGET_BUKAN_VERSI_YANG_DIKENAL',
                    'Target ' + label + ' tidak terbukti berisi byte sumber maupun byte ' +
                    'kandidat transaksi ini (' + (state || 'tidak ada catatan keadaannya') +
                    '). Artefak dipertahankan dan tidak ada yang ditimpa.',
                    { lang: doc.lang, target: doc.target, state });
                feasible = false;
                return;
            }

            // Backup cuma dibutuhkan dokumen yang memang harus dikembalikan.
            // Dokumen yang sudah berisi byte sumber tidak perlu ditulis sama
            // sekali, jadi menuntut backup untuknya akan mengunci transaksi yang
            // gagal SEBELUM sempat menulis backup: ia tidak pernah dapat
            // diselesaikan, dan chapter-nya tertahan selamanya.
            if (state === 'belum-diganti') {
                plan.push({ doc, backupBytes: null, alreadyRestored: true });
                return;
            }

            // Berkas yang dibuat transaksi ini dikembalikan ke keadaan sebelumnya,
            // yaitu tidak ada. Tidak ada backup yang dibaca; yang membuktikan
            // kepemilikannya hash kandidat, dan hash itu diperiksa lagi tepat
            // sebelum penghapusan di _removeCreatedFile().
            if (doc.sourceByteRevision === null) {
                plan.push({ doc, backupBytes: null, alreadyRestored: false, removeCreated: true });
                return;
            }

            let backupBytes = null;
            try {
                if (fsImpl.existsSync(doc.backup)) backupBytes = fsImpl.readFileSync(doc.backup);
            } catch (error) {
                report('error', 'BACKUP_TIDAK_TERBACA',
                    'Backup ' + label + ' tidak dapat dibaca: ' + error.message,
                    { lang: doc.lang, target: doc.backup });
                feasible = false;
                return;
            }
            if (backupBytes === null || _hashBytes(backupBytes) !== doc.sourceByteRevision) {
                report('error', 'BACKUP_TIDAK_DAPAT_DIPAKAI',
                    'Backup ' + label + ' tidak ada atau isinya tidak sama dengan sumber yang ' +
                    'dicatat jurnal, jadi pemulihannya tidak dapat dibuktikan aman.',
                    { lang: doc.lang, target: doc.backup });
                feasible = false;
                return;
            }
            plan.push({ doc, backupBytes, alreadyRestored: false });
        });

        if (!feasible) {
            _markJournal(journal, 'perlu-recovery');
            return { ok: false, state: inspection.state, restored: [],
                message: 'Pemulihan tidak dapat dibuktikan aman untuk seluruh dokumen, jadi ' +
                    'tidak ada satu pun yang ditimpa.' };
        }

        const lock = heldLock ? null : coordinator.acquire(key);
        const restored = [];
        let restoreError = null;
        // Transaksi identitas dibalik dari langkah terakhirnya. chapter-meta.json
        // ditulis paling akhir sebagai penanda "chapter ini sudah ber-id", jadi ia
        // juga yang pertama dihapus: pemulihan yang terhenti di tengah tidak boleh
        // meninggalkan penanda di atas naskah yang id-nya sudah dicabut.
        const steps = journal.kind === IDENTITY_KIND ? plan.slice().reverse() : plan;
        try {
            steps.forEach((item) => {
                // Dokumen yang memang sudah berisi byte sumber tidak ditulis ulang.
                // Menjalankan recovery dua kali karena itu tidak mengulang
                // pekerjaan, dan tidak menyentuh berkas yang sudah benar.
                if (item.alreadyRestored) return;
                if (item.removeCreated) {
                    if (_removeCreatedFile(item.doc)) {
                        restored.push({ lang: item.doc.lang, target: item.doc.target, removed: true });
                    }
                    return;
                }
                atomicWriteFileSync(item.doc.target, item.backupBytes, { fsImpl });
                restored.push({ lang: item.doc.lang, target: item.doc.target });
            });
        } catch (error) {
            restoreError = error;
        } finally {
            if (lock) lock.release();
        }

        if (restoreError) {
            report('error', 'PEMULIHAN_GAGAL',
                'Pemulihan berhenti di tengah: ' + restoreError.message +
                ' Keadaan transaksi tetap tertunda dan dapat diperiksa lagi.',
                { cause: restoreError.code });
            _markJournal(journal, 'perlu-recovery');
            return { ok: false, state: 'perlu-recovery', restored,
                message: 'Pemulihan gagal di tengah; transaksi tetap tertunda.' };
        }

        // Buktikan dari disk, bukan dari daftar yang barusan ditulis sendiri.
        const after = inspectTransaction(transactionId);
        if (!after.ok || after.state !== 'belum-menerapkan') {
            report('error', 'PEMULIHAN_TIDAK_TERBUKTI',
                'Sesudah pemulihan, keadaan di disk masih "' + after.state + '".');
            _markJournal(journal, 'perlu-recovery');
            return { ok: false, state: after.state, restored,
                message: 'Pemulihan tidak terbukti selesai.' };
        }

        // Catatan terminal pemulihan. Ini yang mengakhiri hak menulis transaksi
        // ini, jadi kegagalannya TIDAK boleh ditelan: tanpa catatan ini, instance
        // berikutnya akan menganggap transaksinya masih tertunda, dan itu memang
        // kesimpulan yang benar dari bukti yang tersedia.
        const recoveryReceipt = _buildReceipt(journal, 'recovery', doc => doc.sourceByteRevision);
        try {
            _writeJson(path.join(journal.artifactDir, RECOVERY_RECEIPT_FILE), recoveryReceipt);
        } catch (error) {
            report('error', 'PEMULIHAN_TIDAK_TERCATAT',
                'Seluruh dokumen sudah dikembalikan, tetapi catatan selesainya gagal disimpan: ' +
                error.message + ' Transaksi ini tetap dihitung tertunda sampai catatannya ada.',
                { cause: error.code });
            return { ok: false, state: 'perlu-recovery', restored,
                message: 'Dokumen sudah kembali, tetapi catatan selesainya belum tersimpan.' };
        }

        _markJournal(journal, 'dipulihkan');
        return { ok: true, state: 'sudah-dipulihkan', restored,
            message: 'Seluruh dokumen dikembalikan ke isi sebelum transaksi.' };
    }

    // Penandaan jurnal sengaja best-effort dan TIDAK menentukan kebenaran: yang
    // mengakhiri hak menulis adalah catatan terminal di 4.7, dan kemajuan sebuah
    // transaksi yang belum selesai tetap terbaca dari hash target di disk.
    function _markJournal(journal, state) {
        try {
            const salinan = Object.assign({}, journal, { state, updatedAt: now() });
            delete salinan.chapterDir;
            delete salinan.artifactDir;
            _writeJson(path.join(journal.artifactDir, JOURNAL_FILE), salinan);
        } catch (_) { /* keadaan sebenarnya tetap ada di disk */ }
    }

    /**
     * Hapus berkas yang dibuat transaksi ini, tetapi cuma kalau byte-nya SAAT INI
     * masih byte kandidat transaksi ini.
     *
     * Kelayakan sudah diperiksa inspectTransaction(), tetapi itu pembacaan yang
     * lain. Berkas yang disunting tangan di antara keduanya bukan lagi milik
     * transaksi ini, dan menghapusnya membuang pekerjaan orang tanpa backup apa pun
     * yang bisa mengembalikannya. Masih ada jendela sempit antara hash dan unlink;
     * itu batas hash-then-write yang sama dengan 7.6, bukan CAS filesystem.
     *
     * @returns {boolean} true kalau berkasnya benar-benar dihapus di sini
     */
    function _removeCreatedFile(doc) {
        if (!_isRegularFileOrAbsent(fsImpl, doc.target)) {
            const error = new Error(_documentLabel(doc) + ' bukan berkas biasa, jadi tidak dihapus.');
            error.code = 'TARGET_BUKAN_BERKAS_BIASA';
            throw error;
        }
        let bytes;
        try {
            bytes = fsImpl.readFileSync(doc.target);
        } catch (error) {
            // Sudah tidak ada: keadaannya sudah keadaan sebelum transaksi.
            if (error && error.code === 'ENOENT') return false;
            throw error;
        }
        if (_hashBytes(bytes) !== doc.candidateByteRevision) {
            const error = new Error(_documentLabel(doc) + ' berubah sejak diperiksa, jadi tidak dihapus.');
            error.code = 'BERKAS_BARU_BERUBAH';
            throw error;
        }
        fsImpl.unlinkSync(doc.target);
        return true;
    }

    // ------------------------------------------------------------------------
    // 4.12 Transaksi identitas (VN-05 C7)
    //
    // Penyiapan identitas memakai seluruh jalur di atas: jurnal, backup, apply,
    // receipt, discovery, dan recovery. Yang ditambahkan di sini cuma dua pintu.
    // Persiapan menerima byte kandidat yang SUDAH ditinjau dari layanan identitas,
    // dan pemeriksaan ulangnya menyerahkan bahan baca-saja (novel-meta.json,
    // terjemahan yang tidak berubah, daftar nama, keunikan id) kepada layanan itu
    // di dalam lock chapter yang dipegang apply.
    //
    // Path tidak pernah diterima. Target diturunkan dari novel/chapter lewat
    // resolver produk plus role/bahasa, sama dengan rename, dan pemilik fisiknya
    // wajib sama dengan yang dibaca peninjauan.
    // ------------------------------------------------------------------------

    /**
     * @param {object} request
     * @param {string} request.storyTitle
     * @param {string} request.chapter
     * @param {string} request.canonicalKey identitas fisik chapter saat ditinjau
     * @param {string[]} request.languages seluruh bahasa legacy chapter itu
     * @param {Array<{role:string, lang:(string|null), sourceByteRevision:(string|null),
     *   candidateBytes:Buffer}>} request.documents dokumen yang BERUBAH saja
     * @param {object} request.prerequisites bahan baca-saja yang ikut sidik jari
     * @param {function(object):{ok:boolean, issues:Array}} request.verifyMaterial
     *   pemeriksaan ulang milik layanan identitas, dipanggil dengan lock chapter
     */
    function prepareIdentityTransaction(request) {
        const issues = [];
        const report = _reporter(issues);
        const req = request || {};

        const chapterDir = _resolveChapter(req.storyTitle, req.chapter, report);
        if (!chapterDir) return { ok: false, issues, transaction: null };
        const ownerNow = _chapterKey(chapterDir);
        if (typeof req.canonicalKey !== 'string' || ownerNow !== req.canonicalKey) {
            report('error', 'OWNER_CHAPTER_BERPINDAH',
                'Ejaan path chapter ini sekarang menunjuk folder yang berbeda dari folder yang ' +
                'dibaca peninjauan identitasnya.', { expected: req.canonicalKey, current: ownerNow });
            return { ok: false, issues, transaction: null };
        }
        if (typeof req.verifyMaterial !== 'function') {
            report('error', 'PEMERIKSAAN_BAHAN_TIDAK_ADA',
                'Transaksi identitas membutuhkan pemeriksaan ulang bahan baca-saja dari layanannya.');
            return { ok: false, issues, transaction: null };
        }

        const languages = Array.isArray(req.languages) ? req.languages.slice().sort() : [];
        if (!languages.every(lang => typeof lang === 'string' && LANGUAGE_CODE_PATTERN.test(lang))) {
            report('error', 'KODE_BAHASA_TIDAK_SAH', 'Daftar bahasa transaksi identitas tidak sah.');
            return { ok: false, issues, transaction: null };
        }

        // Urutan tulis dibentuk di sini, bukan diterima: naskah, terjemahan, lalu
        // chapter-meta.json paling akhir sebagai penanda (KONTRAK-IDENTITAS-VN 7).
        const order = { source: 0, translation: 1, [CHAPTER_META_ROLE]: 2 };
        const seen = new Set();
        const documents = [];
        let ok = true;
        (Array.isArray(req.documents) ? req.documents : []).forEach((doc) => {
            const role = doc && doc.role;
            const lang = role === 'translation' ? doc.lang : null;
            const slot = role + ':' + (lang || '');
            const label = _documentLabel({ role, lang });
            if (!Object.prototype.hasOwnProperty.call(order, role)
                || (role === 'translation' && !languages.includes(lang))
                || seen.has(slot)) {
                report('error', 'DOKUMEN_IDENTITAS_TIDAK_SAH',
                    'Dokumen "' + slot + '" bukan anggota sah transaksi identitas chapter ini.',
                    { role, lang });
                ok = false;
                return;
            }
            seen.add(slot);
            const sourceByteRevision = doc.sourceByteRevision;
            if ((sourceByteRevision === null && role !== CHAPTER_META_ROLE)
                || (sourceByteRevision !== null && typeof sourceByteRevision !== 'string')
                || !Buffer.isBuffer(doc.candidateBytes)) {
                report('error', 'DOKUMEN_IDENTITAS_TIDAK_SAH',
                    'Catatan ' + label + ' tidak lengkap untuk transaksi identitas.', { role, lang });
                ok = false;
                return;
            }
            const candidateBytes = Buffer.from(doc.candidateBytes);
            const candidateByteRevision = _hashBytes(candidateBytes);
            if (candidateByteRevision === sourceByteRevision) {
                // Alasan yang sama dengan rename: keadaan "sudah" dan "belum"
                // tidak akan bisa dibedakan saat recovery.
                report('error', 'KANDIDAT_SAMA_DENGAN_SUMBER',
                    'Byte kandidat untuk ' + label + ' sama persis dengan byte di disk.', { role, lang });
                ok = false;
                return;
            }
            documents.push({
                role, lang,
                target: _documentTarget(chapterDir, role, lang),
                sourceBytes: null,
                sourceByteRevision,
                candidateBytes,
                candidateByteRevision
            });
        });
        if (ok && documents.length === 0) {
            report('error', 'TRANSAKSI_TANPA_DOKUMEN',
                'Transaksi identitas tanpa dokumen yang berubah bukan transaksi; itu no-op.');
            ok = false;
        }
        if (!ok) return { ok: false, issues, transaction: null };
        documents.sort((a, b) => (order[a.role] - order[b.role])
            || ((a.lang || '') < (b.lang || '') ? -1 : ((a.lang || '') > (b.lang || '') ? 1 : 0)));

        const transactionId = makeTransactionId();
        try {
            validatePathComponent(transactionId, 'Id transaksi');
        } catch (error) {
            report('error', 'ID_TRANSAKSI_TIDAK_SAH',
                'Id transaksi yang dihasilkan bukan satu komponen path yang sah.');
            return { ok: false, issues, transaction: null };
        }

        const record = {
            transactionId,
            kind: IDENTITY_KIND,
            storyTitle: req.storyTitle,
            chapter: req.chapter,
            chapterDir,
            canonicalKey: ownerNow,
            languages,
            documents,
            prerequisites: _copy(req.prerequisites || {}),
            verifyMaterial: req.verifyMaterial,
            status: 'siap',
            verification: 'terverifikasi-penuh',
            requiresDecision: false,
            applied: false,
            preparedAt: now()
        };
        record.planFingerprint = _planFingerprint(record);
        prepared.set(transactionId, record);

        return { ok: true, issues, transaction: _ticketOf(record), noop: false };
    }

    /**
     * Pemeriksaan ulang transaksi identitas, di dalam lock chapter.
     *
     * Dua lapis, dan keduanya wajib lolos sebelum backup pertama ditulis. Layanan
     * identitas membaca ulang SELURUH bahan dengan lock yang sama dan menolak
     * apa pun yang bergeser sejak ditinjau. Executor lalu membaca sendiri setiap
     * target: byte yang di-hash di sini adalah byte yang dicadangkan, dan berkas
     * yang direncanakan dibuat wajib masih belum ada.
     */
    function _recheckIdentity(record, report, lock) {
        const chapterDir = _resolveChapter(record.storyTitle, record.chapter, report);
        if (!chapterDir) return false;
        if (!isSamePath(chapterDir, record.chapterDir)) {
            report('error', 'LOKASI_CHAPTER_BERGESER',
                'Lokasi chapter ini tidak lagi sama dengan lokasi saat identitasnya ditinjau.',
                { expected: record.chapterDir, current: chapterDir });
            return false;
        }
        const ownerNow = _chapterKey(chapterDir);
        if (ownerNow !== record.canonicalKey) {
            report('error', 'OWNER_CHAPTER_BERPINDAH',
                'Ejaan path chapter ini sekarang menunjuk folder yang berbeda dari folder pemilik ' +
                'peninjauan identitas ini, jadi tidak ada satu pun target yang diubah.',
                { expected: record.canonicalKey, current: ownerNow });
            return false;
        }

        let verdict;
        try {
            verdict = record.verifyMaterial(lock);
        } catch (error) {
            report('error', 'BAHAN_TIDAK_DAPAT_DIPERIKSA',
                'Bahan identitas chapter ini tidak dapat diperiksa ulang: ' + error.message);
            return false;
        }
        ((verdict && verdict.issues) || []).forEach(issue => report(issue.severity, issue.code,
            issue.message, issue));
        if (!verdict || verdict.ok !== true) return false;

        let ok = true;
        record.documents.forEach((doc) => {
            const label = _documentLabel(doc);
            let bytes = null;
            try {
                if (!_isRegularFileOrAbsent(fsImpl, doc.target)) {
                    report('error', 'TARGET_BUKAN_BERKAS_BIASA', 'Berkas ' + label + ' bukan berkas biasa.',
                        { lang: doc.lang, target: doc.target });
                    ok = false;
                    return;
                }
                bytes = fsImpl.readFileSync(doc.target);
            } catch (error) {
                if (!error || error.code !== 'ENOENT') {
                    report('error', 'TARGET_TIDAK_DAPAT_DIPERIKSA',
                        'Berkas ' + label + ' tidak dapat diperiksa: ' + error.message,
                        { lang: doc.lang, target: doc.target });
                    ok = false;
                    return;
                }
                bytes = null;
            }
            if (doc.sourceByteRevision === null) {
                if (bytes !== null) {
                    report('error', 'BERKAS_BARU_SUDAH_ADA',
                        label + ' sudah dibuat pihak lain sejak identitasnya ditinjau, jadi tidak ditimpa.',
                        { target: doc.target });
                    ok = false;
                }
                return;
            }
            if (bytes === null) {
                report('error', 'DOKUMEN_HILANG',
                    'Berkas ' + label + ' sudah tidak ada sejak identitasnya ditinjau.',
                    { lang: doc.lang, target: doc.target });
                ok = false;
                return;
            }
            if (_hashBytes(bytes) !== doc.sourceByteRevision) {
                report('error', 'DOKUMEN_BERUBAH',
                    'Berkas ' + label + ' sudah berubah di disk sejak identitasnya ditinjau. Tinjau ' +
                    'ulang dari isi yang sekarang.',
                    { lang: doc.lang, target: doc.target, expected: doc.sourceByteRevision });
                ok = false;
                return;
            }
            doc.sourceBytes = bytes;
        });
        return ok;
    }

    return {
        visualNovelsRoot,
        artifactsRoot,
        readChapterSnapshot,
        listChapterSymbols,
        previewSymbolRename,
        prepareRenameTransaction,
        prepareRestoreTransaction,
        prepareIdentityTransaction,
        chapterIdentity,
        releaseSnapshot,
        releasePreparedTransaction,
        applyRenameTransaction,
        applyIdentityTransaction,
        findPendingTransactions,
        inspectTransaction,
        recoverTransaction
    };
}

module.exports = {
    JOURNAL_FORMAT_VERSION,
    RECEIPT_FORMAT_VERSION,
    RENAME_KIND,
    RESTORE_KIND,
    IDENTITY_KIND,
    createRenameExecutor
};
