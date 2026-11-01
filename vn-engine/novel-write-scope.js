// ============================================================================
// Novel Write Scope: writer tingkat novel ikut koordinator chapter yang SAMA
// (VN-07 C3B, writer kode/hub/font C3C). Kontraknya di KONTRAK-REFERENSI-ASET-VN.md
// 10.9 dan 10.10.
//
// Writer metadata, manifest, struktur chapter, dan aset novel dulu tidak pernah
// bertanya ke koordinator, jadi lock novel C3A tidak menahan satu pun dari mereka.
// Modul ini cuma merangkai urutan yang harus sama di semua writer itu: identitas
// fisik dari folder hasil resolver main, containment di akar FISIK visual_novels,
// lock kelompok yang diambil sekaligus, lalu transaksi tertunda per cakupan.
//
// Koordinatornya selalu dioper perakitan dan tidak punya nilai bawaan. Membuat
// koordinator sendiri di sini akan terasa aman sambil diam-diam membatalkan
// gunanya: dua instance tidak pernah menahan satu sama lain.
//
// Yang TIDAK dijanjikan: ini bukan kunci filesystem dan bukan transaksi. Tulisan
// beberapa berkas di dalam satu lease tetap bisa berhenti di tengah kalau prosesnya
// mati, dan belum ada recovery untuk itu.
// ============================================================================

const fs = require('fs');
const path = require('path');
const { realPathSoFar } = require('./chapter-coordinator');
const { isPathSafe, isSamePath } = require('./path-utils');

// isHeld di urutan terakhir: dipakai helper yang menerima lease titipan (C3C).
const REQUIRED_COORDINATOR_API = ['chapterKey', 'novelKey', 'acquireGroup', 'pendingForNovel', 'isHeld'];

/**
 * Lempar di perakitan kalau koordinatornya tidak ada atau masih bentuk lama.
 * Dependency yang hilang harus berbunyi di sini, bukan berubah menjadi writer yang
 * menulis tanpa pernah ditahan.
 */
function assertCoordinator(coordinator, owner) {
    const missing = REQUIRED_COORDINATOR_API.filter(name =>
        !coordinator || typeof coordinator[name] !== 'function');
    if (missing.length > 0) {
        throw new Error(owner + ': chapterCoordinator wajib dioper perakitan engine dan memuat ' +
            missing.join(', ') + ' (lihat vn-engine/chapter-services.js).');
    }
}

function refuse(code, message, extraIssues) {
    return {
        success: false,
        code,
        message,
        issues: (extraIssues || []).concat([{ severity: 'error', code, message }])
    };
}

/**
 * @param {object} options
 * @param {object} options.coordinator koordinator perakitan (chapter-services.js)
 * @param {string} options.visualNovelsRoot akar novel dari perakit yang dipercaya
 * @param {string} [options.owner] nama pemanggil untuk pesan perakitan
 * @param {object} [options.fsImpl] pengganti fs untuk fault injection
 */
function createNovelWriteScope(options) {
    const opts = options || {};
    const owner = opts.owner || 'createNovelWriteScope';
    assertCoordinator(opts.coordinator, owner);
    if (typeof opts.visualNovelsRoot !== 'string' || !opts.visualNovelsRoot) {
        throw new TypeError(owner + ': visualNovelsRoot wajib berupa path akar novel.');
    }
    const coordinator = opts.coordinator;
    const root = opts.visualNovelsRoot;
    const fsImpl = opts.fsImpl || fs;

    // dev/ino folder fisiknya, bukan namanya. Nama yang sama sesudah dialog bisa
    // menunjuk folder pengganti (novel di-rename lalu dibuat lagi dengan nama lama).
    function ownerOf(dir) {
        try {
            const stat = fsImpl.statSync(dir, { bigint: true });
            return { present: true, dev: stat.dev, ino: stat.ino };
        } catch (error) {
            if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return { present: false };
            throw error;
        }
    }

    // Dua realpath yang dibandingkan, jadi akar perakitan sendiri boleh alias. Akar
    // itu sendiri bukan novel: cakupannya berarti semua novel.
    function insideRoot(target, rootReal) {
        if (!isPathSafe(target, root)) return false;
        const real = realPathSoFar(fsImpl, target);
        return isPathSafe(real, rootReal) && !isSamePath(real, rootReal);
    }

    /**
     * Identitas fisik dan permintaan lock satu operasi, tanpa mengambil apa pun.
     *
     * @param {string} prefix awal kalimat penolakan, mis. "Aset tidak ditambahkan"
     * @param {{novels?:string[], chapters?:string[], files?:string[]}} request folder
     *   dan berkas hasil resolver main, bukan string renderer. `novels` jadi lock
     *   novel, `chapters` lock chapter (folder yang bisa saja alias ke novel lain),
     *   `files` cuma diperiksa containment-nya.
     * @returns {{located:object}|{refusal:object}}
     */
    function locate(prefix, request) {
        const novels = (request && request.novels) || [];
        const chapters = (request && request.chapters) || [];
        const files = (request && request.files) || [];
        const located = { novels: [], chapters: [], entries: [] };
        try {
            const rootReal = realPathSoFar(fsImpl, root);
            for (const dir of novels) {
                if (!insideRoot(dir, rootReal)) {
                    return { refusal: refuse('NOVEL_DI_LUAR_AKAR', prefix + ' karena folder novel ' +
                        'menunjuk ke luar folder visual_novels (symlink/junction).') };
                }
                const key = coordinator.novelKey(dir);
                located.novels.push(key);
                located.entries.push({ role: 'novel', key, owner: ownerOf(dir) });
            }
            for (const target of chapters.concat(files)) {
                if (!insideRoot(target, rootReal)) {
                    return { refusal: refuse('LOKASI_DI_LUAR_AKAR', prefix + ' karena folder atau berkas ' +
                        'tujuannya menunjuk ke luar folder visual_novels (symlink/junction).') };
                }
            }
            for (const dir of chapters) {
                const key = coordinator.chapterKey(dir);
                located.chapters.push(key);
                located.entries.push({ role: 'chapter', key, owner: ownerOf(dir) });
            }
        } catch (error) {
            return { refusal: refuse('LOKASI_TIDAK_DAPAT_DIPERIKSA', prefix + ' karena lokasinya ' +
                'tidak dapat diperiksa: ' + (error && error.message ? error.message : String(error))) };
        }
        return { located };
    }

    // Cakupan yang ditanyakan ke discovery: kunci yang tidak berada di bawah kunci
    // lain di lease yang sama. Chapter di dalam novelnya sudah terjawab oleh
    // pendingForNovel novel itu; chapter alias ke novel lain belum.
    function pendingScopes(lease) {
        const keys = lease.novels.concat(lease.chapters);
        return keys.filter(key => !keys.some(other => other !== key && isPathSafe(key, other)));
    }

    /**
     * Ambil lock kelompok lalu periksa transaksi tertunda, sebelum mutasi pertama.
     * Lease yang dikembalikan WAJIB dilepas pemanggil di `finally`. Penolakan di sini
     * sudah melepas lease-nya sendiri.
     *
     * @returns {{lease:object}|{refusal:object}}
     */
    function enter(prefix, located) {
        const lease = coordinator.acquireGroup({ novels: located.novels, chapters: located.chapters });
        if (!lease) {
            return { refusal: refuse('NOVEL_SEDANG_DIPAKAI', prefix + ' karena novel atau chapter yang ' +
                'disentuh sedang dipakai operasi lain di aplikasi ini. Tunggu operasi itu selesai lalu ulangi.') };
        }
        let handedOver = false;
        try {
            for (const key of pendingScopes(lease)) {
                const pending = coordinator.pendingForNovel(key);
                // "Tidak dapat dipastikan" bukan izin menulis: transaksi yang pemiliknya
                // belum terbaca bisa saja milik novel ini.
                if (!pending.ok) {
                    return { refusal: refuse('ARTEFAK_TIDAK_DAPAT_DIPERIKSA', prefix + ' karena keadaan ' +
                        'transaksi novel ini tidak dapat dipastikan, jadi penulisan ditahan sampai keadaannya diketahui.',
                    (pending.issues || []).filter(issue => issue && issue.severity === 'error')) };
                }
                if (pending.blocking.length > 0) {
                    const ids = pending.blocking.map(item => item.transactionId).filter(Boolean);
                    return { refusal: refuse('NOVEL_MENUNGGU_RECOVERY', prefix + ' karena novel ini masih ' +
                        'menunggu pemulihan transaksi yang belum selesai' + (ids.length ? ' (' + ids.join(', ') + ')' : '') +
                        '. Selesaikan pemulihannya dulu.') };
                }
            }
            handedOver = true;
            return { lease };
        } finally {
            if (!handedOver) lease.release();
        }
    }

    /** locate() lalu enter(): `{lease, located}` atau `{refusal}`. */
    function hold(prefix, request) {
        const found = locate(prefix, request);
        if (found.refusal) return found;
        const entered = enter(prefix, found.located);
        if (entered.refusal) return entered;
        return { lease: entered.lease, located: found.located };
    }

    /**
     * Apakah dua hasil locate() masih menunjuk folder fisik yang sama: kunci sama,
     * dan keberadaan serta dev/ino tiap folder sama. Dipakai sesudah dialog native,
     * supaya jawaban yang lahir untuk folder lama tidak mendarat di penggantinya.
     */
    function sameOwners(before, after) {
        const a = before.entries;
        const b = after.entries;
        if (a.length !== b.length) return false;
        return a.every((entry, i) => {
            const other = b[i];
            if (entry.role !== other.role || entry.key !== other.key) return false;
            if (entry.owner.present !== other.owner.present) return false;
            return !entry.owner.present ||
                (entry.owner.dev === other.owner.dev && entry.owner.ino === other.owner.ino);
        });
    }

    /**
     * Tahap tulis sesudah dialog native: locate() ulang dengan berkas tujuan yang
     * baru diketahui, cocokkan owner fisik dengan potretan sebelum dialog, baru
     * enter(). Lock tidak pernah dipegang selama kreator memilih berkas.
     *
     * @param {object} before `located` dari locate() sebelum dialog
     * @returns {{lease:object, located:object}|{refusal:object}}
     */
    function afterDialog(prefix, before, request) {
        const after = locate(prefix, request);
        if (after.refusal) return after;
        if (!sameOwners(before, after.located)) {
            return { refusal: refuse('LOKASI_BERUBAH_SELAMA_DIALOG', prefix + ' karena folder novel atau ' +
                'folder tujuannya berubah selama dialog pemilihan berkas terbuka. Pilih berkasnya lagi.') };
        }
        const entered = enter(prefix, after.located);
        if (entered.refusal) return entered;
        return { lease: entered.lease, located: after.located };
    }

    function leaseCovers(lease, key) {
        return lease.chapters.includes(key) ||
            lease.novels.some(scope => scope === key || key.startsWith(scope.endsWith(path.sep) ? scope : scope + path.sep));
    }

    /**
     * Untuk helper yang dipanggil writer lain dengan lease titipan: lease itu harus
     * terbitan koordinator ini, masih dipegang, dan mencakup tiap kunci permintaan.
     * Helper tidak mengambil lock sendiri (lock yang sama ditolak oleh pemegangnya
     * sendiri), tapi juga tidak boleh menulis cuma karena pemanggil bilang "aman".
     * Tidak mengambil, tidak melepas.
     *
     * @returns {{located:object}|{refusal:object}}
     */
    function within(prefix, lease, request) {
        if (!lease || typeof lease !== 'object' || !coordinator.isHeld(lease)) {
            return { refusal: refuse('LEASE_TIDAK_BERLAKU', prefix + ' karena penulisnya tidak sedang ' +
                'memegang lock novel ini.') };
        }
        const found = locate(prefix, request);
        if (found.refusal) return found;
        const keys = found.located.novels.concat(found.located.chapters);
        if (!keys.every(key => leaseCovers(lease, key))) {
            return { refusal: refuse('LEASE_TIDAK_MENCAKUP', prefix + ' karena lock yang dipegang penulisnya ' +
                'tidak mencakup folder yang akan ditulis.') };
        }
        return { located: found.located };
    }

    return { locate, enter, hold, sameOwners, afterDialog, within };
}

module.exports = { createNovelWriteScope };
