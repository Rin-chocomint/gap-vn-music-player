// ============================================================================
// Snapshot dokumen dan pemeriksaan ulang rencana referensi aset (VN-07 C2).
// Adapter filesystem BACA-SAJA untuk asset-reference-plan.js; penemuan dokumen dan
// penjaga akar dipakai bersama pemindai C1 (asset-usage.js), bukan disalin.
//
// Batasnya:
// - Tidak menulis, memindah, membuat folder, atau menghapus apa pun. Tidak ada IPC
//   dan tidak ada pemanggil di aplikasi: layanan ini belum tersambung ke editor.
// - Revisi dokumen = sha256 byte yang SAMA dengan yang di-parse, dari satu kali baca.
//   mtime tidak pernah dipakai sebagai bukti dokumen tidak berubah.
// - Media tidak dibaca dan tidak di-hash. Untuk aset asal/tujuan cuma realpath,
//   dev/ino, ukuran, dan mtime yang dicatat; itu sinyal tambahan, bukan bukti isi.
//   Isi media memang di luar rencana: yang diubah rencana cuma path.
// - Akar fisik novel dibatasi realpath visual_novels lewat resolveNovelRoot C1,
//   termasuk novel yang berupa alias. Dokumen/aset yang realpath-nya keluar akar
//   novel tidak dibaca.
// - Hasil selalu milik versi TERSIMPAN. Draft editor tidak dibaca di sini.
// ============================================================================
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { isPathSafe, validatePathComponent, resolvePathWithinRoot } = require('./path-utils');
const { OVERLAY_DIR } = require('./chapter-script-reader');
const { IMAGE_EXTS, AUDIO_EXTS, VIDEO_EXTS } = require('./asset-manager');
const { getProfileMediaWithFallback } = require('./novel-crud');
const usage = require('./asset-usage');
const refs = require('./asset-references');
const planner = require('./asset-reference-plan');

const fsp = fs.promises;
const SNAPSHOT_FORMAT_VERSION = 1;
// Salinan: snapshot dibekukan, dan array milik asset-manager jangan ikut membeku.
const MEDIA_EXTENSIONS = Object.freeze({
    image: Object.freeze(IMAGE_EXTS.slice()),
    audio: Object.freeze(AUDIO_EXTS.slice()),
    video: Object.freeze(VIDEO_EXTS.slice())
});

function rejected(code, message) {
    return { success: false, code, message };
}

function deepFreeze(value) {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
        Object.freeze(value);
        Object.values(value).forEach(deepFreeze);
    }
    return value;
}

function relativeTo(root, absolute) {
    const relative = path.relative(root, absolute);
    return relative ? relative.split(path.sep).join('/') : '';
}

/**
 * @param {object} deps
 * @param {string} deps.visualNovelsRoot folder visual_novels milik perakitan
 * @param {string} [deps.platform] untuk test
 */
function createAssetReferencePlanService(deps) {
    const visualNovelsRoot = deps && deps.visualNovelsRoot;
    if (!visualNovelsRoot) throw new Error('asset-reference-snapshot: visualNovelsRoot wajib dioper perakitan.');
    const platform = (deps && deps.platform) || process.platform;

    /**
     * Snapshot semua dokumen yang dianalisis C1 untuk satu novel, plus fakta fisik
     * path yang diminta dan rujukan yang bernama sama dengannya (untuk alias).
     *
     * @param {string} novelTitle satu komponen nama folder
     * @param {string[]} assetPaths path relatif akar novel yang sudah divalidasi
     */
    async function readSnapshot(novelTitle, assetPaths) {
        let novelDir;
        try {
            novelDir = resolvePathWithinRoot(visualNovelsRoot, validatePathComponent(novelTitle, 'Nama novel'));
        } catch (error) {
            return rejected(error.code || 'PERMINTAAN_TIDAK_SAH', error.message);
        }
        const root = await usage.resolveNovelRoot(visualNovelsRoot, novelDir, novelTitle);
        if (root.rejection) return root.rejection;
        const novelReal = root.novelReal;
        let novelStat;
        try {
            novelStat = await fsp.stat(novelReal, { bigint: true });
        } catch (_) {
            return rejected('NOVEL_TIDAK_DITEMUKAN', 'Folder novel "' + novelTitle + '" tidak ditemukan.');
        }

        const documents = [];
        const issues = [];
        const codeSources = [];
        const issue = (code, document, message) => issues.push({ code, document, message });

        // Inventaris yang tidak lengkap harus berbunyi. Setiap pemeriksaan di bawah
        // membedakan "tidak ada" (ENOENT/ENOTDIR, wajar untuk berkas opsional) dari
        // "tidak dapat diperiksa" (izin, I/O): yang kedua jadi issue, dan planner
        // menjadikannya blocker. Menelannya berarti terjemahan atau chapter hilang dari
        // rencana yang tetap berstatus dapat ditinjau.

        // Byte yang di-hash dan teks yang di-parse planner berasal dari SATU pembacaan.
        // null = tidak ada (wajar untuk berkas opsional), undefined = gagal (issue).
        async function readDocument(relative, meta) {
            const absolute = path.join(novelDir, ...relative.split('/'));
            let real;
            try {
                real = await fsp.realpath(absolute);
            } catch (error) {
                if (usage.isAbsent(error)) return null;
                issue('DOKUMEN_TIDAK_TERBACA', relative, relative + ' tidak dapat dibuka: ' + error.message);
                return undefined;
            }
            if (!isPathSafe(real, novelReal)) {
                issue('DOKUMEN_DI_LUAR_NOVEL', relative, relative + ' menunjuk ke luar folder novel (symlink/junction), jadi tidak dibaca.');
                return undefined;
            }
            let bytes;
            try {
                bytes = await fsp.readFile(real);
            } catch (error) {
                issue('DOKUMEN_TIDAK_TERBACA', relative, relative + ' tidak dapat dibaca: ' + error.message);
                return undefined;
            }
            const text = bytes.toString('utf8');
            const doc = Object.assign({ document: relative }, meta, {
                physical: relativeTo(novelReal, real),
                revision: crypto.createHash('sha256').update(bytes).digest('hex'),
                size: bytes.length,
                // Byte yang bukan UTF-8 utuh berubah saat didekode; kandidat dari teks itu
                // akan menulis byte lain di luar field yang dirujuk.
                exactText: Buffer.from(text, 'utf8').equals(bytes),
                text
            });
            documents.push(doc);
            return doc;
        }

        async function noteCodeSources(folder, sources) {
            for (const found of await usage.findCodeSources(novelDir, folder, sources, issue)) codeSources.push(found);
        }

        // ---- Akar novel ----
        const meta = await readDocument('novel-meta.json',
            { source: 'metadata', chapter: null, language: null, baseDir: '', kind: 'json' });
        await readDocument('chapters.json', { source: 'chapter-manifest', chapter: null, language: null, baseDir: '', kind: 'json' });
        await readDocument('theme.css', { source: 'theme', chapter: null, language: null, baseDir: '', kind: 'css' });
        await noteCodeSources('', usage.NOVEL_CODE_SOURCES);

        // Cover/video efektif lewat resolver produk, dengan aturan yang sama dengan C1:
        // field yang tidak menunjuk berkas novel tidak diserahkan ke resolver.
        let effectiveMedia = null;
        if (meta !== undefined) {
            let parsed = null;
            let usable = true;
            if (meta) {
                try {
                    parsed = JSON.parse(meta.text);
                    usable = !!parsed && typeof parsed === 'object' && !Array.isArray(parsed);
                } catch (_) {
                    usable = false;
                }
            }
            if (usable) {
                // Resolver produk memakai existsSync, yang menjawab false juga untuk izin
                // ditolak; field yang tidak dapat diperiksa lalu tampak "tidak ada" dan
                // cover bawaan dipilih. Keberadaannya dipastikan dulu di sini.
                const declared = planner.declaredMedia(parsed);
                let checked = true;
                for (const field of refs.NOVEL_META_ASSET_FIELDS) {
                    if (!declared[field]) continue;
                    const found = await usage.presence(path.join(novelDir, ...declared[field].split('/')));
                    if (!found.error) continue;
                    checked = false;
                    issues.push({ code: 'ASET_TIDAK_TERPERIKSA', document: null, path: declared[field],
                        message: 'Keberadaan ' + declared[field] + ' (' + field + ' di novel-meta.json) tidak dapat diperiksa: ' + found.error.message });
                }
                if (checked) {
                    try {
                        effectiveMedia = getProfileMediaWithFallback(novelDir, declared);
                    } catch (error) {
                        issues.push({ code: 'ASET_TIDAK_TERPERIKSA', document: null, path: '',
                            message: 'Cover dan video promosi bawaan tidak dapat ditentukan: ' + error.message });
                    }
                }
            }
        }

        // ---- Chapter ----
        const chapters = await usage.listChapters(novelDir, novelReal, issue);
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
            const where = { chapter, baseDir: chapter, kind: 'json' };
            await readDocument(chapter + '/script.json', Object.assign({ source: 'script', language: null }, where));

            // Daftar isi chapter = satu-satunya jalan menemukan terjemahan legacy. Gagal di
            // sini berarti terjemahan yang belum diperiksa, bukan chapter tanpa terjemahan.
            let names = [];
            try {
                names = (await fsp.readdir(chapterReal)).sort(usage.byName);
            } catch (error) {
                issue('FOLDER_TIDAK_TERBACA', chapter, 'Isi folder chapter ' + chapter +
                    ' tidak dapat dibaca, jadi terjemahannya tidak diperiksa: ' + error.message);
            }
            for (const name of names) {
                const language = usage.legacyTranslationLanguage(name);
                if (!language) continue;
                const overlay = chapter + '/' + OVERLAY_DIR + '/' + language + '.overlay.json';
                const found = await usage.presence(path.join(chapterDir, OVERLAY_DIR, language + '.overlay.json'));
                if (found.error) issue('DOKUMEN_TIDAK_TERBACA', overlay, overlay + ' tidak dapat diperiksa: ' + found.error.message);
                await readDocument(chapter + '/' + name, Object.assign({ source: 'translation', language,
                    overlay: found.exists ? overlay : null }, where));
            }

            await readDocument(chapter + '/theme.css', { source: 'theme', chapter, language: null, baseDir: chapter, kind: 'css' });
            await noteCodeSources(chapter, usage.CHAPTER_CODE_SOURCES);
        }

        // ---- Fakta fisik ----
        // Path yang diminta selalu diperiksa; rujukan lain hanya bila nama berkasnya
        // sama dengan salah satunya (alias folder lewat junction). Sama dengan C1:
        // symlink/hardlink BERKAS bernama lain tidak terdeteksi.
        const requested = new Set(assetPaths);
        const names = new Set(assetPaths.map(p => refs.pathKey(path.posix.basename(p), platform)));
        const probes = new Set(assetPaths);
        const collected = planner.collectReferences({ documents });
        for (const reference of collected.references) {
            if (names.has(refs.pathKey(path.posix.basename(reference.path), platform))) probes.add(reference.path);
        }

        async function probe(relative) {
            const absolute = path.join(novelDir, ...relative.split('/'));
            try {
                const real = await fsp.realpath(absolute);
                if (!isPathSafe(real, novelReal)) return { status: 'outside' };
                const stat = await fsp.stat(real, { bigint: true });
                const facts = {
                    status: stat.isFile() ? 'file' : (stat.isDirectory() ? 'directory' : 'other'),
                    physical: relativeTo(novelReal, real)
                };
                if (requested.has(relative)) {
                    Object.assign(facts, { dev: String(stat.dev), ino: String(stat.ino),
                        size: String(stat.size), mtimeNs: String(stat.mtimeNs) });
                }
                return facts;
            } catch (error) {
                if (!usage.isAbsent(error)) return { status: 'unreadable' };
            }
            try {
                const parentReal = await fsp.realpath(path.dirname(absolute));
                if (!isPathSafe(parentReal, novelReal)) return { status: 'missing', parent: { status: 'outside' } };
                const stat = await fsp.stat(parentReal);
                return { status: 'missing', parent: {
                    status: stat.isDirectory() ? 'directory' : 'other', physical: relativeTo(novelReal, parentReal) } };
            } catch (error) {
                return { status: 'missing', parent: { status: usage.isAbsent(error) ? 'missing' : 'unreadable' } };
            }
        }

        // Path yang diminta yang tidak terperiksa sudah ditahan planner. Rujukan lain yang
        // tidak terperiksa tidak boleh lolos sebagai "bukan alias".
        const paths = {};
        for (const relative of [...probes].sort(usage.byName)) {
            const facts = await probe(relative);
            paths[relative] = facts;
            if (requested.has(relative)) continue;
            if (facts.status === 'unreadable' || (facts.parent && facts.parent.status === 'unreadable')) {
                issues.push({ code: 'ASET_TIDAK_TERPERIKSA', document: null, path: relative,
                    message: 'Identitas fisik ' + relative + ' tidak dapat diperiksa, jadi rujukan ke sana tidak dapat dipastikan bukan alias aset ini.' });
            }
        }

        return deepFreeze({
            success: true,
            formatVersion: SNAPSHOT_FORMAT_VERSION,
            platform,
            mediaExtensions: MEDIA_EXTENSIONS,
            novel: { title: novelTitle, identity: { realPath: novelReal, dev: String(novelStat.dev), ino: String(novelStat.ino) } },
            documents,
            issues,
            codeSources,
            effectiveMedia,
            paths
        });
    }

    function parseRequest(request) {
        if (!request || typeof request !== 'object') {
            return { rejection: rejected('PERMINTAAN_TIDAK_SAH', 'Permintaan rencana tidak valid.') };
        }
        if (!planner.OPERATIONS.includes(request.operation)) {
            return { rejection: rejected('OPERASI_TIDAK_DIKENAL', 'Operasi harus rename atau replace-reference.') };
        }
        try {
            return {
                novelTitle: request.novelTitle,
                operation: request.operation,
                source: usage.parseAssetPath(request.source).join('/'),
                target: usage.parseAssetPath(request.target).join('/')
            };
        } catch (error) {
            return { rejection: rejected(error.code || 'PATH_ASET_TIDAK_SAH', error.message) };
        }
    }

    /**
     * Rencana dari disk saat ini. Cuma membaca.
     * @param {{novelTitle:string, operation:'rename'|'replace-reference', source:string, target:string}} request
     */
    async function preview(request) {
        const req = parseRequest(request);
        if (req.rejection) return req.rejection;
        const snapshot = await readSnapshot(req.novelTitle, [req.source, req.target]);
        if (!snapshot.success) return snapshot;
        return planner.planAssetReferenceChange(snapshot, req);
    }

    /**
     * Pemeriksaan ulang baca-saja: susun rencana segar dari disk dan bandingkan.
     * Basi bila planId berbeda (planId mencakup basis dan seluruh isi rencana) atau
     * rencana yang diserahkan tidak utuh. Yang boleh dipakai sesudahnya cuma
     * `plan` segar di jawaban ini, bukan objek yang dikirim balik pemanggil.
     */
    async function recheck(plan) {
        if (!plan || typeof plan !== 'object' || plan.success !== true
            || plan.formatVersion !== planner.PLAN_FORMAT_VERSION || !plan.request || typeof plan.planId !== 'string') {
            return rejected('RENCANA_TIDAK_SAH', 'Rencana tidak dikenali.');
        }
        let intact;
        try {
            intact = planner.computePlanId(plan) === plan.planId;
        } catch (_) {
            intact = false;
        }
        const fresh = await preview(plan.request);
        if (!fresh.success) {
            return { success: true, stale: true, reasons: [{ code: fresh.code, message: fresh.message }], plan: null };
        }
        const reasons = planner.compareBasis(plan, fresh);
        if (!intact) reasons.unshift({ code: 'RENCANA_TIDAK_UTUH', message: 'Isi rencana tidak cocok dengan planId-nya.' });
        const stale = !intact || fresh.planId !== plan.planId;
        if (stale && reasons.length === 0) {
            reasons.push({ code: 'RENCANA_BERUBAH', message: 'Rencana yang disusun ulang berbeda dari rencana sebelumnya.' });
        }
        return { success: true, stale, reasons: stale ? reasons : [], plan: fresh };
    }

    return Object.freeze({ readSnapshot, preview, recheck });
}

module.exports = { SNAPSHOT_FORMAT_VERSION, MEDIA_EXTENSIONS, createAssetReferencePlanService };
