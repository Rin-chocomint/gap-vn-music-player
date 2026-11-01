// ============================================================================
// Chapter Coordinator: identitas fisik sebuah chapter, dan kepemilikan operasi
// yang menyentuhnya. Kontraknya di KONTRAK-NAVIGASI-VN.md bagian 7.8 dan 7.12.
//
// Dulu isi berkas ini hidup di dalam `createRenameExecutor()` sebagai `Set`
// privat. Selama ia privat, "satu koordinator" cuma berlaku untuk peserta yang
// kebetulan memakai instance executor yang sama, dan tiga writer di novel-crud.js
// menulis berkas fisik yang sama tanpa pernah bertemu penahannya. Menambah lock
// sendiri di masing-masing modul TIDAK menyatukan mereka: dua Set yang berbeda
// tidak pernah menahan satu sama lain. Karena itu ia dipindah keluar, dan
// perakitan engine memasang SATU instance untuk semua pesertanya.
//
// Dua hal yang dijawab modul ini, dan keduanya harus sama untuk semua peserta:
//
//   1. "Chapter yang mana." Jawabannya identitas FISIK, bukan ejaan path. Dua
//      ejaan berbeda dapat menunjuk direktori yang sama lewat junction, symlink,
//      atau nama pendek 8.3 di Windows. Selama kuncinya masih tekstual, peserta
//      kedua yang datang lewat ejaan lain melewati penahan peserta pertama lalu
//      menulis berkas fisik yang sama.
//   2. "Siapa yang sedang memegangnya." Kepemilikannya sinkron: yang dijaga
//      bukan thread, melainkan masuk-ulang dan pembagian giliran antar-operasi
//      dalam satu proses.
//
// Yang TIDAK dijanjikan, dan tidak boleh dijanjikan di tempat lain: ini bukan
// kunci filesystem. Editor teks, skrip lain, proses sync cloud, dan extension
// dengan akses fs langsung tidak melihat koordinator ini sama sekali. Yang
// dijaminnya cuma peserta yang memakai layanan yang sama.
//
// Cakupan novel (VN-07 C3A) tinggal di instance yang SAMA, bukan koordinator
// kedua: lock novel dan lock chapter harus saling melihat, dan dua instance tidak
// pernah melihat satu sama lain. Lock novel menahan semua chapter yang secara
// fisik ada di bawahnya. Primitif ini belum berarti writer novel ikut protokol;
// writer yang tidak pernah memanggilnya tetap tidak tertahan.
// ============================================================================

const fs = require('fs');
const path = require('path');

// ============================================================================
// 1. PATH YANG BENAR-BENAR ADA DI DISK
// ============================================================================

/**
 * realpath sejauh yang benar-benar ada, sisanya ditempelkan kembali.
 *
 * Target penggantian sering belum ada saat diperiksa (berkas terjemahan baru,
 * folder artefak yang baru mau dibuat), jadi realpath penuh akan gagal untuk
 * path yang sah. Yang penting bukan keberadaan berkasnya, melainkan bahwa tidak
 * ada satu pun komponen yang SUDAH ada mengalihkan jalur ke tempat lain.
 */
function realPathSoFar(fsImpl, target) {
    const resolved = path.resolve(target);
    const realpathSync = (fsImpl || fs).realpathSync;
    if (typeof realpathSync !== 'function') return resolved;

    const nativeRealpath = typeof realpathSync.native === 'function'
        ? realpathSync.native : realpathSync;

    let current = resolved;
    const trailing = [];
    for (;;) {
        try {
            const real = nativeRealpath(current);
            return trailing.length === 0 ? real : path.join(real, ...trailing.reverse());
        } catch (error) {
            if (error && error.code !== 'ENOENT') throw error;
            const parent = path.dirname(current);
            if (parent === current) return resolved;
            trailing.push(path.basename(current));
            current = parent;
        }
    }
}

// ============================================================================
// 2. KUNCI DAN CAKUPAN
// Bentuk kunci yang boleh masuk lock novel dan kelompok, dan kapan satu kunci
// berada di dalam kunci lain.
// ============================================================================

/**
 * Apakah `key` berbentuk kunci keluaran chapterKey()/novelKey(): absolut, sudah
 * ternormalisasi, huruf kecil di Windows, dan bukan akar filesystem.
 *
 * Ini pemeriksaan BENTUK, bukan bukti fisik. Kunci yang dirakit sendiri dari
 * `path.resolve()` tanpa realpath lolos di sini padahal buta alias; karena itu
 * kunci tepercaya cuma yang diterbitkan chapterKey()/novelKey() instance ini dari
 * folder yang sudah diselesaikan resolver main (validatePathComponent dan
 * resolvePathWithinRoot). String dari renderer tidak pernah menjadi kunci.
 * Akar filesystem ditolak karena cakupannya berarti "semua novel".
 */
function isScopeKey(key) {
    if (typeof key !== 'string' || key.length === 0 || !path.isAbsolute(key)) return false;
    if (path.resolve(key) !== key || path.dirname(key) === key) return false;
    return process.platform !== 'win32' || key === key.toLowerCase();
}

// `inner` sama dengan `scope` atau di bawahnya. Batasnya separator, bukan awalan
// teks: tanpa itu lock "novel" ikut menahan "novel2". Kedua kunci harus sudah
// canonical; keluaran realPathSoFar tidak pernah memuat ".." atau separator ganda.
function covers(scope, inner) {
    if (inner === scope) return true;
    return inner.startsWith(scope.endsWith(path.sep) ? scope : scope + path.sep);
}

// Kunci yang bentuknya tidak dikenal cuma dibandingkan persis. Mengukur
// containment dari string yang bukan path canonical sama saja menebak.
function related(a, b) {
    if (a === b) return true;
    if (!isScopeKey(a) || !isScopeKey(b)) return false;
    return covers(a, b) || covers(b, a);
}

// Urutan kunci tetap di semua mesin; localeCompare bergantung locale sistem.
function byKey(a, b) {
    return a < b ? -1 : (a > b ? 1 : 0);
}

// ============================================================================
// 3. KOORDINATOR
// ============================================================================

/**
 * @param {object} [options]
 * @param {object} [options.fsImpl] pengganti fs untuk fault injection dan uji
 *   kehilangan proses. Jalur produk tetap memakai fs asli.
 */
function createChapterCoordinator(options) {
    const opts = options || {};
    const fsImpl = opts.fsImpl || fs;

    // Kunci -> lease pemegangnya. Lease yang melepas cuma menghapus entri yang
    // masih menunjuk dirinya sendiri, jadi lease lama yang dilepas lagi sesudah
    // kunci yang sama dipegang operasi lain tidak membebaskan operasi itu.
    const chapterOwners = new Map();
    const novelOwners = new Map();
    const liveLeases = new WeakSet();
    const pendingSources = [];

    /**
     * Identitas FISIK sebuah chapter, bukan ejaan path-nya.
     *
     * Kunci ini dipakai koordinator, sidik jari rencana rename, discovery, apply,
     * recovery, dan ketiga writer dokumen. Semuanya harus memakai identitas yang
     * sama; kalau satu saja berbeda, ia akan berbeda pendapat soal "chapter yang
     * mana" dan penahan yang lain tidak berlaku baginya.
     */
    function chapterKey(chapterDir) {
        const real = realPathSoFar(fsImpl, chapterDir);
        return process.platform === 'win32' ? real.toLowerCase() : real;
    }

    /**
     * Identitas fisik folder novel. Sengaja rumus yang sama dengan chapterKey():
     * containment chapter di dalam novel cuma bermakna kalau keduanya dihitung
     * dengan realpath dan aturan huruf yang sama.
     */
    function novelKey(novelDir) {
        return chapterKey(novelDir);
    }

    function conflictsWithChapter(key) {
        if (chapterOwners.has(key)) return true;
        for (const scope of novelOwners.keys()) {
            if (related(scope, key)) return true;
        }
        return false;
    }

    function conflictsWithNovel(key) {
        for (const held of novelOwners.keys()) {
            if (related(held, key)) return true;
        }
        for (const held of chapterOwners.keys()) {
            if (related(key, held)) return true;
        }
        return false;
    }

    /**
     * Apakah acquire(key) sekarang akan ditolak: chapter itu dipegang, atau ada
     * lock novel yang secara fisik mencakupnya. Executor memakai ini sebagai
     * pemeriksaan awal sebelum acquire, jadi keduanya harus selalu sepakat; kalau
     * isBusy bilang bebas sementara acquire menolak, apply berjalan tanpa lock.
     */
    function isBusy(key) {
        return conflictsWithChapter(key);
    }

    function requireScopeKey(key, label) {
        if (!isScopeKey(key)) {
            throw new TypeError(label + ': kunci harus keluaran chapterKey()/novelKey() koordinator ini, ' +
                'bukan ' + JSON.stringify(key) + '.');
        }
    }

    function isNovelBusy(key) {
        requireScopeKey(key, 'isNovelBusy');
        return conflictsWithNovel(key);
    }

    function issueLease(novels, chapters) {
        let released = false;
        const lease = {
            novels: Object.freeze(novels.slice()),
            chapters: Object.freeze(chapters.slice()),
            release() {
                if (released) return;
                released = true;
                liveLeases.delete(lease);
                novels.forEach((key) => { if (novelOwners.get(key) === lease) novelOwners.delete(key); });
                chapters.forEach((key) => { if (chapterOwners.get(key) === lease) chapterOwners.delete(key); });
            }
        };
        novels.forEach(key => novelOwners.set(key, lease));
        chapters.forEach(key => chapterOwners.set(key, lease));
        liveLeases.add(lease);
        return lease;
    }

    /**
     * Ambil kepemilikan operasi atas satu chapter.
     *
     * @returns {{key:string, release:function}|null} `null` kalau chapter itu
     *   sedang dipegang operasi lain, langsung atau lewat lock novelnya. Pemanggil
     *   WAJIB melepas lewat `release()` di blok `finally`, bukan di akhir jalur
     *   sukses saja. `release()` idempoten.
     */
    function acquire(key) {
        if (conflictsWithChapter(key)) return null;
        const lease = issueLease([], [key]);
        lease.key = key;
        return lease;
    }

    // Anggota dibaca SEKALI, lewat indeks, ke array milik sendiri; yang divalidasi
    // dan yang diambil adalah nilai yang sama. Membaca input dua kali pernah jadi
    // celah: forEach melewati lubang sehingga lolos validasi, lalu spread lewat
    // iterator mengisinya undefined dan lease memegang kunci undefined. Iterator
    // atau getter milik pemanggil juga bisa menjawab lain pada bacaan kedua.
    function snapshotKeys(list, field) {
        const length = list.length;
        const keys = [];
        for (let i = 0; i < length; i++) {
            if (!Object.prototype.hasOwnProperty.call(list, i)) {
                throw new TypeError('acquireGroup: ' + field + ' berlubang di indeks ' + i + '.');
            }
            const key = list[i];
            requireScopeKey(key, 'acquireGroup');
            keys.push(key);
        }
        return keys;
    }

    /**
     * Ambil sekelompok novel dan chapter sekaligus, semua atau tidak sama sekali.
     *
     * Pemeriksaan dan pengambilannya satu langkah sinkron: tidak ada yang
     * ditunggu, jadi tidak ada urutan acquire yang bisa saling mengunci. Satu
     * kunci yang bentrok membuat seluruh permintaan `null` tanpa satu pun kunci
     * tertinggal. Kunci yang sama (dua ejaan folder yang sama sudah jadi satu
     * kunci di chapterKey) cuma diambil sekali; chapter yang juga disebut sebagai
     * novel dihitung sebagai novel.
     *
     * Permintaan yang bentuknya salah melempar TypeError, bukan `null`: `null`
     * dibaca pemanggil sebagai "sedang dipakai", padahal yang salah pemanggilnya.
     *
     * @param {{novels?:string[], chapters?:string[]}} request
     * @returns {{novels:string[], chapters:string[], release:function}|null}
     */
    function acquireGroup(request) {
        if (!request || typeof request !== 'object' || Array.isArray(request)) {
            throw new TypeError('acquireGroup: permintaan harus objek { novels, chapters }.');
        }
        Object.keys(request).forEach((field) => {
            // Field salah eja (mis. `chapter`) yang diam-diam diabaikan menghasilkan
            // kelompok tanpa chapter yang dimaksud, lalu ditulis tanpa lock.
            if (field !== 'novels' && field !== 'chapters') {
                throw new TypeError('acquireGroup: field "' + field + '" tidak dikenal.');
            }
        });
        const lists = {};
        ['novels', 'chapters'].forEach((field) => {
            const value = request[field];
            const list = value === undefined ? [] : value;
            if (!Array.isArray(list)) throw new TypeError('acquireGroup: ' + field + ' harus array kunci.');
            lists[field] = [...new Set(snapshotKeys(list, field))].sort(byKey);
        });
        const novels = lists.novels;
        const chapters = lists.chapters.filter(key => !novels.includes(key));
        if (novels.length + chapters.length === 0) {
            throw new TypeError('acquireGroup: kelompok kosong bukan permintaan kepemilikan.');
        }

        if (novels.some(conflictsWithNovel) || chapters.some(conflictsWithChapter)) return null;
        return issueLease(novels, chapters);
    }

    /** Lock cakupan satu novel. Bentrok dengan lock chapter mana pun di bawahnya. */
    function acquireNovel(key) {
        requireScopeKey(key, 'acquireNovel');
        const lease = acquireGroup({ novels: [key] });
        if (lease) lease.key = key;
        return lease;
    }

    /**
     * Apakah `lease` diterbitkan instance ini dan belum dilepas. Untuk pemanggil
     * yang menerima lock titipan: isBusy() saja tidak cukup, karena chapter bisa
     * tetap sibuk oleh lock novel milik operasi lain sesudah lease titipan itu lepas.
     */
    function isHeld(lease) {
        return liveLeases.has(lease);
    }

    /**
     * Daftarkan sumber transaksi yang belum terminal.
     *
     * Perakitanlah yang memasang ini, bukan modul yang menyediakannya. Layanan
     * yang memasang dirinya sendiri akan terdaftar dua kali begitu ada dua
     * instance, dan hasil discovery yang sama akan terhitung dua kali.
     */
    function registerPendingSource(name, read) {
        if (typeof read !== 'function') {
            throw new TypeError('registerPendingSource: sumber transaksi wajib berupa fungsi.');
        }
        pendingSources.push({ name: String(name || 'transaksi'), read });
    }

    /**
     * Apakah ada transaksi belum terminal yang menyangkut chapter ini.
     *
     * Tiga jawaban, bukan dua. `ok: false` berarti keadaan artefaknya tidak dapat
     * dipastikan, dan itu BUKAN izin menulis: transaksi yang pemiliknya belum
     * terbaca bisa saja milik chapter ini. Karena itu transaksi dengan
     * `chapterKey: null` ikut menahan, sama seperti yang pemiliknya cocok.
     *
     * Jawabannya per-chapter, termasuk bagian "tidak dapat dipastikan"-nya. Ini
     * yang dulu kelewat. Satu transaksi yang targetnya tidak terbaca sudah membuat
     * seluruh hasil discovery `ok: false`, dan penyalinan mentah nilai itu ke sini
     * membekukan SEMUA chapter, padahal jurnal transaksi itu menyebut pemiliknya
     * dengan jelas dan pemiliknya sudah lolos validasi. Ketidaktahuan yang sudah
     * punya alamat berhenti di alamatnya.
     *
     * Yang tidak berubah: kegagalan yang alamatnya belum terbukti tetap menahan
     * semuanya. Sumber yang melempar, enumerasi artefak yang gagal, folder asing,
     * dan jurnal tanpa owner semuanya masuk golongan itu. Daftar `blocking` yang
     * kosong bukan bukti tidak ada transaksi, karena daftar itu sendiri lahir dari
     * pemindaian yang barusan gagal. Sumber yang tidak menyatakan `failuresScoped`
     * diperlakukan sebagai tidak beralamat: menebaknya beralamat berarti menerbitkan
     * izin menulis atas dasar field yang memang tidak pernah ada.
     */
    function pendingFor(key) {
        return collectPending(owner => owner === key || owner === null, 'chapter ini');
    }

    /**
     * pendingFor() untuk cakupan satu novel: transaksi milik chapter mana pun yang
     * secara fisik ada di bawah novel itu ikut menahan, begitu juga yang pemiliknya
     * tidak diketahui. Aturan alamatnya sama dengan pendingFor(): kegagalan tanpa
     * alamat menahan semua novel, kegagalan yang alamatnya chapter novel lain tidak.
     *
     * Bedanya satu, dan sengaja lebih ketat: pemilik yang bukan kunci canonical
     * dianggap tidak diketahui. pendingFor() chapter cukup membandingkan persis,
     * sedangkan di sini containment dihitung dari string itu, dan containment dari
     * string yang bentuknya tidak dikenal adalah tebakan.
     */
    function pendingForNovel(key) {
        requireScopeKey(key, 'pendingForNovel');
        return collectPending(
            owner => owner === null || !isScopeKey(owner) || related(key, owner), 'novel ini');
    }

    function collectPending(claims, subject) {
        const issues = [];
        const blocking = [];

        // Perakitan yang belum memasang layanan transaksi tidak boleh berubah
        // menjadi "berarti tidak ada transaksi". Dependency yang hilang adalah
        // pertanyaan yang tidak terjawab, dan jawabannya sama dengan artefak yang
        // tidak terbaca: tahan, lalu katakan kenapa.
        if (pendingSources.length === 0) {
            issues.push({
                severity: 'error', code: 'LAYANAN_TRANSAKSI_TIDAK_TERPASANG',
                message: 'Perakitan engine ini belum memasang layanan transaksi chapter, jadi ' +
                    'tidak ada yang dapat menjawab apakah ' + subject + ' sedang menunggu pemulihan.'
            });
            return { ok: false, blocking, issues };
        }

        let ok = true;
        pendingSources.forEach((source) => {
            let hasil;
            try {
                hasil = source.read();
            } catch (error) {
                ok = false;
                issues.push({
                    severity: 'error', code: 'ARTEFAK_TIDAK_DAPAT_DIPERIKSA',
                    message: 'Keadaan transaksi "' + source.name + '" tidak dapat diperiksa: ' +
                        (error && error.message ? error.message : String(error)),
                    source: source.name
                });
                return;
            }
            if ((!hasil || hasil.ok !== true) && (!hasil || hasil.failuresScoped !== true)) {
                ok = false;
                ((hasil && hasil.issues) || [])
                    .filter(issue => issue && issue.severity === 'error')
                    .forEach(issue => issues.push(issue));
            }
            ((hasil && hasil.transactions) || []).forEach((item) => {
                if (!item) return;
                const owner = item.chapterKey === undefined ? null : item.chapterKey;
                if (!claims(owner)) return;
                blocking.push(item);
                // Transaksi yang menahan cakupan ini DAN keadaannya tidak terbaca
                // membuat jawaban untuk cakupan ini ikut tidak pasti, walau discovery
                // secara keseluruhan sudah menyebutkan alamat kegagalannya.
                if (item.stateKnown === false) {
                    ok = false;
                    ((item.issues) || []).filter(issue => issue && issue.severity === 'error')
                        .forEach(issue => issues.push(issue));
                }
            });
        });

        return { ok, blocking, issues };
    }

    return {
        chapterKey, isBusy, acquire, registerPendingSource, pendingFor,
        novelKey, isNovelBusy, acquireNovel, acquireGroup, isHeld, pendingForNovel
    };
}

module.exports = { createChapterCoordinator, realPathSoFar, isScopeKey };
