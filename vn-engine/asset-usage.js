// ============================================================================
// Pemakaian aset satu novel (VN-07 C1): adapter filesystem baca-saja dan pintu
// IPC editor. Analisisnya milik asset-references.js; modul ini cuma memilih
// dokumen, membacanya, dan memastikan tidak ada yang keluar dari akar fisik novel.
//
// Batasnya:
// - Tidak menulis, memindah, atau menghapus apa pun. Tidak ada cache hasil: tiap
//   permintaan membaca disk saat itu, jadi hasilnya selalu milik versi TERSIMPAN,
//   bukan draft editor yang belum disimpan.
// - Novel ditentukan main dari nama yang divalidasi path-utils. Renderer tidak
//   pernah mengirim path absolut; path aset cuma komponen relatif akar novel.
// - Akar fisik = realpath folder novel, dan realpath itu wajib di bawah realpath
//   akar perakitan (visual_novels); novel yang alias ke luar ditolak sebelum dibaca.
//   Chapter, dokumen, atau aset yang lewat symlink/junction ke luar akar novel tidak
//   dibaca dan membuat hasil tidak lengkap.
// - Media tidak dibaca dan tidak di-hash. realpath cuma dihitung untuk rujukan yang
//   nama berkasnya sama dengan aset yang dicari (alias folder lewat junction).
// - "Tidak ditemukan" berarti tidak ada di cakupan yang dianalisis, BUKAN aman
//   dihapus. Hub, extension, dan player custom dijalankan sebagai kode; mereka
//   dilaporkan sebagai sumber yang tidak dianalisis.
// ============================================================================
'use strict';

const fs = require('fs');
const path = require('path');
const { isPathSafe, isSamePath, validatePathComponent, resolvePathWithinRoot } = require('./path-utils');
const { LANGUAGE_CODE_PATTERN, OVERLAY_DIR } = require('./chapter-script-reader');
const { IMAGE_EXTS, AUDIO_EXTS, VIDEO_EXTS } = require('./asset-manager');
const { getProfileMediaWithFallback } = require('./novel-crud');
const refs = require('./asset-references');

const fsp = fs.promises;
const MEDIA_EXTS = IMAGE_EXTS.concat(AUDIO_EXTS, VIDEO_EXTS);
const SCAN_CHANNEL = 'asset-usage:scan';

// Berkas/folder yang dijalankan sebagai kode atau dibaca kode hub/extension. Isinya
// bisa merujuk aset, tapi tidak dengan field yang bisa dipastikan secara statis.
const NOVEL_CODE_SOURCES = Object.freeze([
    { name: 'hub-config.json', label: 'Konfigurasi hub dibaca oleh kode hub.' },
    { name: 'hub.html', label: 'Hub custom (HTML/JS).' },
    { name: 'hub.js', label: 'Hub custom (JS).' },
    { name: 'hub.css', label: 'Stylesheet hub custom.' },
    { name: 'index.html', label: 'Hub legacy (HTML/JS).' },
    { name: 'extensions', label: 'Extension novel (JS).', directory: true }
]);
const CHAPTER_CODE_SOURCES = Object.freeze([
    { name: 'player.html', label: 'Player custom chapter (HTML/JS).' },
    { name: 'index.html', label: 'Player legacy chapter (HTML/JS).' },
    { name: 'extensions', label: 'Extension chapter (JS).', directory: true }
]);

function rejected(code, message) {
    return { success: false, code, message };
}

// Urutan nama berkas tetap sama di semua mesin. localeCompare bergantung locale
// sistem, jadi dua kreator bisa melihat urutan berbeda untuk novel yang sama.
function byName(a, b) {
    return a < b ? -1 : (a > b ? 1 : 0);
}

function comparable(absolute, platform) {
    const resolved = path.resolve(absolute);
    return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function parseAssetPath(assetPath) {
    if (typeof assetPath !== 'string' || !assetPath) throw Object.assign(new Error('Path aset tidak valid.'), { code: 'PATH_ASET_TIDAK_SAH' });
    const parts = assetPath.replace(/\\/g, '/').split('/');
    if (parts.length > 16 || parts.some(part => !part)) {
        throw Object.assign(new Error('Path aset tidak valid.'), { code: 'PATH_ASET_TIDAK_SAH' });
    }
    parts.forEach(part => validatePathComponent(part, 'Path aset'));
    if (!MEDIA_EXTS.includes(path.extname(parts[parts.length - 1]).toLowerCase())) {
        throw Object.assign(new Error('Format aset tidak didukung.'), { code: 'FORMAT_ASET_TIDAK_DIDUKUNG' });
    }
    return parts;
}

// ENOENT/ENOTDIR = memang tidak ada. Selain itu (EACCES, EPERM, EIO, EBUSY, ...)
// jawabannya "tidak tahu", dan inventaris yang menyamakannya dengan "tidak ada" diam-
// diam kehilangan dokumen.
function isAbsent(error) {
    return !!error && (error.code === 'ENOENT' || error.code === 'ENOTDIR');
}

/** `{exists}` bila pasti; `{exists:false, error}` bila keberadaannya tidak dapat diperiksa. */
async function presence(target) {
    try {
        await fsp.access(target);
        return { exists: true };
    } catch (error) {
        return isAbsent(error) ? { exists: false } : { exists: false, error };
    }
}

// Penemuan dokumen di bawah ini dipakai pemindai C1 dan snapshot rencana C2
// (asset-reference-snapshot.js). Keduanya harus melihat chapter, terjemahan, dan
// sumber berkode yang sama: begitu berbeda, rencana bisa melewatkan dokumen yang
// tampil di panel pemakaian.
//
// Keduanya juga memakai aturan yang sama soal kegagalan: ENOENT/ENOTDIR berarti
// berkas opsional memang tidak ada, sedangkan izin/I/O jadi issue berlokasi. Dulu
// C1 menelan yang kedua, jadi chapter atau terjemahan yang tidak terdaftar lenyap
// dari panel yang tetap berbunyi "lengkap". Jangan kembalikan catch diam di sini.

/**
 * Nama novel yang lolos validasi leksikal masih bisa berupa junction/symlink ke
 * folder lain. realpath-nya baru jadi akar baca kalau masih di BAWAH realpath akar
 * perakitan; tanpa ini folder luar mana pun diam-diam jadi akar baru dan isinya
 * dibaca. Dua realpath yang dibandingkan, jadi akar perakitan sendiri boleh berupa
 * alias. Wajib dipanggil sebelum stat/baca apa pun di folder novel.
 *
 * @returns {Promise<{novelReal:string}|{rejection:object}>}
 */
async function resolveNovelRoot(visualNovelsRoot, novelDir, novelTitle) {
    let novelReal;
    try {
        const rootReal = await fsp.realpath(visualNovelsRoot);
        novelReal = await fsp.realpath(novelDir);
        if (!isPathSafe(novelReal, rootReal) || isSamePath(novelReal, rootReal)) {
            return { rejection: rejected('NOVEL_DI_LUAR_AKAR', 'Folder novel "' + novelTitle +
                '" menunjuk ke luar folder visual_novels (symlink/junction), jadi tidak dianalisis.') };
        }
        if (!(await fsp.stat(novelReal)).isDirectory()) throw new Error('bukan folder');
    } catch (_) {
        return { rejection: rejected('NOVEL_TIDAK_DITEMUKAN', 'Folder novel "' + novelTitle + '" tidak ditemukan.') };
    }
    return { novelReal };
}

/**
 * Sama dengan core.getChapterListData: folder ber-script.json, plus SideStories/<nama>.
 * stat/access yang gagal BUKAN karena tidak ada dilaporkan lewat `issue`, bukan
 * dilewati seperti folder biasa.
 */
async function listChapters(novelDir, novelReal, issue) {
    async function hasScript(relative) {
        const target = path.join(novelDir, ...relative.split('/'), 'script.json');
        const found = await presence(target);
        if (found.error) {
            issue('DOKUMEN_TIDAK_TERBACA', relative + '/script.json',
                relative + '/script.json tidak dapat diperiksa: ' + found.error.message);
        }
        return found.exists;
    }

    const chapters = [];
    let rootEntries = [];
    try {
        rootEntries = (await fsp.readdir(novelReal)).sort(byName);
    } catch (error) {
        issue('FOLDER_TIDAK_TERBACA', '', 'Isi folder novel tidak dapat dibaca: ' + error.message);
    }
    for (const name of rootEntries) {
        let stat;
        try {
            stat = await fsp.stat(path.join(novelDir, name));
        } catch (error) {
            if (!isAbsent(error)) {
                issue('FOLDER_TIDAK_TERBACA', name, name + ' tidak dapat diperiksa: ' + error.message);
            }
            continue;
        }
        if (!stat.isDirectory()) continue;
        if (name.toLowerCase() === 'sidestories') {
            let subs = [];
            try {
                subs = (await fsp.readdir(path.join(novelDir, name))).sort(byName);
            } catch (error) {
                issue('FOLDER_TIDAK_TERBACA', name, 'Folder ' + name + ' tidak dapat dibaca: ' + error.message);
            }
            for (const sub of subs) {
                if (await hasScript(name + '/' + sub)) chapters.push(name + '/' + sub);
            }
        } else if (await hasScript(name)) {
            chapters.push(name);
        }
    }
    return chapters;
}

/** Kode bahasa terjemahan legacy `script.<lang>.json`, atau null bila bukan. */
function legacyTranslationLanguage(name) {
    const match = /^script\.([a-z]{2,5})\.json$/i.exec(name);
    if (!match) return null;
    const language = match[1].toLowerCase();
    return LANGUAGE_CODE_PATTERN.test(language) ? language : null;
}

/**
 * Sumber berkode yang ada di `folder` (cuma dicek keberadaannya, tidak dibaca).
 * stat yang gagal bukan karena tidak ada dilaporkan lewat `issue`.
 */
async function findCodeSources(novelDir, folder, sources, issue) {
    const found = [];
    for (const source of sources) {
        const relative = folder ? folder + '/' + source.name : source.name;
        let stat;
        try {
            stat = await fsp.stat(path.join(novelDir, ...relative.split('/')));
        } catch (error) {
            if (!isAbsent(error)) {
                issue('DOKUMEN_TIDAK_TERBACA', relative, relative + ' tidak dapat diperiksa: ' + error.message);
            }
            continue;
        }
        if (source.directory ? !stat.isDirectory() : !stat.isFile()) continue;
        found.push({ document: relative, chapter: folder || null, label: source.label });
    }
    return found;
}

/**
 * @param {object} deps
 * @param {string} deps.visualNovelsRoot folder visual_novels milik perakitan
 * @param {string} [deps.platform] untuk test
 */
function createAssetUsageScanner(deps) {
    const visualNovelsRoot = deps && deps.visualNovelsRoot;
    if (!visualNovelsRoot) throw new Error('asset-usage: visualNovelsRoot wajib dioper perakitan.');
    const platform = (deps && deps.platform) || process.platform;

    async function scan(novelTitle, assetPath) {
        let novelDir;
        let parts;
        try {
            novelDir = resolvePathWithinRoot(visualNovelsRoot, validatePathComponent(novelTitle, 'Nama novel'));
            parts = parseAssetPath(assetPath);
        } catch (error) {
            return rejected(error.code || 'PERMINTAAN_TIDAK_SAH', error.message);
        }

        const root = await resolveNovelRoot(visualNovelsRoot, novelDir, novelTitle);
        if (root.rejection) return root.rejection;
        const novelReal = root.novelReal;

        const targetPath = parts.join('/');
        let targetReal;
        try {
            targetReal = await fsp.realpath(resolvePathWithinRoot(novelDir, ...parts));
        } catch (_) {
            return rejected('ASET_TIDAK_DITEMUKAN', 'Aset "' + targetPath + '" tidak ditemukan di novel ini.');
        }
        if (!isPathSafe(targetReal, novelReal)) {
            return rejected('ASET_DI_LUAR_NOVEL', 'Aset "' + targetPath + '" menunjuk ke luar folder novel (symlink/junction), jadi tidak dianalisis.');
        }
        try {
            if (!(await fsp.stat(targetReal)).isFile()) throw new Error('bukan berkas');
        } catch (_) {
            return rejected('ASET_TIDAK_DITEMUKAN', 'Aset "' + targetPath + '" bukan berkas.');
        }

        const issues = [];
        const limitations = [];
        const references = [];
        const scanned = { chapters: 0, documents: 0 };

        function issue(code, document, message) {
            issues.push({ code, document, message });
        }

        function absorb(collected, extra) {
            collected.references.forEach(ref => references.push(extra ? Object.assign(ref, extra) : ref));
            collected.limitations.forEach(item => limitations.push(item));
        }

        // Dokumen dibaca lewat realpath-nya, dan hanya bila realpath itu masih di
        // dalam akar fisik novel. null = tidak ada (wajar untuk berkas opsional).
        async function readText(relative) {
            const absolute = path.join(novelDir, ...relative.split('/'));
            let real;
            try {
                real = await fsp.realpath(absolute);
            } catch (error) {
                if (error && error.code === 'ENOENT') return null;
                issue('DOKUMEN_TIDAK_TERBACA', relative, relative + ' tidak dapat dibuka: ' + error.message);
                return undefined;
            }
            if (!isPathSafe(real, novelReal)) {
                issue('DOKUMEN_DI_LUAR_NOVEL', relative, relative + ' menunjuk ke luar folder novel (symlink/junction), jadi tidak dibaca.');
                return undefined;
            }
            try {
                const text = await fsp.readFile(real, 'utf8');
                scanned.documents++;
                return text;
            } catch (error) {
                issue('DOKUMEN_TIDAK_TERBACA', relative, relative + ' tidak dapat dibaca: ' + error.message);
                return undefined;
            }
        }

        async function readJson(relative, expect) {
            const text = await readText(relative);
            if (text === null || text === undefined) return text;
            let parsed;
            try {
                parsed = JSON.parse(text);
            } catch (error) {
                issue('JSON_RUSAK', relative, relative + ' bukan JSON yang sah: ' + error.message);
                return undefined;
            }
            const ok = expect === 'array' ? Array.isArray(parsed)
                : (!!parsed && typeof parsed === 'object' && !Array.isArray(parsed));
            if (!ok) {
                issue('BENTUK_TIDAK_DIKENAL', relative, relative + (expect === 'array'
                    ? ' bukan array entri.' : ' bukan objek.'));
                return undefined;
            }
            return parsed;
        }

        async function noteCodeSources(folder, sources) {
            for (const found of await findCodeSources(novelDir, folder, sources, issue)) {
                limitations.push({
                    code: 'SUMBER_TIDAK_DIANALISIS', source: 'code', document: found.document,
                    chapter: found.chapter, language: null,
                    message: found.label + ' Rujukan aset di dalamnya tidak dianalisis.'
                });
            }
        }

        // ---- Akar novel: metadata, manifest chapter, theme ----
        const meta = await readJson('novel-meta.json', 'object');
        if (meta) {
            absorb(refs.collectNovelMetaReferences(meta,
                { source: 'metadata', document: 'novel-meta.json', baseDir: '' }));
        }
        // Cover/video promosi yang benar-benar dipakai produk, lewat resolver produk.
        // Field yang menunjuk ke luar novel sudah jadi keterbatasan; ia tidak diserahkan
        // ke resolver supaya pemeriksaan keberadaannya tidak keluar akar novel.
        if (meta !== undefined) {
            const safeMeta = {};
            for (const field of refs.NOVEL_META_ASSET_FIELDS) {
                const value = meta && meta[field];
                const resolved = refs.resolveReference(value, '');
                safeMeta[field] = resolved.status === 'resolved' ? resolved.path : '';
            }
            // Resolver produk memakai existsSync, yang menjawab false juga untuk izin
            // ditolak; field yang tidak dapat diperiksa lalu tampak "tidak ada" dan
            // cover bawaan menurut nama yang terhitung. Keberadaannya dipastikan dulu.
            let checked = true;
            for (const field of refs.NOVEL_META_ASSET_FIELDS) {
                if (!safeMeta[field]) continue;
                const found = await presence(path.join(novelDir, ...safeMeta[field].split('/')));
                if (!found.error) continue;
                checked = false;
                issue('ASET_TIDAK_TERPERIKSA', 'novel-meta.json', 'Keberadaan ' + safeMeta[field] + ' (' + field +
                    ' di novel-meta.json) tidak dapat diperiksa: ' + found.error.message);
            }
            let effective = null;
            if (checked) {
                try {
                    effective = getProfileMediaWithFallback(novelDir, safeMeta);
                } catch (error) {
                    issue('ASET_TIDAK_TERPERIKSA', 'novel-meta.json',
                        'Cover dan video promosi bawaan novel-meta.json tidak dapat ditentukan: ' + error.message);
                }
            }
            for (const field of effective ? refs.NOVEL_META_ASSET_FIELDS : []) {
                const name = effective[field];
                if (!name || name === safeMeta[field]) continue;
                references.push({
                    source: 'metadata', document: 'novel-meta.json', chapter: null, language: null,
                    field, fieldPath: field, value: name, path: name,
                    note: 'Dipakai menurut nama berkas karena novel-meta.json tidak menunjuk berkas yang ada.'
                });
            }
        }

        const manifest = await readJson('chapters.json', 'array');
        if (manifest) {
            absorb(refs.collectChapterManifestReferences(manifest,
                { source: 'chapter-manifest', document: 'chapters.json', baseDir: '' }));
        }

        const novelTheme = await readText('theme.css');
        if (typeof novelTheme === 'string') {
            absorb(refs.collectThemeReferences(novelTheme, { source: 'theme', document: 'theme.css', baseDir: '' }));
        }
        await noteCodeSources('', NOVEL_CODE_SOURCES);

        // ---- Chapter ----
        const chapters = await listChapters(novelDir, novelReal, issue);
        for (const chapter of chapters) {
            const chapterDir = path.join(novelDir, ...chapter.split('/'));
            let chapterReal;
            try {
                chapterReal = await fsp.realpath(chapterDir);
            } catch (error) {
                issue('FOLDER_TIDAK_TERBACA', chapter, 'Folder chapter ' + chapter + ' tidak dapat dibuka: ' + error.message);
                continue;
            }
            if (!isPathSafe(chapterReal, novelReal)) {
                issue('CHAPTER_DI_LUAR_NOVEL', chapter, 'Chapter ' + chapter +
                    ' menunjuk ke luar folder novel (symlink/junction), jadi tidak dibaca.');
                continue;
            }
            scanned.chapters++;
            const doc = (name, source, language) => ({
                source, document: chapter + '/' + name, chapter, language: language || null, baseDir: chapter
            });

            const script = await readJson(chapter + '/script.json', 'array');
            if (script) absorb(refs.collectScriptReferences(script, doc('script.json', 'script')));

            // Terjemahan legacy dipakai runtime UTUH (chapter-script-reader), jadi field
            // asetnya ikut berlaku. Overlay hanya membawa teks dan tidak dibaca di sini.
            // Daftar isi chapter satu-satunya jalan menemukan terjemahan itu: gagal di
            // sini berarti terjemahan yang belum diperiksa, bukan chapter tanpa terjemahan.
            let names = [];
            try {
                names = (await fsp.readdir(chapterReal)).sort(byName);
            } catch (error) {
                issue('FOLDER_TIDAK_TERBACA', chapter, 'Isi folder chapter ' + chapter +
                    ' tidak dapat dibaca, jadi terjemahannya tidak diperiksa: ' + error.message);
            }
            for (const name of names) {
                const language = legacyTranslationLanguage(name);
                if (!language) continue;
                const translated = await readJson(chapter + '/' + name, 'array');
                if (!translated) continue;
                const overlayPath = chapter + '/' + OVERLAY_DIR + '/' + language + '.overlay.json';
                const overlay = await presence(path.join(chapterDir, OVERLAY_DIR, language + '.overlay.json'));
                if (overlay.error) {
                    issue('DOKUMEN_TIDAK_TERBACA', overlayPath, overlayPath + ' tidak dapat diperiksa: ' + overlay.error.message);
                }
                absorb(refs.collectScriptReferences(translated, doc(name, 'translation', language)), overlay.exists ? {
                    note: 'Selama ' + OVERLAY_DIR + '/' + language + '.overlay.json ada, runtime memakai overlay itu dan berkas ini tidak dibaca.'
                } : null);
            }

            const chapterTheme = await readText(chapter + '/theme.css');
            if (typeof chapterTheme === 'string') {
                absorb(refs.collectThemeReferences(chapterTheme, doc('theme.css', 'theme')));
            }
            await noteCodeSources(chapter, CHAPTER_CODE_SOURCES);
        }

        // ---- Identitas: path logis, plus alias fisik untuk rujukan bernama sama ----
        const targetKey = 'real:' + comparable(targetReal, platform);
        const targetName = refs.pathKey(path.posix.basename(targetPath), platform);
        const keys = new Map([[refs.pathKey(targetPath, platform), targetKey]]);
        for (const reference of references) {
            const logical = refs.pathKey(reference.path, platform);
            if (keys.has(logical)) continue;
            keys.set(logical, 'path:' + logical);
            if (refs.pathKey(path.posix.basename(reference.path), platform) !== targetName) continue;
            // Berkas yang dirujuk tidak ada: identitasnya path logis. Yang tidak dapat
            // diperiksa tidak boleh lolos sebagai "bukan alias" dengan cara yang sama.
            try {
                const real = await fsp.realpath(path.join(novelDir, ...reference.path.split('/')));
                if (isPathSafe(real, novelReal)) keys.set(logical, 'real:' + comparable(real, platform));
            } catch (error) {
                if (!isAbsent(error)) {
                    issue('ASET_TIDAK_TERPERIKSA', reference.document, 'Identitas fisik ' + reference.path +
                        ' (dirujuk ' + reference.document + ') tidak dapat diperiksa, jadi rujukan ke sana tidak ' +
                        'dapat dipastikan bukan alias aset ini: ' + error.message);
                }
            }
        }
        const usages = refs.findUsages(references, targetPath, {
            platform,
            keyOf: (p) => keys.get(refs.pathKey(p, platform))
        });

        return {
            success: true,
            novelTitle,
            asset: {
                path: targetPath,
                scope: parts.length === 1 ? 'global' : 'chapter',
                folder: parts.length === 1 ? null : parts.slice(0, -1).join('/')
            },
            usages,
            complete: issues.length === 0,
            issues,
            limitations,
            scanned
        };
    }

    return Object.freeze({ scan });
}

/**
 * @param {object} deps
 * @param {object} deps.ipcMain
 * @param {{scan:function}} deps.scanner
 * @param {function(object):boolean} deps.isEditorSender penjaga pemanggil produk
 */
function registerHandlers(deps) {
    const options = deps || {};
    const { ipcMain, scanner } = options;
    if (!ipcMain || typeof ipcMain.handle !== 'function') {
        throw new Error('asset-usage.registerHandlers: ipcMain wajib dioper perakitan engine.');
    }
    const senderGuard = typeof options.isEditorSender === 'function' ? options.isEditorSender : () => false;
    ipcMain.handle(SCAN_CHANNEL, async (event, payload) => {
        if (!senderGuard(event)) {
            return rejected('PEMANGGIL_BUKAN_EDITOR', 'Permintaan pemakaian aset tidak datang dari frame editor utama.');
        }
        if (!scanner) return rejected('LAYANAN_TIDAK_TERPASANG', 'Layanan pemakaian aset belum siap pada perakitan ini.');
        const request = payload && typeof payload === 'object' ? payload : {};
        try {
            return await scanner.scan(request.novelTitle, request.assetPath);
        } catch (error) {
            console.error('[AssetUsage] Analisis pemakaian gagal:', error);
            return rejected('ANALISIS_GAGAL', 'Pemakaian aset gagal dianalisis: ' + error.message);
        }
    });
}

module.exports = {
    SCAN_CHANNEL,
    MEDIA_EXTS,
    NOVEL_CODE_SOURCES,
    CHAPTER_CODE_SOURCES,
    createAssetUsageScanner,
    registerHandlers,
    // Dipakai bersama snapshot rencana C2; lihat catatan di atas resolveNovelRoot.
    byName,
    isAbsent,
    presence,
    parseAssetPath,
    resolveNovelRoot,
    listChapters,
    legacyTranslationLanguage,
    findCodeSources
};
