// ============================================================================
// Journal draft naskah editor (VN-07 A). Kontraknya di KONTRAK-DRAFT-VN.md.
//
// Cadangan isi editor naskah yang belum disimpan: satu berkas per chapter FISIK,
// di direktori data aplikasi, bukan di pohon novel dan bukan di folder save
// pemain. Ini bukan autosave. Tidak ada satu jalur pun di sini yang menyentuh
// script.json; draft baru pindah ke naskah kalau kreator memulihkannya ke editor
// lalu menekan Simpan sendiri.
//
// Nama berkas diturunkan main dari kunci fisik chapter (sha256 kunci koordinator),
// tidak pernah dari isi journal. Field `document` di dalam journal cuma dicocokkan
// dan ditampilkan; menjadikannya path berarti journal yang disunting tangan atau
// rusak bisa menyuruh main menulis atau menghapus di luar direktori draft.
// ============================================================================

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { atomicWriteFileSync } = require('./atomic-writer');

const DRAFT_FORMAT = 'gap-vn-script-draft';
const DRAFT_FORMAT_VERSION = 1;
const DRAFT_FILE_PATTERN = /^[0-9a-f]{64}\.json$/;
const SET_ASIDE_FILE_PATTERN = /^[0-9a-f]{64}\.set-aside-[0-9a-z-]+\.json$/;
const REVISION_PATTERN = /^[0-9a-f]{64}$/;

// Batas satu berkas journal. Chapter terbesar yang pernah ada di repo (6.997
// entri) masih jauh di bawahnya; yang ditolak di sini payload yang tidak masuk
// akal untuk dicadangkan tiap detik lewat IPC.
const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;
const DEFAULT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_DOCUMENTS = 100;

function sha256(value) {
    return crypto.createHash('sha256').update(value).digest('hex');
}

function draftFileName(chapterKey) {
    return sha256(String(chapterKey)) + '.json';
}

function isPlainEntry(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isValidContent(content) {
    return Array.isArray(content) && content.every(isPlainEntry);
}

function isValidRevision(value) {
    return value === null || (typeof value === 'string' && REVISION_PATTERN.test(value));
}

function issue(code, message, extra) {
    return Object.assign({ ok: false, code, message }, extra || {});
}

/**
 * Periksa journal yang sudah diurai. `expectedKey` null berarti pemanggilnya
 * cuma tahu nama berkas (sapuan retensi); kesesuaian nama dan isi tetap dibuktikan
 * lewat hash kunci yang tercatat.
 */
function checkRecord(record, fileName, expectedKey) {
    if (!isPlainEntry(record) || record.format !== DRAFT_FORMAT) {
        return issue('DRAFT_BUKAN_FORMAT', 'Berkas ini bukan journal draft naskah yang dikenal.');
    }
    if (record.formatVersion !== DRAFT_FORMAT_VERSION) {
        if (Number.isInteger(record.formatVersion) && record.formatVersion > DRAFT_FORMAT_VERSION) {
            return issue('DRAFT_VERSI_LEBIH_BARU',
                'Draft ini ditulis versi aplikasi yang lebih baru (format ' + record.formatVersion + ').');
        }
        return issue('DRAFT_VERSI_TIDAK_DIKENAL', 'Versi format draft ini tidak dikenal.');
    }
    const doc = record.document;
    if (!isPlainEntry(doc) || doc.kind !== 'script' || typeof doc.chapterKey !== 'string'
        || typeof doc.storyTitle !== 'string' || typeof doc.chapterName !== 'string') {
        return issue('DRAFT_DOKUMEN_TIDAK_SAH', 'Identitas dokumen di draft ini tidak lengkap.');
    }
    if (draftFileName(doc.chapterKey) !== fileName
        || (expectedKey !== null && doc.chapterKey !== expectedKey)) {
        return issue('DRAFT_IDENTITAS_TIDAK_COCOK', 'Draft ini tercatat untuk chapter lain.');
    }
    const owner = record.owner;
    if (!isPlainEntry(owner) || typeof owner.instanceId !== 'string'
        || !Number.isInteger(owner.generation) || !Number.isInteger(owner.sequence)) {
        return issue('DRAFT_PEMILIK_TIDAK_SAH', 'Catatan pemilik draft ini tidak lengkap.');
    }
    if (!isValidRevision(record.sourceRevision)) {
        return issue('DRAFT_REVISI_TIDAK_SAH', 'Revisi sumber yang dicatat draft ini tidak dapat dibaca.');
    }
    if (typeof record.updatedAt !== 'string' || Number.isNaN(Date.parse(record.updatedAt))) {
        return issue('DRAFT_WAKTU_TIDAK_SAH', 'Waktu pencadangan draft ini tidak dapat dibaca.');
    }
    if (!isValidContent(record.content)) {
        return issue('DRAFT_ISI_TIDAK_SAH', 'Isi draft ini bukan daftar entri naskah.');
    }
    return { ok: true };
}

/**
 * @param {object} options
 * @param {string} options.root direktori draft, absolut, di luar pohon novel
 * @param {string[]} [options.forbiddenRoots] akar yang tidak boleh memuat root
 * @param {object} [options.fsImpl] pengganti fs untuk fault injection
 * @param {function():number} [options.now] jam, disuntik test retensi
 */
function createScriptDraftStore(options) {
    const opts = options || {};
    const fsImpl = opts.fsImpl || fs;
    const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
    const maxBytes = Number.isInteger(opts.maxBytes) && opts.maxBytes > 0 ? opts.maxBytes : DEFAULT_MAX_BYTES;
    const retentionMs = Number.isFinite(opts.retentionMs) && opts.retentionMs > 0
        ? opts.retentionMs : DEFAULT_RETENTION_MS;
    const maxDocuments = Number.isInteger(opts.maxDocuments) && opts.maxDocuments > 0
        ? opts.maxDocuments : DEFAULT_MAX_DOCUMENTS;

    if (typeof opts.root !== 'string' || !path.isAbsolute(opts.root)) {
        throw new Error('script-draft-store: root wajib path absolut.');
    }
    const root = path.resolve(opts.root);
    (opts.forbiddenRoots || []).filter(Boolean).forEach((forbidden) => {
        const base = path.resolve(forbidden);
        const rel = path.relative(base, root);
        if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
            throw new Error('script-draft-store: direktori draft tidak boleh berada di dalam ' + base + '.');
        }
    });

    // Satu-satunya pintu dari nama berkas ke path. Namanya selalu buatan modul ini
    // atau hasil readdir yang lolos pola, dan hasilnya wajib anak langsung root.
    function fileIn(name) {
        if (!DRAFT_FILE_PATTERN.test(name) && !SET_ASIDE_FILE_PATTERN.test(name)) {
            throw new Error('script-draft-store: nama berkas draft tidak sah.');
        }
        const full = path.join(root, name);
        if (path.dirname(full) !== root) throw new Error('script-draft-store: path draft keluar dari root.');
        return full;
    }

    /**
     * Byte berkas apa adanya beserta sidik jarinya. Symlink, junction, dan folder
     * di tempat berkas draft tidak diikuti: yang begitu bukan tulisan modul ini.
     */
    function readRaw(name) {
        const full = fileIn(name);
        let stat;
        try {
            stat = fsImpl.lstatSync(full);
        } catch (error) {
            if (error && error.code === 'ENOENT') return { exists: false, token: null, bytes: null };
            throw error;
        }
        if (!stat.isFile()) {
            return { exists: true, token: 'bukan-berkas:' + name, bytes: null, notFile: true };
        }
        const bytes = fsImpl.readFileSync(full);
        return { exists: true, token: sha256(bytes), bytes, mtimeMs: stat.mtimeMs };
    }

    function parse(raw, name, expectedKey) {
        if (raw.notFile) {
            return issue('DRAFT_BUKAN_BERKAS_BIASA', 'Di tempat berkas draft ada sesuatu yang bukan berkas biasa.');
        }
        let record;
        try {
            record = JSON.parse(raw.bytes.toString('utf8'));
        } catch (error) {
            return issue('DRAFT_RUSAK', 'Berkas draft rusak dan tidak dapat diurai.');
        }
        const checked = checkRecord(record, name, expectedKey);
        return checked.ok ? { ok: true, record } : checked;
    }

    /**
     * Keadaan draft satu chapter: tidak ada, sah, atau tidak dapat dibaca.
     * Yang tidak dapat dibaca tetap membawa token supaya keputusan menyisihkannya
     * terikat pada byte yang sama dengan yang dilaporkan.
     */
    function inspect(chapterKey) {
        const name = draftFileName(chapterKey);
        const raw = readRaw(name);
        if (!raw.exists) return { status: 'none', fileName: name };
        const parsed = parse(raw, name, chapterKey);
        if (!parsed.ok) {
            return { status: 'unreadable', fileName: name, token: raw.token, code: parsed.code,
                message: parsed.message };
        }
        return { status: 'valid', fileName: name, token: raw.token, record: parsed.record };
    }

    function buildRecord({ document, owner, sourceRevision, content, createdAt }) {
        const stamp = new Date(now()).toISOString();
        return {
            format: DRAFT_FORMAT,
            formatVersion: DRAFT_FORMAT_VERSION,
            document: {
                kind: 'script',
                storyTitle: document.storyTitle,
                chapterName: document.chapterName,
                novelKey: document.novelKey,
                chapterKey: document.chapterKey
            },
            owner: { instanceId: owner.instanceId, generation: owner.generation, sequence: owner.sequence },
            sourceRevision,
            createdAt: createdAt || stamp,
            updatedAt: stamp,
            entryCount: content.length,
            content
        };
    }

    // Gerbang yang sama dengan gerbang revisi naskah: penulis menyebut versi berkas
    // yang ia kenal (`null` = berkasnya belum ada), dan penulisan ditolak kalau yang
    // ada di disk sekarang bukan itu. Draft milik sesi lain atau proses lain tidak
    // pernah tertimpa diam-diam.
    function currentMatches(raw, expectedToken) {
        return (raw.exists ? raw.token : null) === (expectedToken === undefined ? null : expectedToken);
    }

    function write(chapterKey, record, expectedToken) {
        const name = draftFileName(chapterKey);
        if (!record || !record.document || record.document.chapterKey !== chapterKey) {
            return issue('DRAFT_IDENTITAS_TIDAK_COCOK', 'Draft yang akan ditulis bukan milik chapter ini.');
        }
        const text = JSON.stringify(record);
        const bytes = Buffer.byteLength(text, 'utf8');
        if (bytes > maxBytes) {
            return issue('DRAFT_TERLALU_BESAR', 'Ukuran draft melebihi batas cadangan.', { bytes, maxBytes });
        }
        const raw = readRaw(name);
        if (!currentMatches(raw, expectedToken)) {
            return issue('DRAFT_BERUBAH_DI_LUAR',
                'Berkas draft chapter ini sudah berubah di luar sesi editor ini.');
        }
        fsImpl.mkdirSync(root, { recursive: true });
        atomicWriteFileSync(fileIn(name), text, { encoding: 'utf8', fsImpl });
        return { ok: true, token: sha256(Buffer.from(text, 'utf8')), bytes, created: !raw.exists };
    }

    function remove(chapterKey, expectedToken) {
        const name = draftFileName(chapterKey);
        const raw = readRaw(name);
        if (!raw.exists) return { ok: true, removed: false };
        if (raw.notFile || typeof expectedToken !== 'string' || raw.token !== expectedToken) {
            return issue('DRAFT_BERUBAH_DI_LUAR', 'Berkas draft chapter ini bukan lagi versi yang dikenal sesi ini.');
        }
        fsImpl.unlinkSync(fileIn(name));
        return { ok: true, removed: true };
    }

    /**
     * Pindahkan berkas draft yang tidak dapat dipakai ke nama lain di direktori
     * yang sama. Tidak menghapus: isinya tetap bisa diperiksa tangan atau dibaca
     * versi aplikasi yang memang mengerti formatnya.
     */
    function setAside(chapterKey, expectedToken) {
        const name = draftFileName(chapterKey);
        const raw = readRaw(name);
        if (!raw.exists) return { ok: true, movedTo: null };
        if (raw.notFile || raw.token !== expectedToken) {
            return issue('DRAFT_BERUBAH_DI_LUAR', 'Berkas draft chapter ini bukan lagi versi yang dilaporkan.');
        }
        const stamp = new Date(now()).toISOString().replace(/[^0-9]/g, '').slice(0, 14);
        const target = name.slice(0, 64) + '.set-aside-' + stamp + '-' +
            crypto.randomBytes(3).toString('hex') + '.json';
        fsImpl.renameSync(fileIn(name), fileIn(target));
        return { ok: true, movedTo: target };
    }

    function summaryOf(record) {
        return {
            storyTitle: record.document.storyTitle,
            chapterName: record.document.chapterName,
            updatedAt: record.updatedAt
        };
    }

    /**
     * Retensi: draft yang tidak disentuh lebih dari batas umur dibuang, lalu kalau
     * jumlahnya masih melewati batas dokumen, yang paling lama tidak disentuh ikut
     * dibuang. Umur diukur dari mtime berkas (waktu commit atomik terakhir), jadi
     * sapuan cukup stat, tidak perlu mengurai ratusan MB isi naskah.
     *
     * Dua golongan tidak pernah dibuang di sini: draft dokumen yang sedang terbuka
     * (`activeKeys`), dan berkas yang tidak dapat dibaca, termasuk format versi
     * yang lebih baru. Yang kedua bukan milik aturan retensi versi ini.
     */
    function sweep(sweepOptions) {
        const active = new Set([...((sweepOptions && sweepOptions.activeKeys) || [])].map(draftFileName));
        const report = { expired: [], pruned: [], unreadableKept: 0, overLimit: false, errors: [] };
        let names;
        try {
            names = fsImpl.readdirSync(root);
        } catch (error) {
            if (error && error.code === 'ENOENT') return report;
            report.errors.push(error.message);
            return report;
        }
        const entries = [];
        names.filter(name => DRAFT_FILE_PATTERN.test(name)).forEach((name) => {
            try {
                const stat = fsImpl.lstatSync(fileIn(name));
                entries.push({ name, mtimeMs: stat.mtimeMs, isFile: stat.isFile() });
            } catch (error) {
                report.errors.push(name + ': ' + error.message);
            }
        });
        const unreadable = new Set();
        const removed = new Set();
        const tryRemove = (entry, bucket) => {
            if (!entry.isFile) { unreadable.add(entry.name); return false; }
            let raw;
            try { raw = readRaw(entry.name); } catch (error) {
                report.errors.push(entry.name + ': ' + error.message);
                return false;
            }
            const parsed = raw.exists ? parse(raw, entry.name, null) : null;
            if (!parsed || !parsed.ok) { unreadable.add(entry.name); return false; }
            try {
                fsImpl.unlinkSync(fileIn(entry.name));
            } catch (error) {
                report.errors.push(entry.name + ': ' + error.message);
                return false;
            }
            removed.add(entry.name);
            bucket.push(summaryOf(parsed.record));
            return true;
        };

        const t = now();
        entries.forEach((entry) => {
            if (active.has(entry.name) || t - entry.mtimeMs <= retentionMs) return;
            tryRemove(entry, report.expired);
        });

        let remaining = entries.filter(entry => !removed.has(entry.name));
        if (remaining.length > maxDocuments) {
            const candidates = remaining.filter(entry => !active.has(entry.name))
                .sort((a, b) => a.mtimeMs - b.mtimeMs);
            for (const entry of candidates) {
                if (remaining.length <= maxDocuments) break;
                if (tryRemove(entry, report.pruned)) {
                    remaining = remaining.filter(item => item.name !== entry.name);
                }
            }
        }
        report.overLimit = remaining.length > maxDocuments;
        report.unreadableKept = unreadable.size;
        return report;
    }

    return {
        root, maxBytes, maxDocuments, retentionMs,
        fileNameFor: draftFileName,
        inspect, buildRecord, write, remove, setAside, sweep
    };
}

module.exports = {
    createScriptDraftStore,
    draftFileName,
    isValidContent,
    isValidRevision,
    DRAFT_FORMAT,
    DRAFT_FORMAT_VERSION,
    DEFAULT_MAX_BYTES,
    DEFAULT_RETENTION_MS,
    DEFAULT_MAX_DOCUMENTS
};
