// ============================================================================
// Transaksi referensi aset (VN-07 C3E): menerapkan rencana C2 `replace-reference`
// ke beberapa dokumen JSON novel sekaligus, lengkap dengan backup, jurnal,
// receipt, discovery, recovery, dan Undo per field. Kontraknya di
// KONTRAK-REFERENSI-ASET-VN.md bagian 10.12.
//
// Layanan SAUDARA executor rename, bukan perluasannya. Pembaca jurnal rename
// sengaja menolak jenis asing, dan melonggarkannya demi jenis ini berarti jurnal
// rename yang rusak bisa ikut terbaca sebagai sesuatu yang sah. Karena itu jenis
// ini punya format, validator, dan akar artefak sendiri. Akarnya wajib terpisah
// dari akar artefak rename: discovery rename menganggap setiap folder yang tidak
// dikenalnya sebagai transaksi tanpa pemilik, dan itu menahan semua novel.
// Yang dipakai bersama: koordinator perakitan (lock dan pending), planner/snapshot
// C2, resolver path produk, dan atomic-writer.
//
// Yang ditulis cuma field rujukan di peran yang benar-benar punya kandidat di
// planner C2: novel-meta.json, chapters.json, script.json, dan terjemahan legacy
// script.<lang>.json. CSS, hub/kode/extension, overlay, dan chapter-meta.json
// tidak pernah jadi target. Media tidak dipindah, diganti, atau dihapus; operasi
// `rename` (pindah media) ditolak sebagai belum didukung.
//
// Dirakit index.js lewat adapter komposisi di bawah (VN-07 C3F), dan satu-satunya
// pemanggilnya pintu editor asset-reference-editor-ipc.js. Rencana `reviewable`
// tetap bukan izin pengguna, dan layanan ini tidak menilai izin: pengakuan
// pekerjaan manual, pemilik editor dan penjaga pengirim, draft yang belum disimpan
// dan jurnal draft naskah, satu persetujuan satu transaksi, dialog persetujuan,
// penyimpanan token Undo, dan reload editor sesudah commit semuanya milik pintu
// itu. Apply dan recovery executor rename/restore/identitas bertanya ke gerbang
// pending bersama koordinator, jadi transaksi aset yang tertunda ikut menahannya.
//
// Batas yang tidak boleh ditutupi: koordinator bukan kunci filesystem, dan
// rangkaian beberapa berkas ini bukan operasi atomik OS maupun compare-and-swap.
// Revisi dicek tepat sebelum tiap penggantian, tapi editor teks atau proses lain
// yang menulis di sela pemeriksaan dan rename tetap tidak terhalang. Yang menjamin
// pemulihan adalah backup + hash di disk, bukan anggapan bahwa tidak ada yang
// menyela.
// ============================================================================
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { atomicWriteFileSync } = require('./atomic-writer');
const { isPathSafe, isSamePath, validatePathComponent, resolvePathWithinRoot, resolveNovelChapterPath } =
    require('./path-utils');
const { realPathSoFar } = require('./chapter-coordinator');
const { createNovelWriteScope } = require('./novel-write-scope');
const { createAssetReferencePlanService } = require('./asset-reference-snapshot');
const { SCRIPT_ASSET_FIELDS, NOVEL_META_ASSET_FIELDS } = require('./asset-references');

const TRANSACTION_KIND = 'asset-reference';
const OPERATION_REPLACE = 'replace-reference';
const OPERATION_UNDO = 'undo-replace-reference';
const JOURNAL_FORMAT = 'vn-asset-reference-journal';
const RECEIPT_FORMAT = 'vn-asset-reference-receipt';
const RECOVERY_FORMAT = 'vn-asset-reference-recovery';
const FORMAT_VERSION = 1;
const JOURNAL_FILE = 'journal.json';
const RECEIPT_FILE = 'receipt.json';
const RECOVERY_FILE = 'recovery.json';

// Awalan `ar_` cuma penanda bagi manusia yang membuka folder artefak. Yang
// membedakan jenis tetap akar terpisah dan `format` jurnal.
const TRANSACTION_ID_PATTERN = /^ar_[A-Za-z0-9_-]{1,64}$/;
const REVISION_PATTERN = /^[a-f0-9]{64}$/;
const LANGUAGE_CODE_PATTERN = /^[a-z]{2,5}$/;
const STAT_NUMBER_PATTERN = /^[0-9]{1,40}$/;
const JOURNAL_STATES = ['preparing', 'ready', 'applying', 'committed', 'needs-recovery', 'recovered'];

// Sama dengan PRODUCT_INDENTS planner C2: kandidat cuma lahir dari dokumen yang
// byte-nya persis keluaran serializer produk dengan salah satu indent ini.
const PRODUCT_INDENTS = [2, 4];

// Batas bentuk artefak. Jurnal yang ditemukan di disk diperlakukan seperti payload
// asing; ukuran yang tidak masuk akal ditolak sebelum di-parse.
const LIMITS = Object.freeze({
    artifactBytes: 16 * 1024 * 1024,
    documents: 4096,
    changes: 65536,
    valueLength: 4096,
    textLength: 256,
    pointerLength: 8
});

const ROLES = Object.freeze({
    metadata: { file: 'novel-meta.json', chapter: false },
    'chapter-manifest': { file: 'chapters.json', chapter: false },
    script: { file: 'script.json', chapter: true },
    translation: { file: null, chapter: true }
});

// Token pointer yang boleh muncul: field tabel C1, bukan nama field bebas.
// Sekaligus menutup `__proto__`/`constructor` dari jurnal yang dirusak.
const POINTER_FIELDS = new Set(SCRIPT_ASSET_FIELDS.map(item => item.field)
    .concat(['charSprites', 'src', 'audioChannels', 'queue', 'specialEvent', 'cover'], NOVEL_META_ASSET_FIELDS));

function hasOwn(object, key) {
    return Object.prototype.hasOwnProperty.call(object, key);
}

function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function sha256(bytes) {
    return crypto.createHash('sha256').update(bytes).digest('hex');
}

function exactKeys(object, required, optional) {
    if (!isPlainObject(object)) return false;
    const allowed = required.concat(optional || []);
    return required.every(key => hasOwn(object, key)) && Object.keys(object).every(key => allowed.includes(key));
}

function deepEqual(a, b) {
    if (a === b) return true;
    if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    if (Array.isArray(a)) return a.length === b.length && a.every((item, i) => deepEqual(item, b[i]));
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every(key => hasOwn(b, key) && deepEqual(a[key], b[key]));
}

function shortText(value, limit) {
    return typeof value === 'string' && value.length > 0 && value.length <= limit;
}

function isAbsent(error) {
    return !!error && (error.code === 'ENOENT' || error.code === 'ENOTDIR');
}

function issue(code, message, extra) {
    return Object.assign({ severity: 'error', code, message }, extra || {});
}

function backupName(index) {
    return 'backup-' + String(index).padStart(4, '0') + '.bin';
}

function documentName(role, chapter, language) {
    const file = role === 'translation' ? 'script.' + language + '.json' : ROLES[role].file;
    return ROLES[role].chapter ? chapter + '/' + file : file;
}

function productIndent(text, parsed) {
    for (const indent of PRODUCT_INDENTS) if (JSON.stringify(parsed, null, indent) === text) return indent;
    return null;
}

function validPointer(role, pointer) {
    if (!Array.isArray(pointer) || pointer.length < 1 || pointer.length > LIMITS.pointerLength) return false;
    const isIndex = token => Number.isSafeInteger(token) && token >= 0;
    const isField = token => typeof token === 'string' && POINTER_FIELDS.has(token);
    if (role === 'metadata') return pointer.length === 1 && NOVEL_META_ASSET_FIELDS.includes(pointer[0]);
    if (role === 'chapter-manifest') return pointer.length === 2 && isIndex(pointer[0]) && pointer[1] === 'cover';
    return pointer.length >= 2 && isIndex(pointer[0]) && isField(pointer[1])
        && pointer.slice(2).every(token => isIndex(token) || isField(token));
}

function valueAt(root, pointer) {
    let current = root;
    for (const key of pointer) {
        if (current === null || typeof current !== 'object' || !hasOwn(current, key)) return undefined;
        current = current[key];
    }
    return current;
}

function setAt(root, pointer, value) {
    let current = root;
    for (let i = 0; i < pointer.length - 1; i++) current = current[pointer[i]];
    current[pointer[pointer.length - 1]] = value;
}

/**
 * Tulis ulang field menurut daftar perubahan, lalu serialkan dengan indent produk
 * dokumen itu. null bila dokumen bukan keluaran serializer produk atau nilai di
 * salah satu pointer bukan `from`. Inilah satu-satunya cara layanan ini membentuk
 * byte dokumen: tidak ada stringify ulang di luar field yang tercatat.
 */
function rewriteFields(text, changes, from, to) {
    let parsed;
    try { parsed = JSON.parse(text); } catch (_) { return null; }
    const indent = productIndent(text, parsed);
    if (indent === null) return null;
    for (const change of changes) {
        if (valueAt(parsed, change.pointer) !== change[from]) return null;
        setAt(parsed, change.pointer, change[to]);
    }
    return JSON.stringify(parsed, null, indent);
}

function validChange(role, change) {
    if (!exactKeys(change, ['pointer', 'fieldPath', 'before', 'after'], ['entryIndex', 'entryId'])) return false;
    if (!validPointer(role, change.pointer)) return false;
    if (!shortText(change.fieldPath, LIMITS.textLength)) return false;
    if (!shortText(change.before, LIMITS.valueLength) || !shortText(change.after, LIMITS.valueLength)) return false;
    if (change.before === change.after) return false;
    if (hasOwn(change, 'entryIndex') && !(Number.isSafeInteger(change.entryIndex) && change.entryIndex >= 0)) return false;
    if (hasOwn(change, 'entryId') && !shortText(change.entryId, LIMITS.textLength)) return false;
    return true;
}

function changeOf(source) {
    const change = {
        pointer: source.pointer.slice(), fieldPath: source.fieldPath, before: source.before, after: source.after
    };
    if (source.entryIndex !== undefined) change.entryIndex = source.entryIndex;
    if (source.entryId !== undefined && source.entryId !== null) change.entryId = source.entryId;
    return change;
}

function summaryChange(change) {
    const out = { fieldPath: change.fieldPath, before: change.before, after: change.after };
    if (change.entryIndex !== undefined) out.entryIndex = change.entryIndex;
    if (change.entryId !== undefined) out.entryId = change.entryId;
    return out;
}

// ============================================================================
// 1. LAYANAN
// ============================================================================

/**
 * @param {object} options
 * @param {object} options.coordinator koordinator perakitan (chapter-services.js)
 * @param {object} options.planService layanan C2 createAssetReferencePlanService()
 *   dengan akar yang sama
 * @param {string} options.visualNovelsRoot akar novel dari perakit tepercaya
 * @param {string} options.artifactsRoot akar artefak jenis ini, di luar akar novel
 *   dan terpisah dari akar artefak jenis lain
 * @param {string[]} [options.foreignArtifactRoots] akar artefak jenis lain yang
 *   wajib terpisah (akar transaksi rename)
 * @param {object} [options.fsImpl] pengganti fs untuk fault injection
 * @param {function():string} [options.now]
 * @param {function():string} [options.newTransactionId]
 */
function createAssetReferenceTransactions(options) {
    const opts = options || {};
    const fsImpl = opts.fsImpl || fs;
    const now = opts.now || (() => new Date().toISOString());
    const makeTransactionId = opts.newTransactionId
        || (() => 'ar_' + Date.now().toString(36) + '_' + crypto.randomBytes(6).toString('hex'));

    if (typeof opts.visualNovelsRoot !== 'string' || !opts.visualNovelsRoot) {
        throw new Error('createAssetReferenceTransactions: visualNovelsRoot wajib diisi perakit.');
    }
    if (typeof opts.artifactsRoot !== 'string' || !opts.artifactsRoot) {
        throw new Error('createAssetReferenceTransactions: artifactsRoot wajib diisi perakit.');
    }
    const planService = opts.planService;
    if (!planService || typeof planService.preview !== 'function' || typeof planService.recheck !== 'function') {
        throw new Error('createAssetReferenceTransactions: planService C2 wajib dioper perakit.');
    }
    const coordinator = opts.coordinator;
    const visualNovelsRoot = path.resolve(opts.visualNovelsRoot);
    const artifactsRoot = path.resolve(opts.artifactsRoot);
    // Melempar di sini kalau koordinatornya tidak lengkap; sama dengan writer C3B-D.
    const scope = createNovelWriteScope({
        coordinator, visualNovelsRoot, fsImpl, owner: 'createAssetReferenceTransactions'
    });

    // Leksikal dan fisik, dua arah. Akar artefak di dalam pohon novel ikut terbaca
    // sebagai isi novel; akar yang bersarang dengan akar rename membuat discovery
    // salah satunya membaca folder milik yang lain.
    const separated = [visualNovelsRoot].concat((opts.foreignArtifactRoots || []).map(root => path.resolve(root)));
    for (const other of separated) {
        const overlap = (a, b) => isPathSafe(a, b) || isPathSafe(b, a);
        if (overlap(artifactsRoot, other)
            || overlap(realPathSoFar(fsImpl, artifactsRoot), realPathSoFar(fsImpl, other))) {
            throw new Error('createAssetReferenceTransactions: artifactsRoot harus terpisah dari akar novel ' +
                'dan akar artefak transaksi lain, tidak boleh di dalam atau mencakupnya.');
        }
    }

    // ------------------------------------------------------------------------
    // 1.1 Lokasi yang diturunkan
    // ------------------------------------------------------------------------

    /**
     * Folder novel/chapter dan berkas target dari nama novel + peran + chapter +
     * bahasa, lewat resolver produk. Path dari rencana atau jurnal tidak pernah
     * dipakai langsung; yang dari sana cuma dibandingkan dengan hasil ini.
     */
    function locateDocument(novelTitle, role, chapter, language) {
        const spec = ROLES[role];
        if (!spec) throw Object.assign(new Error('Peran dokumen "' + role + '" tidak didukung.'), { code: 'PERAN_TIDAK_DIDUKUNG' });
        if (spec.chapter !== (typeof chapter === 'string')) {
            throw Object.assign(new Error('Chapter tidak sesuai peran dokumen.'), { code: 'LOKASI_TIDAK_SAH' });
        }
        if ((role === 'translation') !== (typeof language === 'string')
            || (role === 'translation' && !LANGUAGE_CODE_PATTERN.test(language))) {
            throw Object.assign(new Error('Kode bahasa tidak sesuai peran dokumen.'), { code: 'LOKASI_TIDAK_SAH' });
        }
        // Ejaan chapter yang diterima cuma bentuk baku yang dipakai planner: tanpa `\`.
        if (spec.chapter && chapter.includes('\\')) {
            throw Object.assign(new Error('Nama chapter tidak valid.'), { code: 'LOKASI_TIDAK_SAH' });
        }
        const located = resolveNovelChapterPath(visualNovelsRoot, novelTitle, spec.chapter ? chapter : null);
        const dir = spec.chapter ? located.chapterDir : located.novelDir;
        const file = role === 'translation' ? 'script.' + language + '.json' : spec.file;
        return {
            novelDir: located.novelDir,
            chapterDir: spec.chapter ? located.chapterDir : null,
            target: resolvePathWithinRoot(dir, file),
            document: documentName(role, chapter, language)
        };
    }

    // Di dalam folder novel FISIK, bukan cuma di bawah visual_novels: chapter yang
    // junction ke novel lain lolos pemeriksaan akar tapi bukan milik novel ini.
    function insideNovel(target, novelDir) {
        if (!isPathSafe(target, novelDir)) return false;
        const novelReal = realPathSoFar(fsImpl, novelDir);
        const real = realPathSoFar(fsImpl, target);
        return isPathSafe(real, novelReal) && !isSamePath(real, novelReal);
    }

    function novelIdentity(novelDir) {
        const stat = fsImpl.statSync(novelDir, { bigint: true });
        if (!stat.isDirectory()) throw Object.assign(new Error('Folder novel bukan folder.'), { code: 'ENOTDIR' });
        return { dev: String(stat.dev), ino: String(stat.ino) };
    }

    function readRegular(target) {
        const stat = fsImpl.lstatSync(target);
        // lstat: symlink berkas yang diganti lewat rename akan putus diam-diam.
        if (!stat.isFile()) throw Object.assign(new Error('Target bukan berkas biasa.'), { code: 'TARGET_BUKAN_BERKAS_BIASA' });
        return fsImpl.readFileSync(target);
    }

    /** Keadaan satu target terhadap pasangan revisi transaksi, dibaca dari disk. */
    function classify(doc) {
        let stat;
        try {
            stat = fsImpl.lstatSync(doc.target);
        } catch (error) {
            return isAbsent(error) ? { state: 'missing' } : { state: 'unreadable', error };
        }
        if (!stat.isFile()) return { state: 'other' };
        let bytes;
        try {
            bytes = fsImpl.readFileSync(doc.target);
        } catch (error) {
            return { state: 'unreadable', error };
        }
        const revision = sha256(bytes);
        if (revision === doc.candidateRevision) return { state: 'candidate', bytes };
        if (revision === doc.sourceRevision) return { state: 'baseline', bytes };
        return { state: 'other' };
    }

    // ------------------------------------------------------------------------
    // 1.2 Lock dan pending
    // ------------------------------------------------------------------------

    function refusal(state, code, message, extra) {
        return Object.assign({ ok: false, state, code, message, issues: [issue(code, message)] }, extra || {});
    }

    function fromScopeRefusal(found) {
        return { ok: false, state: 'blocked', code: found.code, message: found.message, issues: found.issues };
    }

    /**
     * Lock kelompok novel + chapter pada koordinator bersama, lalu pending di bawah
     * lease. Urutannya sama dengan `novel-write-scope.enter`, ditambah satu hal:
     * recovery mengecualikan transaksinya SENDIRI, dicocokkan dari id, jenis, dan
     * kunci pemilik yang sudah dibuktikan bindJournal(). Tanpa itu recovery menunggu
     * dirinya sendiri selamanya; dengan boolean "abaikan pending", transaksi lain di
     * novel yang sama ikut diloloskan.
     *
     * @param {{transactionId:string, ownerKeys:string[]}|null} own
     */
    function hold(prefix, request, own) {
        const found = scope.locate(prefix, request);
        if (found.refusal) return { refusal: fromScopeRefusal(found.refusal) };
        const located = found.located;
        const lease = coordinator.acquireGroup({ novels: located.novels, chapters: located.chapters });
        if (!lease) {
            return { refusal: refusal('blocked', 'NOVEL_SEDANG_DIPAKAI', prefix + ' karena novel atau chapter ' +
                'yang disentuh sedang dipakai operasi lain di aplikasi ini. Tunggu operasi itu selesai lalu ulangi.') };
        }
        let handedOver = false;
        try {
            const keys = lease.novels.concat(lease.chapters);
            const scopes = keys.filter(key => !keys.some(other => other !== key && isPathSafe(key, other)));
            for (const key of scopes) {
                const pending = coordinator.pendingForNovel(key);
                if (!pending.ok) {
                    const message = prefix + ' karena keadaan transaksi novel ini tidak dapat dipastikan, jadi ' +
                        'penulisan ditahan sampai keadaannya diketahui.';
                    // Satu transaksi muncul sekali per kunci pemiliknya; diagnosisnya cukup sekali.
                    const seen = new Set();
                    const causes = (pending.issues || []).filter((item) => {
                        if (!item || item.severity !== 'error') return false;
                        const key = item.code + '\n' + item.message;
                        return !seen.has(key) && seen.add(key);
                    });
                    return { refusal: { ok: false, state: 'blocked', code: 'ARTEFAK_TIDAK_DAPAT_DIPERIKSA', message,
                        issues: causes.concat([issue('ARTEFAK_TIDAK_DAPAT_DIPERIKSA', message)]) } };
                }
                const others = pending.blocking.filter(item => !(own && item
                    && item.transactionId === own.transactionId && item.kind === TRANSACTION_KIND
                    && own.ownerKeys.includes(item.chapterKey)));
                if (others.length > 0) {
                    const ids = [...new Set(others.map(item => item.transactionId).filter(Boolean))];
                    return { refusal: refusal('blocked', 'NOVEL_MENUNGGU_RECOVERY', prefix + ' karena novel ini ' +
                        'masih menunggu pemulihan transaksi yang belum selesai' + (ids.length ? ' (' + ids.join(', ') + ')' : '') +
                        '. Selesaikan pemulihannya dulu.', { pending: ids }) };
                }
            }
            handedOver = true;
            return { lease, located };
        } finally {
            if (!handedOver) lease.release();
        }
    }

    // ------------------------------------------------------------------------
    // 1.3 Artefak
    // ------------------------------------------------------------------------

    function artifactDir(transactionId) {
        if (typeof transactionId !== 'string' || !TRANSACTION_ID_PATTERN.test(transactionId)) return null;
        try { validatePathComponent(transactionId, 'Id transaksi'); } catch (_) { return null; }
        const dir = path.join(artifactsRoot, transactionId);
        if (!isPathSafe(dir, artifactsRoot)) return null;
        try {
            const rootReal = realPathSoFar(fsImpl, artifactsRoot);
            const real = realPathSoFar(fsImpl, dir);
            if (!isPathSafe(real, rootReal) || isSamePath(real, rootReal)) return null;
        } catch (_) {
            return null;
        }
        return dir;
    }

    function readArtifactJson(file) {
        const stat = fsImpl.lstatSync(file);
        if (!stat.isFile()) throw Object.assign(new Error('bukan berkas biasa'), { code: 'ARTEFAK_BUKAN_BERKAS' });
        if (stat.size > LIMITS.artifactBytes) throw Object.assign(new Error('ukurannya melewati batas'), { code: 'ARTEFAK_TERLALU_BESAR' });
        return JSON.parse(fsImpl.readFileSync(file, 'utf8'));
    }

    function writeJson(target, value) {
        atomicWriteFileSync(target, JSON.stringify(value, null, 2), { encoding: 'utf8', fsImpl });
    }

    function journalOf(record, state) {
        return {
            format: JOURNAL_FORMAT,
            formatVersion: FORMAT_VERSION,
            kind: TRANSACTION_KIND,
            transactionId: record.transactionId,
            operation: record.operation,
            undoOf: record.undoOf,
            planId: record.planId,
            // Hash token Undo dicatat sejak jurnal pertama, jadi receipt yang tokennya
            // diganti tidak lagi cocok dengan jurnalnya. Tokennya sendiri tidak pernah ditulis.
            undoTokenHash: record.undoTokenHash,
            state,
            createdAt: record.createdAt,
            updatedAt: now(),
            novel: Object.assign({}, record.novel),
            assets: Object.assign({}, record.assets),
            documents: record.documents.map((doc, index) => ({
                role: doc.role,
                chapter: doc.chapter,
                language: doc.language,
                document: doc.document,
                ownerKey: doc.ownerKey,
                sourceRevision: doc.sourceRevision,
                candidateRevision: doc.candidateRevision,
                backup: backupName(index),
                changes: doc.changes.map(changeOf)
            })),
            // Diagnosis saja. Kemajuan yang sebenarnya dibaca dari hash target.
            progress: record.progress.slice()
        };
    }

    function receiptOf(journal, recordedAt) {
        return {
            format: RECEIPT_FORMAT,
            formatVersion: FORMAT_VERSION,
            kind: TRANSACTION_KIND,
            transactionId: journal.transactionId,
            operation: journal.operation,
            undoOf: journal.undoOf,
            planId: journal.planId,
            novel: { title: journal.novel.title, canonicalKey: journal.novel.canonicalKey },
            assets: Object.assign({}, journal.assets),
            documents: journal.documents.map(doc => ({
                document: doc.document, role: doc.role, chapter: doc.chapter, language: doc.language,
                revision: doc.candidateRevision, changes: doc.changes.map(changeOf)
            })),
            undoTokenHash: journal.undoTokenHash,
            recordedAt
        };
    }

    function recoveryRecordOf(journal, recordedAt) {
        return {
            format: RECOVERY_FORMAT,
            formatVersion: FORMAT_VERSION,
            kind: TRANSACTION_KIND,
            transactionId: journal.transactionId,
            operation: journal.operation,
            planId: journal.planId,
            novel: { title: journal.novel.title, canonicalKey: journal.novel.canonicalKey },
            documents: journal.documents.map(doc => ({ document: doc.document, revision: doc.sourceRevision })),
            recordedAt
        };
    }

    function validJournalShape(journal, transactionId) {
        if (!isPlainObject(journal)) return 'JURNAL_RUSAK';
        if (journal.format !== JOURNAL_FORMAT || journal.kind !== TRANSACTION_KIND) return 'JURNAL_JENIS_ASING';
        if (journal.formatVersion !== FORMAT_VERSION) return 'JURNAL_VERSI_ASING';
        if (!exactKeys(journal, ['format', 'formatVersion', 'kind', 'transactionId', 'operation', 'undoOf', 'planId',
            'undoTokenHash', 'state', 'createdAt', 'updatedAt', 'novel', 'assets', 'documents', 'progress'])) return 'JURNAL_RUSAK';
        if (journal.transactionId !== transactionId) return 'JURNAL_SALAH_TEMPAT';
        const hash = (value) => typeof value === 'string' && REVISION_PATTERN.test(value);
        if (journal.operation === OPERATION_REPLACE) {
            if (journal.undoOf !== null || !hash(journal.planId) || !hash(journal.undoTokenHash)) return 'JURNAL_RUSAK';
        } else if (journal.operation === OPERATION_UNDO) {
            if (journal.planId !== null || journal.undoTokenHash !== null || typeof journal.undoOf !== 'string'
                || !TRANSACTION_ID_PATTERN.test(journal.undoOf) || journal.undoOf === transactionId) return 'JURNAL_RUSAK';
        } else {
            return 'JURNAL_OPERASI_ASING';
        }
        if (!JOURNAL_STATES.includes(journal.state)
            || !shortText(journal.createdAt, 64) || !shortText(journal.updatedAt, 64)) return 'JURNAL_RUSAK';
        const novel = journal.novel;
        if (!exactKeys(novel, ['title', 'canonicalKey', 'dev', 'ino'])
            || typeof novel.title !== 'string' || typeof novel.canonicalKey !== 'string' || !novel.canonicalKey
            || typeof novel.dev !== 'string' || !STAT_NUMBER_PATTERN.test(novel.dev)
            || typeof novel.ino !== 'string' || !STAT_NUMBER_PATTERN.test(novel.ino)) return 'JURNAL_RUSAK';
        if (!exactKeys(journal.assets, ['source', 'target'])
            || !shortText(journal.assets.source, LIMITS.valueLength)
            || !shortText(journal.assets.target, LIMITS.valueLength)) return 'JURNAL_RUSAK';
        if (!Array.isArray(journal.documents) || journal.documents.length === 0
            || journal.documents.length > LIMITS.documents) return 'JURNAL_RUSAK';
        let changeCount = 0;
        for (let index = 0; index < journal.documents.length; index++) {
            const doc = journal.documents[index];
            if (!exactKeys(doc, ['role', 'chapter', 'language', 'document', 'ownerKey', 'sourceRevision',
                'candidateRevision', 'backup', 'changes'])) return 'JURNAL_RUSAK';
            if (!hasOwn(ROLES, doc.role)) return 'JURNAL_PERAN_TIDAK_SAH';
            if (typeof doc.sourceRevision !== 'string' || !REVISION_PATTERN.test(doc.sourceRevision)
                || typeof doc.candidateRevision !== 'string' || !REVISION_PATTERN.test(doc.candidateRevision)
                || doc.sourceRevision === doc.candidateRevision) return 'JURNAL_RUSAK';
            if (doc.backup !== backupName(index)) return 'BACKUP_BUKAN_MILIK_TRANSAKSI';
            if (typeof doc.ownerKey !== 'string' || !doc.ownerKey) return 'JURNAL_OWNER_TIDAK_SAH';
            if (!Array.isArray(doc.changes) || doc.changes.length === 0) return 'JURNAL_RUSAK';
            changeCount += doc.changes.length;
            if (changeCount > LIMITS.changes) return 'JURNAL_RUSAK';
            if (!doc.changes.every(change => validChange(doc.role, change))) return 'JURNAL_PERUBAHAN_TIDAK_SAH';
        }
        const progress = journal.progress;
        if (!Array.isArray(progress) || progress.length > journal.documents.length
            || !progress.every(item => exactKeys(item, ['document', 'at'])
                && shortText(item.document, LIMITS.valueLength) && shortText(item.at, 64))) return 'JURNAL_RUSAK';
        return null;
    }

    function journalFailure(transactionId, code, message) {
        return { ok: false, ownerKeys: null,
            issues: [issue(code, 'Transaksi aset "' + transactionId + '": ' + message, { transactionId })] };
    }

    /** Jurnal dari disk, cuma bentuknya. Belum ada path yang dipercaya di sini. */
    function readJournal(transactionId) {
        const dir = artifactDir(transactionId);
        if (!dir) return journalFailure(transactionId, 'ID_TRANSAKSI_TIDAK_SAH', 'id atau foldernya bukan artefak sah di akar layanan ini.');
        let journal;
        try {
            const dirStat = fsImpl.lstatSync(dir);
            if (!dirStat.isDirectory()) return journalFailure(transactionId, 'ARTEFAK_BUKAN_FOLDER', 'folder artefaknya bukan folder biasa.');
            journal = readArtifactJson(path.join(dir, JOURNAL_FILE));
        } catch (error) {
            return journalFailure(transactionId, 'JURNAL_TIDAK_TERBACA', 'jurnal tidak dapat dibaca atau bukan JSON yang sah (' +
                (error.code || error.message) + ').');
        }
        const shapeProblem = validJournalShape(journal, transactionId);
        if (shapeProblem) {
            return journalFailure(transactionId, shapeProblem, 'jurnal tidak berbentuk jurnal transaksi aset versi ' +
                FORMAT_VERSION + ' yang utuh. Artefaknya dipertahankan dan tidak ditafsirkan.');
        }
        return { ok: true, journal, dir };
    }

    function loadJournal(transactionId) {
        const read = readJournal(transactionId);
        return read.ok ? bindJournal(read) : read;
    }

    /**
     * Jurnal yang bentuknya sah, dibuktikan ulang SELURUHNYA terhadap resolver dan
     * filesystem saat ini. `ownerKeys` = kunci yang boleh ditahan; `null` berarti
     * pemiliknya tidak terbukti, dan pemakainya wajib menahan semua.
     *
     * @returns {{ok:true, journal:object, novelDir:string, documents:object[],
     *   ownerKeys:string[], identityIssue:(object|null), dir:string}
     *   |{ok:false, ownerKeys:null, issues:object[]}}
     */
    function bindJournal(read) {
        const journal = read.journal;
        const dir = read.dir;
        const transactionId = journal.transactionId;
        const fail = (code, message) => journalFailure(transactionId, code, message);

        let novelDir;
        const documents = [];
        try {
            novelDir = resolvePathWithinRoot(visualNovelsRoot, validatePathComponent(journal.novel.title, 'Nama novel'));
            const rootReal = realPathSoFar(fsImpl, visualNovelsRoot);
            const novelReal = realPathSoFar(fsImpl, novelDir);
            if (!isPathSafe(novelReal, rootReal) || isSamePath(novelReal, rootReal)) {
                return fail('NOVEL_DI_LUAR_AKAR', 'folder novelnya menunjuk ke luar visual_novels.');
            }
            if (coordinator.novelKey(novelDir) !== journal.novel.canonicalKey) {
                return fail('JURNAL_NOVEL_BERPINDAH', 'nama novel itu sekarang menunjuk folder fisik lain.');
            }
            for (let index = 0; index < journal.documents.length; index++) {
                const entry = journal.documents[index];
                const located = locateDocument(journal.novel.title, entry.role, entry.chapter, entry.language);
                if (located.document !== entry.document) {
                    return fail('TARGET_BUKAN_ANGGOTA_TRANSAKSI', 'dokumen "' + entry.document + '" bukan berkas peran itu.');
                }
                if (!insideNovel(located.target, novelDir)) {
                    return fail('LOKASI_DI_LUAR_NOVEL', 'dokumen "' + entry.document + '" menunjuk ke luar folder novel.');
                }
                const ownerKey = located.chapterDir ? coordinator.chapterKey(located.chapterDir) : journal.novel.canonicalKey;
                if (ownerKey !== entry.ownerKey) {
                    return fail('JURNAL_CHAPTER_BERPINDAH', 'pemilik fisik "' + entry.document + '" sudah bukan folder yang dicatat.');
                }
                if (documents.some(doc => isSamePath(doc.target, located.target))) {
                    return fail('JURNAL_DOKUMEN_GANDA', 'dokumen "' + entry.document + '" tercatat lebih dari sekali.');
                }
                documents.push(Object.assign({}, entry, {
                    target: located.target, chapterDir: located.chapterDir, backupPath: path.join(dir, entry.backup)
                }));
            }
        } catch (error) {
            return fail(error.code === 'PERAN_TIDAK_DIDUKUNG' ? 'JURNAL_PERAN_TIDAK_SAH' : 'LOKASI_TIDAK_DAPAT_DIPERIKSA',
                'lokasi dokumennya tidak dapat dipastikan: ' + error.message);
        }

        // Pemilik sudah terbukti. Folder yang sama namanya tapi dev/ino-nya lain
        // (novel diganti folder lain) tetap beralamat, tapi keadaannya tidak dapat
        // dipastikan: backup milik folder lama tidak boleh mendarat di sini.
        let identityIssue = null;
        try {
            const current = novelIdentity(novelDir);
            if (current.dev !== journal.novel.dev || current.ino !== journal.novel.ino) {
                identityIssue = issue('NOVEL_BERGANTI', 'Folder novel "' + journal.novel.title + '" sudah bukan folder ' +
                    'yang sama dengan saat transaksi "' + transactionId + '" dibuat.', { transactionId });
            }
        } catch (error) {
            identityIssue = issue('NOVEL_TIDAK_DAPAT_DIPERIKSA', 'Folder novel "' + journal.novel.title +
                '" tidak dapat diperiksa: ' + (error.code || error.message), { transactionId });
        }
        const ownerKeys = [...new Set([journal.novel.canonicalKey].concat(documents.map(doc => doc.ownerKey)))];
        return { ok: true, journal, novelDir, documents, ownerKeys, identityIssue, dir };
    }

    /** Receipt atau catatan pemulihan: ada, sah dan terikat ke jurnal ini, atau rusak. */
    function readTerminal(loaded, kind) {
        const file = path.join(loaded.dir, kind === 'commit' ? RECEIPT_FILE : RECOVERY_FILE);
        try {
            fsImpl.lstatSync(file);
        } catch (error) {
            if (isAbsent(error)) return { present: false, valid: false };
            return { present: true, valid: false };
        }
        let record;
        try {
            record = readArtifactJson(file);
        } catch (_) {
            return { present: true, valid: false };
        }
        const expected = kind === 'commit' ? receiptOf : recoveryRecordOf;
        const valid = isPlainObject(record) && shortText(record.recordedAt, 64)
            && deepEqual(record, expected(loaded.journal, record.recordedAt));
        return valid ? { present: true, valid: true, record } : { present: true, valid: false };
    }

    function markJournal(loaded, state) {
        try {
            writeJson(path.join(loaded.dir, JOURNAL_FILE), Object.assign({}, loaded.journal, { state, updatedAt: now() }));
        } catch (_) { /* penanda saja; kebenarannya receipt dan hash di disk */ }
    }

    // ------------------------------------------------------------------------
    // 1.4 Pemeriksaan dan discovery
    // ------------------------------------------------------------------------

    /**
     * Keadaan satu transaksi. Bukti terminal dulu, baru hash target: transaksi yang
     * sudah selesai tidak punya hak menulis lagi, walau byte-nya kebetulan kembali
     * serupa kandidatnya.
     */
    function inspectTransaction(transactionId) {
        const base = { transactionId, kind: TRANSACTION_KIND };
        const unknownOwner = (issues) => Object.assign(base, { ok: false, state: 'unknown', terminal: false,
            ownerKeys: null, documents: [], issues });
        const read = readJournal(transactionId);
        if (!read.ok) return Object.assign(unknownOwner(read.issues), { operation: null, undoOf: null });
        Object.assign(base, { operation: read.journal.operation, undoOf: read.journal.undoOf,
            novelTitle: read.journal.novel.title, journalState: read.journal.state });

        // Bukti terminal sebelum path dibuktikan ulang. Riwayat yang receipt-nya sah
        // tidak menahan apa pun, walau folder novelnya sudah dipindah atau dihapus.
        const commit = readTerminal(read, 'commit');
        const recovery = readTerminal(read, 'recovery');
        const broken = (commit.present && !commit.valid) || (recovery.present && !recovery.valid)
            || (commit.valid && recovery.valid);
        if (!broken && (commit.valid || recovery.valid)) {
            return Object.assign(base, { ok: true, state: commit.valid ? 'committed' : 'recovered', terminal: true,
                ownerKeys: null, documents: [], issues: [] });
        }
        const loaded = bindJournal(read);
        if (!loaded.ok) return unknownOwner(loaded.issues);
        base.ownerKeys = loaded.ownerKeys.slice();
        const issues = [];
        if (broken) {
            issues.push(issue('CATATAN_TERMINAL_TIDAK_SAH', 'Receipt atau catatan pemulihan transaksi "' + transactionId +
                '" ada tetapi rusak, tidak terikat ke jurnalnya, atau keduanya ada sekaligus. Ia bukan bukti selesai.',
            { transactionId }));
            return Object.assign(base, { ok: false, state: 'unknown', terminal: false, documents: [], issues });
        }
        if (loaded.identityIssue) {
            issues.push(loaded.identityIssue);
            return Object.assign(base, { ok: false, state: 'unknown', terminal: false, documents: [], issues });
        }

        const documents = loaded.documents.map((doc) => {
            const found = classify(doc);
            if (found.state === 'unreadable') {
                issues.push(issue('TARGET_TIDAK_TERBACA', doc.document + ' tidak dapat dibaca: ' +
                    (found.error.code || found.error.message), { transactionId, document: doc.document }));
            }
            return { document: doc.document, state: found.state };
        });
        const states = documents.map(doc => doc.state);
        let state;
        if (states.includes('unreadable')) state = 'unknown';
        else if (states.some(item => item === 'missing' || item === 'other')) state = 'conflict';
        else if (states.every(item => item === 'baseline')) state = 'not-applied';
        else if (states.every(item => item === 'candidate')) state = 'fully-applied';
        else state = 'partially-applied';
        return Object.assign(base, { ok: state !== 'unknown', state, terminal: false, documents, issues });
    }

    /**
     * Pemilik transaksi dari jurnal yang sudah dibuktikan ulang ke disk saat ini,
     * untuk pintu editor (C3F): novel dan chapter mana yang disentuhnya, dan apakah
     * receipt-nya sah. inspectTransaction() sengaja tidak menyebut pemilik untuk
     * transaksi terminal; Undo justru butuh itu, supaya transaksi novel lain tidak
     * bisa di-Undo dari konteks novel yang salah. Baca-saja, tidak pernah dipakai
     * sebagai sumber byte.
     */
    function describeTransaction(transactionId) {
        const loaded = loadJournal(transactionId);
        if (!loaded.ok) return { ok: false, transactionId, issues: loaded.issues };
        const commit = readTerminal(loaded, 'commit');
        const recovery = readTerminal(loaded, 'recovery');
        return {
            ok: true,
            transactionId,
            operation: loaded.journal.operation,
            undoOf: loaded.journal.undoOf,
            novelTitle: loaded.journal.novel.title,
            novelKey: loaded.journal.novel.canonicalKey,
            ownerKeys: loaded.ownerKeys.slice(),
            chapters: [...new Set(loaded.documents.map(doc => doc.chapter).filter(Boolean))],
            chapterKeys: [...new Set(loaded.documents.filter(doc => doc.chapterDir).map(doc => doc.ownerKey))],
            documents: loaded.documents.map(doc => ({ document: doc.document, role: doc.role, chapter: doc.chapter })),
            assets: Object.assign({}, loaded.journal.assets),
            committed: commit.valid && !recovery.present,
            recovered: recovery.valid && !commit.present,
            identityChanged: !!loaded.identityIssue,
            issues: loaded.identityIssue ? [loaded.identityIssue] : []
        };
    }

    /**
     * Sumber pending untuk `coordinator.registerPendingSource`. Satu catatan per
     * kunci pemilik (novel dan tiap chapter yang disentuh), dengan id transaksi
     * yang sama: `pendingFor` chapter cuma mencocokkan kunci persis, jadi catatan
     * tunggal berkunci novel tidak akan menahan writer naskah chapter itu.
     */
    function findPendingTransactions() {
        const issues = [];
        const transactions = [];
        let entries;
        try {
            entries = fsImpl.readdirSync(artifactsRoot);
        } catch (error) {
            if (isAbsent(error)) return { ok: true, failuresScoped: true, transactions, issues };
            issues.push(issue('ARTEFAK_TIDAK_TERBACA', 'Akar artefak transaksi aset tidak dapat dibaca: ' +
                (error.code || error.message) + ' Keadaan transaksi tertunda karena itu tidak diketahui.'));
            return { ok: false, failuresScoped: false, transactions, issues };
        }
        let unscoped = false;
        entries.slice().sort().forEach((entry) => {
            const dir = artifactDir(entry);
            if (!dir) {
                issues.push(issue('ARTEFAK_TIDAK_DIKENAL', 'Entri "' + entry + '" di akar artefak transaksi aset ' +
                    'bukan folder transaksi yang sah. Isinya tidak dihapus dan tidak ditafsirkan.', { transactionId: entry }));
                unscoped = true;
                return;
            }
            let content;
            try {
                if (!fsImpl.lstatSync(dir).isDirectory()) throw Object.assign(new Error('bukan folder biasa'), { code: 'ENOTDIR' });
                content = fsImpl.readdirSync(dir);
            } catch (error) {
                issues.push(issue('ARTEFAK_TIDAK_TERBACA', 'Folder artefak "' + entry + '" tidak dapat diperiksa: ' +
                    (error.code || error.message), { transactionId: entry }));
                unscoped = true;
                return;
            }
            // Folder kosong = persiapan yang gagal sebelum jurnal pertama; belum ada
            // backup maupun target yang disentuh.
            if (content.length === 0) return;
            const inspection = content.includes(JOURNAL_FILE) ? inspectTransaction(entry) : null;
            if (inspection && inspection.ok && inspection.terminal) return;
            const itemIssues = inspection ? inspection.issues : [issue('ARTEFAK_TANPA_JURNAL', 'Folder artefak "' + entry +
                '" berisi berkas tetapi tidak punya jurnal, jadi pemilik dan keadaannya tidak dapat dipastikan. ' +
                'Periksa isinya lalu putuskan sendiri; folder itu tidak dihapus otomatis.', { transactionId: entry })];
            const owners = inspection && inspection.ownerKeys ? inspection.ownerKeys : [null];
            owners.forEach((owner) => {
                transactions.push({
                    transactionId: entry,
                    kind: TRANSACTION_KIND,
                    operation: inspection ? inspection.operation : null,
                    state: inspection ? inspection.state : 'unknown',
                    chapterKey: owner,
                    stateKnown: !!(inspection && inspection.ok),
                    issues: itemIssues
                });
            });
            if (owners[0] === null) itemIssues.forEach(item => issues.push(item));
        });
        return { ok: !unscoped && transactions.every(item => item.stateKnown), failuresScoped: !unscoped, transactions, issues };
    }

    // ------------------------------------------------------------------------
    // 1.5 Recovery
    // ------------------------------------------------------------------------

    /**
     * Pemulihan per target, dengan lease yang SUDAH dipegang pemanggil. Target yang
     * berisi kandidat dikembalikan dari backup, yang masih baseline dibiarkan, dan
     * yang berisi versi ketiga (atau hilang) ditahan sebagai konflik: tidak ditimpa,
     * dan transaksinya tetap tertunda. Target yang tidak terbaca atau backup yang
     * tidak sah membatalkan SELURUH penulisan, karena keadaannya sendiri belum pasti.
     */
    function recoverHeld(transactionId) {
        const inspection = inspectTransaction(transactionId);
        const issues = inspection.issues.slice();
        const result = (ok, state, extra) => Object.assign({ ok, state, transactionId, restored: [], conflicts: [], issues }, extra || {});
        if (!inspection.ok) return result(false, 'unknown', { code: 'KEADAAN_TIDAK_DAPAT_DIPASTIKAN' });
        if (inspection.terminal) return result(true, inspection.state, { terminal: true });

        const loaded = loadJournal(transactionId);
        if (!loaded.ok) return result(false, 'unknown', { code: 'KEADAAN_TIDAK_DAPAT_DIPASTIKAN', issues: issues.concat(loaded.issues) });

        const plan = [];
        for (const doc of loaded.documents) {
            const found = classify(doc);
            if (found.state === 'unreadable') {
                issues.push(issue('TARGET_TIDAK_TERBACA', doc.document + ' tidak dapat dibaca, jadi tidak ada yang ditulis.',
                    { document: doc.document }));
                return result(false, 'unknown', { code: 'KEADAAN_TIDAK_DAPAT_DIPASTIKAN' });
            }
            if (found.state !== 'candidate') continue;
            let backup = null;
            try {
                backup = readRegular(doc.backupPath);
            } catch (_) { backup = null; }
            if (!backup || sha256(backup) !== doc.sourceRevision) {
                issues.push(issue('BACKUP_TIDAK_DAPAT_DIPAKAI', 'Backup ' + doc.document + ' tidak ada atau isinya bukan ' +
                    'byte sebelum transaksi, jadi tidak ada satu pun yang ditulis.', { document: doc.document }));
                markJournal(loaded, 'needs-recovery');
                return result(false, 'unknown', { code: 'BACKUP_TIDAK_DAPAT_DIPAKAI' });
            }
            plan.push({ doc, backup });
        }

        const restored = [];
        try {
            for (const item of plan) {
                // Dicek lagi tepat sebelum diganti; yang berubah sejak tadi jadi konflik.
                if (classify(item.doc).state !== 'candidate') continue;
                atomicWriteFileSync(item.doc.target, item.backup, { fsImpl });
                restored.push(item.doc.document);
            }
        } catch (error) {
            issues.push(issue('PEMULIHAN_GAGAL', 'Pemulihan berhenti di tengah: ' + (error.code || error.message) +
                '. Transaksi tetap tertunda dan dapat dipulihkan lagi.'));
            markJournal(loaded, 'needs-recovery');
            return result(false, 'needs-recovery', { code: 'PEMULIHAN_GAGAL', restored });
        }

        const after = loaded.documents.map(doc => ({ document: doc.document, state: classify(doc).state }));
        const conflicts = after.filter(doc => doc.state !== 'baseline');
        if (conflicts.length > 0) {
            conflicts.forEach(doc => issues.push(issue('KONFLIK_PEMULIHAN', doc.document + ' berisi versi selain ' +
                'sebelum maupun sesudah transaksi (' + doc.state + '). Suntingan itu tidak ditimpa; transaksi tetap ' +
                'tertunda sampai dokumennya diputuskan.', { document: doc.document, documentState: doc.state })));
            markJournal(loaded, 'needs-recovery');
            return result(false, 'recovery-conflict', { code: 'KONFLIK_PEMULIHAN', restored, conflicts });
        }
        try {
            writeJson(path.join(loaded.dir, RECOVERY_FILE), recoveryRecordOf(loaded.journal, now()));
        } catch (error) {
            issues.push(issue('PEMULIHAN_TIDAK_TERCATAT', 'Semua dokumen sudah kembali, tetapi catatan selesainya gagal ' +
                'disimpan: ' + (error.code || error.message) + '. Transaksi tetap dihitung tertunda.'));
            return result(false, 'needs-recovery', { code: 'PEMULIHAN_TIDAK_TERCATAT', restored });
        }
        markJournal(loaded, 'recovered');
        return result(true, 'recovered', { restored });
    }

    /**
     * Recovery eksplisit, mis. dari instance baru sesudah proses mati. Mengambil
     * lease novel + chapter sendiri; pending lain di novel itu menahan, transaksi
     * ini sendiri tidak.
     */
    function recoverTransaction(transactionId) {
        const prefix = 'Transaksi aset tidak dipulihkan';
        const loaded = loadJournal(transactionId);
        if (!loaded.ok) {
            return { ok: false, state: 'unknown', code: 'KEADAAN_TIDAK_DAPAT_DIPASTIKAN', transactionId,
                message: prefix + ' karena jurnalnya tidak dapat dipercaya. Artefaknya dipertahankan.',
                restored: [], conflicts: [], issues: loaded.issues };
        }
        const chapters = [...new Set(loaded.documents.map(doc => doc.chapterDir).filter(Boolean))];
        const held = hold(prefix, { novels: [loaded.novelDir], chapters },
            { transactionId, ownerKeys: loaded.ownerKeys });
        if (held.refusal) return Object.assign({ transactionId, restored: [], conflicts: [] }, held.refusal);
        try {
            return recoverHeld(transactionId);
        } finally {
            held.lease.release();
        }
    }

    // ------------------------------------------------------------------------
    // 1.6 Penerapan bersama (replace dan Undo)
    // ------------------------------------------------------------------------

    function receiptSummary(receipt) {
        return {
            transactionId: receipt.transactionId,
            operation: receipt.operation,
            undoOf: receipt.undoOf,
            planId: receipt.planId,
            novelTitle: receipt.novel.title,
            source: receipt.assets.source,
            target: receipt.assets.target,
            documents: receipt.documents.map(doc => ({
                document: doc.document, revision: doc.revision, changes: doc.changes.map(summaryChange)
            })),
            recordedAt: receipt.recordedAt
        };
    }

    function settleFailure(record, issues, written) {
        const recovery = recoverHeld(record.transactionId);
        recovery.issues.forEach(item => issues.push(item));
        if (recovery.ok) {
            return { ok: false, state: 'rolled-back', code: 'PENERAPAN_GAGAL', transactionId: record.transactionId,
                message: 'Penerapan gagal dan seluruh dokumen sudah dikembalikan.', written, issues };
        }
        return { ok: false, state: 'needs-recovery', code: recovery.code || 'PENERAPAN_GAGAL',
            transactionId: record.transactionId, written, recovery: { state: recovery.state, restored: recovery.restored,
                conflicts: recovery.conflicts },
            message: 'Penerapan gagal dan belum dapat dipulihkan seluruhnya. Novel ini ditahan sampai pemulihannya selesai.',
            issues };
    }

    /**
     * Backup, jurnal, ganti target satu per satu, receipt. Dipanggil dengan lease
     * yang sudah dipegang dan dokumen yang sudah diverifikasi. Semuanya sinkron:
     * tidak ada kode lain di proses ini yang sempat jalan di tengahnya.
     */
    function commitHeld(record) {
        const issues = [];
        const transactionId = makeTransactionId();
        if (!artifactDir(transactionId)) {
            return refusal('blocked', 'ID_TRANSAKSI_TIDAK_SAH', 'Id transaksi yang dihasilkan bukan komponen path yang sah.');
        }
        const dir = path.join(artifactsRoot, transactionId);
        // Token cuma keluar lewat hasil commit ini. Proses yang mati sesudah receipt
        // tersimpan menghasilkan commit sah yang tidak dapat di-Undo lewat layanan ini.
        const undoToken = record.operation === OPERATION_REPLACE ? crypto.randomBytes(32).toString('hex') : null;
        record.undoTokenHash = undoToken ? sha256(undoToken) : null;
        record.transactionId = transactionId;
        record.createdAt = now();
        record.progress = [];
        const journalPath = path.join(dir, JOURNAL_FILE);

        try {
            fsImpl.mkdirSync(artifactsRoot, { recursive: true });
            // Tanpa recursive: folder yang sudah ada (id bentrok) gagal di sini, bukan ditimpa.
            fsImpl.mkdirSync(dir);
        } catch (error) {
            return refusal('blocked', 'PERSIAPAN_GAGAL', 'Folder artefak transaksi tidak dapat dibuat, jadi tidak ada ' +
                'yang diubah: ' + (error.code || error.message));
        }
        try {
            writeJson(journalPath, journalOf(record, 'preparing'));
        } catch (error) {
            // Jurnal pertama tidak ada: belum ada backup maupun target yang disentuh.
            // Folder kosong buatan sendiri dilepas; yang tidak kosong dibiarkan untuk discovery.
            try { fsImpl.rmdirSync(dir); } catch (_) { /* tidak kosong: biar discovery yang bicara */ }
            const left = fsImpl.existsSync(dir);
            return Object.assign(refusal(left ? 'needs-recovery' : 'rolled-back', 'PERSIAPAN_GAGAL',
                'Jurnal transaksi gagal ditulis, jadi tidak ada dokumen yang diubah: ' + (error.code || error.message)),
            { transactionId, written: 0 });
        }

        try {
            record.documents.forEach((doc, index) => {
                const backupPath = path.join(dir, backupName(index));
                atomicWriteFileSync(backupPath, doc.sourceBytes, { fsImpl });
                // Dibaca balik: backup yang tidak terbukti isinya bukan backup.
                if (sha256(fsImpl.readFileSync(backupPath)) !== doc.sourceRevision) {
                    throw Object.assign(new Error('Backup ' + doc.document + ' tidak sama dengan sumbernya.'),
                        { code: 'BACKUP_TIDAK_COCOK' });
                }
            });
            writeJson(journalPath, journalOf(record, 'ready'));
        } catch (error) {
            issues.push(issue('PERSIAPAN_GAGAL', 'Backup atau jurnal gagal disiapkan sebelum dokumen pertama ditulis: ' +
                (error.code || error.message)));
            return settleFailure(record, issues, 0);
        }

        let written = 0;
        let writeError = null;
        try {
            writeJson(journalPath, journalOf(record, 'applying'));
            for (const doc of record.documents) {
                // Revisi tepat sebelum ganti. Ini bukan CAS: jendela antara baca dan
                // rename tetap ada untuk proses di luar koordinator.
                if (sha256(readRegular(doc.target)) !== doc.sourceRevision) {
                    throw Object.assign(new Error(doc.document + ' berubah sesudah diperiksa.'), { code: 'DOKUMEN_BERUBAH' });
                }
                atomicWriteFileSync(doc.target, doc.candidateBytes, { fsImpl });
                written++;
                record.progress.push({ document: doc.document, at: now() });
                try { writeJson(journalPath, journalOf(record, 'applying')); } catch (_) { /* diagnosis saja */ }
            }
            for (const doc of record.documents) {
                if (sha256(readRegular(doc.target)) !== doc.candidateRevision) {
                    throw Object.assign(new Error(doc.document + ' di disk tidak sama dengan kandidatnya sesudah ditulis.'),
                        { code: 'HASIL_TIDAK_COCOK' });
                }
            }
        } catch (error) {
            writeError = error;
        }
        if (writeError) {
            issues.push(issue('PENERAPAN_GAGAL', 'Penerapan berhenti setelah ' + written + ' dari ' +
                record.documents.length + ' dokumen: ' + (writeError.code || writeError.message)));
            return settleFailure(record, issues, written);
        }

        // Titik commit satu-satunya: receipt yang tersimpan. Tanpa itu tidak ada yang
        // membedakan transaksi ini dari yang mati tepat sebelum menulis buktinya,
        // jadi kegagalannya bukan sukses, dan recovery nanti akan mengembalikannya.
        const journal = journalOf(record, 'committed');
        const receipt = receiptOf(journal, now());
        try {
            writeJson(path.join(dir, RECEIPT_FILE), receipt);
        } catch (error) {
            issues.push(issue('COMMIT_TIDAK_TERCATAT', 'Semua dokumen sudah ditulis, tetapi receipt gagal disimpan: ' +
                (error.code || error.message) + '. Transaksi ini perlu recovery, bukan dianggap berhasil.'));
            return { ok: false, state: 'needs-recovery', code: 'COMMIT_TIDAK_TERCATAT', transactionId, written,
                message: 'Receipt transaksi gagal disimpan. Pulihkan transaksinya sebelum menyunting novel ini.', issues };
        }
        try {
            writeJson(journalPath, journal);
        } catch (error) {
            issues.push(Object.assign(issue('JURNAL_COMMIT_TIDAK_DIPERBARUI', 'Receipt tersimpan, penanda jurnal gagal ' +
                'diperbarui: ' + (error.code || error.message)), { severity: 'warning' }));
        }
        const out = { ok: true, state: 'committed', transactionId, receipt: receiptSummary(receipt), issues };
        if (undoToken) out.undoToken = undoToken;
        return out;
    }

    // ------------------------------------------------------------------------
    // 1.7 replace-reference
    // ------------------------------------------------------------------------

    /**
     * Rencana untuk ditinjau main. Rename/pindah media ditolak. Hasilnya rencana
     * PENUH dengan kandidat: jangan dikirim ke renderer, pakai previewPlan() C2.
     */
    async function previewReplaceReference(request) {
        if (!isPlainObject(request)) {
            return refusal('rejected', 'PERMINTAAN_TIDAK_SAH', 'Permintaan rencana tidak valid.');
        }
        const req = { novelTitle: request.novelTitle, operation: request.operation, source: request.source,
            target: request.target };
        if (req.operation !== OPERATION_REPLACE) {
            return refusal('rejected', 'OPERASI_BELUM_DIDUKUNG', 'Hanya replace-reference yang dapat diterapkan. ' +
                'Rename dan pemindahan media belum didukung.');
        }
        return planService.preview(req);
    }

    /**
     * Dokumen tulis dari rencana SEGAR. Target diturunkan dari peran, chapter, dan
     * bahasa; byte sekarang harus sama dengan revisi rencana; kandidat harus persis
     * hasil daftar perubahan atas byte itu.
     */
    function prepareDocuments(fresh, held, novelDir) {
        const novelTitle = fresh.request.novelTitle;
        const blocked = (code, message, extra) => ({ refusal: refusal('blocked', code, message, extra) });
        const stale = (code, message) => ({ refusal: Object.assign(refusal('stale', 'RENCANA_BASI',
            'Rencana sudah basi: ' + message), { reasons: [{ code, message }] }) });

        let identity;
        try {
            identity = novelIdentity(novelDir);
        } catch (error) {
            return stale('NOVEL_BERUBAH', 'folder novel tidak dapat diperiksa (' + (error.code || error.message) + ').');
        }
        const basis = fresh.basis && fresh.basis.novel && fresh.basis.novel.identity;
        if (!basis || basis.dev !== identity.dev || basis.ino !== identity.ino
            || !isSamePath(basis.realPath, realPathSoFar(fsImpl, novelDir))) {
            return stale('NOVEL_BERUBAH', 'folder novel sudah bukan folder yang dibaca rencana.');
        }
        const novelKey = coordinator.novelKey(novelDir);

        const documents = [];
        const seen = new Set();
        const changed = fresh.documents.filter(doc => doc.status === 'changed');
        for (const doc of changed) {
            const role = doc.source;
            const chapter = ROLES[role] && ROLES[role].chapter ? doc.chapter : null;
            const language = role === 'translation' ? doc.language : null;
            let located;
            try {
                located = locateDocument(novelTitle, role, chapter, language);
            } catch (error) {
                return blocked('DOKUMEN_TIDAK_DIDUKUNG', doc.document + ' bukan dokumen yang dapat ditulis transaksi ini: ' +
                    error.message);
            }
            if (located.document !== doc.document) {
                return blocked('DOKUMEN_TIDAK_DIDUKUNG', doc.document + ' bukan nama berkas baku peran ' + role + '.');
            }
            const within = scope.within('Referensi aset tidak dialihkan', held.lease,
                { novels: [novelDir], chapters: located.chapterDir ? [located.chapterDir] : [] });
            if (within.refusal) return { refusal: fromScopeRefusal(within.refusal) };
            let bytes;
            let physical;
            try {
                if (!insideNovel(located.target, novelDir)) {
                    return blocked('LOKASI_DI_LUAR_NOVEL', doc.document + ' menunjuk ke luar folder novel.');
                }
                bytes = readRegular(located.target);
                const stat = fsImpl.statSync(located.target, { bigint: true });
                physical = [coordinator.chapterKey(located.target), stat.dev + ':' + stat.ino];
            } catch (error) {
                if (isAbsent(error)) return stale('DOKUMEN_HILANG', doc.document + ' tidak ada lagi.');
                return blocked(error.code === 'TARGET_BUKAN_BERKAS_BIASA' ? 'TARGET_BUKAN_BERKAS_BIASA' : 'LOKASI_TIDAK_DAPAT_DIPERIKSA',
                    doc.document + ' tidak dapat diperiksa: ' + (error.code || error.message));
            }
            // Dua dokumen yang ternyata satu berkas (alias, hardlink) tidak boleh
            // ditulis dua kali dari dua backup yang berbeda.
            if (physical.some(key => seen.has(key))) {
                return blocked('DOKUMEN_GANDA', doc.document + ' adalah berkas yang sama dengan dokumen lain di rencana.');
            }
            physical.forEach(key => seen.add(key));
            if (sha256(bytes) !== doc.revision) return stale('DOKUMEN_BERUBAH', doc.document + ' berubah sesudah rencana disusun.');

            const changes = fresh.changes.filter(change => change.document === doc.document).map(changeOf);
            if (changes.length === 0 || !changes.every(change => validChange(role, change))) {
                return blocked('PERUBAHAN_TIDAK_DIDUKUNG', doc.document + ' memuat perubahan di luar field rujukan yang didukung.');
            }
            const candidate = doc.candidate;
            const candidateBytes = candidate && typeof candidate.text === 'string' ? Buffer.from(candidate.text, 'utf8') : null;
            if (!candidateBytes || sha256(candidateBytes) !== candidate.revision
                || rewriteFields(bytes.toString('utf8'), changes, 'before', 'after') !== candidate.text) {
                return blocked('KANDIDAT_TIDAK_COCOK', 'Kandidat ' + doc.document + ' bukan hasil persis dari daftar ' +
                    'perubahannya, jadi tidak ditulis.');
            }
            documents.push({
                role, chapter, language, document: doc.document,
                ownerKey: located.chapterDir ? coordinator.chapterKey(located.chapterDir) : novelKey,
                target: located.target, chapterDir: located.chapterDir,
                sourceBytes: bytes, sourceRevision: doc.revision,
                candidateBytes, candidateRevision: candidate.revision, changes
            });
        }
        if (documents.length === 0) {
            return blocked('TIDAK_ADA_PERUBAHAN', 'Tidak ada dokumen yang perlu diubah.');
        }
        return { documents, novel: { title: novelTitle, canonicalKey: novelKey, dev: identity.dev, ino: identity.ino } };
    }

    /**
     * Terapkan rencana `replace-reference` C2. Yang dipercaya dari rencana kiriman
     * cuma permintaannya; seluruh isi yang ditulis berasal dari recheck segar di
     * bawah lease, dan rencana kiriman harus identik dengannya (planId).
     *
     * @param {object} plan rencana dari previewReplaceReference()/planService.preview()
     */
    async function applyReplaceReference(plan) {
        const prefix = 'Referensi aset tidak dialihkan';
        let copy;
        try {
            // Dibaca sekali ke salinan sendiri: getter milik pemanggil tidak sempat
            // menjawab lain antara lock, recheck, dan penulisan.
            copy = JSON.parse(JSON.stringify(plan));
        } catch (_) {
            copy = null;
        }
        if (!isPlainObject(copy) || copy.success !== true || !isPlainObject(copy.request)) {
            return refusal('rejected', 'RENCANA_TIDAK_SAH', prefix + ' karena rencananya tidak dikenali.');
        }
        if (copy.operation !== OPERATION_REPLACE || copy.request.operation !== OPERATION_REPLACE
            || (copy.move !== null && copy.move !== undefined)) {
            return refusal('rejected', 'OPERASI_BELUM_DIDUKUNG', prefix + ': hanya replace-reference yang dapat ' +
                'diterapkan. Rename dan pemindahan media belum didukung.');
        }
        if (copy.status !== 'reviewable') {
            return refusal('blocked', 'RENCANA_TERTAHAN', prefix + ' karena rencananya masih tertahan. Selesaikan ' +
                'penahannya lalu susun rencana baru.');
        }

        let novelDir;
        let chapterDirs;
        try {
            novelDir = resolvePathWithinRoot(visualNovelsRoot, validatePathComponent(copy.request.novelTitle, 'Nama novel'));
            const chapters = Array.isArray(copy.documents) ? copy.documents
                .filter(doc => isPlainObject(doc) && doc.status === 'changed' && typeof doc.chapter === 'string')
                .map(doc => doc.chapter) : [];
            chapterDirs = [...new Set(chapters)].map(chapter => locateDocument(copy.request.novelTitle, 'script', chapter, null).chapterDir);
        } catch (error) {
            return refusal('rejected', 'LOKASI_TIDAK_SAH', prefix + ' karena lokasi novel atau chapter di rencana tidak sah: ' +
                error.message);
        }

        const held = hold(prefix, { novels: [novelDir], chapters: chapterDirs }, null);
        if (held.refusal) return held.refusal;
        try {
            const checked = await planService.recheck(copy);
            if (!checked || checked.success !== true) {
                return refusal('rejected', (checked && checked.code) || 'RENCANA_TIDAK_SAH',
                    prefix + ': ' + ((checked && checked.message) || 'rencana tidak dikenali.'));
            }
            if (checked.stale) {
                return Object.assign(refusal('stale', 'RENCANA_BASI', prefix + ' karena rencananya sudah basi. Tinjau ' +
                    'rencana baru dari isi yang sekarang tersimpan.'), { reasons: checked.reasons });
            }
            const fresh = checked.plan;
            if (fresh.operation !== OPERATION_REPLACE || fresh.move) {
                return refusal('rejected', 'OPERASI_BELUM_DIDUKUNG', prefix + ': operasi ini belum didukung.');
            }
            if (fresh.status !== 'reviewable' || fresh.blockers.length > 0) {
                return Object.assign(refusal('blocked', 'RENCANA_TERTAHAN', prefix + ' karena rencana segarnya tertahan.'),
                    { blockers: fresh.blockers.map(item => ({ code: item.code, document: item.document || null, message: item.message })) });
            }
            if (!coordinator.isHeld(held.lease)) {
                return refusal('blocked', 'LEASE_TIDAK_BERLAKU', prefix + ' karena lock novelnya sudah tidak dipegang.');
            }
            const prepared = prepareDocuments(fresh, held, novelDir);
            if (prepared.refusal) return prepared.refusal;
            return commitHeld({
                operation: OPERATION_REPLACE, undoOf: null, planId: fresh.planId,
                novel: prepared.novel, assets: { source: fresh.source.path, target: fresh.target.path },
                documents: prepared.documents
            });
        } finally {
            held.lease.release();
        }
    }

    // ------------------------------------------------------------------------
    // 1.8 Undo per field
    // ------------------------------------------------------------------------

    /**
     * Balik HANYA field yang diubah transaksi `transactionId`, disusun dari receipt
     * yang tervalidasi dan disk saat ini. Rujukan ke aset pengganti yang sudah ada
     * sebelum transaksi tidak ikut dibalik. Hasilnya transaksi baru dengan jurnal,
     * backup, receipt, dan recovery yang sama.
     *
     * @param {{transactionId:string, undoToken:string}} request token dari hasil commit;
     *   backup, receipt, dan path tidak pernah diterima dari pemanggil
     */
    function undoTransaction(request) {
        const prefix = 'Undo tidak dijalankan';
        const transactionId = isPlainObject(request) ? request.transactionId : undefined;
        const undoToken = isPlainObject(request) ? request.undoToken : undefined;
        if (!artifactDir(transactionId) || typeof undoToken !== 'string' || !REVISION_PATTERN.test(undoToken)) {
            return refusal('rejected', 'PERMINTAAN_TIDAK_SAH', prefix + ' karena id transaksi atau tokennya tidak sah.');
        }
        const loaded = loadJournal(transactionId);
        if (!loaded.ok) {
            return Object.assign(refusal('rejected', 'UNDO_TIDAK_TERSEDIA', prefix + ' karena jurnal transaksinya tidak ' +
                'dapat dipercaya.'), { issues: loaded.issues });
        }
        if (loaded.journal.operation !== OPERATION_REPLACE) {
            return refusal('rejected', 'UNDO_TIDAK_DIDUKUNG', prefix + ': hanya transaksi replace-reference yang dapat di-Undo.');
        }
        const chapters = [...new Set(loaded.documents.map(doc => doc.chapterDir).filter(Boolean))];
        const held = hold(prefix, { novels: [loaded.novelDir], chapters }, null);
        if (held.refusal) return held.refusal;
        try {
            return undoHeld(transactionId, undoToken, prefix);
        } finally {
            held.lease.release();
        }
    }

    function undoHeld(transactionId, undoToken, prefix) {
        // Dibaca ulang di bawah lease: yang tadi cuma untuk menentukan lock.
        const loaded = loadJournal(transactionId);
        if (!loaded.ok) {
            return Object.assign(refusal('rejected', 'UNDO_TIDAK_TERSEDIA', prefix + ' karena jurnalnya tidak dapat dipercaya.'),
                { issues: loaded.issues });
        }
        const commit = readTerminal(loaded, 'commit');
        const recovered = readTerminal(loaded, 'recovery');
        if (!commit.valid || recovered.present) {
            return refusal('rejected', 'UNDO_TIDAK_TERSEDIA', prefix + ' karena transaksi itu tidak tercatat committed ' +
                'dengan receipt yang sah.');
        }
        const expected = Buffer.from(commit.record.undoTokenHash, 'hex');
        const given = Buffer.from(sha256(undoToken), 'hex');
        if (!crypto.timingSafeEqual(expected, given)) {
            return refusal('rejected', 'TOKEN_TIDAK_COCOK', prefix + ' karena token Undo bukan milik transaksi itu.');
        }
        const conflict = (code, message, extra) => refusal('undo-conflict', code, prefix + ': ' + message, extra);
        if (loaded.identityIssue) return conflict('NOVEL_BERGANTI', 'folder novelnya sudah bukan folder yang sama.');

        // Rujukan akan kembali ke aset asal; aset itu harus masih berkas yang sama
        // path-nya di dalam novel, bukan cuma "ada sesuatu di sana".
        const sourceAsset = loaded.journal.assets.source;
        try {
            const target = resolvePathWithinRoot(loaded.novelDir, ...sourceAsset.split('/'));
            if (!insideNovel(target, loaded.novelDir)) {
                throw Object.assign(new Error('menunjuk ke luar folder novel'), { code: 'ASET_DI_LUAR_NOVEL' });
            }
            const real = realPathSoFar(fsImpl, target);
            const relative = path.relative(realPathSoFar(fsImpl, loaded.novelDir), real).split(path.sep).join('/');
            const sameSpelling = process.platform === 'win32'
                ? relative.toLowerCase() === sourceAsset.toLowerCase() : relative === sourceAsset;
            if (!sameSpelling || !fsImpl.statSync(real).isFile()) {
                throw Object.assign(new Error('bukan berkas di path yang sama'), { code: 'ASET_ASAL_BERUBAH' });
            }
        } catch (error) {
            return conflict('ASET_ASAL_TIDAK_ADA', 'aset asal ' + sourceAsset + ' sudah tidak ada sebagai berkas yang sama (' +
                (error.code || error.message) + '), jadi rujukan tidak dikembalikan ke sana.');
        }

        const documents = [];
        const conflicts = [];
        for (const doc of loaded.documents) {
            const found = classify(doc);
            if (found.state !== 'candidate') {
                conflicts.push({ document: doc.document, state: found.state });
                continue;
            }
            const text = rewriteFields(found.bytes.toString('utf8'), doc.changes, 'after', 'before');
            if (text === null) {
                conflicts.push({ document: doc.document, state: 'field-changed' });
                continue;
            }
            const bytes = Buffer.from(text, 'utf8');
            // Byte sekarang = kandidat persis, jadi membalik field yang tercatat harus
            // menghasilkan byte sebelum transaksi persis. Selain itu receipt/jurnal
            // tidak menceritakan perubahan yang sebenarnya, dan Undo ditolak.
            if (sha256(bytes) !== doc.sourceRevision) {
                return refusal('rejected', 'UNDO_TIDAK_KONSISTEN', prefix + ' karena daftar perubahan transaksi tidak ' +
                    'menghasilkan kembali isi ' + doc.document + ' sebelum transaksi.');
            }
            documents.push({
                role: doc.role, chapter: doc.chapter, language: doc.language, document: doc.document,
                ownerKey: doc.ownerKey, target: doc.target, chapterDir: doc.chapterDir,
                sourceBytes: found.bytes, sourceRevision: doc.candidateRevision,
                candidateBytes: bytes, candidateRevision: doc.sourceRevision,
                changes: doc.changes.map(change => Object.assign(changeOf(change), { before: change.after, after: change.before }))
            });
        }
        if (conflicts.length > 0) {
            return conflict('REVISI_BASI', 'dokumen berikut sudah berubah sesudah transaksi, jadi tidak ada yang dibalik: ' +
                conflicts.map(item => item.document + ' (' + item.state + ')').join(', ') + '.', { conflicts });
        }
        const identity = novelIdentity(loaded.novelDir);
        return commitHeld({
            operation: OPERATION_UNDO, undoOf: transactionId, planId: null,
            novel: { title: loaded.journal.novel.title, canonicalKey: loaded.journal.novel.canonicalKey,
                dev: identity.dev, ino: identity.ino },
            assets: { source: loaded.journal.assets.target, target: loaded.journal.assets.source },
            documents
        });
    }

    return Object.freeze({
        artifactsRoot,
        previewReplaceReference,
        applyReplaceReference,
        undoTransaction,
        inspectTransaction,
        describeTransaction,
        findPendingTransactions,
        recoverTransaction
    });
}

// ============================================================================
// 2. ADAPTER KOMPOSISI
// Dipanggil index.js tepat sesudah chapter-services dirakit, sebelum handler
// writer mana pun terpasang (VN-07 C3F). chapter-services.js tidak memanggilnya.
// ============================================================================

const composedCoordinators = new WeakSet();

/**
 * Rakit layanan di atas chapter-services yang SUDAH ada: koordinator yang sama,
 * akar novel yang sama dengan executor rename, akar artefak sendiri yang terpisah
 * dari akar rename, lalu daftarkan discovery-nya sebagai sumber pending. Sesudah
 * ini writer yang bertanya ke koordinator ikut ditahan transaksi aset tertunda.
 *
 * Satu kali per koordinator: sumber yang terdaftar dua kali menghitung transaksi
 * yang sama dua kali.
 *
 * @param {object} options
 * @param {object} options.chapterServices hasil createChapterServices()
 * @param {string} options.artifactsRoot mis. `<userData>/vn-asset-reference-transactions`
 * @param {object} [options.fsImpl]
 * @param {function():string} [options.now]
 * @param {function():string} [options.newTransactionId]
 */
function composeAssetReferenceTransactions(options) {
    const opts = options || {};
    const services = opts.chapterServices;
    const coordinator = services && services.coordinator;
    const executor = services && services.renameExecutor;
    if (!coordinator || typeof coordinator.registerPendingSource !== 'function' || !executor
        || typeof executor.visualNovelsRoot !== 'string' || typeof executor.artifactsRoot !== 'string') {
        throw new TypeError('composeAssetReferenceTransactions: chapterServices dari createChapterServices() wajib dioper.');
    }
    if (composedCoordinators.has(coordinator)) {
        throw new Error('composeAssetReferenceTransactions: koordinator ini sudah punya layanan transaksi aset.');
    }
    const service = createAssetReferenceTransactions({
        coordinator,
        planService: createAssetReferencePlanService({ visualNovelsRoot: executor.visualNovelsRoot }),
        visualNovelsRoot: executor.visualNovelsRoot,
        artifactsRoot: opts.artifactsRoot,
        foreignArtifactRoots: [executor.artifactsRoot],
        fsImpl: opts.fsImpl,
        now: opts.now,
        newTransactionId: opts.newTransactionId
    });
    coordinator.registerPendingSource(TRANSACTION_KIND, () => service.findPendingTransactions());
    composedCoordinators.add(coordinator);
    return service;
}

module.exports = {
    TRANSACTION_KIND,
    OPERATION_REPLACE,
    OPERATION_UNDO,
    JOURNAL_FORMAT,
    RECEIPT_FORMAT,
    RECOVERY_FORMAT,
    FORMAT_VERSION,
    LIMITS,
    createAssetReferenceTransactions,
    composeAssetReferenceTransactions
};
