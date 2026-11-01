// ============================================================================
// Rencana perubahan referensi aset (VN-07 C2). Analisis murni: tanpa fs, DOM, atau
// IPC. Masukannya snapshot dokumen TERSIMPAN dari asset-reference-snapshot.js;
// keluarannya rencana untuk ditinjau, BUKAN izin menulis. Belum ada writer, IPC,
// atau tombol yang memakainya; penerapan milik C3 (KONTRAK-REFERENSI-ASET-VN.md 9).
//
// Dua operasi, dan bedanya jangan dikaburkan:
// - rename: aset dipindah ke path baru (pemindahannya cuma direncanakan) dan semua
//   rujukan di field yang didukung ikut ke path baru.
// - replace-reference: rujukan dialihkan ke aset LAIN yang sudah ada; kedua berkas
//   tidak berubah. Mengganti isi berkas media (replace-asset-file) itu hal lain.
//
// Rujukan dibaca lewat tabel field dan resolver C1 (asset-references.js), lalu
// nilainya ditulis ulang per field. Tidak pernah basename replace atau replace-all:
// "bg.png" di teks dialog, nama label, atau field extension tidak ikut berubah.
//
// Kandidat dokumen = serializer produk (JSON.stringify indent 2, atau 4 untuk berkas
// yang memang ditulis begitu) atas salinan yang sudah diubah. Kandidat cuma dibuat
// kalau byte dokumen itu persis keluaran serializer yang sama; selain itu dokumennya
// jadi blocker. Menormalkan format diam-diam berarti ikut mengubah byte di luar
// field yang dirujuk, dan itu yang dilarang kontrak.
// ============================================================================
'use strict';

const crypto = require('crypto');
const posix = require('path').posix;
const refs = require('./asset-references');

const PLAN_FORMAT_VERSION = 1;
const OPERATIONS = Object.freeze(['rename', 'replace-reference']);
const PRODUCT_INDENTS = Object.freeze([2, 4]);

const MESSAGES = Object.freeze({
    TIDAK_ADA_PERUBAHAN: 'Tidak ada yang berubah.',
    SUMBER_TIDAK_ADA: 'Aset asal tidak ditemukan di novel ini.',
    SUMBER_BUKAN_BERKAS: 'Aset asal bukan berkas.',
    SUMBER_LEWAT_ALIAS: 'Aset asal dibuka lewat folder alias (symlink/junction). Pilih path aslinya.',
    TARGET_TIDAK_ADA: 'Aset pengganti tidak ditemukan di novel ini.',
    TARGET_BUKAN_BERKAS: 'Aset pengganti bukan berkas.',
    TARGET_LEWAT_ALIAS: 'Aset pengganti dibuka lewat folder alias (symlink/junction). Pilih path aslinya.',
    ASET_DI_LUAR_NOVEL: 'Path ini menunjuk ke luar folder novel (symlink/junction).',
    ASET_TIDAK_DAPAT_DIPERIKSA: 'Keberadaan path ini tidak dapat diperiksa.',
    TUJUAN_SUDAH_ADA: 'Sudah ada berkas atau folder di path tujuan.',
    FOLDER_TUJUAN_TIDAK_ADA: 'Folder tujuan belum ada.',
    TUJUAN_LEWAT_ALIAS: 'Folder tujuan adalah alias (symlink/junction) dari folder lain.',
    JENIS_ASET_BERBEDA: 'Aset pengganti berbeda jenis (gambar, audio, atau video) dengan aset asal.',
    EKSTENSI_BERUBAH: 'Rename tidak boleh mengganti ekstensi karena isi berkas tidak dikonversi.',
    TUJUAN_NAMA_CADANGAN: 'Berkas cover.* dan video.* di akar novel dipakai otomatis sebagai cover dan video promosi. Rename ke nama ini dapat mengubah tampilan novel.',
    TUJUAN_SUDAH_DIRUJUK: 'Path tujuan sudah dirujuk walau berkasnya belum ada. Sesudah rename, rujukan ini ikut menunjuk aset yang dipindah.',
    REFERENSI_ALIAS: 'Rujukan ini menunjuk aset lewat folder alias (symlink/junction), jadi bentuk path barunya tidak dapat dipastikan.',
    REFERENSI_CSS: 'url() di theme.css menunjuk aset ini. CSS tidak ditulis ulang otomatis; ubah secara manual.',
    COVER_FALLBACK: 'Aset ini dipakai otomatis menurut nama berkas karena novel-meta.json tidak menunjuk berkas yang ada. Tidak ada field yang dapat dialihkan.',
    REFERENSI_TIDAK_PASTI: 'Rujukan ini mungkin menunjuk aset ini, tetapi bentuknya dibaca berbeda oleh mode player.',
    NILAI_BARU_TIDAK_PASTI: 'Path baru tidak dapat ditulis sebagai rujukan yang dibaca sama oleh semua mode player.',
    DOKUMEN_LEWAT_ALIAS: 'Dokumen ini dibuka lewat symlink/junction, jadi berkas fisiknya bisa ikut dipakai dokumen lain.',
    FORMAT_TIDAK_DIPERTAHANKAN: 'Format berkas ini bukan keluaran serializer produk. Menulis ulang akan mengubah byte di luar field yang dirujuk.',
    LOKASI_TIDAK_COCOK: 'Lokasi field di dokumen tidak cocok dengan hasil analisis.',
    JSON_RUSAK: 'Dokumen bukan JSON yang sah.',
    BENTUK_TIDAK_DIKENAL: 'Bentuk dokumen tidak dikenal.'
});

// Limitation yang nilainya masih bisa ditafsirkan sebagai path. Kalau salah satu
// tafsirannya mengenai aset yang diubah, rencana ditahan: dibiarkan berarti satu
// mode player kehilangan asetnya sesudah rename.
const UNCERTAIN_PATH_CODES = Object.freeze(['URL_TIDAK_PASTI', 'PATH_ABSOLUT']);

const NOTICES = Object.freeze({
    SAVED_ONLY: 'Rencana disusun dari versi tersimpan di disk. Perubahan yang belum disimpan di editor tidak ikut dianalisis.',
    NOT_PERMISSION: 'Rencana ini bukan izin menulis dan belum dapat diterapkan dari aplikasi.',
    RENAME: 'Berkas belum dipindah. Pemindahannya baru direncanakan.',
    REPLACE: 'Kedua berkas tidak berubah. Hanya rujukan yang dialihkan ke aset pengganti.',
    UNKNOWNS: 'Sebagian sumber tidak dapat dianalisis (lihat daftar). Periksa secara manual sebelum mengandalkan rencana ini.',
    COVERAGE: 'Alias berkas dengan nama lain (symlink/hardlink) tidak dikenali, jadi rencana tidak menjamin semua rujukan tercakup.'
});

function hasOwn(object, key) {
    return Object.prototype.hasOwnProperty.call(object, key);
}

function rejected(code, message) {
    return { success: false, code, message };
}

function sha256(text) {
    return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

// Kunci objek diurutkan supaya sidik jari tidak bergantung urutan pembentukan objek.
function stableStringify(value) {
    if (value === null || typeof value !== 'object') return JSON.stringify(value === undefined ? null : value);
    if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
    return '{' + Object.keys(value).sort().filter(key => value[key] !== undefined)
        .map(key => JSON.stringify(key) + ':' + stableStringify(value[key])).join(',') + '}';
}

function deepFreeze(value) {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
        Object.freeze(value);
        Object.values(value).forEach(deepFreeze);
    }
    return value;
}

function mediaKind(assetPath, extensions) {
    const ext = posix.extname(assetPath).toLowerCase();
    for (const kind of ['image', 'audio', 'video']) {
        if (extensions && Array.isArray(extensions[kind]) && extensions[kind].includes(ext)) return kind;
    }
    return null;
}

function normalizeAssetPath(value, extensions) {
    if (typeof value !== 'string' || !value) return null;
    const normalized = value.replace(/\\/g, '/');
    const parts = normalized.split('/');
    if (parts.some(part => !part || part === '.' || part === '..')) return null;
    if (/^[a-zA-Z]:/.test(normalized) || !mediaKind(normalized, extensions)) return null;
    return normalized;
}

function scopeOf(assetPath) {
    const parts = assetPath.split('/');
    return parts.length === 1
        ? { scope: 'global', folder: null }
        : { scope: 'chapter', folder: parts.slice(0, -1).join('/') };
}

// ============================================================================
// 1. NILAI RUJUKAN BARU
// Ditulis relatif folder dokumen seperti yang dibaca resolver C1/player, lalu
// dibuktikan balik lewat resolver yang sama. Bentuk mentah dulu; kalau resolver
// membacanya lain, escape persen (didekode kedua mode player) dipakai seperlunya:
// %, #, ? dulu, spasi baru kalau masih perlu (nama berspasi di tepi). Gagal semua =
// blocker, bukan tebakan.
// ============================================================================

function relativeReference(targetPath, baseDir, platform) {
    const from = baseDir ? baseDir.split('/') : [];
    const to = targetPath.split('/');
    let common = 0;
    while (common < from.length && common < to.length - 1
        && refs.pathKey(from[common], platform) === refs.pathKey(to[common], platform)) {
        common++;
    }
    return '../'.repeat(from.length - common) + to.slice(common).join('/');
}

function referenceValue(targetPath, baseDir, platform) {
    const raw = relativeReference(targetPath, baseDir, platform);
    const escape = (pattern) => raw.replace(pattern, (char) => encodeURIComponent(char));
    const want = refs.pathKey(targetPath, platform);
    for (const candidate of [raw, escape(/[%#?]/g), escape(/[%#?\s]/g)]) {
        const resolved = refs.resolveReference(candidate, baseDir);
        if (resolved.status === 'resolved' && refs.pathKey(resolved.path, platform) === want) return candidate;
    }
    return null;
}

// Tafsiran longgar untuk nilai yang C1 tolak tebak: spasi tepi dibuang atau tidak,
// dipotong di ? / # atau tidak, didekode atau tidak.
function looseForms(value) {
    const forms = new Set();
    for (const text of [value, value.trim()]) {
        for (const cut of [text, text.split(/[?#]/)[0]]) {
            forms.add(cut.replace(/\\/g, '/'));
            try { forms.add(decodeURIComponent(cut).replace(/\\/g, '/')); } catch (_) { /* escape rusak: bentuk mentah saja */ }
        }
    }
    return [...forms].filter(Boolean);
}

function mightPointTo(limitation, assetPath, platform) {
    if (typeof limitation.value !== 'string') return false;
    const forms = looseForms(limitation.value);
    if (limitation.code === 'PATH_ABSOLUT') {
        // Path absolut tidak bisa dipetakan ke akar novel dari data statis. Nama berkas
        // yang sama sudah cukup alasan untuk menahan rencana.
        const name = refs.pathKey(posix.basename(assetPath), platform);
        return forms.some(form => refs.pathKey(posix.basename(form), platform) === name);
    }
    const want = refs.pathKey(assetPath, platform);
    return forms.some(form => refs.pathKey(posix.normalize(posix.join(limitation.baseDir || '.', form)), platform) === want);
}

// ============================================================================
// 2. REFERENSI DARI SNAPSHOT
// ============================================================================

/** cover/promotionalVideo yang dinyatakan novel-meta.json, dalam bentuk yang dipakai C1. */
function declaredMedia(meta) {
    const out = {};
    for (const field of refs.NOVEL_META_ASSET_FIELDS) {
        const resolved = refs.resolveReference(meta && typeof meta === 'object' ? meta[field] : undefined, '');
        out[field] = resolved.status === 'resolved' ? resolved.path : '';
    }
    return out;
}

/**
 * Semua rujukan dan keterbatasan di dokumen snapshot, memakai collector C1.
 * Snapshot tidak diubah; objek keluaran baru semua.
 */
function collectReferences(snapshot) {
    const references = [];
    const limitations = [];
    const problems = [];
    const parsed = new Map();
    const documents = (snapshot && snapshot.documents) || [];

    documents.forEach((doc, docIndex) => {
        const where = {
            source: doc.source, document: doc.document, chapter: doc.chapter || null,
            language: doc.language || null, baseDir: doc.baseDir || ''
        };
        let collected;
        if (doc.kind === 'css') {
            collected = refs.collectThemeReferences(doc.text, where);
        } else {
            let value;
            try {
                value = JSON.parse(doc.text);
            } catch (error) {
                problems.push({ code: 'JSON_RUSAK', document: doc.document,
                    message: doc.document + ' bukan JSON yang sah: ' + error.message });
                return;
            }
            const expectObject = doc.source === 'metadata';
            const ok = expectObject ? (!!value && typeof value === 'object' && !Array.isArray(value)) : Array.isArray(value);
            if (!ok) {
                problems.push({ code: 'BENTUK_TIDAK_DIKENAL', document: doc.document,
                    message: doc.document + (expectObject ? ' bukan objek.' : ' bukan array entri.') });
                return;
            }
            parsed.set(docIndex, value);
            collected = doc.source === 'metadata' ? refs.collectNovelMetaReferences(value, where)
                : doc.source === 'chapter-manifest' ? refs.collectChapterManifestReferences(value, where)
                    : refs.collectScriptReferences(value, where);
        }
        collected.references.forEach(item => references.push(Object.assign(item, { docIndex, baseDir: where.baseDir })));
        collected.limitations.forEach(item => limitations.push(Object.assign(item, { docIndex, baseDir: where.baseDir })));
    });

    // Cover/video yang dipilih resolver produk menurut nama berkas. Tidak ada field
    // yang memuatnya, jadi rujukan ini tidak bisa dialihkan (lihat COVER_FALLBACK).
    const metaIndex = documents.findIndex(doc => doc.source === 'metadata');
    if (snapshot && snapshot.effectiveMedia) {
        const declared = declaredMedia(parsed.get(metaIndex));
        for (const field of refs.NOVEL_META_ASSET_FIELDS) {
            const name = snapshot.effectiveMedia[field];
            if (!name || name === declared[field]) continue;
            references.push({
                source: 'metadata', document: 'novel-meta.json', chapter: null, language: null,
                field, fieldPath: field, value: name, path: name, fallback: true,
                docIndex: metaIndex, baseDir: ''
            });
        }
    }
    return { references, limitations, problems, parsed };
}

function fieldPointer(reference) {
    const tokens = [];
    const pattern = /\[(\d+)\]|\.?([A-Za-z_$][\w$]*)/g;
    let match;
    while ((match = pattern.exec(reference.fieldPath))) {
        tokens.push(match[1] !== undefined ? Number(match[1]) : match[2]);
    }
    return reference.source === 'script' || reference.source === 'translation'
        ? [reference.entryIndex].concat(tokens) : tokens;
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

const LOCATION_KEYS = ['document', 'source', 'chapter', 'language', 'entryIndex', 'entryId', 'entryType',
    'manifestFolder', 'field', 'fieldPath', 'line'];

function locate(item) {
    const out = {};
    for (const key of LOCATION_KEYS) if (item[key] !== undefined) out[key] = item[key];
    return out;
}

function productIndent(text, parsed) {
    for (const indent of PRODUCT_INDENTS) if (JSON.stringify(parsed, null, indent) === text) return indent;
    return null;
}

function formatHint(text) {
    if (text.includes('\r\n')) return 'akhiran baris CRLF';
    if (/\s$/.test(text)) return 'baris kosong atau spasi di akhir berkas';
    if (/\n\t/.test(text)) return 'indentasi tab';
    return 'indentasi, spasi, atau penulisan angka yang berbeda';
}

// ============================================================================
// 3. RENCANA
// ============================================================================

/**
 * Identitas fisik path relatif novel menurut fakta snapshot: realpath relatif akar
 * novel untuk yang ada, realpath folder induk + nama untuk yang belum ada. null bila
 * tidak diketahui (path itu tidak diperiksa adapter).
 */
function createIdentity(paths, platform) {
    return function identity(assetPath) {
        const facts = paths[assetPath];
        if (!facts) return null;
        if (facts.status === 'file' || facts.status === 'directory') return refs.pathKey(facts.physical, platform);
        if (facts.status === 'missing' && facts.parent && facts.parent.status === 'directory') {
            const name = posix.basename(assetPath);
            return refs.pathKey(facts.parent.physical ? facts.parent.physical + '/' + name : name, platform);
        }
        return null;
    };
}

function matchKind(referencePath, assetPath, identity, platform) {
    if (refs.pathKey(referencePath, platform) === refs.pathKey(assetPath, platform)) return 'path';
    const a = identity(referencePath);
    const b = identity(assetPath);
    return a !== null && a === b ? 'alias' : null;
}

function checkExisting(facts, assetPath, role, platform) {
    if (!facts || facts.status === 'unreadable') return 'ASET_TIDAK_DAPAT_DIPERIKSA';
    if (facts.status === 'missing') return role + '_TIDAK_ADA';
    if (facts.status === 'outside') return 'ASET_DI_LUAR_NOVEL';
    if (facts.status !== 'file') return role + '_BUKAN_BERKAS';
    if (refs.pathKey(facts.physical, platform) !== refs.pathKey(assetPath, platform)) return role + '_LEWAT_ALIAS';
    return null;
}

function basisOf(snapshot) {
    const basis = {
        formatVersion: PLAN_FORMAT_VERSION,
        platform: snapshot.platform || null,
        novel: snapshot.novel ? { title: snapshot.novel.title, identity: snapshot.novel.identity || null } : null,
        documents: (snapshot.documents || []).map(doc => ({
            document: doc.document, kind: doc.kind, physical: doc.physical === undefined ? null : doc.physical,
            revision: doc.revision, exactText: doc.exactText === true, overlay: doc.overlay || null
        })),
        issues: (snapshot.issues || []).map(item => ({ code: item.code, document: item.document, path: item.path })),
        codeSources: (snapshot.codeSources || []).map(item => item.document),
        effectiveMedia: snapshot.effectiveMedia || null,
        paths: snapshot.paths || {}
    };
    // Salinan lewat JSON: basis harus lepas dari snapshot dan bisa dibandingkan apa adanya.
    const copy = JSON.parse(JSON.stringify(basis));
    copy.fingerprint = sha256(stableStringify(basis));
    return copy;
}

/** planId = sha256 seluruh isi rencana selain planId itu sendiri. */
function computePlanId(plan) {
    const material = Object.assign({}, plan);
    delete material.planId;
    return sha256(stableStringify(material));
}

/**
 * Susun rencana dari snapshot terpercaya. Tidak menulis apa pun dan tidak mengubah
 * masukan; hasilnya dibekukan.
 *
 * @param {object} snapshot keluaran asset-reference-snapshot readSnapshot()
 * @param {{novelTitle?:string, operation:string, source:string, target:string}} request
 */
function planAssetReferenceChange(snapshot, request) {
    if (!snapshot || snapshot.success !== true || !Array.isArray(snapshot.documents)) {
        return rejected('SNAPSHOT_TIDAK_SAH', 'Snapshot dokumen tidak dikenali.');
    }
    const req = request && typeof request === 'object' ? request : {};
    if (!OPERATIONS.includes(req.operation)) {
        return rejected('OPERASI_TIDAK_DIKENAL', 'Operasi harus rename atau replace-reference.');
    }
    const extensions = snapshot.mediaExtensions;
    const source = normalizeAssetPath(req.source, extensions);
    const target = normalizeAssetPath(req.target, extensions);
    if (!source || !target) return rejected('PATH_ASET_TIDAK_SAH', 'Path aset tidak valid.');

    const platform = snapshot.platform || process.platform;
    const paths = snapshot.paths || {};
    const identity = createIdentity(paths, platform);
    const rename = req.operation === 'rename';
    const blockers = [];
    const unknowns = [];
    const block = (code, extra, message) => {
        blockers.push(Object.assign({ code, message: message || MESSAGES[code] }, extra || {}));
    };

    // ---- Aset asal dan tujuan ----
    const sourceProblem = checkExisting(paths[source], source, 'SUMBER', platform);
    if (sourceProblem) block(sourceProblem, { path: source });

    if (rename) {
        const facts = paths[target];
        if (refs.pathKey(target, platform) === refs.pathKey(source, platform)) {
            block('TIDAK_ADA_PERUBAHAN', { path: target }, 'Path tujuan sama dengan path aset asal.');
        } else if (!facts || facts.status === 'unreadable') {
            block('ASET_TIDAK_DAPAT_DIPERIKSA', { path: target });
        } else if (facts.status === 'outside') {
            block('ASET_DI_LUAR_NOVEL', { path: target });
        } else if (facts.status !== 'missing') {
            block('TUJUAN_SUDAH_ADA', { path: target });
        } else if (!facts.parent || facts.parent.status === 'missing' || facts.parent.status === 'other') {
            block('FOLDER_TUJUAN_TIDAK_ADA', { path: target });
        } else if (facts.parent.status !== 'directory') {
            block(facts.parent.status === 'outside' ? 'ASET_DI_LUAR_NOVEL' : 'ASET_TIDAK_DAPAT_DIPERIKSA', { path: target });
        } else {
            const folder = posix.dirname(target) === '.' ? '' : posix.dirname(target);
            if (refs.pathKey(facts.parent.physical, platform) !== refs.pathKey(folder, platform)) {
                block('TUJUAN_LEWAT_ALIAS', { path: target });
            }
        }
        if (posix.extname(target).toLowerCase() !== posix.extname(source).toLowerCase()) {
            block('EKSTENSI_BERUBAH', { path: target });
        }
        if (!target.includes('/') && /^(?:cover|video)\./i.test(target)) block('TUJUAN_NAMA_CADANGAN', { path: target });
    } else {
        const targetProblem = checkExisting(paths[target], target, 'TARGET', platform);
        if (targetProblem) block(targetProblem, { path: target });
        if (!sourceProblem && !targetProblem && identity(source) === identity(target)) {
            block('TIDAK_ADA_PERUBAHAN', { path: target }, 'Aset pengganti adalah berkas yang sama dengan aset asal.');
        }
        if (mediaKind(source, extensions) !== mediaKind(target, extensions)) block('JENIS_ASET_BERBEDA', { path: target });
    }

    // ---- Dokumen yang tidak terbaca: rencananya tidak lengkap ----
    for (const item of snapshot.issues || []) {
        block(item.code, item.path !== undefined ? { document: item.document, path: item.path } : { document: item.document }, item.message);
    }
    const collected = collectReferences(snapshot);
    for (const item of collected.problems) block(item.code, { document: item.document }, item.message);

    // ---- Rujukan ----
    const changesByDoc = new Map();
    for (const reference of collected.references) {
        const match = matchKind(reference.path, source, identity, platform);
        if (!match) {
            if (rename && matchKind(reference.path, target, identity, platform)) {
                block('TUJUAN_SUDAH_DIRUJUK', Object.assign(locate(reference), { value: reference.value }));
            }
            continue;
        }
        if (reference.source === 'theme') {
            block('REFERENSI_CSS', Object.assign(locate(reference), { value: reference.value }));
            continue;
        }
        if (reference.fallback) {
            block('COVER_FALLBACK', Object.assign(locate(reference), { value: reference.value }));
            continue;
        }
        if (match === 'alias') {
            block('REFERENSI_ALIAS', Object.assign(locate(reference), { value: reference.value }));
            continue;
        }
        const after = referenceValue(target, reference.baseDir, platform);
        if (after === null) {
            block('NILAI_BARU_TIDAK_PASTI', Object.assign(locate(reference), { value: reference.value }));
            continue;
        }
        const change = Object.assign(locate(reference), {
            pointer: fieldPointer(reference),
            before: reference.value,
            after,
            path: reference.path,
            newPath: target
        });
        if (!changesByDoc.has(reference.docIndex)) changesByDoc.set(reference.docIndex, []);
        changesByDoc.get(reference.docIndex).push(change);
    }

    for (const limitation of collected.limitations) {
        const located = Object.assign(locate(limitation), limitation.value !== undefined ? { value: limitation.value } : {});
        if (UNCERTAIN_PATH_CODES.includes(limitation.code)
            && (mightPointTo(limitation, source, platform) || (rename && mightPointTo(limitation, target, platform)))) {
            block('REFERENSI_TIDAK_PASTI', located);
        } else {
            unknowns.push(Object.assign({ code: limitation.code, message: limitation.message }, located));
        }
    }
    for (const item of snapshot.codeSources || []) {
        unknowns.push({
            code: 'SUMBER_TIDAK_DIANALISIS', source: 'code', document: item.document, chapter: item.chapter || null,
            message: item.label + ' Rujukan aset di dalamnya tidak dianalisis.'
        });
    }

    // ---- Kandidat per dokumen ----
    const changes = [];
    const documents = snapshot.documents.map((doc, docIndex) => {
        const docChanges = changesByDoc.get(docIndex) || [];
        const entry = {
            document: doc.document, source: doc.source, chapter: doc.chapter || null, language: doc.language || null,
            kind: doc.kind, revision: doc.revision, status: 'unchanged', changeCount: docChanges.length, candidate: null
        };
        if (doc.overlay) {
            entry.note = 'Selama ' + doc.overlay + ' ada, runtime memakai overlay itu dan berkas ini tidak dibaca. Rujukannya tetap diselaraskan.';
        }
        docChanges.forEach(change => changes.push(change));
        if (docChanges.length === 0) return entry;

        if (doc.physical !== undefined && refs.pathKey(doc.physical, platform) !== refs.pathKey(doc.document, platform)) {
            block('DOKUMEN_LEWAT_ALIAS', { document: doc.document });
            return entry;
        }
        const parsed = collected.parsed.get(docIndex);
        const indent = doc.exactText === true ? productIndent(doc.text, parsed) : null;
        if (indent === null) {
            block('FORMAT_TIDAK_DIPERTAHANKAN', { document: doc.document }, MESSAGES.FORMAT_TIDAK_DIPERTAHANKAN +
                ' Ditemukan: ' + (doc.exactText === true ? formatHint(doc.text) : 'byte yang bukan UTF-8 utuh') + '.');
            return entry;
        }
        const copy = JSON.parse(doc.text);
        for (const change of docChanges) {
            if (valueAt(copy, change.pointer) !== change.before) {
                block('LOKASI_TIDAK_COCOK', locate(change));
                return entry;
            }
            setAt(copy, change.pointer, change.after);
        }
        const text = JSON.stringify(copy, null, indent);
        entry.status = 'changed';
        entry.candidate = { revision: sha256(text), indent, text };
        return entry;
    });
    const blockedDocs = new Set(blockers.map(item => item.document).filter(Boolean));
    documents.forEach(entry => {
        if (blockedDocs.has(entry.document)) entry.status = 'blocked';
    });
    // Dokumen yang tidak bisa dibaca tetap tampil di daftar, supaya preview tidak diam
    // soal bagian novel yang tidak tercakup.
    for (const item of snapshot.issues || []) {
        if (!item.document || documents.some(entry => entry.document === item.document)) continue;
        documents.push({ document: item.document, status: 'unreadable', code: item.code, changeCount: 0, candidate: null });
    }

    if (!rename && changes.length === 0 && !blockers.some(item => item.code === 'TIDAK_ADA_PERUBAHAN')) {
        block('TIDAK_ADA_PERUBAHAN', { path: source }, 'Tidak ada rujukan di field yang didukung yang dapat dialihkan.');
    }

    const notices = [NOTICES.SAVED_ONLY, NOTICES.NOT_PERMISSION, rename ? NOTICES.RENAME : NOTICES.REPLACE];
    if (unknowns.length) notices.push(NOTICES.UNKNOWNS);
    notices.push(NOTICES.COVERAGE);

    const plan = {
        success: true,
        formatVersion: PLAN_FORMAT_VERSION,
        planId: null,
        status: blockers.length ? 'blocked' : 'reviewable',
        authorizesWrite: false,
        basedOn: 'saved-documents',
        request: { novelTitle: snapshot.novel ? snapshot.novel.title : (req.novelTitle || null), operation: req.operation, source, target },
        operation: req.operation,
        source: Object.assign({ path: source, kind: mediaKind(source, extensions) }, scopeOf(source)),
        target: Object.assign({ path: target, kind: mediaKind(target, extensions),
            exists: !!(paths[target] && paths[target].status === 'file') }, scopeOf(target)),
        move: rename ? { from: source, to: target, executed: false } : null,
        documents,
        changes,
        blockers,
        unknowns,
        notices,
        basis: basisOf(snapshot)
    };
    plan.planId = computePlanId(plan);
    return deepFreeze(plan);
}

// ============================================================================
// 4. PERBANDINGAN DAN PREVIEW
// ============================================================================

/**
 * Sebab rencana lama tidak lagi sama dengan rencana segar. Pembanding basis saja;
 * keputusan basi tetap planId (yang mencakup basis dan seluruh isi rencana).
 */
function compareBasis(previous, fresh) {
    const reasons = [];
    const a = (previous && previous.basis) || {};
    const b = (fresh && fresh.basis) || {};
    if (stableStringify(a.novel) !== stableStringify(b.novel)) {
        reasons.push({ code: 'NOVEL_BERUBAH', message: 'Folder novel sudah bukan folder yang sama.' });
    }
    const docsA = new Map((a.documents || []).map(doc => [doc.document, doc]));
    const docsB = new Map((b.documents || []).map(doc => [doc.document, doc]));
    for (const [name, doc] of docsB) {
        if (!docsA.has(name)) {
            reasons.push({ code: 'DOKUMEN_BARU', document: name, message: name + ' baru muncul sesudah rencana disusun.' });
        } else if (stableStringify(docsA.get(name)) !== stableStringify(doc)) {
            reasons.push({ code: 'DOKUMEN_BERUBAH', document: name, message: name + ' berubah sesudah rencana disusun.' });
        }
    }
    for (const name of docsA.keys()) {
        if (!docsB.has(name)) reasons.push({ code: 'DOKUMEN_HILANG', document: name, message: name + ' tidak ada lagi.' });
    }
    const pathsA = a.paths || {};
    const pathsB = b.paths || {};
    for (const key of [...new Set(Object.keys(pathsA).concat(Object.keys(pathsB)))].sort()) {
        if (stableStringify(pathsA[key]) !== stableStringify(pathsB[key])) {
            reasons.push({ code: 'ASET_BERUBAH', path: key, message: 'Keadaan ' + key + ' berubah sesudah rencana disusun.' });
        }
    }
    if (stableStringify(a.issues) !== stableStringify(b.issues)) {
        reasons.push({ code: 'MASALAH_BACA_BERUBAH', message: 'Dokumen yang tidak terbaca berubah.' });
    }
    if (stableStringify(a.codeSources) !== stableStringify(b.codeSources)) {
        reasons.push({ code: 'SUMBER_KODE_BERUBAH', message: 'Daftar hub, extension, atau player custom berubah.' });
    }
    if (stableStringify(a.effectiveMedia) !== stableStringify(b.effectiveMedia)) {
        reasons.push({ code: 'MEDIA_PROFIL_BERUBAH', message: 'Cover atau video promosi yang dipakai berubah.' });
    }
    return reasons;
}

/** Bentuk ringkas untuk ditampilkan atau diserahkan: tanpa isi kandidat dan path absolut. */
function previewPlan(plan) {
    if (!plan || plan.success !== true) return plan;
    const groups = new Map();
    for (const item of plan.unknowns) {
        if (!groups.has(item.code)) groups.set(item.code, { code: item.code, message: item.message, count: 0, documents: [] });
        const group = groups.get(item.code);
        group.count++;
        if (item.document && !group.documents.includes(item.document)) group.documents.push(item.document);
    }
    // Pesan SUMBER_TIDAK_DIANALISIS berbeda per sumber; ringkasan memakai satu kalimat umum.
    if (groups.has('SUMBER_TIDAK_DIANALISIS')) {
        groups.get('SUMBER_TIDAK_DIANALISIS').message = 'Hub, extension, atau player custom dijalankan sebagai kode; rujukan aset di dalamnya tidak dianalisis.';
    }
    return deepFreeze({
        planId: plan.planId,
        status: plan.status,
        authorizesWrite: false,
        operation: plan.operation,
        novelTitle: plan.request.novelTitle,
        source: plan.source.path,
        target: plan.target.path,
        move: plan.move ? { from: plan.move.from, to: plan.move.to, executed: false } : null,
        documents: plan.documents.map(doc => Object.assign({
            document: doc.document,
            status: doc.status,
            changes: plan.changes.filter(change => change.document === doc.document).map(change => {
                const out = { fieldPath: change.fieldPath, before: change.before, after: change.after };
                if (change.entryIndex !== undefined) out.entryIndex = change.entryIndex;
                if (change.entryId) out.entryId = change.entryId;
                return out;
            })
        }, doc.note ? { note: doc.note } : {})),
        blockers: plan.blockers.map(item => Object.assign(
            { code: item.code, message: item.message },
            item.document ? { document: item.document } : {},
            item.fieldPath ? { fieldPath: item.fieldPath } : {},
            item.path ? { path: item.path } : {})),
        unknowns: [...groups.values()],
        notices: plan.notices.slice()
    });
}

module.exports = {
    PLAN_FORMAT_VERSION,
    OPERATIONS,
    MESSAGES,
    referenceValue,
    declaredMedia,
    collectReferences,
    planAssetReferenceChange,
    computePlanId,
    compareBasis,
    previewPlan
};
