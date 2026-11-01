// ============================================================================
// Translation Overlay Store (VN-05 C4): layanan filesystem yang membaca bahan
// sumber/overlay beserta revisi byte, dan menyimpan SATU overlay bahasa yang
// diberikan pemanggil ke `<chapter>/locales/<lang>.overlay.json`. Kontraknya ada
// di KONTRAK-LOCALIZATION-VN.md bagian 13.
//
// Ia merakit ulang potongan yang sudah ada, bukan membuat lapisan baru:
//
//   - resolver chapter produk (resolveNovelChapterPath) menentukan folder chapter,
//     termasuk bentuk SideStories, jadi pemanggil TIDAK pernah memberi path bebas,
//   - identitas fisik dan kepemilikan operasi dari koordinator yang SAMA dengan
//     writer dokumen dan executor rename (chapter-coordinator), jadi penahannya
//     benar-benar yang sama,
//   - validasi kandidat lewat importTranslation C3 apa adanya,
//   - commit lewat atomic-writer produk.
//
// Yang SENGAJA tidak ada di sini: IPC, UI, penerbit entryId, writer atomik kedua,
// jurnal/backup/migrasi lintas dokumen, endpoint konversi legacy, merge, maupun
// delete overlay. Ini satu operasi tulis satu berkas, bukan subsistem transaksi.
//
// Batas jujur yang tidak boleh diklaim lebih: gerbang tulisnya hash-then-rename,
// BUKAN compare-and-swap tingkat OS, dan koordinatornya per proses. Penulis
// eksternal yang tidak memakai layanan ini (editor teks, sync cloud, proses lain)
// tidak terlihat olehnya. Yang dijaminnya cuma peserta yang lewat layanan sama.
// ============================================================================

const fs = require('fs');
const crypto = require('crypto');
const { resolveNovelChapterPath, resolvePathWithinRoot, isPathSafe } = require('./path-utils');
const { atomicWriteFileSync } = require('./atomic-writer');
const { realPathSoFar } = require('./chapter-coordinator');
const { OVERLAY_DIR } = require('./chapter-script-reader');
const { LANGUAGE_CODE_PATTERN, importTranslation } = require('./translation-exchange');
const { validateOverlay } = require('./translation-overlay');

// Bahasa default diambil dari sentinel reader C2 (chapter-script-reader: `lang`
// bernilai 'default' memakai script.json sumber dan tidak pernah membaca overlay).
// Tidak ada "bahasa default per-novel" yang tersimpan; defaultnya global, yaitu
// naskah sumber itu sendiri. Karena itu overlay untuk 'default' tak pernah dibaca
// reader, dan memasangnya cuma meninggalkan berkas yatim. Layanan ini menolaknya
// eksplisit, bukan mengandalkan kebetulan bahwa pola bahasa menolak kata 7 huruf.
const DEFAULT_LANGUAGE = 'default';

// ============================================================================
// 1. REVISI BYTE DAN PEMBACAAN DOKUMEN
// Revisi di sini adalah sidik jari BYTE berkas (gerbang tulis), bukan
// sourceEntryHash C1 (bahan terjemahan). Keduanya memang beda pertanyaan; lihat
// KONTRAK bagian 4. Isi dan revisi WAJIB lahir dari Buffer yang sama: membaca dua
// kali membuka jendela tempat berkasnya berubah di antaranya, dan sesudah itu
// pemanggil memegang isi lama dengan revisi baru.
// ============================================================================

function byteRevision(bytes) {
    return crypto.createHash('sha256')
        .update(Buffer.isBuffer(bytes) ? bytes : Buffer.from(String(bytes), 'utf8'))
        .digest('hex');
}

// ENOENT = belum ada (revisi null, bentuk eksplisit). Kegagalan baca yang LAIN
// dilempar: ia bukan "belum ada" dan tidak boleh berubah menjadi izin membuat
// berkas baru di atas berkas yang sebenarnya ada tapi tak terbaca.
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
// 2. GERBANG REVISI
// Tiga keadaan yang harus dibedakan, dan menyamakan dua di antaranya adalah cara
// paling gampang kehilangan tulisan orang lain:
//   - field tidak disebut (undefined): pemanggil tidak ikut kontrak revisi,
//   - null: pemanggil menyatakan berkasnya BELUM ADA saat ia membaca,
//   - sidik jari: pemanggil menyebut versi yang benar-benar dibacanya.
// Tidak ada jalan "revisi tidak disebut berarti pakai yang terbaru": itu memberi
// payload basi izin yang baru diambil dari disk.
// ============================================================================

function revisionShapeInvalid(value) {
    if (value === null || value === undefined) return false;
    return typeof value !== 'string' || value === '';
}

function revisionConflict(requested, onDisk, context) {
    const field = context.field;
    const label = context.label;
    const mk = (code, message) => ({ severity: 'error', code, field, message });

    if (requested === undefined) {
        // Jangan diselaraskan dengan _masalahRevisi di novel-crud.js: yang itu
        // meloloskan undefined selama berkasnya belum ada, demi pemanggil editor
        // lama. Di sini undefined SELALU ditolak, target absent maupun present.
        // Cuma null yang menyatakan "belum ada"; field yang dibuang pemanggil
        // bukan pernyataan apa pun dan tidak boleh berubah jadi izin membuat berkas.
        return mk('REVISI_TIDAK_DISERTAKAN',
            'Permintaan tidak menyebut versi ' + label + ' yang dibacanya. Baca ulang dulu, lalu ulangi.');
    }
    if (revisionShapeInvalid(requested)) {
        return mk('REVISI_TIDAK_SAH',
            'Versi ' + label + ' yang disebut permintaan bukan sidik jari yang dapat dibaca.');
    }
    if (requested === null) {
        if (onDisk === null) return null;
        return mk('DOKUMEN_SUDAH_ADA',
            'Permintaan disusun dengan anggapan ' + label + ' belum ada, padahal sekarang sudah ada. ' +
            'Baca ulang dulu supaya isinya tidak tertimpa.');
    }
    // Berkas yang LENYAP ikut tertangkap: null bukan sidik jari yang disebut
    // pemanggil, jadi tetap dihitung berubah di luar layanan.
    if (requested !== onDisk) {
        return mk(context.changedCode,
            'Versi ' + label + ' yang dibaca sudah berubah di disk sejak dibaca. Baca ulang dulu, lalu ulangi.');
    }
    return null;
}

// ============================================================================
// 3. LAYANAN
// ============================================================================

/**
 * @param {object} options
 * @param {string} options.visualNovelsRoot akar novel, dari perakit yang dipercaya
 * @param {object} options.coordinator koordinator chapter yang SAMA dengan writer
 *   dokumen dan executor rename (lihat chapter-services.js). Wajib.
 */
function createTranslationOverlayStore(options) {
    const opts = options || {};
    const visualNovelsRoot = opts.visualNovelsRoot;
    const coordinator = opts.coordinator;

    if (!visualNovelsRoot) {
        throw new Error('createTranslationOverlayStore: visualNovelsRoot wajib dioper perakitan engine.');
    }
    // Koordinator wajib, dan sengaja tanpa nilai bawaan. Membuatnya sendiri di sini
    // akan terasa aman sambil diam-diam membatalkan gunanya: dua Set yang berbeda
    // tidak pernah menahan satu sama lain, jadi layanan ini akan merasa memegang
    // chapter yang sama dengan writer dokumen padahal tidak.
    if (!coordinator || typeof coordinator.chapterKey !== 'function'
        || typeof coordinator.acquire !== 'function'
        || typeof coordinator.pendingFor !== 'function') {
        throw new Error('createTranslationOverlayStore: coordinator wajib dioper perakitan ' +
            'engine (lihat vn-engine/chapter-services.js).');
    }

    // Pengikatan baca disimpan DI SINI, bukan dititipkan sebagai string ke pemanggil.
    // Dulu pembacaan mengembalikan chapterKey dan simpan menerimanya kembali sebagai
    // boundChapterKey. Tapi string itu bisa disunting pemanggil bareng storyTitle/
    // chapter, jadi "snapshot A" bisa menyetir tulisan ke B yang byte sumbernya
    // kebetulan identik: key B diketik ulang, dan key yang disunting cocok dengan
    // identitas B yang baru dihitung. Sama persis dengan batas snapshot yang sudah
    // ditutup di executor rename. Sekarang pembacaan sukses mencetak handle opak dan
    // layanan yang menyimpan owner fisik plus bahasa yang benar-benar dibaca; simpan
    // cuma membawa handle itu kembali. Owner/sasaran/bahasa datang dari catatan ini,
    // bukan dari field yang bisa diketik ulang.
    //
    // Retensi dibatasi: handle yang tak pernah berujung simpan dibuang begitu jumlahnya
    // lewat ambang (yang terlama dulu, Map menjaga urutan sisip), dan handle yang sudah
    // dipakai menulis dilepas saat itu juga. Ini bukan jurnal transaksi, cuma ingatan
    // pendek "pembacaan ini membaca chapter fisik yang mana".
    const readings = new Map();
    const MAX_READINGS = 512;

    function mintHandle(ownerKey, lang) {
        const handle = crypto.randomBytes(18).toString('hex');
        readings.set(handle, { ownerKey, lang });
        if (readings.size > MAX_READINGS) {
            readings.delete(readings.keys().next().value);
        }
        return handle;
    }

    // Validasi bahasa target. Default ditolak terpisah supaya diagnosisnya tepat,
    // bukan tersamar jadi "kode bahasa tidak sah".
    function validateTargetLanguage(lang, issues) {
        if (lang === DEFAULT_LANGUAGE) {
            issues.push({ severity: 'error', code: 'BAHASA_DEFAULT_BUKAN_OVERLAY', field: 'lang',
                message: 'Bahasa default ("' + DEFAULT_LANGUAGE + '") tidak dipasang sebagai overlay: ' +
                    'reader selalu memakai script.json sumber untuknya dan mengabaikan berkas overlay apa pun.' });
            return null;
        }
        if (typeof lang !== 'string' || !LANGUAGE_CODE_PATTERN.test(lang)) {
            issues.push({ severity: 'error', code: 'BAHASA_TIDAK_SAH', field: 'lang',
                message: 'Kode bahasa overlay tidak sah menurut aturan produk (dua sampai lima huruf kecil).' });
            return null;
        }
        return lang;
    }

    // Sasaran diturunkan dari novel/chapter + bahasa, lewat resolver produk. Semua
    // komponen masih lewat validatePathComponent di dalamnya, jadi title/chapter
    // tidak pernah menjadi path bebas. locales/<lang>.overlay.json sama persis
    // dengan lokasi yang dibaca reader C2.
    function resolveTargets(storyTitle, chapter, lang) {
        const { chapterDir } = resolveNovelChapterPath(visualNovelsRoot, storyTitle, chapter);
        if (!chapterDir) {
            const error = new Error('Nama chapter tidak valid.');
            error.code = 'LOKASI_CHAPTER_TIDAK_SAH';
            throw error;
        }
        return {
            chapterDir,
            localesDir: resolvePathWithinRoot(chapterDir, OVERLAY_DIR),
            overlayPath: resolvePathWithinRoot(chapterDir, OVERLAY_DIR, lang + '.overlay.json'),
            sourcePath: resolvePathWithinRoot(chapterDir, 'script.json')
        };
    }

    // Gerbang transaksi: jangan menyajikan/menimpa dokumen yang mungkin berhenti di
    // tengah transaksi. "Keadaannya tidak dapat dipastikan" BUKAN izin; transaksi
    // yang pemiliknya belum terbaca bisa saja milik chapter ini.
    function pendingProblem(pending, issues) {
        if (!pending.ok) {
            (pending.issues || []).filter(issue => issue && issue.severity === 'error')
                .forEach(issue => issues.push(issue));
            issues.push({ severity: 'error', code: 'ARTEFAK_TIDAK_DAPAT_DIPERIKSA',
                message: 'Keadaan transaksi chapter ini tidak dapat dipastikan, jadi operasinya ditahan.' });
            return true;
        }
        if (pending.blocking.length > 0) {
            const ids = pending.blocking.map(item => item.transactionId).filter(Boolean);
            issues.push({ severity: 'error', code: 'CHAPTER_MENUNGGU_RECOVERY',
                message: 'Chapter masih menunggu pemulihan transaksi' +
                    (ids.length ? ' (' + ids.join(', ') + ')' : '') + '. Selesaikan pemulihannya dulu.',
                pending: ids });
            return true;
        }
        return false;
    }

    // Pengikatan baca yang dibawa handle. Owner fisik dan bahasa diambil dari CATATAN
    // layanan (readings), bukan dari field yang bisa disunting pemanggil. Identitas
    // fisiknya diperiksa ULANG di sini: kunci yang baru dihitung dari sasaran sekarang
    // (freshKey) harus masih owner yang sama dengan yang dibaca, dan bahasanya sama.
    // Kalau tidak cocok berarti salah satu dari dua hal, dan keduanya ditolak sama:
    // alias/junction chapter berpindah sejak pembacaan, ATAU pemanggil mengarahkan
    // simpan ke chapter/bahasa lain yang tak pernah ia baca lewat handle ini. Alias
    // yang SAH (dua ejaan path yang realpath-nya sama) tetap lolos, karena kuncinya
    // identitas fisik, bukan ejaan.
    function bindingProblem(handle, freshKey, lang) {
        if (typeof handle !== 'string' || handle === '') {
            return { severity: 'error', code: 'IDENTITAS_CHAPTER_TIDAK_DISERTAKAN', field: 'handle',
                message: 'Permintaan simpan tidak membawa handle pembacaan. Baca ulang dulu, lalu ulangi.' };
        }
        const reading = readings.get(handle);
        if (!reading) {
            return { severity: 'error', code: 'IDENTITAS_CHAPTER_TIDAK_DISERTAKAN', field: 'handle',
                message: 'Handle pembacaan tidak dikenal layanan ini (sudah dipakai, dilepas, atau tak ' +
                    'pernah terbit). Baca ulang dulu, lalu ulangi.' };
        }
        if (reading.ownerKey !== freshKey || reading.lang !== lang) {
            return { severity: 'error', code: 'IDENTITAS_CHAPTER_BERUBAH', field: 'handle',
                message: 'Sasaran yang ditunjuk sekarang bukan chapter/bahasa yang dibaca saat menyusun ' +
                    'overlay ini (alias/junction berpindah atau sasaran dialihkan). Baca ulang dulu.' };
        }
        return null;
    }

    // Batas AKAR fisik, kebijakan yang sama dengan CHAPTER_DI_LUAR_ROOT di
    // rename-executor (_isInsideRoot): leksikal DAN realpath chapter terhadap realpath
    // visualNovelsRoot. containmentProblem di bawah cuma mengukur isi chapter terhadap
    // realpath chapter itu sendiri, jadi kalau folder chapter, atau folder novel di
    // atasnya, adalah junction ke luar akar, semua perbandingan internalnya tetap
    // cocok dan reader/writer bekerja di chapter eksternal dengan tenang. Akar ikut
    // diukur lewat realpath-nya, bukan ejaan: akar yang dirinya junction ke drive lain
    // tetap sah, begitu juga alias novel/chapter yang mendarat di dalam akar. Jangan
    // "disederhanakan" jadi tolak-semua-symlink. Gagal resolusi dihitung di luar.
    function rootProblem(targets) {
        let inside = false;
        if (isPathSafe(targets.chapterDir, visualNovelsRoot)) {
            try {
                inside = isPathSafe(realPathSoFar(fs, targets.chapterDir),
                    realPathSoFar(fs, visualNovelsRoot));
            } catch (_) {
                inside = false;
            }
        }
        if (inside) return null;
        return { severity: 'error', code: 'CHAPTER_DI_LUAR_ROOT', field: 'chapter',
            message: 'Folder chapter berada di luar akar novel setelah tautan filesystem ' +
                'diperhitungkan, jadi operasinya ditolak.' };
    }

    // Containment FISIK: resolvePathWithinRoot cuma leksikal, jadi folder locales,
    // berkas tujuan, atau script.json sumber yang berupa symlink/junction masih bisa
    // menunjuk ke luar chapter. Jalur yang SUDAH ada diresolusi (realPathSoFar), lalu
    // diuji tetap di dalam real path chapter. Komponen yang belum ada ditempelkan apa
    // adanya, jadi overlay baru di locales yang sah tetap lolos.
    //
    // Reader DAN writer sama-sama lewat sini. Kalau batas ini cuma dijaga writer,
    // pembacaan yang mengikuti junction locales ke folder lain akan menyajikan overlay
    // di luar chapter sebagai material sah, dan sumbernya pun bisa ditarik lewat
    // junction script.json. Ini batas layanan filesystem, bukan sandbox extension.
    function containmentProblem(targets) {
        const realChapter = realPathSoFar(fs, targets.chapterDir);
        const within = (p) => isPathSafe(realPathSoFar(fs, p), realChapter);
        if (!within(targets.localesDir) || !within(targets.overlayPath) || !within(targets.sourcePath)) {
            return { severity: 'error', code: 'LOKASI_OVERLAY_DI_LUAR_CHAPTER', field: 'overlayPath',
                message: 'Folder locales, berkas overlay tujuan, atau script.json sumber menunjuk ke luar ' +
                    'chapter (symlink/junction), jadi operasinya ditolak.' };
        }
        return null;
    }

    // Overlay lama yang TIDAK dipahami (JSON rusak atau versi asing) tidak boleh
    // ditimpa lewat layanan ini. Reader C2 sudah jatuh ke sumber untuknya; menimpanya
    // dengan v1 akan membuang isi yang mungkin milik versi lebih baru. Konversi/
    // perbaikan berkas semacam itu memang bukan pekerjaan paket ini.
    function unreadableTargetProblem(bytes, lang) {
        let parsed;
        try {
            parsed = JSON.parse(bytes.toString('utf8'));
        } catch (error) {
            return { severity: 'error', code: 'OVERLAY_TUJUAN_RUSAK', field: 'overlayPath',
                message: 'Overlay "' + lang + '" yang ada di disk bukan JSON yang dapat dibaca, ' +
                    'jadi layanan ini menolak menimpanya.' };
        }
        if (!validateOverlay(parsed).usable) {
            return { severity: 'error', code: 'OVERLAY_TUJUAN_VERSI_ASING', field: 'overlayPath',
                message: 'Overlay "' + lang + '" yang ada di disk memakai format yang tidak dikenal ' +
                    'versi ini, jadi layanan ini menolak menimpanya.' };
        }
        return null;
    }

    function validationSummary(verdict) {
        return {
            formatValid: verdict.formatValid,
            langMatch: verdict.langMatch,
            stats: verdict.stats,
            orphans: verdict.orphans
        };
    }

    // ------------------------------------------------------------------------
    // 3.1 Membaca bahan sumber/overlay beserta revisi byte
    // ------------------------------------------------------------------------
    /**
     * @param {{storyTitle:string, chapter:string, lang:string}} request
     * @returns {{ok:boolean, lang:(string|null), chapterKey?:string, handle?:string,
     *   source?:{revision:string, script:*},
     *   overlay?:{state:('absent'|'present'|'unreadable'|'foreign-version'),
     *     revision:(string|null), envelope:*}, issues:Array}}
     *   Keadaan overlay 'absent' (revision null) sengaja beda bentuk dari
     *   'unreadable'/'foreign-version' (punya revisi byte): "belum ada" bukan
     *   "ada tapi tak dipahami". `handle` hanya ada pada pembacaan sukses: ia yang
     *   dibawa kembali ke saveOverlay sebagai bukti chapter/bahasa yang dibaca.
     */
    function readOverlayMaterial(request) {
        const req = request || {};
        const issues = [];
        const lang = validateTargetLanguage(req.lang, issues);
        if (!lang) return { ok: false, lang: (typeof req.lang === 'string' ? req.lang : null), issues };

        let targets;
        try {
            targets = resolveTargets(req.storyTitle, req.chapter, lang);
        } catch (error) {
            issues.push({ severity: 'error', code: error.code || 'LOKASI_CHAPTER_TIDAK_SAH',
                message: error.message });
            return { ok: false, lang, issues };
        }

        const chapterKey = coordinator.chapterKey(targets.chapterDir);
        // Pembacaan ikut mengambil lock chapter yang SAMA. Selama chapter dipegang
        // operasi lain (writer dokumen, executor rename, atau simpan overlay lain)
        // isinya bisa berpindah di tengah transaksi; menyajikan material dari keadaan
        // itu sama saja membagikan dokumen separuh jadi. pendingFor saja tidak cukup:
        // lock aktif dan transaksi tertunda adalah dua hal berbeda. Lock dilepas di
        // finally pada SETIAP jalur keluar, termasuk penolakan dan exception.
        const lock = coordinator.acquire(chapterKey);
        if (!lock) {
            issues.push({ severity: 'error', code: 'CHAPTER_SEDANG_DIPAKAI',
                message: 'Chapter sedang dipegang operasi lain pada layanan yang sama. ' +
                    'Tunggu operasi itu selesai lalu ulangi.' });
            return { ok: false, lang, chapterKey, issues };
        }
        try {
            // Akar dulu, sebelum berkas apa pun dibuka dan sebelum handle bisa terbit.
            // chapterKey sengaja tidak dikembalikan: itu realpath chapter eksternal,
            // bukan identitas yang dikelola layanan ini.
            const outside = rootProblem(targets);
            if (outside) { issues.push(outside); return { ok: false, lang, issues }; }

            if (pendingProblem(coordinator.pendingFor(chapterKey), issues)) {
                return { ok: false, lang, chapterKey, issues };
            }

            // Containment diperiksa SEBELUM reader membuka berkas apa pun. Junction
            // locales/sumber ke luar chapter tidak boleh menjadi jalan membaca isi
            // asing sebagai material sah.
            const containment = containmentProblem(targets);
            if (containment) { issues.push(containment); return { ok: false, lang, chapterKey, issues }; }

            // Sumber wajib: overlay disunting DI ATAS sumber, dan kesegarannya diukur
            // terhadapnya. Sumber rusak/hilang adalah kegagalan baca, bukan naskah kosong.
            let sourceDoc;
            try {
                sourceDoc = readDocument(targets.sourcePath);
            } catch (error) {
                issues.push({ severity: 'error', code: 'SUMBER_TIDAK_TERBACA',
                    message: 'script.json sumber tidak dapat dibaca: ' + error.message });
                return { ok: false, lang, chapterKey, issues };
            }
            if (!sourceDoc.exists) {
                issues.push({ severity: 'error', code: 'SUMBER_TIDAK_ADA',
                    message: 'Chapter belum punya script.json sumber.' });
                return { ok: false, lang, chapterKey, issues };
            }
            let sourceScript;
            try {
                sourceScript = JSON.parse(sourceDoc.bytes.toString('utf8'));
            } catch (error) {
                issues.push({ severity: 'error', code: 'SUMBER_RUSAK',
                    message: 'script.json sumber bukan JSON yang sah: ' + error.message });
                return { ok: false, lang, chapterKey, issues };
            }

            const overlayDoc = readDocument(targets.overlayPath);
            let overlay = { state: 'absent', revision: null, envelope: null };
            if (overlayDoc.exists) {
                let parsed;
                try {
                    parsed = JSON.parse(overlayDoc.bytes.toString('utf8'));
                } catch (error) {
                    overlay = { state: 'unreadable', revision: overlayDoc.revision, envelope: null };
                    return { ok: true, lang, chapterKey, handle: mintHandle(chapterKey, lang),
                        source: { revision: sourceDoc.revision, script: sourceScript }, overlay, issues };
                }
                overlay = {
                    state: validateOverlay(parsed).usable ? 'present' : 'foreign-version',
                    revision: overlayDoc.revision,
                    envelope: parsed
                };
            }

            return { ok: true, lang, chapterKey, handle: mintHandle(chapterKey, lang),
                source: { revision: sourceDoc.revision, script: sourceScript }, overlay, issues };
        } finally {
            lock.release();
        }
    }

    // ------------------------------------------------------------------------
    // 3.2 Menyimpan SATU overlay bahasa yang diberikan pemanggil
    // ------------------------------------------------------------------------
    /**
     * @param {object} request
     * @param {string} request.storyTitle
     * @param {string} request.chapter
     * @param {string} request.lang kode bahasa target (bukan default)
     * @param {*} request.overlay envelope kandidat yang akan divalidasi + ditulis
     * @param {*} request.sourceRevision revisi byte sumber saat dibaca (wajib)
     * @param {*} request.overlayRevision revisi byte overlay saat dibaca, atau null
     *   bila overlay belum ada saat itu
     * @param {string} request.handle handle opak dari readOverlayMaterial; ia yang
     *   mengikat owner/sasaran/bahasa pembacaan, bukan field yang bisa disunting
     * @returns {{ok:boolean, lang:(string|null), chapterKey?:string,
     *   revision?:string, sourceRevision?:string, summary?:object, issues:Array}}
     *   Sukses hanya SETELAH atomic-writer selesai; `revision` adalah sidik jari
     *   byte yang benar-benar disimpan. Kegagalan tidak pernah berbentuk ok:true.
     */
    function saveOverlay(request) {
        const req = request || {};
        const issues = [];
        const lang = validateTargetLanguage(req.lang, issues);
        if (!lang) return { ok: false, lang: (typeof req.lang === 'string' ? req.lang : null), issues };

        let targets;
        try {
            targets = resolveTargets(req.storyTitle, req.chapter, lang);
        } catch (error) {
            issues.push({ severity: 'error', code: error.code || 'LOKASI_CHAPTER_TIDAK_SAH',
                message: error.message });
            return { ok: false, lang, issues };
        }

        const chapterKey = coordinator.chapterKey(targets.chapterDir);
        const lock = coordinator.acquire(chapterKey);
        if (!lock) {
            issues.push({ severity: 'error', code: 'CHAPTER_SEDANG_DIPAKAI',
                message: 'Chapter sedang dipegang operasi lain pada layanan yang sama. ' +
                    'Tunggu operasi itu selesai lalu ulangi.' });
            return { ok: false, lang, chapterKey, issues };
        }
        // Seluruh jalur keluar melepas lock lewat finally, termasuk setiap return
        // penolakan dan exception yang tak terduga.
        try {
            // Akar diperiksa lagi saat simpan, dan SEBELUM binding: gerbang ini tidak
            // boleh bergantung pada kebetulan bahwa handle-nya ikut tidak cocok.
            const outside = rootProblem(targets);
            if (outside) { issues.push(outside); return { ok: false, lang, issues }; }

            if (pendingProblem(coordinator.pendingFor(chapterKey), issues)) {
                return { ok: false, lang, chapterKey, issues };
            }

            const binding = bindingProblem(req.handle, chapterKey, lang);
            if (binding) { issues.push(binding); return { ok: false, lang, chapterKey, issues }; }

            const containment = containmentProblem(targets);
            if (containment) { issues.push(containment); return { ok: false, lang, chapterKey, issues }; }

            // Sumber dibaca SEGAR di dalam kepemilikan ini. Itu sumber yang benar
            // untuk importTranslation C3, dan gerbang revisinya memastikan ia masih
            // sama dengan yang dipakai pemanggil merakit kandidat. Sumber yang
            // berubah walau strukturnya masih sejajar tetap konflik: beda byte, beda
            // sidik jari.
            let sourceDoc;
            try {
                sourceDoc = readDocument(targets.sourcePath);
            } catch (error) {
                issues.push({ severity: 'error', code: 'SUMBER_TIDAK_TERBACA',
                    message: 'script.json sumber tidak dapat dibaca: ' + error.message });
                return { ok: false, lang, chapterKey, issues };
            }
            if (!sourceDoc.exists) {
                issues.push({ severity: 'error', code: 'SUMBER_TIDAK_ADA',
                    message: 'script.json sumber tidak ditemukan.' });
                return { ok: false, lang, chapterKey, issues };
            }
            const sourceProblem = revisionConflict(req.sourceRevision, sourceDoc.revision,
                { field: 'sourceRevision', changedCode: 'REVISI_SUMBER_BERUBAH', label: 'naskah sumber' });
            if (sourceProblem) { issues.push(sourceProblem); return { ok: false, lang, chapterKey, issues }; }

            let sourceScript;
            try {
                sourceScript = JSON.parse(sourceDoc.bytes.toString('utf8'));
            } catch (error) {
                issues.push({ severity: 'error', code: 'SUMBER_RUSAK',
                    message: 'script.json sumber bukan JSON yang sah: ' + error.message });
                return { ok: false, lang, chapterKey, issues };
            }

            // Overlay dibaca SEGAR. Gerbang revisinya memakai tiga keadaan yang sama
            // seperti writer dokumen. Berkas yang lahir dari penulis lain sejak
            // pembacaan tertangkap DOKUMEN_SUDAH_ADA, bukan ditimpa diam-diam.
            const overlayDoc = readDocument(targets.overlayPath);
            const overlayProblem = revisionConflict(req.overlayRevision, overlayDoc.revision,
                { field: 'overlayRevision', changedCode: 'REVISI_OVERLAY_BERUBAH',
                    label: 'overlay "' + lang + '"' });
            if (overlayProblem) { issues.push(overlayProblem); return { ok: false, lang, chapterKey, issues }; }

            if (overlayDoc.exists) {
                const guard = unreadableTargetProblem(overlayDoc.bytes, lang);
                if (guard) { issues.push(guard); return { ok: false, lang, chapterKey, issues }; }
            }

            // Validasi kandidat dengan C3 terhadap sumber yang benar. ready=false
            // berarti TANPA penulisan. stale/missing/orphan BUKAN kerusakan format:
            // dilaporkan di ringkasan, tidak menahan simpan. Envelope ditulis apa
            // adanya, jadi hash stale tidak disegarkan agar tampak baru dan "" tetap
            // utuh; itu sudah dijamin importTranslation (tidak memutasi input) plus
            // penulisan verbatim di bawah.
            const verdict = importTranslation(sourceScript, req.overlay, { lang });
            verdict.issues.forEach(issue => issues.push(issue));
            if (!verdict.ready) {
                issues.push({ severity: 'error', code: 'KANDIDAT_TIDAK_SIAP',
                    message: 'Overlay tidak disimpan karena kandidatnya belum lolos validasi C3 ' +
                        '(format/bahasa/sumber). Periksa issues dan ringkasan.' });
                return { ok: false, lang, chapterKey, issues, summary: validationSummary(verdict) };
            }

            // locales dibuat kalau perlu, lalu commit lewat atomic-writer produk.
            // Sukses hanya SETELAH rename selesai; revisinya dihitung dari byte yang
            // barusan ditulis, bukan dari pembacaan ulang yang bisa menangkap tulisan
            // penulis lain sepersekian detik sesudahnya.
            fs.mkdirSync(targets.localesDir, { recursive: true });
            const content = JSON.stringify(req.overlay, null, 2);
            atomicWriteFileSync(targets.overlayPath, content, { encoding: 'utf8' });

            // Handle habis begitu dipakai menulis. Simpan ulang butuh baca ulang
            // (overlay di disk sudah berganti revisi, jadi gerbangnya pun menolak
            // payload lama), dan ini sekaligus membatasi ingatan pembacaan.
            readings.delete(req.handle);

            return { ok: true, lang, chapterKey,
                revision: byteRevision(content),
                sourceRevision: sourceDoc.revision,
                summary: validationSummary(verdict),
                issues };
        } finally {
            lock.release();
        }
    }

    return { readOverlayMaterial, saveOverlay };
}

module.exports = {
    DEFAULT_LANGUAGE,
    OVERLAY_DIR,
    LANGUAGE_CODE_PATTERN,
    createTranslationOverlayStore
};
