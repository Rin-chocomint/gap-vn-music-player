// ============================================================================
// Catatan Undo transaksi referensi aset (VN-07 C3F), milik main.
//
// Token Undo C3E cuma keluar sekali, di jawaban commit. Kalau token itu hanya
// hidup di memori, aplikasi yang ditutup berarti commit yang tidak bisa di-Undo
// lagi, dan renderer tidak boleh jadi penyimpannya (ia tidak pernah menerima
// token). Karena itu main menyimpannya di sini: satu berkas kecil per transaksi,
// di userData, terpisah dari pohon novel dan dari akar artefak transaksi.
//
// Urutannya dua langkah dan tidak boleh ditukar. Catatan `applying` ditulis
// SEBELUM layanan dipanggil, dengan id transaksi yang sudah dialokasikan; token
// baru ditulis sesudah commit. Proses yang mati di antara receipt dan token
// meninggalkan catatan `applying` yang id-nya menunjuk transaksi committed, jadi
// sesi berikutnya bisa melaporkannya sebagai "diterapkan, Undo tidak tersedia"
// alih-alih tidak tahu sama sekali bahwa transaksi itu pernah terjadi.
//
// Catatan ini bukan bukti apa pun soal isi novel. Kebenaran tetap jurnal, receipt,
// dan hash di disk milik layanan C3E; yang disimpan di sini cuma "siapa pemegang
// token transaksi ini". Catatan yang rusak tidak dihapus dan tidak ditafsirkan.
// ============================================================================
'use strict';

const fs = require('fs');
const path = require('path');
const { atomicWriteFileSync } = require('./atomic-writer');
const { isPathSafe } = require('./path-utils');
const { realPathSoFar } = require('./chapter-coordinator');

const RECORD_FORMAT = 'vn-asset-reference-undo';
const RECORD_VERSION = 1;
const TRANSACTION_ID_PATTERN = /^ar_[A-Za-z0-9_-]{1,64}$/;
const FILE_PATTERN = /^(ar_[A-Za-z0-9_-]{1,64})\.json$/;
const TOKEN_PATTERN = /^[a-f0-9]{64}$/;
const OPERATIONS = ['replace-reference', 'undo-replace-reference'];
const STATES = ['applying', 'committed'];
const DEFAULT_MAX_RECORDS = 64;
const MAX_RECORD_BYTES = 256 * 1024;
const MAX_LIST = 4096;
const TEXT_LIMIT = 4096;

function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function exactKeys(object, keys) {
    return isPlainObject(object) && Object.keys(object).length === keys.length
        && keys.every(key => Object.prototype.hasOwnProperty.call(object, key));
}

function shortText(value) {
    return typeof value === 'string' && value.length > 0 && value.length <= TEXT_LIMIT;
}

function textList(value) {
    return Array.isArray(value) && value.length <= MAX_LIST && value.every(shortText);
}

const RECORD_KEYS = ['format', 'formatVersion', 'transactionId', 'operation', 'undoOf', 'novel', 'state',
    'undoToken', 'source', 'target', 'documents', 'chapters', 'createdAt', 'updatedAt'];

/** Kode masalah, atau null bila catatan berbentuk sah untuk berkasnya. */
function recordProblem(record, transactionId) {
    if (!exactKeys(record, RECORD_KEYS)) return 'CATATAN_UNDO_RUSAK';
    if (record.format !== RECORD_FORMAT) return 'CATATAN_UNDO_JENIS_ASING';
    if (record.formatVersion !== RECORD_VERSION) return 'CATATAN_UNDO_VERSI_ASING';
    if (record.transactionId !== transactionId) return 'CATATAN_UNDO_SALAH_TEMPAT';
    if (!OPERATIONS.includes(record.operation) || !STATES.includes(record.state)) return 'CATATAN_UNDO_RUSAK';
    if (!exactKeys(record.novel, ['title', 'canonicalKey'])
        || !shortText(record.novel.title) || !shortText(record.novel.canonicalKey)) return 'CATATAN_UNDO_RUSAK';
    if (record.operation === 'replace-reference') {
        if (record.undoOf !== null) return 'CATATAN_UNDO_RUSAK';
        // Token cuma sah pada catatan committed; `applying` belum punya token.
        if (record.state === 'committed' ? !TOKEN_PATTERN.test(String(record.undoToken)) : record.undoToken !== null) {
            return 'CATATAN_UNDO_RUSAK';
        }
    } else if (typeof record.undoOf !== 'string' || !TRANSACTION_ID_PATTERN.test(record.undoOf)
        || record.undoOf === transactionId || record.undoToken !== null) {
        return 'CATATAN_UNDO_RUSAK';
    }
    if (!shortText(record.source) || !shortText(record.target)) return 'CATATAN_UNDO_RUSAK';
    if (!textList(record.documents) || !textList(record.chapters)) return 'CATATAN_UNDO_RUSAK';
    if (!shortText(record.createdAt) || !shortText(record.updatedAt)) return 'CATATAN_UNDO_RUSAK';
    return null;
}

/**
 * @param {object} options
 * @param {string} options.root direktori catatan, absolut
 * @param {string[]} [options.forbiddenRoots] akar yang tidak boleh memuat atau
 *   dimuat root: pohon novel dan akar artefak transaksi
 * @param {object} [options.fsImpl] pengganti fs untuk fault injection
 * @param {function():string} [options.now]
 * @param {number} [options.maxRecords] batas catatan committed yang disimpan
 */
function createAssetReferenceUndoStore(options) {
    const opts = options || {};
    const fsImpl = opts.fsImpl || fs;
    const now = typeof opts.now === 'function' ? opts.now : () => new Date().toISOString();
    const maxRecords = Number.isInteger(opts.maxRecords) && opts.maxRecords > 0 ? opts.maxRecords : DEFAULT_MAX_RECORDS;
    if (typeof opts.root !== 'string' || !path.isAbsolute(opts.root)) {
        throw new Error('asset-reference-undo-store: root wajib path absolut.');
    }
    const root = path.resolve(opts.root);
    // Dua arah, leksikal dan fisik: catatan di dalam pohon novel ikut terbaca sebagai
    // isi novel, dan di dalam akar artefak terbaca discovery sebagai entri asing yang
    // menahan semua novel.
    (opts.forbiddenRoots || []).filter(Boolean).forEach((forbidden) => {
        const other = path.resolve(forbidden);
        const overlap = (a, b) => isPathSafe(a, b) || isPathSafe(b, a);
        if (overlap(root, other) || overlap(realPathSoFar(fsImpl, root), realPathSoFar(fsImpl, other))) {
            throw new Error('asset-reference-undo-store: root harus terpisah dari ' + other + '.');
        }
    });

    function fileOf(transactionId) {
        if (typeof transactionId !== 'string' || !TRANSACTION_ID_PATTERN.test(transactionId)) return null;
        const file = path.join(root, transactionId + '.json');
        return path.dirname(file) === root ? file : null;
    }

    function write(record) {
        fsImpl.mkdirSync(root, { recursive: true });
        atomicWriteFileSync(fileOf(record.transactionId), JSON.stringify(record, null, 2), { encoding: 'utf8', fsImpl });
    }

    /** `{status:'none'}`, `{status:'valid', record}`, atau `{status:'corrupt', code}`. */
    function get(transactionId) {
        const file = fileOf(transactionId);
        if (!file) return { status: 'corrupt', code: 'ID_TRANSAKSI_TIDAK_SAH' };
        let stat;
        try {
            stat = fsImpl.lstatSync(file);
        } catch (error) {
            if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return { status: 'none' };
            return { status: 'corrupt', code: 'CATATAN_UNDO_TIDAK_TERBACA', message: error.code || error.message };
        }
        if (!stat.isFile()) return { status: 'corrupt', code: 'CATATAN_UNDO_BUKAN_BERKAS' };
        if (stat.size > MAX_RECORD_BYTES) return { status: 'corrupt', code: 'CATATAN_UNDO_TERLALU_BESAR' };
        let record;
        try {
            record = JSON.parse(fsImpl.readFileSync(file, 'utf8'));
        } catch (error) {
            return { status: 'corrupt', code: 'CATATAN_UNDO_RUSAK', message: error.code || error.message };
        }
        const problem = recordProblem(record, transactionId);
        return problem ? { status: 'corrupt', code: problem } : { status: 'valid', record };
    }

    /**
     * Catatan `applying` sebelum layanan dipanggil. Melempar bila gagal ditulis atau
     * id sudah dipakai; pemanggil wajib membatalkan penerapan, karena tanpa catatan
     * ini commit yang tokennya gagal disimpan tidak akan pernah terlihat lagi.
     */
    function begin(entry) {
        const transactionId = entry && entry.transactionId;
        if (!fileOf(transactionId)) throw new Error('Id transaksi catatan Undo tidak sah.');
        if (get(transactionId).status !== 'none') throw new Error('Catatan Undo untuk id ini sudah ada.');
        const stamp = now();
        const record = {
            format: RECORD_FORMAT,
            formatVersion: RECORD_VERSION,
            transactionId,
            operation: entry.operation,
            undoOf: entry.undoOf === undefined ? null : entry.undoOf,
            novel: { title: entry.novelTitle, canonicalKey: entry.novelKey },
            state: 'applying',
            undoToken: null,
            source: entry.source,
            target: entry.target,
            documents: (entry.documents || []).slice(),
            chapters: (entry.chapters || []).slice(),
            createdAt: stamp,
            updatedAt: stamp
        };
        const problem = recordProblem(record, transactionId);
        if (problem) throw new Error('Catatan Undo tidak berbentuk sah (' + problem + ').');
        write(record);
        return record;
    }

    /** Sesudah commit. Melempar bila gagal; pemanggil menyatakan Undo terbatas. */
    function commit(transactionId, undoToken) {
        const found = get(transactionId);
        if (found.status !== 'valid' || found.record.state !== 'applying') {
            throw new Error('Catatan Undo transaksi ini tidak dalam keadaan menunggu commit.');
        }
        const record = Object.assign({}, found.record, {
            state: 'committed',
            undoToken: found.record.operation === 'replace-reference' ? undoToken : null,
            updatedAt: now()
        });
        const problem = recordProblem(record, transactionId);
        if (problem) throw new Error('Catatan Undo tidak berbentuk sah (' + problem + ').');
        write(record);
        return record;
    }

    /**
     * Buang catatan `applying` milik penerapan yang tidak pernah menjadi transaksi
     * (ditolak, basi, atau dikembalikan seluruhnya). Best-effort: catatan yang
     * tertinggal tetap ditafsirkan dari keadaan transaksinya di disk.
     */
    function discard(transactionId) {
        const found = get(transactionId);
        if (found.status !== 'valid' || found.record.state !== 'applying') return false;
        try {
            fsImpl.unlinkSync(fileOf(transactionId));
            return true;
        } catch (_) {
            return false;
        }
    }

    /** Semua catatan, urut terbaru dulu. Yang rusak dilaporkan, tidak dihapus. */
    function list() {
        let entries;
        try {
            entries = fsImpl.readdirSync(root);
        } catch (error) {
            if (error && error.code === 'ENOENT') return { ok: true, records: [], corrupt: [] };
            return { ok: false, records: [], corrupt: [], message: error.code || error.message };
        }
        const records = [];
        const corrupt = [];
        entries.slice(0, MAX_LIST * 2).forEach((name) => {
            const match = FILE_PATTERN.exec(name);
            if (!match) return;
            const found = get(match[1]);
            if (found.status === 'valid') records.push(found.record);
            else if (found.status === 'corrupt') corrupt.push({ transactionId: match[1], code: found.code });
        });
        records.sort((a, b) => (a.createdAt < b.createdAt ? 1 : (a.createdAt > b.createdAt ? -1 : 0)));
        return { ok: true, records, corrupt };
    }

    /**
     * Batas jumlah: catatan committed tertua dibuang melewati `maxRecords`. Catatan
     * `applying` dan yang rusak tidak pernah ikut dibuang; keduanya masih menunggu
     * diterangkan oleh keadaan transaksinya.
     */
    function prune() {
        const listed = list();
        if (!listed.ok) return [];
        const committed = listed.records.filter(record => record.state === 'committed');
        const removed = [];
        committed.slice(maxRecords).forEach((record) => {
            try {
                fsImpl.unlinkSync(fileOf(record.transactionId));
                removed.push(record.transactionId);
            } catch (_) { /* dicoba lagi pada sapuan berikutnya */ }
        });
        return removed;
    }

    return Object.freeze({ root, maxRecords, get, begin, commit, discard, list, prune });
}

module.exports = { RECORD_FORMAT, RECORD_VERSION, createAssetReferenceUndoStore };
