'use strict';
// =============================================
// Protokol resource player terisolasi (VN-06 C2)
// =============================================
// Dokumen player terisolasi dimuat dari `vn-player://player/engine/player.html`,
// bukan dari file://. Dengan begitu semua yang dimuatnya (CSS, script extension,
// gambar, audio, video, locale) lewat handler di sini, dan handler ini cuma
// melayani tiga akar:
//
//   /engine/...  folder vn-player/ milik aplikasi
//   /novel/...   folder novel milik sesi player yang SEDANG aktif (dari main)
//   /fonts/...   aset/fonts/ milik aplikasi, cuma berkas font. novel-font.css
//                merujuknya relatif (`../../../fonts/`), dan dari
//                /novel/novel-font.css rujukan itu memang mendarat di sini.
//
// Data JSON/teks dari folder novel cuma disajikan dari dalam folder `extensions`.
// Naskah, save, flag, dan progres pemain ada di folder yang sama; player tidak
// butuh membacanya langsung (naskah berotoritas tetap di main), jadi tidak ada
// alasan menyajikannya ke dokumen. Script `.js` novel dinilai lagi oleh `permit`
// milik host: cuma berkas extension yang lolos rencana extension sesi itu.
//
// Dari dokumen ber-skema ini, file:// adalah origin lain: webSecurity menolaknya,
// dan CSP dokumen tidak menyebutnya. Jadi "path absolut ke berkas mana pun" yang
// dulu bisa dirakit renderer lewat `file:///` tidak lagi berarti apa-apa.
//
// Batas yang dijaga per request: segmen path didekode satu per satu dan ditolak
// bila kosong, `.`/`..`, atau memuat pemisah, NUL, atau `:` (drive dan alternate
// data stream Windows). Berkas yang ditemukan di-realpath dan wajib masih di dalam
// realpath akarnya, jadi symlink/junction yang keluar ditolak. Ekstensi menentukan
// MIME dari allowlist; yang tidak ada di daftar ditolak, bukan ditebak. HTML cuma
// player.html engine; novel tidak bisa menyajikan dokumen.
//
// Yang TIDAK diatur di sini: request jaringan http(s). CSP di bawah sengaja tetap
// mengizinkan media/fetch jaringan supaya perilakunya sama dengan player lama.
// Keputusan internet per novel dinilai penyaring webRequest session player di
// player-isolated-host.js (VN-06 D1), bukan di CSP: dokumen yang diizinkan main
// harus tetap bisa memakai jaringan.

const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const SCHEME = 'vn-player';
const HOST = 'player';
const ORIGIN = SCHEME + '://' + HOST;
const ENGINE_PREFIX = '/engine/';
const NOVEL_PREFIX = '/novel/';
const FONTS_PREFIX = '/fonts/';
const PLAYER_DOCUMENT = 'player.html';
const PLAYER_URL = ORIGIN + ENGINE_PREFIX + PLAYER_DOCUMENT;

// standard: origin dan URL relatif bekerja seperti http. secure: dianggap konteks
// aman (crypto.getRandomValues di preload, media). stream: respons media bertahap.
const SCHEME_PRIVILEGES = Object.freeze({ standard: true, secure: true, supportFetchAPI: true, stream: true });

const COMMON_TYPES = Object.freeze({
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.avif': 'image/avif',
    '.bmp': 'image/bmp',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.mp3': 'audio/mpeg',
    '.ogg': 'audio/ogg',
    '.oga': 'audio/ogg',
    '.opus': 'audio/ogg',
    '.wav': 'audio/wav',
    '.m4a': 'audio/mp4',
    '.aac': 'audio/aac',
    '.flac': 'audio/flac',
    '.mp4': 'video/mp4',
    '.m4v': 'video/mp4',
    '.webm': 'video/webm',
    '.ogv': 'video/ogg',
    '.ttf': 'font/ttf',
    '.otf': 'font/otf',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.txt': 'text/plain; charset=utf-8'
});

const ENGINE_TYPES = Object.freeze(Object.assign({ '.html': 'text/html; charset=utf-8' }, COMMON_TYPES));
const NOVEL_TYPES = COMMON_TYPES;
const FONT_TYPES = Object.freeze({
    '.ttf': COMMON_TYPES['.ttf'], '.otf': COMMON_TYPES['.otf'],
    '.woff': COMMON_TYPES['.woff'], '.woff2': COMMON_TYPES['.woff2']
});
const NOVEL_DATA_EXTENSIONS = Object.freeze(['.json', '.txt']);

// 'self' = vn-player://player, jadi script engine dan script extension novel aktif
// sama-sama boleh, inline/eval tidak. style 'unsafe-inline' dibutuhkan atribut
// style di markup player dan <style> yang disuntik VNPlayer.scene. Jaringan http(s)
// untuk media/fetch dibiarkan seperti sebelumnya (lihat header).
const PLAYER_CSP = [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: http: https:",
    "media-src 'self' data: blob: http: https:",
    "font-src 'self' data:",
    "connect-src 'self' http: https:",
    "frame-src 'self'",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'"
].join('; ');

function registerPrivilegedScheme(protocol) {
    protocol.registerSchemesAsPrivileged([{ scheme: SCHEME, privileges: SCHEME_PRIVILEGES }]);
}

function encodeSegments(relative) {
    return String(relative || '').split(/[\\/]/).filter(Boolean).map(encodeURIComponent).join('/');
}

/** URL resource di bawah vn-player/. */
function engineUrl(relative) {
    return ORIGIN + ENGINE_PREFIX + encodeSegments(relative);
}

/** URL berkas di bawah folder novel aktif. */
function novelUrl(relative) {
    return ORIGIN + NOVEL_PREFIX + encodeSegments(relative);
}

/**
 * URL folder di bawah folder novel aktif, berakhiran `/`, untuk basis
 * `new URL(aset, basis)`. `relative` kosong = folder novel itu sendiri.
 */
function novelFolderUrl(relative) {
    const encoded = encodeSegments(relative);
    return ORIGIN + NOVEL_PREFIX + (encoded ? encoded + '/' : '');
}

function isInside(file, root) {
    const rel = path.relative(root, file);
    return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function refusal(status, reason) {
    return { ok: false, status, reason };
}

/**
 * Petakan URL request ke berkas di dalam akar yang diizinkan.
 * @param {string} url
 * @param {{engine: function(): (string|null), novel: function(): (string|null),
 *   fonts?: function(): (string|null)}} roots realpath akar; null berarti akar itu
 *   sedang tidak tersedia (tidak ada sesi)
 * @returns {{ok: true, file: string, mime: string, isDocument: boolean, root: string,
 *   segments: string[]}|{ok: false, status: number, reason: string}}
 */
function resolveRequest(url, roots) {
    let parsed;
    try {
        parsed = new URL(String(url));
    } catch (e) {
        return refusal(400, 'URL tidak sah');
    }
    if (parsed.protocol !== SCHEME + ':' || parsed.host !== HOST) return refusal(404, 'host tidak dikenal');

    let rootName;
    let rest;
    if (parsed.pathname.startsWith(ENGINE_PREFIX)) {
        rootName = 'engine';
        rest = parsed.pathname.slice(ENGINE_PREFIX.length);
    } else if (parsed.pathname.startsWith(NOVEL_PREFIX)) {
        rootName = 'novel';
        rest = parsed.pathname.slice(NOVEL_PREFIX.length);
    } else if (parsed.pathname.startsWith(FONTS_PREFIX)) {
        rootName = 'fonts';
        rest = parsed.pathname.slice(FONTS_PREFIX.length);
    } else {
        return refusal(404, 'akar tidak dikenal');
    }

    let root = null;
    try { root = roots[rootName](); } catch (e) { root = null; }
    if (!root) return refusal(404, 'akar ' + rootName + ' tidak aktif');

    const segments = [];
    for (const raw of rest.split('/')) {
        let segment;
        try {
            segment = decodeURIComponent(raw);
        } catch (e) {
            return refusal(400, 'encoding path tidak sah');
        }
        if (!segment || segment === '.' || segment === '..' || /[\\/:\u0000-\u001f]/.test(segment)) {
            return refusal(403, 'segmen path ditolak');
        }
        segments.push(segment);
    }
    if (!segments.length) return refusal(403, 'folder tidak disajikan');

    const ext = path.extname(segments[segments.length - 1]).toLowerCase();
    const types = rootName === 'engine' ? ENGINE_TYPES : (rootName === 'fonts' ? FONT_TYPES : NOVEL_TYPES);
    const mime = Object.prototype.hasOwnProperty.call(types, ext) ? types[ext] : null;
    if (!mime) return refusal(403, 'jenis berkas tidak diizinkan');
    const isDocument = ext === '.html';
    if (isDocument && !(rootName === 'engine' && segments.length === 1 && segments[0] === PLAYER_DOCUMENT)) {
        return refusal(403, 'dokumen selain player.html tidak disajikan');
    }
    if (rootName === 'novel' && NOVEL_DATA_EXTENSIONS.includes(ext) &&
        !segments.slice(0, -1).some((segment) => segment.toLowerCase() === 'extensions')) {
        return refusal(403, 'data novel di luar folder extensions tidak disajikan');
    }

    let real;
    try {
        real = fs.realpathSync(path.join(root, ...segments));
    } catch (e) {
        return refusal(404, 'tidak ada');
    }
    if (!isInside(real, root)) return refusal(403, 'di luar akar');
    try {
        if (!fs.statSync(real).isFile()) return refusal(404, 'bukan berkas');
    } catch (e) {
        return refusal(404, 'tidak ada');
    }
    return { ok: true, file: real, mime, isDocument, root: rootName, segments };
}

/**
 * Handler untuk `session.protocol.handle(SCHEME, ...)`.
 * @param {object} options
 * @param {{fetch: Function}} options.net modul net Electron
 * @param {object} options.roots lihat resolveRequest
 * @param {function(object): string} [options.permit] penilai tambahan milik host
 *   untuk berkas yang sudah lolos resolveRequest; '' = boleh, selain itu alasannya
 * @param {function(object): void} [options.onRequest] pengamat (harness/log)
 */
function createResourceHandler(options) {
    const { net, roots } = options || {};
    const onRequest = typeof options.onRequest === 'function' ? options.onRequest : null;
    const permit = typeof options.permit === 'function' ? options.permit : null;
    if (!net || typeof net.fetch !== 'function') throw new TypeError('net.fetch wajib diisi.');
    return async function handleResource(request) {
        let resolved = resolveRequest(request.url, roots);
        if (resolved.ok && permit) {
            let why;
            try { why = permit(resolved); } catch (e) { why = 'penilai izin melempar'; }
            if (why) resolved = refusal(403, String(why));
        }
        if (onRequest) {
            try { onRequest({ url: request.url, ok: resolved.ok, status: resolved.ok ? 200 : resolved.status, reason: resolved.reason || '' }); } catch (e) { /* pengamat */ }
        }
        if (!resolved.ok) return new Response(null, { status: resolved.status });
        if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405 });
        // Header request (Range untuk media) diteruskan ke pembaca berkas Chromium.
        const upstream = await net.fetch(pathToFileURL(resolved.file).href, { method: request.method, headers: request.headers });
        const headers = new Headers(upstream.headers);
        headers.set('Content-Type', resolved.mime);
        headers.set('X-Content-Type-Options', 'nosniff');
        // Coba Lagi harus menjalankan berkas extension yang sudah dibetulkan, bukan
        // salinan cache dari percobaan yang gagal.
        headers.set('Cache-Control', 'no-store');
        if (resolved.isDocument) headers.set('Content-Security-Policy', PLAYER_CSP);
        return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers });
    };
}

module.exports = {
    SCHEME,
    HOST,
    ORIGIN,
    PLAYER_URL,
    PLAYER_CSP,
    SCHEME_PRIVILEGES,
    ENGINE_TYPES,
    NOVEL_TYPES,
    FONT_TYPES,
    registerPrivilegedScheme,
    engineUrl,
    novelUrl,
    novelFolderUrl,
    resolveRequest,
    createResourceHandler
};
