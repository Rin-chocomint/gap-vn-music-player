// ============================================================================
// Referensi aset di dokumen novel (VN-07 C1). Analisis murni: tanpa fs, DOM, atau
// IPC. Adapter asset-usage.js yang membaca berkas dan menyerahkan isinya ke sini.
//
// Yang dihitung rujukan HANYA field yang memang dibaca runtime atau UI produk
// (tabelnya di KONTRAK-REFERENSI-ASET-VN.md). String lain yang kebetulan mirip nama
// berkas, mis. teks dialog, nama label, atau field extension, bukan rujukan. Yang
// tidak bisa dipastikan dari data statis (entri custom, tipe entri tak dikenal,
// nilai bukan string, url() CSS yang tidak literal, path absolut atau keluar novel)
// dilaporkan sebagai keterbatasan, bukan diam-diam dianggap "tidak dipakai".
//
// Semua path di sini relatif akar novel dengan pemisah '/'. Identitas fisik
// (realpath, junction) urusan adapter.
// ============================================================================
'use strict';

const posix = require('path').posix;
const { VALID_ENTRY_TYPES } = require('./config-defaults');

// Field naskah yang nilainya path aset relatif folder chapter (resolveAssetPath
// player). `layers`: sprite boleh string atau array `[dasar, ...overlay]`.
// `stopValue`: sentinel penghenti channel, bukan nama berkas.
const SCRIPT_ASSET_FIELDS = Object.freeze([
    { field: 'background' },
    { field: 'video' },
    { field: 'sprite', layers: true },
    { field: 'sprite2', layers: true },
    { field: 'spriteCenter', layers: true },
    { field: 'voice' },
    { field: 'bgm', stopValue: 'none' },
    { field: 'ambient', stopValue: 'none' },
    { field: 'sfx' },
    { field: 'sfxIn' },
    { field: 'sfxOut' }
]);

// Field novel-meta.json, relatif akar novel (get-story-list, hub).
const NOVEL_META_ASSET_FIELDS = Object.freeze(['cover', 'promotionalVideo']);

const LIMITATION_MESSAGES = Object.freeze({
    ENTRI_TIDAK_SAH: 'Entri bukan objek, jadi isinya tidak dianalisis.',
    ENTRI_CUSTOM: 'Entri custom dijalankan extension; aset yang dipakainya tidak dapat diketahui dari naskah.',
    TIPE_ENTRI_TIDAK_DIKENAL: 'Tipe entri tidak dikenal engine; field miliknya tidak dianalisis.',
    NILAI_TIDAK_DIKENAL: 'Field aset berisi nilai yang bukan teks, jadi tidak dapat dibaca sebagai path.',
    PATH_ABSOLUT: 'Rujukan absolut (file://, huruf drive, atau garis miring awal) tidak dianalisis.',
    URL_TIDAK_PASTI: 'Bentuk rujukan ini dibaca berbeda oleh mode player (spasi di tepi, ?, #, atau % yang tidak sah).',
    DI_LUAR_NOVEL: 'Rujukan keluar dari folder novel, jadi tidak dicocokkan dengan aset novel ini.',
    BUKAN_BERKAS: 'Rujukan menunjuk folder, bukan berkas.',
    CSS_IMPORT: 'theme.css memuat @import; stylesheet yang diimpor tidak dianalisis.',
    CSS_IMAGE_SET: 'theme.css memakai image-set(); kandidat gambar di dalamnya tidak dianalisis.',
    CSS_URL_DINAMIS: 'url() di theme.css tidak berisi path literal, jadi tidak dianalisis.',
    CSS_ESCAPE: 'url() di theme.css memakai escape CSS, jadi tidak dianalisis.'
});

const SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const EXTERNAL_SCHEME = /^(?:https?|data|blob):/i;

function hasOwn(object, key) {
    return Object.prototype.hasOwnProperty.call(object, key);
}

/**
 * Path relatif akar novel untuk satu nilai rujukan, dengan aturan yang sama dengan
 * player: relatif `baseDir`, `\` dibaca `/`, `..` boleh naik sampai akar novel,
 * escape persen didekode (file:// dan protokol player terisolasi sama-sama
 * mendekodenya). Bentuk yang dibaca berbeda oleh dua mode player tidak ditebak.
 */
function resolveReference(value, baseDir) {
    if (typeof value !== 'string') return { status: 'malformed' };
    const text = value.trim();
    if (!text) return { status: 'empty' };
    if (EXTERNAL_SCHEME.test(text)) return { status: 'external' };
    if (SCHEME.test(text) || /^[\\/]/.test(text)) return { status: 'unresolved', code: 'PATH_ABSOLUT' };
    // URL terisolasi membuang spasi tepi, file:// tidak. ? dan # memotong path di
    // parser URL tapi sah di nama berkas. Dua mode player beda jawaban: jangan ditebak.
    if (text !== value || /[?#]/.test(text)) return { status: 'unresolved', code: 'URL_TIDAK_PASTI' };
    let decoded = text;
    if (text.includes('%')) {
        try {
            decoded = decodeURIComponent(text);
        } catch (_) {
            return { status: 'unresolved', code: 'URL_TIDAK_PASTI' };
        }
    }
    const joined = posix.normalize(posix.join(baseDir || '.', decoded.replace(/\\/g, '/')));
    if (joined === '..' || joined.startsWith('../')) return { status: 'unresolved', code: 'DI_LUAR_NOVEL' };
    if (joined === '.' || joined.endsWith('/')) return { status: 'unresolved', code: 'BUKAN_BERKAS' };
    return { status: 'resolved', path: joined };
}

/**
 * Kunci pembanding path relatif novel. Windows tidak membedakan huruf besar-kecil
 * (sama dengan path-utils.comparablePath). Unicode sengaja TIDAK dinormalisasi:
 * NTFS menyimpan "é" NFC dan NFD sebagai dua nama berbeda, jadi menyamakannya
 * berarti menggabungkan dua berkas.
 */
function pathKey(relativePath, platform) {
    return (platform || process.platform) === 'win32' ? relativePath.toLowerCase() : relativePath;
}

function previewValue(value) {
    if (typeof value === 'string') return value;
    try {
        const text = JSON.stringify(value);
        return text === undefined ? String(value) : text.slice(0, 120);
    } catch (_) {
        return String(value);
    }
}

/**
 * Pengumpul untuk satu dokumen. `where` membawa lokasi dokumen (document, source,
 * chapter, language); tiap rujukan dan keterbatasan menyalinnya, tidak berbagi objek.
 */
function createCollector(doc) {
    const references = [];
    const limitations = [];
    const base = {
        source: doc.source,
        document: doc.document,
        chapter: doc.chapter || null,
        language: doc.language || null
    };

    function limit(code, location, extra) {
        limitations.push(Object.assign({}, base, location || {}, extra || {},
            { code, message: LIMITATION_MESSAGES[code] }));
    }

    function visit(value, location, stopValue) {
        if (value === undefined || value === null) return;
        if (typeof value !== 'string') {
            limit('NILAI_TIDAK_DIKENAL', location, { value: previewValue(value) });
            return;
        }
        if (stopValue !== undefined && value.trim() === stopValue) return;
        const resolved = resolveReference(value, doc.baseDir);
        if (resolved.status === 'resolved') {
            references.push(Object.assign({}, base, location, { value, path: resolved.path }));
        } else if (resolved.status === 'unresolved') {
            limit(resolved.code, location, { value });
        }
    }

    return { references, limitations, limit, visit };
}

function entryLocation(entry, index) {
    const object = entry && typeof entry === 'object' && !Array.isArray(entry);
    return {
        entryIndex: index,
        entryId: object && typeof entry.entryId === 'string' ? entry.entryId : null,
        entryType: object && typeof entry.type === 'string' ? entry.type : null
    };
}

function at(location, field, fieldPath) {
    return Object.assign({}, location, { field, fieldPath });
}

/**
 * Rujukan aset di satu naskah (script.json atau terjemahan legacy script.<lang>.json,
 * yang runtime pakai utuh). Field dibaca dari SEMUA entri, sama dengan lint aset
 * produk: engine tidak membuang field aset hanya karena tipenya, jadi lebih aman
 * menghitungnya daripada menganggapnya mati.
 *
 * @param {Array} script isi naskah; tidak diubah
 * @param {{document:string, source:string, chapter?:string, language?:string, baseDir:string}} doc
 */
function collectScriptReferences(script, doc) {
    const c = createCollector(doc);
    if (!Array.isArray(script)) return { references: c.references, limitations: c.limitations };

    script.forEach((entry, index) => {
        const location = entryLocation(entry, index);
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
            c.limit('ENTRI_TIDAK_SAH', location);
            return;
        }
        if (entry.type === 'custom') {
            c.limit('ENTRI_CUSTOM', location, { value: typeof entry.command === 'string' ? entry.command : null });
        } else if (!VALID_ENTRY_TYPES.includes(entry.type)) {
            c.limit('TIPE_ENTRI_TIDAK_DIKENAL', location, { value: previewValue(entry.type) });
        }

        for (const spec of SCRIPT_ASSET_FIELDS) {
            if (!hasOwn(entry, spec.field)) continue;
            const value = entry[spec.field];
            if (spec.layers && Array.isArray(value)) {
                value.forEach((layer, i) => c.visit(layer, at(location, spec.field, spec.field + '[' + i + ']')));
            } else {
                c.visit(value, at(location, spec.field, spec.field), spec.stopValue);
            }
        }

        if (hasOwn(entry, 'charSprites') && entry.charSprites !== null && entry.charSprites !== undefined) {
            if (!Array.isArray(entry.charSprites)) {
                c.limit('NILAI_TIDAK_DIKENAL', at(location, 'charSprites', 'charSprites'),
                    { value: previewValue(entry.charSprites) });
            } else {
                entry.charSprites.forEach((sprite, i) => {
                    if (sprite && typeof sprite === 'object' && hasOwn(sprite, 'src')) {
                        c.visit(sprite.src, at(location, 'charSprites', 'charSprites[' + i + '].src'));
                    }
                });
            }
        }

        if (hasOwn(entry, 'audioChannels') && entry.audioChannels !== null && entry.audioChannels !== undefined) {
            if (!Array.isArray(entry.audioChannels)) {
                c.limit('NILAI_TIDAK_DIKENAL', at(location, 'audioChannels', 'audioChannels'),
                    { value: previewValue(entry.audioChannels) });
            } else {
                entry.audioChannels.forEach((channel, i) => {
                    if (!channel || typeof channel !== 'object') return;
                    const prefix = 'audioChannels[' + i + ']';
                    if (hasOwn(channel, 'src')) c.visit(channel.src, at(location, 'audioChannels', prefix + '.src'), 'none');
                    if (!hasOwn(channel, 'queue') || channel.queue === null || channel.queue === undefined) return;
                    if (!Array.isArray(channel.queue)) {
                        c.limit('NILAI_TIDAK_DIKENAL', at(location, 'audioChannels', prefix + '.queue'),
                            { value: previewValue(channel.queue) });
                        return;
                    }
                    channel.queue.forEach((item, j) =>
                        c.visit(item, at(location, 'audioChannels', prefix + '.queue[' + j + ']')));
                });
            }
        }

        const specialEvent = entry.specialEvent;
        if (specialEvent && typeof specialEvent === 'object' && hasOwn(specialEvent, 'sfx')) {
            c.visit(specialEvent.sfx, at(location, 'specialEvent', 'specialEvent.sfx'));
        }
    });

    return { references: c.references, limitations: c.limitations };
}

/** Rujukan di novel-meta.json (relatif akar novel). */
function collectNovelMetaReferences(meta, doc) {
    const c = createCollector(doc);
    if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
        for (const field of NOVEL_META_ASSET_FIELDS) {
            if (hasOwn(meta, field)) c.visit(meta[field], { field, fieldPath: field });
        }
    }
    return { references: c.references, limitations: c.limitations };
}

/** Rujukan `cover` per entri chapters.json (relatif akar novel, VNHub.resolveAsset). */
function collectChapterManifestReferences(manifest, doc) {
    const c = createCollector(doc);
    if (Array.isArray(manifest)) {
        manifest.forEach((entry, index) => {
            if (!entry || typeof entry !== 'object' || !hasOwn(entry, 'cover')) return;
            c.visit(entry.cover, {
                entryIndex: index,
                manifestFolder: typeof entry.folder === 'string' ? entry.folder : null,
                field: 'cover',
                fieldPath: '[' + index + '].cover'
            });
        });
    }
    return { references: c.references, limitations: c.limitations };
}

function lineAt(text, offset) {
    let line = 1;
    for (let i = 0; i < offset; i++) if (text.charCodeAt(i) === 10) line++;
    return line;
}

const CSS_URL = /url\(\s*(?:"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|([^"'()\s\\]*))\s*\)/gi;

/**
 * url() literal di theme.css. Stylesheet dimuat sebagai <link> dari lokasinya
 * sendiri (extension-loader), jadi url() relatif folder berkas CSS itu. CSS tidak
 * dijalankan; yang tidak literal dilaporkan sebagai keterbatasan.
 */
function collectThemeReferences(css, doc) {
    const c = createCollector(doc);
    if (typeof css !== 'string') return { references: c.references, limitations: c.limitations };
    // Komentar diganti spasi dengan baris baru tetap, supaya nomor baris tidak bergeser.
    const text = css.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, ' '));

    for (const match of text.matchAll(/@import\b/gi)) {
        c.limit('CSS_IMPORT', { field: 'theme.css', fieldPath: '@import', line: lineAt(text, match.index) });
    }
    for (const match of text.matchAll(/image-set\(/gi)) {
        c.limit('CSS_IMAGE_SET', { field: 'theme.css', fieldPath: 'image-set()', line: lineAt(text, match.index) });
    }

    const literal = new Set();
    for (const match of text.matchAll(CSS_URL)) {
        literal.add(match.index);
        const value = match[1] !== undefined ? match[1] : (match[2] !== undefined ? match[2] : match[3]);
        const location = { field: 'theme.css', fieldPath: 'url()', line: lineAt(text, match.index) };
        if (value.includes('\\')) {
            c.limit('CSS_ESCAPE', location, { value });
            continue;
        }
        if (!value || value.startsWith('#')) continue;
        c.visit(value, location);
    }
    for (const match of text.matchAll(/url\(/gi)) {
        if (literal.has(match.index)) continue;
        c.limit('CSS_URL_DINAMIS', { field: 'theme.css', fieldPath: 'url()', line: lineAt(text, match.index) });
    }
    return { references: c.references, limitations: c.limitations };
}

/**
 * Pemakaian satu aset dari kumpulan rujukan. `keyOf(path)` memberi kunci identitas
 * (adapter mengisinya dengan identitas fisik); bawaannya kunci path logis. Urutan
 * keluaran mengikuti urutan rujukan masuk, dan masukan tidak diubah.
 *
 * @param {Array} references hasil collect*()
 * @param {string} targetPath path aset relatif akar novel
 * @param {{keyOf?:function(string):string, platform?:string}} [options]
 */
function findUsages(references, targetPath, options) {
    const opts = options || {};
    const keyOf = typeof opts.keyOf === 'function' ? opts.keyOf : (p) => pathKey(p, opts.platform);
    const targetKey = keyOf(targetPath);
    const targetLogical = pathKey(targetPath, opts.platform);
    const usages = [];
    for (const reference of references) {
        if (keyOf(reference.path) !== targetKey) continue;
        usages.push(Object.assign({}, reference, {
            match: pathKey(reference.path, opts.platform) === targetLogical ? 'path' : 'alias'
        }));
    }
    return usages;
}

module.exports = {
    SCRIPT_ASSET_FIELDS,
    NOVEL_META_ASSET_FIELDS,
    LIMITATION_MESSAGES,
    resolveReference,
    pathKey,
    collectScriptReferences,
    collectNovelMetaReferences,
    collectChapterManifestReferences,
    collectThemeReferences,
    findUsages
};
