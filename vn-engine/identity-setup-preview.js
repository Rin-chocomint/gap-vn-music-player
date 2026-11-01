// ============================================================================
// Pratinjau penyiapan identitas chapter lama (VN-05 C6). BACA-SAJA.
//
// Chapter tanpa entryId ditahan C5 dengan pesan "butuh penyiapan identitas".
// Berkas ini memberi kreator rencana yang bisa ditinjau, bukan tombol yang
// menulis. Dua potong, dan pembagiannya mengikuti C4/C5:
//
//   1. Layanan baca, dirakit chapter-services.js dengan koordinator yang SAMA
//      dengan writer dokumen, executor rename, dan overlayStore. Resolver chapter
//      produk, batas akar fisik, lock chapter, gerbang transaksi tertunda, dan
//      containment fisik dipakai persis seperti translation-overlay-store.js.
//   2. Pintu IPC editor yang menjalankan planIdentityMigration (paket A) atas
//      bahan itu, lalu mengirim PROYEKSI rencananya ke renderer. Kandidat naskah
//      utuh, path, dan revisi penuh tidak pernah keluar dari main.
//
// Yang sengaja TIDAK ada: penulisan apa pun, backup, executor, tiket/handle tulis,
// dan aturan id baru. Id calon lahir dari generator paket A dan cuma hidup di
// memori main. Kebutuhan tahap apply dicatat di KONTRAK-IDENTITAS-VN.md bagian 11.
//
// Penerapan (VN-05 C7, identity-setup-apply.js) memakai pembaca dan penyusun yang
// SAMA dari berkas ini, bukan salinannya. Dua tambahan untuknya sengaja opt-in
// supaya pratinjau tetap membaca persis yang dulu dibacanya: pembacaan di bawah
// lock yang sudah dipegang executor, dan indeks chapterId saudara.
// ============================================================================

const fs = require('fs');
const crypto = require('crypto');
const { resolveNovelChapterPath, resolvePathWithinRoot, isPathSafe, isSamePath } = require('./path-utils');
const { realPathSoFar } = require('./chapter-coordinator');
const { validateScript } = require('./schema-validator');
const { planIdentityMigration } = require('./identity-migrator');
const {
    ENTRY_ID_FIELD,
    isValidEntryId,
    validateChapterIdentity,
    validateProjectIdentity,
    validateProjectIdentitySet
} = require('./story-identity');

const SCRIPT_FILE = 'script.json';
const CHAPTER_META_FILE = 'chapter-meta.json';
const PROJECT_META_FILE = 'novel-meta.json';
// Dibandingkan huruf kecil, sama dengan resolveNovelChapterPath: `sidestories/x`
// tetap side story yang sama dengan `SideStories/x`.
const SIDE_STORIES_FOLDER = 'sidestories';
// Pola yang sama dengan `i18n:list-languages` di novel-crud.js: hanya nama ini yang
// dibaca runtime sebagai terjemahan legacy.
const TRANSLATION_FILE_PATTERN = /^script\.([a-z]{2,5})\.json$/;
// Mirip terjemahan tapi bukan nama kanonik, mis. `script.EN.json`. Di Windows berkas
// itu TETAP terbuka saat runtime meminta `script.en.json`, karena filesystem-nya
// tidak peka huruf besar-kecil. Melewatkannya berarti rencana diam-diam memotong
// himpunan terjemahan yang benar-benar dipakai pemain.
const TRANSLATION_LIKE_PATTERN = /^script\.([^.]+)\.json$/i;
const LANGUAGE_CODE_PATTERN = /^[a-z]{2,5}$/;

const MAX_ENTRY_ROWS = 400;
const MAX_LISTED_ISSUES = 60;
const SUMMARY_LENGTH = 80;
// Satu rencana per frame editor, dan cuma beberapa frame. Rencana yang tak pernah
// diterapkan tidak boleh menumpuk selama aplikasi terbuka.
const MAX_RETAINED_PREVIEWS = 4;

function problem(code, message, extra) {
    return Object.assign({ severity: 'error', code, message }, extra || {});
}

function warning(code, message, extra) {
    return Object.assign({ severity: 'warning', code, message }, extra || {});
}

function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function byteRevision(bytes) {
    return crypto.createHash('sha256').update(bytes).digest('hex');
}

// Semantik yang sama dengan readDocument di translation-overlay-store.js. ENOENT
// berarti belum ada; kegagalan baca LAIN dilempar, karena "ada tapi tak terbaca"
// tidak boleh berubah menjadi "belum ada" lalu direncanakan dibuat baru.
function readDocument(filePath) {
    let bytes;
    try {
        bytes = fs.readFileSync(filePath);
    } catch (error) {
        if (error && error.code === 'ENOENT') return { exists: false, bytes: null, revision: null };
        throw error;
    }
    return { exists: true, bytes, revision: byteRevision(bytes) };
}

// ============================================================================
// 1. LAYANAN BACA
// ============================================================================

/**
 * @param {object} options
 * @param {string} options.visualNovelsRoot akar novel, dari perakit yang dipercaya
 * @param {object} options.coordinator koordinator chapter yang SAMA dengan writer
 *   dokumen dan executor rename (lihat chapter-services.js). Wajib.
 */
function createIdentitySetupReader(options) {
    const opts = options || {};
    const visualNovelsRoot = opts.visualNovelsRoot;
    const coordinator = opts.coordinator;

    if (!visualNovelsRoot) {
        throw new Error('createIdentitySetupReader: visualNovelsRoot wajib dioper perakitan engine.');
    }
    if (!coordinator || typeof coordinator.chapterKey !== 'function'
        || typeof coordinator.acquire !== 'function'
        || typeof coordinator.pendingFor !== 'function') {
        throw new Error('createIdentitySetupReader: coordinator wajib dioper perakitan engine ' +
            '(lihat vn-engine/chapter-services.js).');
    }

    // Batas akar fisik, kebijakan yang sama dengan rootProblem di overlayStore:
    // leksikal DAN realpath terhadap realpath akar. Novel ikut diukur, bukan cuma
    // chapter, karena novel-meta.json dibaca dari foldernya.
    function insideRoot(target) {
        if (!isPathSafe(target, visualNovelsRoot)) return false;
        try {
            return isPathSafe(realPathSoFar(fs, target), realPathSoFar(fs, visualNovelsRoot));
        } catch (_) {
            return false;
        }
    }

    function physicallyWithin(target, realBase) {
        try {
            return isPathSafe(realPathSoFar(fs, target), realBase);
        } catch (_) {
            return false;
        }
    }

    function pendingProblem(pending, issues) {
        if (!pending.ok) {
            (pending.issues || []).filter(item => item && item.severity === 'error')
                .forEach(item => issues.push(item));
            issues.push(problem('ARTEFAK_TIDAK_DAPAT_DIPERIKSA',
                'Keadaan transaksi chapter ini tidak dapat dipastikan, jadi pratinjaunya ditahan.'));
            return true;
        }
        if (pending.blocking.length > 0) {
            const ids = pending.blocking.map(item => item.transactionId).filter(Boolean);
            issues.push(problem('CHAPTER_MENUNGGU_RECOVERY',
                'Chapter masih menunggu pemulihan transaksi' + (ids.length ? ' (' + ids.join(', ') + ')' : '') +
                '. Isinya bisa saja berhenti di tengah perubahan, jadi pratinjau tidak disusun darinya.',
                { pending: ids }));
            return true;
        }
        return false;
    }

    // Bentrok id novel didiagnosis, BUKAN diperbaiki (KONTRAK-IDENTITAS-VN 1). Salinan
    // folder novel yang dibuat kreator sendiri wajar membawa id yang sama, dan yang
    // satunya bisa saja backup. Rencana tidak memberi id baru untuk menyembunyikan itu.
    // Alias (junction) ke folder novel yang sama bukan salinan, jadi dilewati.
    //
    // Pemindaian saudara tunduk pada batas fisik yang sama dengan bahan chapter:
    // folder saudara diukur terhadap realpath akar, novel-meta.json-nya terhadap
    // realpath foldernya, dan keduanya SEBELUM berkas dibuka. Junction "Alias" di
    // akar yang menunjuk ke luar tetap tampak sah secara leksikal. Kalau lolos, isi
    // asing ikut dibaca dan ikut menentukan ada-tidaknya bentrok. Realpath yang gagal
    // juga bukan izin membaca; yang jujur adalah mengaku belum memeriksa folder itu.
    function projectIdConflicts(storyTitle, realNovel, projectMeta) {
        const identity = validateProjectIdentity(projectMeta);
        if (!identity.projectId) return [];
        const issues = [];
        const unverified = (name, reason) => warning('KEUNIKAN_ID_NOVEL_TIDAK_TERPASTIKAN',
            reason + ', jadi keunikan identitas novel ini terhadapnya belum dipastikan.',
            { scope: 'project', novel: name });
        let names;
        let realRoot;
        try {
            names = fs.readdirSync(visualNovelsRoot);
            realRoot = realPathSoFar(fs, visualNovelsRoot);
        } catch (error) {
            return [warning('KEUNIKAN_ID_NOVEL_TIDAK_TERPASTIKAN',
                'Daftar novel lain tidak dapat dibaca, jadi keunikan identitas novel ini belum dipastikan: ' +
                error.message + '.', { scope: 'project' })];
        }
        const sameId = [];
        names.slice().sort().forEach((name) => {
            let dir;
            let metaPath;
            try {
                dir = resolvePathWithinRoot(visualNovelsRoot, name);
                metaPath = resolvePathWithinRoot(dir, PROJECT_META_FILE);
            } catch (_) {
                return;
            }
            let realDir;
            try {
                realDir = realPathSoFar(fs, dir);
            } catch (error) {
                issues.push(unverified(name, 'Lokasi fisik folder "' + name + '" tidak dapat dipastikan (' +
                    error.message + '), jadi novel-meta.json di dalamnya tidak dibaca'));
                return;
            }
            if (isSamePath(realDir, realNovel)) return;
            if (!isPathSafe(realDir, realRoot)) {
                issues.push(unverified(name, 'Folder "' + name + '" menunjuk ke luar akar novel ' +
                    '(symlink/junction), jadi novel-meta.json di dalamnya tidak dibaca'));
                return;
            }
            let realMeta;
            try {
                realMeta = realPathSoFar(fs, metaPath);
            } catch (error) {
                if (error && error.code === 'ENOTDIR') return;
                issues.push(unverified(name, 'Lokasi fisik novel-meta.json milik "' + name + '" tidak dapat ' +
                    'dipastikan (' + error.message + '), jadi berkas itu tidak dibaca'));
                return;
            }
            if (!isPathSafe(realMeta, realDir)) {
                issues.push(unverified(name, 'novel-meta.json milik "' + name + '" menunjuk ke luar foldernya ' +
                    '(symlink/junction), jadi berkas itu tidak dibaca'));
                return;
            }
            let doc;
            try {
                doc = readDocument(metaPath);
            } catch (error) {
                if (error && error.code === 'ENOTDIR') return;
                issues.push(unverified(name, 'novel-meta.json milik "' + name + '" tidak dapat dibaca'));
                return;
            }
            if (!doc.exists) return;
            let meta;
            try {
                meta = JSON.parse(doc.bytes.toString('utf8'));
            } catch (_) {
                issues.push(unverified(name, 'novel-meta.json milik "' + name + '" bukan JSON yang sah'));
                return;
            }
            // Alasan yang sama dengan indeks chapterId di bawah: berkas yang ada tetapi
            // bukan objek, atau id-nya rusak, bukan novel legacy tanpa id. Id-nya tidak
            // terbaca, jadi belum terbukti berbeda.
            if (validateProjectIdentity(meta).status === 'invalid') {
                issues.push(unverified(name, 'novel-meta.json milik "' + name + '" ada tetapi isinya bukan objek ' +
                    'atau identitasnya tidak sah'));
                return;
            }
            if (meta.id === identity.projectId) sameId.push({ title: name, meta });
        });
        if (sameId.length > 0) {
            validateProjectIdentitySet([{ title: storyTitle, meta: projectMeta }].concat(sameId)).issues
                .filter(item => item.code === 'PROYEK_ID_BENTROK')
                .forEach(item => issues.push(Object.assign({ scope: 'project' }, item)));
        }
        return issues;
    }

    // chapterId milik chapter LAIN di novel yang sama, termasuk SideStories/<nama>.
    // Cuma dibaca bila diminta (penerapan C7); pratinjau C6 tidak memintanya.
    //
    // Batas fisiknya sama dengan pemindaian novel saudara di atas: folder diukur
    // terhadap realpath akar, chapter-meta.json terhadap realpath foldernya, dan
    // keduanya sebelum berkas dibuka. Folder fisik yang sama dihitung sekali. Alias
    // ke chapter ini sendiri bukan chapter kedua yang memakai id yang sama, dan alias
    // ke chapter lain jangan sampai melaporkan satu bentrok dua kali.
    //
    // Yang tidak dapat dipastikan (realpath gagal, keluar akar, berkas rusak atau tak
    // terbaca) dilaporkan per folder sebagai peringatan. Penerapan yang menolaknya,
    // bukan pembaca ini: id yang tidak terbaca belum tentu bentrok, tetapi juga belum
    // terbukti tidak.
    function chapterIdIndex(novelDir, chapterKey) {
        const entries = [];
        const issues = [];
        const unverified = (name, reason) => warning('KEUNIKAN_ID_CHAPTER_TIDAK_TERPASTIKAN',
            reason + ', jadi keunikan identitas chapter ini terhadapnya belum dipastikan.',
            { scope: 'chapter', chapter: name });
        let realRoot;
        let names;
        try {
            realRoot = realPathSoFar(fs, visualNovelsRoot);
            names = fs.readdirSync(novelDir);
        } catch (error) {
            issues.push(unverified('(novel)', 'Daftar chapter novel ini tidak dapat dibaca (' + error.message + ')'));
            return { entries, issues };
        }
        const seen = new Set([chapterKey]);

        const visit = (name, dir) => {
            let realDir;
            let key;
            try {
                realDir = realPathSoFar(fs, dir);
                key = coordinator.chapterKey(dir);
            } catch (error) {
                issues.push(unverified(name, 'Lokasi fisik folder "' + name + '" tidak dapat dipastikan (' +
                    error.message + '), jadi chapter-meta.json di dalamnya tidak dibaca'));
                return;
            }
            if (seen.has(key)) return;
            seen.add(key);
            if (!isPathSafe(realDir, realRoot)) {
                issues.push(unverified(name, 'Folder "' + name + '" menunjuk ke luar akar novel ' +
                    '(symlink/junction), jadi chapter-meta.json di dalamnya tidak dibaca'));
                return;
            }
            let isDirectory;
            try {
                isDirectory = fs.statSync(realDir).isDirectory();
            } catch (error) {
                issues.push(unverified(name, 'Folder "' + name + '" tidak dapat diperiksa (' + error.message + ')'));
                return;
            }
            if (!isDirectory) return;
            let metaPath;
            let realMeta;
            try {
                metaPath = resolvePathWithinRoot(dir, CHAPTER_META_FILE);
                realMeta = realPathSoFar(fs, metaPath);
            } catch (error) {
                issues.push(unverified(name, 'Lokasi fisik chapter-meta.json milik "' + name + '" tidak dapat ' +
                    'dipastikan (' + error.message + '), jadi berkas itu tidak dibaca'));
                return;
            }
            if (!isPathSafe(realMeta, realDir)) {
                issues.push(unverified(name, 'chapter-meta.json milik "' + name + '" menunjuk ke luar foldernya ' +
                    '(symlink/junction), jadi berkas itu tidak dibaca'));
                return;
            }
            let doc;
            try {
                doc = readDocument(metaPath);
            } catch (_) {
                issues.push(unverified(name, 'chapter-meta.json milik "' + name + '" tidak dapat dibaca'));
                return;
            }
            if (!doc.exists) return;
            let meta;
            try {
                meta = JSON.parse(doc.bytes.toString('utf8'));
            } catch (_) {
                issues.push(unverified(name, 'chapter-meta.json milik "' + name + '" bukan JSON yang sah'));
                return;
            }
            // Berkas yang ADA tetapi berisi null bukan chapter legacy. validateChapterIdentity
            // sengaja membaca null sebagai "belum ada" (itulah keadaan chapter tanpa berkas),
            // jadi bentuknya diperiksa di sini lebih dulu. Lolos dari JSON.parse juga bukan
            // bukti metadata sah: array, angka, atau chapterId rusak berarti identitas
            // chapter itu tidak terbaca, dan id yang tidak terbaca belum terbukti berbeda.
            // Versi lebih baru tetap dihitung: chapterId-nya boleh dibaca (writable cuma
            // urusan penulisnya), dan justru harus ikut diperiksa bentroknya.
            if (!isPlainObject(meta)) {
                issues.push(unverified(name, 'chapter-meta.json milik "' + name + '" ada tetapi isinya bukan objek'));
                return;
            }
            const identity = validateChapterIdentity(meta);
            if (!identity.valid) {
                issues.push(unverified(name, 'chapter-meta.json milik "' + name + '" ada tetapi identitasnya tidak ' +
                    'sah (' + identity.issues.filter(item => item.severity === 'error').map(item => item.code)
                    .join(', ') + ')'));
                return;
            }
            if (identity.chapterId) entries.push({ chapter: name, chapterId: identity.chapterId, meta });
        };

        names.slice().sort().forEach((name) => {
            let dir;
            try {
                dir = resolvePathWithinRoot(novelDir, name);
            } catch (_) {
                return;
            }
            if (name.toLowerCase() !== SIDE_STORIES_FOLDER) {
                visit(name, dir);
                return;
            }
            // Folder side story sendiri bukan chapter; isinya yang chapter.
            let children;
            try {
                if (!isPathSafe(realPathSoFar(fs, dir), realRoot)) {
                    issues.push(unverified(name, 'Folder "' + name + '" menunjuk ke luar akar novel ' +
                        '(symlink/junction), jadi side story di dalamnya tidak diperiksa'));
                    return;
                }
                children = fs.readdirSync(dir);
            } catch (error) {
                if (error && error.code === 'ENOTDIR') return;
                issues.push(unverified(name, 'Isi folder "' + name + '" tidak dapat didaftar (' + error.message + ')'));
                return;
            }
            children.slice().sort().forEach((child) => {
                let childDir;
                try {
                    childDir = resolvePathWithinRoot(dir, child);
                } catch (_) {
                    return;
                }
                visit(name + '/' + child, childDir);
            });
        });
        return { entries, issues };
    }

    /**
     * Baca seluruh bahan identitas satu chapter: script.json, SEMUA
     * script.<lang>.json, chapter-meta.json, dan novel-meta.json milik novelnya.
     *
     * `ok: false` cuma untuk gerbang (lokasi, lock, transaksi tertunda, akar,
     * containment). Berkas yang gagal dibaca atau rusak tetap `ok: true` dengan
     * keadaannya disebut per berkas dan issue error: pemanggil wajib menolak
     * merencanakan, bukan menganggap berkas itu tidak ada.
     *
     * @param {{storyTitle:string, chapter:string}} request
     * @param {{heldLock?:{key:string}, includeChapterIndex?:boolean}} [options]
     *   `heldLock` untuk pemanggil yang SUDAH memegang lock chapter ini lewat
     *   koordinator yang sama (pemeriksaan ulang di dalam penerapan identitas).
     *   `includeChapterIndex` menambahkan chapterId chapter lain di novel ini.
     */
    function readChapterMaterial(request, options) {
        const req = request || {};
        const readOpts = options || {};
        const issues = [];

        let located;
        try {
            located = resolveNovelChapterPath(visualNovelsRoot, req.storyTitle, req.chapter);
        } catch (error) {
            issues.push(problem(error.code || 'LOKASI_CHAPTER_TIDAK_SAH', error.message));
            return { ok: false, issues };
        }
        const { novelDir, chapterDir } = located;
        if (!chapterDir) {
            issues.push(problem('LOKASI_CHAPTER_TIDAK_SAH', 'Nama chapter tidak valid.'));
            return { ok: false, issues };
        }

        const chapterKey = coordinator.chapterKey(chapterDir);
        // Lock chapter yang SAMA dengan writer dokumen, executor rename, dan simpan
        // overlay. Selama chapter dipegang operasi lain, isinya bisa berpindah di
        // tengah, dan rencana yang disusun dari keadaan itu menunjuk byte yang tak
        // pernah ada utuh di disk. Dilepas di finally pada SETIAP jalur keluar.
        //
        // Lock yang dibawa pemanggil harus lock chapter INI yang memang sedang
        // dipegang. Kunci chapter lain, atau lock yang sudah dilepas, bukan izin
        // membaca tanpa mengambil lock sendiri. Yang ditanyakan lease-nya, bukan
        // isBusy(): chapter tetap "sibuk" selama novelnya dipegang operasi lain,
        // walau lease titipan ini sendiri sudah lama dilepas.
        let lock = null;
        if (readOpts.heldLock) {
            if (readOpts.heldLock.key !== chapterKey || typeof coordinator.isHeld !== 'function'
                || !coordinator.isHeld(readOpts.heldLock)) {
                issues.push(problem('LOCK_BUKAN_MILIK_CHAPTER_INI',
                    'Pembacaan ini membawa lock yang bukan lock chapter ini, jadi tidak ada yang dibaca.'));
                return { ok: false, issues };
            }
        } else {
            lock = coordinator.acquire(chapterKey);
            if (!lock) {
                issues.push(problem('CHAPTER_SEDANG_DIPAKAI',
                    'Chapter sedang dipegang operasi lain pada layanan yang sama. Tunggu operasi itu selesai, ' +
                    'lalu baca ulang pratinjaunya.'));
                return { ok: false, issues };
            }
        }
        try {
            if (!insideRoot(chapterDir) || !insideRoot(novelDir)) {
                issues.push(problem('CHAPTER_DI_LUAR_ROOT',
                    'Folder chapter atau novel berada di luar akar novel setelah tautan filesystem ' +
                    'diperhitungkan, jadi pratinjaunya ditolak.', { field: 'chapter' }));
                return { ok: false, issues };
            }
            if (pendingProblem(coordinator.pendingFor(chapterKey), issues)) return { ok: false, issues };

            const realChapter = realPathSoFar(fs, chapterDir);
            const realNovel = realPathSoFar(fs, novelDir);

            let names;
            try {
                names = fs.readdirSync(chapterDir);
            } catch (error) {
                if (error && error.code === 'ENOENT') {
                    issues.push(problem('CHAPTER_TIDAK_ADA', 'Folder chapter ini tidak ditemukan.'));
                } else {
                    issues.push(problem('CHAPTER_TIDAK_DAPAT_DIDAFTAR',
                        'Isi folder chapter tidak dapat didaftar, jadi himpunan terjemahannya tidak dapat ' +
                        'dipastikan: ' + error.message));
                }
                return { ok: false, issues };
            }

            const targets = [
                { file: SCRIPT_FILE, kind: 'script', path: resolvePathWithinRoot(chapterDir, SCRIPT_FILE) }
            ];
            const ignoredFiles = [];
            names.slice().sort().forEach((name) => {
                if (name === SCRIPT_FILE) return;
                const exact = TRANSLATION_FILE_PATTERN.exec(name);
                if (exact) {
                    targets.push({ file: name, kind: 'translation', lang: exact[1],
                        path: resolvePathWithinRoot(chapterDir, name) });
                    return;
                }
                const like = TRANSLATION_LIKE_PATTERN.exec(name);
                if (!like) return;
                if (LANGUAGE_CODE_PATTERN.test(like[1].toLowerCase())) {
                    issues.push(problem('TERJEMAHAN_NAMA_TIDAK_KANONIK',
                        '"' + name + '" tampak seperti terjemahan "' + like[1].toLowerCase() + '" tetapi namanya ' +
                        'tidak kanonik. Di Windows berkas ini tetap dibaca untuk bahasa itu, jadi rencana tidak ' +
                        'dapat memastikan berkas mana yang dipakai pemain. Ganti namanya menjadi huruf kecil.',
                        { scope: 'translation', file: name }));
                } else {
                    ignoredFiles.push(name);
                }
            });
            targets.push({ file: CHAPTER_META_FILE, kind: 'chapter-meta',
                path: resolvePathWithinRoot(chapterDir, CHAPTER_META_FILE) });
            targets.push({ file: PROJECT_META_FILE, kind: 'project-meta',
                path: resolvePathWithinRoot(novelDir, PROJECT_META_FILE) });

            // Containment SEBELUM berkas mana pun dibuka. script.<lang>.json atau
            // chapter-meta.json yang berupa symlink ke luar chapter tidak boleh menjadi
            // jalan membaca isi asing sebagai bagian rencana chapter ini.
            for (const target of targets) {
                const base = target.kind === 'project-meta' ? realNovel : realChapter;
                if (!physicallyWithin(target.path, base)) {
                    issues.push(problem('LOKASI_BERKAS_DI_LUAR_FOLDER',
                        '"' + target.file + '" menunjuk ke luar folder ' +
                        (target.kind === 'project-meta' ? 'novel' : 'chapter') + ' (symlink/junction), jadi ' +
                        'pratinjaunya ditolak.', { file: target.file }));
                    return { ok: false, issues };
                }
            }

            const files = [];
            const documents = { script: undefined, translations: {}, chapterMeta: undefined, projectMeta: undefined };
            const scopes = { script: 'script', translation: 'translation', 'chapter-meta': 'chapter',
                'project-meta': 'project' };
            const labels = {
                script: { absent: 'SUMBER_TIDAK_ADA', unreadable: 'SUMBER_TIDAK_TERBACA', corrupt: 'SUMBER_RUSAK' },
                translation: { absent: 'TERJEMAHAN_HILANG_SAAT_DIBACA', unreadable: 'TERJEMAHAN_TIDAK_TERBACA',
                    corrupt: 'TERJEMAHAN_RUSAK' },
                'chapter-meta': { unreadable: 'CHAPTER_META_TIDAK_TERBACA', corrupt: 'CHAPTER_META_RUSAK' },
                'project-meta': { unreadable: 'NOVEL_META_TIDAK_TERBACA', corrupt: 'NOVEL_META_RUSAK' }
            };

            targets.forEach((target) => {
                const record = { file: target.file, kind: target.kind, lang: target.lang || null,
                    state: 'absent', revision: null };
                files.push(record);
                const codes = labels[target.kind];
                const scope = { scope: scopes[target.kind], file: target.file };
                if (target.lang) scope.lang = target.lang;
                let doc;
                try {
                    doc = readDocument(target.path);
                } catch (error) {
                    record.state = 'unreadable';
                    issues.push(problem(codes.unreadable,
                        '"' + target.file + '" ada tetapi tidak dapat dibaca: ' + error.message, scope));
                    return;
                }
                if (!doc.exists) {
                    // Sumber yang tidak ada adalah kegagalan, bukan naskah kosong. Terjemahan
                    // yang terdaftar lalu lenyap saat dibaca juga: himpunan bahasanya baru saja
                    // berubah di bawah pembacaan ini.
                    if (target.kind === 'script') {
                        issues.push(problem(codes.absent, 'Chapter belum punya script.json sumber.', scope));
                    } else if (target.kind === 'translation') {
                        issues.push(problem(codes.absent, '"' + target.file + '" hilang saat dibaca. ' +
                            'Baca ulang pratinjaunya.', scope));
                    } else if (target.kind === 'project-meta') {
                        issues.push(warning('NOVEL_META_TIDAK_ADA', 'novel-meta.json tidak ada, jadi identitas ' +
                            'novel tidak termasuk rencana ini.', scope));
                    }
                    return;
                }
                record.revision = doc.revision;
                let parsed;
                try {
                    parsed = JSON.parse(doc.bytes.toString('utf8'));
                } catch (error) {
                    record.state = 'corrupt';
                    issues.push(problem(codes.corrupt,
                        '"' + target.file + '" bukan JSON yang sah: ' + error.message, scope));
                    return;
                }
                record.state = 'present';
                if (target.kind === 'script') documents.script = parsed;
                else if (target.kind === 'translation') documents.translations[target.lang] = parsed;
                else if (target.kind === 'chapter-meta') documents.chapterMeta = parsed;
                else documents.projectMeta = parsed;
            });

            const projectConflicts = isPlainObject(documents.projectMeta)
                ? projectIdConflicts(req.storyTitle, realNovel, documents.projectMeta) : [];

            const material = {
                ok: true, issues, files, documents, ignoredFiles, projectConflicts,
                // Identitas fisik chapter dan novelnya saat dibaca, dengan kunci
                // koordinator yang sama. Penerapan membandingkannya lagi di bawah lock.
                chapterKey,
                novelKey: coordinator.chapterKey(novelDir)
            };
            if (readOpts.includeChapterIndex) material.chapterIndex = chapterIdIndex(novelDir, chapterKey);
            return material;
        } finally {
            if (lock) lock.release();
        }
    }

    // Metadata yang ada tapi tak terbaca atau bukan JSON jadi null, bukan undefined.
    // Kontrak progress-identity membaca undefined sebagai "berkasnya tidak ada", dan
    // chapter yang chapterId-nya tersimpan di berkas rusak tidak boleh lolos sebagai
    // chapter legacy.
    function readMetaDocument(filePath, fileName, label, issues) {
        let doc;
        try {
            doc = readDocument(filePath);
        } catch (error) {
            issues.push(problem(label + '_TIDAK_TERBACA',
                '"' + fileName + '" ada tetapi tidak dapat dibaca: ' + error.message));
            return null;
        }
        if (!doc.exists) return undefined;
        try {
            return JSON.parse(doc.bytes.toString('utf8'));
        } catch (error) {
            issues.push(problem(label + '_RUSAK', '"' + fileName + '" bukan JSON yang sah: ' + error.message));
            return null;
        }
    }

    /**
     * Metadata identitas satu chapter untuk save dan seen runtime (VN-05 D2).
     *
     * Gerbangnya sama dengan readChapterMaterial (lokasi, lock, akar fisik,
     * transaksi tertunda, containment), tapi yang dibaca cuma chapter-meta.json dan
     * novel-meta.json, dan novel lain TIDAK dipindai. Memuat save atau mulai bermain
     * tidak boleh bergantung pada isi folder novel yang tidak dipilih pemain.
     *
     * `readScript(chapterDir)` dijalankan di bawah lock yang SAMA sesudah kedua
     * metadata terbaca. Naskah runtime dan metadatanya jadi satu potret terhadap
     * penulis yang memakai koordinator ini (penerapan ID menulis naskah dan
     * chapter-meta.json dalam satu transaksi). Dibaca terpisah, naskah tanpa ID bisa
     * terpasang dengan chapterId yang baru saja diterbitkan.
     *
     * @param {{storyTitle:string, chapter:string}} request
     * @param {{includeChapterIndex?:boolean, readScript?:function(string):*}} [options]
     * @returns {{ok:boolean, issues:Array, chapterDir?:string, projectMeta?:*, chapterMeta?:*,
     *   chapters?:Array<{chapter:string, meta:*}>, script?:*}} metadata undefined =
     *   berkas tidak ada, null = ada tapi tidak terbaca. `chapters` (bila diminta)
     *   memuat chapter ini sendiri, chapter lain yang ber-chapterId, dan chapter yang
     *   metadatanya tidak terpastikan sebagai `meta: null`.
     */
    function readProgressIdentity(request, options) {
        const req = request || {};
        const readOpts = options || {};
        const issues = [];

        let located;
        try {
            located = resolveNovelChapterPath(visualNovelsRoot, req.storyTitle, req.chapter);
        } catch (error) {
            issues.push(problem(error.code || 'LOKASI_CHAPTER_TIDAK_SAH', error.message));
            return { ok: false, issues };
        }
        const { novelDir, chapterDir } = located;
        if (!chapterDir) {
            issues.push(problem('LOKASI_CHAPTER_TIDAK_SAH', 'Nama chapter tidak valid.'));
            return { ok: false, issues };
        }

        const chapterKey = coordinator.chapterKey(chapterDir);
        const lock = coordinator.acquire(chapterKey);
        if (!lock) {
            issues.push(problem('CHAPTER_SEDANG_DIPAKAI',
                'Chapter sedang dipegang operasi lain, jadi identitasnya tidak dibaca saat ini.'));
            return { ok: false, issues };
        }
        try {
            if (!insideRoot(chapterDir) || !insideRoot(novelDir)) {
                issues.push(problem('CHAPTER_DI_LUAR_ROOT',
                    'Folder chapter atau novel berada di luar akar novel setelah tautan filesystem diperhitungkan.'));
                return { ok: false, issues };
            }
            if (pendingProblem(coordinator.pendingFor(chapterKey), issues)) return { ok: false, issues };

            const chapterMetaPath = resolvePathWithinRoot(chapterDir, CHAPTER_META_FILE);
            const projectMetaPath = resolvePathWithinRoot(novelDir, PROJECT_META_FILE);
            if (!physicallyWithin(chapterMetaPath, realPathSoFar(fs, chapterDir)) ||
                !physicallyWithin(projectMetaPath, realPathSoFar(fs, novelDir))) {
                issues.push(problem('LOKASI_BERKAS_DI_LUAR_FOLDER',
                    'Metadata identitas menunjuk ke luar foldernya (symlink/junction), jadi tidak dibaca.'));
                return { ok: false, issues };
            }

            const result = {
                ok: true, issues, chapterDir,
                projectMeta: readMetaDocument(projectMetaPath, PROJECT_META_FILE, 'NOVEL_META', issues),
                chapterMeta: readMetaDocument(chapterMetaPath, CHAPTER_META_FILE, 'CHAPTER_META', issues)
            };
            if (readOpts.includeChapterIndex) {
                const index = chapterIdIndex(novelDir, chapterKey);
                result.chapters = [{ chapter: req.chapter, meta: result.chapterMeta }]
                    .concat(index.entries.map(item => ({ chapter: item.chapter, meta: item.meta })))
                    .concat(index.issues.map(item => ({ chapter: item.chapter, meta: null })));
                index.issues.forEach(item => issues.push(item));
            }
            if (typeof readOpts.readScript === 'function') result.script = readOpts.readScript(chapterDir);
            return result;
        } finally {
            lock.release();
        }
    }

    /**
     * chapterId seluruh chapter di SATU novel, plus novel-meta.json-nya, untuk
     * menemukan chapter yang foldernya di-rename sejak save dibuat. Pemindainya
     * chapterIdIndex yang sama dengan penerapan C7, dengan batas fisik yang sama;
     * folder novel lain tidak dibaca. Tanpa lock: ini cuma petunjuk folder mana yang
     * dibaca ulang lewat readProgressIdentity, dan yang itu memegang lock.
     */
    function readNovelChapterIndex(storyTitle) {
        let located;
        try {
            located = resolveNovelChapterPath(visualNovelsRoot, storyTitle, '');
        } catch (error) {
            return { ok: false, entries: [], issues: [problem(error.code || 'LOKASI_NOVEL_TIDAK_SAH', error.message)] };
        }
        const { novelDir } = located;
        if (!insideRoot(novelDir)) {
            return { ok: false, entries: [], issues: [problem('NOVEL_DI_LUAR_ROOT',
                'Folder novel berada di luar akar novel setelah tautan filesystem diperhitungkan.')] };
        }
        const issues = [];
        const projectMetaPath = resolvePathWithinRoot(novelDir, PROJECT_META_FILE);
        const projectMeta = physicallyWithin(projectMetaPath, realPathSoFar(fs, novelDir))
            ? readMetaDocument(projectMetaPath, PROJECT_META_FILE, 'NOVEL_META', issues) : null;
        // Kunci null: tidak ada chapter yang dikecualikan dari daftar.
        const index = chapterIdIndex(novelDir, null);
        return { ok: true, projectMeta, entries: index.entries, issues: issues.concat(index.issues) };
    }

    return { readChapterMaterial, readProgressIdentity, readNovelChapterIndex };
}

// ============================================================================
// 2. RENCANA DAN PROYEKSINYA
// Yang dikirim ke renderer hanya string, angka, dan boolean. Renderer menaruh
// semuanya lewat textContent.
// ============================================================================

function listedIssues(issues) {
    return (issues || []).slice(0, MAX_LISTED_ISSUES).map(item => ({
        severity: item.severity === 'error' ? 'error' : 'warning',
        code: String(item.code || ''),
        message: String(item.message || ''),
        scope: typeof item.scope === 'string' ? item.scope : null,
        lang: typeof item.lang === 'string' ? item.lang : null,
        index: Number.isInteger(item.index) ? item.index : null
    }));
}

// Kesehatan naskah lewat validator produk, sebelum planner. Planner sengaja tidak
// memeriksanya (lihat kepala identity-migrator.js), dan terjemahan legacy dimuat
// runtime sebagai naskah utuh, jadi keduanya lewat gerbang yang sama dengan simpan
// editor. Satu dokumen yang gagal menahan SELURUH rencana: memotong himpunan
// dokumen supaya sisanya tampak aman berarti dasar dan terjemahan berakhir dengan
// identitas yang tidak lagi sejajar.
function shapeIssues(documents) {
    const issues = [];
    if (documents.script !== undefined) {
        validateScript(documents.script).issues
            .filter(item => item.severity === 'error')
            .forEach(item => issues.push(Object.assign({ scope: 'script' }, item)));
    }
    Object.keys(documents.translations).forEach((lang) => {
        validateScript(documents.translations[lang]).issues
            .filter(item => item.severity === 'error')
            .forEach(item => issues.push(Object.assign({ scope: 'translation', lang }, item, {
                message: 'Terjemahan "' + lang + '": ' + item.message
            })));
    });
    // `null` yang tersimpan di metadata bukan "berkas tidak ada". Planner membaca
    // null sebagai tidak disertakan, lalu akan merencanakan chapter-meta.json baru
    // di atas berkas yang sebenarnya ada.
    if (documents.chapterMeta !== undefined && !isPlainObject(documents.chapterMeta)) {
        issues.push(problem('CHAPTER_META_BUKAN_OBJEK', 'Isi chapter-meta.json bukan objek.', { scope: 'chapter' }));
    }
    if (documents.projectMeta !== undefined && !isPlainObject(documents.projectMeta)) {
        issues.push(problem('NOVEL_META_BUKAN_OBJEK', 'Isi novel-meta.json bukan objek.', { scope: 'project' }));
    }
    return issues;
}

function entrySummary(entry) {
    if (!isPlainObject(entry)) return '';
    let text = '';
    if (typeof entry.text === 'string') {
        text = (typeof entry.speaker === 'string' && entry.speaker ? entry.speaker + ': ' : '') + entry.text;
    } else if (typeof entry.name === 'string') {
        text = entry.name;
    } else if (typeof entry.target === 'string') {
        text = entry.target;
    }
    return text.length > SUMMARY_LENGTH ? text.slice(0, SUMMARY_LENGTH - 1) + '…' : text;
}

function composePreview(material) {
    const documents = material.documents;
    const issues = material.issues.concat(shapeIssues(documents));
    let plan = null;
    if (!issues.some(item => item.severity === 'error')) {
        plan = planIdentityMigration({
            script: documents.script,
            translations: documents.translations,
            chapterMeta: documents.chapterMeta,
            projectMeta: documents.projectMeta
        });
        plan.issues.forEach(item => issues.push(item));
    }

    const changes = plan ? plan.changes : [];
    const createdEntries = new Set(changes.filter(c => c.kind === 'ENTRY_ID_DIBUAT').map(c => c.index));
    const copiedByLang = {};
    changes.filter(c => c.kind === 'TERJEMAHAN_ID_DISALIN').forEach((c) => {
        copiedByLang[c.lang] = (copiedByLang[c.lang] || 0) + 1;
    });
    const hasIssue = (predicate) => issues.some(item => item.severity === 'error' && predicate(item));
    const changed = (kind) => changes.some(c => c.kind === kind);

    // --- Entri ---
    const sourceScript = Array.isArray(documents.script) ? documents.script : [];
    const shownScript = plan && plan.candidate && Array.isArray(plan.candidate.script)
        ? plan.candidate.script : sourceScript;
    let retained = 0;
    sourceScript.forEach((entry) => {
        if (isPlainObject(entry) && isValidEntryId(entry[ENTRY_ID_FIELD])) retained++;
    });
    const rows = shownScript.slice(0, MAX_ENTRY_ROWS).map((entry, index) => {
        const id = isPlainObject(entry) && typeof entry[ENTRY_ID_FIELD] === 'string' ? entry[ENTRY_ID_FIELD] : null;
        let origin = null;
        if (createdEntries.has(index)) origin = 'calon-baru';
        else if (id && isValidEntryId(id)) origin = 'dipertahankan';
        return {
            index,
            type: isPlainObject(entry) && typeof entry.type === 'string' ? entry.type : '',
            entryId: id,
            origin,
            summary: entrySummary(entry)
        };
    });

    // --- Berkas dan terjemahan ---
    const translations = [];
    const files = material.files.map((file) => {
        let action;
        if (file.state === 'unreadable' || file.state === 'corrupt') {
            action = 'tidak-dapat-dipakai';
        } else if (file.kind === 'project-meta' && file.state === 'absent') {
            action = 'tidak-ikut';
        } else if (!plan) {
            action = 'belum-diperiksa';
        } else if (file.kind === 'script') {
            if (hasIssue(item => item.scope === 'script')) action = 'ditolak';
            else action = createdEntries.size > 0 ? 'diubah' : 'tetap';
        } else if (!plan.candidate) {
            // Planner berhenti di naskah dasar (mis. entryId bentrok), jadi berkas
            // lain memang belum dinilai sama sekali.
            action = 'belum-diperiksa';
        } else if (file.kind === 'translation') {
            if (plan.candidate.translations[file.lang]) action = copiedByLang[file.lang] ? 'diubah' : 'tetap';
            else action = 'ditolak';
        } else if (file.kind === 'chapter-meta') {
            if (changed('CHAPTER_ID_DIBUAT')) action = file.state === 'absent' ? 'dibuat' : 'diubah';
            else if (hasIssue(item => item.scope === 'chapter')) action = 'ditolak';
            else action = 'tetap';
        } else {
            if (changed('PROYEK_ID_DIBUAT')) action = 'diubah';
            else if (hasIssue(item => item.scope === 'project')) action = 'ditolak';
            else action = 'tetap';
        }
        if (file.kind === 'translation') {
            const count = Array.isArray(documents.translations[file.lang])
                ? documents.translations[file.lang].length : 0;
            translations.push({
                lang: file.lang,
                file: file.file,
                state: file.state,
                action,
                copied: copiedByLang[file.lang] || 0,
                retained: action === 'diubah' || action === 'tetap' ? count - (copiedByLang[file.lang] || 0) : 0
            });
        }
        return {
            file: file.file,
            kind: file.kind,
            lang: file.lang,
            state: file.state,
            revision: file.revision ? file.revision.slice(0, 12) : null,
            action
        };
    });

    // Bentrok id novel masuk SESUDAH aksi berkas dihitung. Ia menahan status rencana,
    // tetapi novel-meta.json memang tidak diubah: id-nya dipertahankan, bukan ditolak.
    material.projectConflicts.forEach(item => issues.push(item));

    // --- Identitas chapter dan novel ---
    // Mapping planner null begitu ada satu error, padahal kandidat chapter/novel
    // tetap bisa terbentuk. Id calon diambil dari kandidat, id lama dari validator.
    const candidate = plan && plan.candidate ? plan.candidate : null;
    const chapterFile = material.files.find(file => file.kind === 'chapter-meta');
    const projectFile = material.files.find(file => file.kind === 'project-meta');
    const chapterResult = isPlainObject(documents.chapterMeta) ? validateChapterIdentity(documents.chapterMeta) : null;
    const chapterId = candidate && candidate.chapterMeta && changed('CHAPTER_ID_DIBUAT')
        ? candidate.chapterMeta.chapterId : (chapterResult ? chapterResult.chapterId : null);
    const projectResult = isPlainObject(documents.projectMeta) ? validateProjectIdentity(documents.projectMeta) : null;
    const projectId = candidate && candidate.projectMeta && changed('PROYEK_ID_DIBUAT')
        ? candidate.projectMeta.id : (projectResult ? projectResult.projectId : null);

    const errorCount = issues.filter(item => item.severity === 'error').length;
    const status = !plan || errorCount > 0 ? 'tidak-aman' : plan.status;

    return {
        plan,
        // Daftar utuh, bukan yang dipotong untuk renderer. Penerapan C7 menilai
        // kesiapan dari seluruhnya.
        issues,
        revisions: material.files.reduce((acc, file) => { acc[file.file] = file.revision; return acc; }, {}),
        view: {
            applied: false,
            status,
            planned: !!plan,
            files,
            entries: {
                total: sourceScript.length,
                retained,
                created: createdEntries.size,
                rows,
                truncated: shownScript.length > MAX_ENTRY_ROWS
            },
            chapter: {
                state: chapterFile ? chapterFile.state : 'absent',
                chapterId: typeof chapterId === 'string' ? chapterId : null,
                origin: changed('CHAPTER_ID_DIBUAT') ? 'calon-baru'
                    : (chapterResult && chapterResult.chapterId ? 'dipertahankan' : null),
                // Berkas yang belum ada memang boleh dibuat; yang ada mengikuti izin
                // tulis validator, bukan ada-tidaknya chapterId.
                writable: chapterResult ? chapterResult.writable === true : (chapterFile && chapterFile.state === 'absent')
            },
            project: {
                state: projectFile ? projectFile.state : 'absent',
                included: isPlainObject(documents.projectMeta),
                projectId: typeof projectId === 'string' ? projectId : null,
                origin: changed('PROYEK_ID_DIBUAT') ? 'calon-baru'
                    : (projectResult && projectResult.projectId ? 'dipertahankan' : null)
            },
            translations,
            ignoredFiles: material.ignoredFiles.slice(0, MAX_LISTED_ISSUES),
            issues: listedIssues(issues.filter(item => item.severity === 'error')
                .concat(issues.filter(item => item.severity !== 'error'))),
            errorCount,
            warningCount: issues.length - errorCount
        }
    };
}

// ============================================================================
// 3. HANDLER
// ============================================================================

function failure(message, issues, extra) {
    return Object.assign({ success: false, message, issues: listedIssues(issues || []) }, extra || {});
}

function firstErrorMessage(issues, fallback) {
    const first = (issues || []).find(item => item && item.severity === 'error');
    return first && first.message ? first.message : fallback;
}

/**
 * @param {object} deps
 * @param {object} deps.ipcMain
 * @param {object|null} deps.identityReader layanan dari `createChapterServices()`,
 *   atau null kalau perakitannya gagal (handler tetap terpasang dan menjawab sebabnya)
 * @param {function(object):boolean} deps.isEditorSender penjaga pemanggil produk
 * @param {function():object} [deps.getMainWindow]
 */
function registerHandlers(deps) {
    const options = deps || {};
    const { ipcMain, identityReader, isEditorSender, getMainWindow } = options;
    if (!ipcMain || typeof ipcMain.handle !== 'function') {
        throw new Error('identity-setup-preview.registerHandlers: ipcMain wajib dioper perakitan engine.');
    }

    const senderGuard = typeof isEditorSender === 'function' ? isEditorSender : () => false;
    // Rencana terakhir per frame editor. Isinya kandidat dan revisi byte yang
    // dilihat kreator, dipegang supaya tahap apply kelak punya bahan yang persis
    // sama dengan yang ditinjau. Ini BUKAN tiket tulis: tidak ada handler yang
    // menerima previewId untuk menulis apa pun.
    const previews = new Map();
    let lifecycleAttached = false;

    const senderRejected = () => failure(
        'Permintaan ini tidak datang dari frame editor naskah utama, jadi tidak ada yang dibaca.',
        [problem('PEMANGGIL_BUKAN_EDITOR', 'Pengirim bukan frame utama halaman editor pada jendela utama.')]);

    function frameKey(event) {
        const sender = event && event.sender;
        const frame = event && event.senderFrame;
        if (!sender || !frame || frame.parent) return null;
        if (!Number.isInteger(sender.id)) return null;
        const routingId = Number.isInteger(frame.routingId) ? frame.routingId : 'main';
        return String(sender.id) + ':' + String(routingId);
    }

    function attachLifecycle() {
        if (lifecycleAttached || typeof getMainWindow !== 'function') return;
        let win;
        try { win = getMainWindow(); } catch (_) { return; }
        const contents = win && win.webContents;
        if (!contents || typeof contents.on !== 'function') return;
        lifecycleAttached = true;
        const releaseMainFrame = () => {
            const prefix = String(contents.id) + ':';
            [...previews.keys()].filter(key => key.indexOf(prefix) === 0).forEach(key => previews.delete(key));
        };
        contents.on('did-start-navigation', (_event, _url, _isInPlace, isMainFrame) => {
            if (isMainFrame !== false) releaseMainFrame();
        });
        contents.on('destroyed', releaseMainFrame);
    }
    attachLifecycle();

    function remember(key, record) {
        previews.delete(key);
        previews.set(key, record);
        while (previews.size > MAX_RETAINED_PREVIEWS) {
            previews.delete(previews.keys().next().value);
        }
    }

    ipcMain.handle('identity-setup:preview', (event, payload = {}) => {
        if (!senderGuard(event)) return senderRejected();
        const key = frameKey(event);
        if (!key) return senderRejected();
        attachLifecycle();
        // Rencana lama gugur LEBIH DULU, apa pun hasil pembacaan baru. Pembacaan
        // ulang yang gagal tidak boleh meninggalkan rencana lama yang masih dipegang.
        previews.delete(key);
        if (!identityReader) {
            return failure('Layanan pratinjau penyiapan ID belum siap pada perakitan aplikasi ini.',
                [problem('LAYANAN_PRATINJAU_TIDAK_TERPASANG', 'Layanan baca identitas chapter tidak tersedia.')]);
        }

        const storyTitle = typeof payload.storyTitle === 'string' ? payload.storyTitle : '';
        const chapter = typeof payload.chapterName === 'string' ? payload.chapterName : '';
        let material;
        try {
            material = identityReader.readChapterMaterial({ storyTitle, chapter });
        } catch (error) {
            return failure('Bahan chapter tidak dapat dibaca: ' + error.message,
                [problem('BAHAN_TIDAK_TERBACA', error.message)]);
        }
        if (!material || !material.ok) {
            const issues = (material && material.issues) || [];
            return failure(firstErrorMessage(issues, 'Chapter ini tidak dapat dibaca untuk pratinjau.'), issues);
        }

        const preview = composePreview(material);
        const id = crypto.randomBytes(12).toString('hex');
        remember(key, { id, storyTitle, chapter, plan: preview.plan, revisions: preview.revisions });
        return {
            success: true,
            preview: Object.assign({ previewId: id, storyTitle, chapterName: chapter }, preview.view)
        };
    });

    // Melepas rencana yang dipegang frame ini. previewId yang disebut tapi sudah
    // digantikan tidak melepas rencana yang lebih baru.
    ipcMain.handle('identity-setup:discard', (event, payload = {}) => {
        if (!senderGuard(event)) return senderRejected();
        const key = frameKey(event);
        const current = key ? previews.get(key) : null;
        const wanted = payload && typeof payload.previewId === 'string' ? payload.previewId : null;
        if (!current || (wanted && current.id !== wanted)) return { success: true, released: false };
        previews.delete(key);
        return { success: true, released: true };
    });
}

module.exports = {
    createIdentitySetupReader,
    composePreview,
    listedIssues,
    registerHandlers,
    MAX_ENTRY_ROWS,
    MAX_RETAINED_PREVIEWS
};
