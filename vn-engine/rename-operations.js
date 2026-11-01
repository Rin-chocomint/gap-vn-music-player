// ============================================================================
// Sesi peninjauan, penerapan, dan pembalikan rename. Kontraknya di
// KONTRAK-NAVIGASI-VN.md 10.
//
// Yang diikat layanan ini satu kalimat: RENCANA YANG DISETUJUI KREATOR ADALAH
// RENCANA YANG DITERAPKAN. Preview 3A dan penerapan memakai penyusun rencana yang
// sama, tetapi itu tidak cukup: keduanya membaca snapshot sendiri-sendiri, dan
// dua pembacaan disk yang terpisah oleh waktu berpikir kreator sangat mungkin
// membaca isi yang berbeda. Yang diperlukan bukan "penyusun yang sama", melainkan
// TRANSAKSI yang sama, dari snapshot yang sama, sampai byte-nya mendarat.
//
// Karena itu peninjauan di sini menyiapkan transaksinya lebih dulu, lalu
// menurunkan diff yang dibaca kreator DARI transaksi itu. Penerapannya kemudian
// tidak menyusun apa pun lagi; ia cuma menjalankan transaksi yang sudah ditinjau.
//
// Undo dan Redo memakai jalan yang sama persis, dan itu keputusan yang paling
// menentukan di sini. Keduanya TRANSAKSI BARU dengan pemeriksaan revisi, backup,
// jurnal, receipt, dan pemulihannya sendiri, bukan recovery atas transaksi lama
// dan bukan rename dengan nama ditukar. Recovery membereskan transaksi yang gagal
// di tengah; membatalkan rename yang sudah sah selesai adalah pekerjaan yang
// sepenuhnya berbeda, dan memakai recovery untuk itu berarti menulis tanpa satu
// pun pemeriksaan bahwa isi disk masih seperti yang ditinggalkan rename tadi.
//
// Yang TIDAK ada di sini, dan sengaja disebut: satu pun handler IPC. Putaran ini
// membangun layanannya, bukan pintunya. Tombol Terapkan, Undo, dan UX recovery
// menyusul pada putaran tersendiri, dan membuka pintu tulis lebih dulu berarti
// menerbitkan izin untuk jalur yang penanganan kegagalannya belum ada.
//
// Penyiapan identitas chapter (VN-05 C7) menumpang kebijakan sesi yang SAMA:
// handle opak, pemilik dokumen, umur, batas jumlah, panggilan ganda, pembatalan,
// dan pelepasan. Yang tidak ikut: riwayat Undo/Redo. Pintunya juga terpisah,
// beginIdentityReview() dan approveIdentitySetup(); sesi identitas ditolak
// approveAndApply(), dan sesi rename ditolak approveIdentitySetup(). Bagian 7.
// ============================================================================

const crypto = require('crypto');

// Batas retensi sesi. Bukan kerapian: tiap sesi yang masih hidup memegang sebuah
// transaksi tersiap, dan transaksi tersiap adalah izin menulis yang menunggu
// dipakai. Sesi yang ditinggalkan kreator (pindah chapter, tutup editor, lupa)
// tidak boleh menumpuk menjadi izin yang tidak pernah ditinjau ulang siapa pun.
const DEFAULT_MAX_SESSIONS = 8;
const DEFAULT_MAX_AGE_MS = 30 * 60 * 1000;

// Batas panjang riwayat pembalikan per chapter fisik. Ini batas yang BERBEDA dari
// batas sesi di atas, dan bedanya perlu disebut: delapan sesi peninjauan tidak
// pernah berarti delapan langkah Undo. Sesi adalah izin menulis yang menunggu
// dipakai, sedangkan entri riwayat cuma catatan tentang rename yang sudah selesai.
//
// Angkanya longgar karena satu entri memang kecil (dua id, satu pilihan, satu nama,
// satu cap waktu), dan yang dijaga batas ini bukan memori melainkan janjinya:
// riwayat yang tidak berbatas adalah janji yang tidak pernah kita ukur.
const DEFAULT_MAX_HISTORY_ENTRIES = 50;

function _copy(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function _isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function _issue(code, message, extra) {
    return Object.assign({ severity: 'error', code, message }, extra || {});
}

/**
 * Apakah dua konteks pemilik menunjuk dokumen dan pembukaan yang sama.
 *
 * Dibandingkan field demi field, termasuk `generation`. Nama novel dan chapter
 * yang sama belum tentu pembukaan yang sama: menutup lalu membuka lagi chapter
 * yang namanya identik menghasilkan dokumen yang isinya boleh sudah lain, dan
 * persetujuan yang lahir sebelum penutupan itu bukan persetujuan atas isi yang
 * sekarang.
 *
 * Yang TIDAK dilakukan di sini: membuktikan bahwa konteks itu benar. Layanan ini
 * tidak punya cara mengetahuinya, dan berpura-pura bisa justru berbahaya.
 * Konteks pemilik wajib datang dari perakitan main yang tepercaya; yang dijamin
 * layanan ini cuma bahwa konteks yang SAMA dipakai sejak peninjauan sampai
 * persetujuan.
 */
function sameOwner(a, b) {
    if (!_isPlainObject(a) || !_isPlainObject(b)) return false;
    return a.novel === b.novel
        && a.chapter === b.chapter
        && a.generation === b.generation
        && a.senderId === b.senderId;
}

function _readOwner(value) {
    if (!_isPlainObject(value)) return null;
    if (typeof value.novel !== 'string' || value.novel === '') return null;
    if (typeof value.chapter !== 'string' || value.chapter === '') return null;
    // Generasi dokumen boleh belum ada pada pemanggil yang tidak punya konsep itu
    // (test layanan, perkakas main), tetapi kalau disebut ia wajib berupa angka:
    // "generasi apa saja" bukan generasi.
    if (value.generation !== undefined && !Number.isInteger(value.generation)) return null;
    if (value.senderId !== undefined && !Number.isInteger(value.senderId)) return null;
    return {
        novel: value.novel,
        chapter: value.chapter,
        generation: value.generation,
        senderId: value.senderId
    };
}

/**
 * @param {object} deps
 * @param {object} deps.renameExecutor executor dari `createChapterServices()`
 * @param {object} [deps.identitySetup] penyusun transaksi identitas (VN-05 C7),
 *   juga dari `createChapterServices()`. Tanpa ini peninjauan identitas ditolak.
 * @param {function():string} [deps.now]
 * @param {function():string} [deps.newReviewHandle]
 * @param {number} [deps.maxSessions]
 * @param {number} [deps.maxAgeMs]
 * @param {number} [deps.maxHistoryEntries] panjang riwayat pembalikan per chapter
 */
function createRenameOperations(deps) {
    const opts = deps || {};
    const executor = opts.renameExecutor;
    if (!executor || typeof executor.prepareRenameTransaction !== 'function'
        || typeof executor.applyRenameTransaction !== 'function') {
        throw new Error('createRenameOperations: renameExecutor wajib dioper perakitan ' +
            'engine (lihat vn-engine/chapter-services.js).');
    }

    const identitySetup = opts.identitySetup || null;
    const now = typeof opts.now === 'function' ? opts.now : () => new Date().toISOString();
    const clock = typeof opts.clock === 'function' ? opts.clock : () => Date.now();
    const makeHandle = typeof opts.newReviewHandle === 'function'
        ? opts.newReviewHandle
        : () => 'rev_' + crypto.randomBytes(12).toString('hex');
    const maxSessions = Number.isInteger(opts.maxSessions) && opts.maxSessions > 0
        ? opts.maxSessions : DEFAULT_MAX_SESSIONS;
    const maxAgeMs = Number.isInteger(opts.maxAgeMs) && opts.maxAgeMs > 0
        ? opts.maxAgeMs : DEFAULT_MAX_AGE_MS;
    const maxHistoryEntries =
        Number.isInteger(opts.maxHistoryEntries) && opts.maxHistoryEntries > 0
            ? opts.maxHistoryEntries : DEFAULT_MAX_HISTORY_ENTRIES;

    // Catatan sesi TIDAK pernah keluar dari sini. Pemanggil cuma memegang handle
    // opak; tiket, rencana otoritatif, dan identitas fisik chapter tinggal di
    // dalam. Menyerahkan tiketnya berarti menyerahkan izin menulis, dan pemanggil
    // berikutnya tidak punya cara membedakan tiket yang sah dari tiket yang sudah
    // disunting.
    const sessions = new Map();

    /**
     * Apakah izin sesi ini sudah habis umurnya.
     *
     * Kebijakannya tegas: sesi hidup selama umurnya KURANG DARI `maxAgeMs`, jadi
     * tepat pada batas ia sudah habis. Batas yang setengah terbuka lebih mudah
     * diterangkan daripada batas yang bergantung pada arah pembulatan.
     */
    function _isExpired(record) {
        return (clock() - record.createdAtMs) >= maxAgeMs;
    }

    function _releaseRecord(record) {
        if (record.released) return;
        record.released = true;
        // Yang dilepas catatan di MEMORI. Artefak transaksi di disk sengaja
        // dibiarkan: kalau penerapannya sempat berjalan dan berhenti di tengah,
        // jurnal dan backup itulah satu-satunya jalan pulih, dan sesi yang hilang
        // tidak boleh ikut menghapusnya.
        if (typeof executor.releasePreparedTransaction === 'function') {
            executor.releasePreparedTransaction(record.transactionId);
        }
        sessions.delete(record.handle);
    }

    /**
     * Buang sesi yang kedaluwarsa, lalu sesi tertua bila jumlahnya berlebih.
     *
     * Sesi yang SEDANG menerapkan tidak pernah dibuang di sini. Melepasnya di
     * tengah penulisan berarti membuang satu-satunya pihak yang tahu bahwa
     * penerapan itu sedang berjalan, dan panggilan berikutnya akan merasa berhak
     * memulai transaksi kedua.
     */
    function _prune(budget) {
        const nowMs = clock();
        [...sessions.values()].forEach((record) => {
            if (record.status === 'menerapkan') return;
            if (nowMs - record.createdAtMs >= maxAgeMs) _releaseRecord(record);
        });
        const alive = [...sessions.values()]
            .filter(record => record.status !== 'menerapkan')
            .sort((a, b) => a.createdAtMs - b.createdAtMs);
        // Dipanggil SEBELUM sesi baru dibuat, jadi anggarannya dikurangi satu:
        // memangkas sampai pas batas lalu menambah satu lagi membuat batasnya tidak
        // pernah benar-benar berlaku.
        let excess = sessions.size - (Number.isInteger(budget) ? budget : maxSessions);
        while (excess > 0 && alive.length > 0) {
            _releaseRecord(alive.shift());
            excess--;
        }
    }

    /**
     * Hasil terminal sebagai salinan lepas, beserta diagnosisnya.
     *
     * `Object.assign()` cuma menyalin lapisan luar, dan itu tidak cukup: objek
     * `result` beserta receipt bersarangnya akan tetap dibagi dengan pemanggil.
     * Pemanggil yang menyunting hasil pertamanya lalu merusak jawaban atas
     * pertanyaan berikutnya, dan yang rusak bukan disknya melainkan laporan yang
     * kelak menentukan apa yang dilakukan UI.
     *
     * Diagnosis ikut disimpan. Pengulangan kegagalan yang kehilangan sebabnya
     * lebih buruk daripada kegagalan itu sendiri: yang bertanya lagi menerima
     * "gagal" tanpa satu kalimat pun yang dapat ditindaklanjuti.
     */
    function _outcomeOf(record, repeated) {
        const outcome = record.outcome;
        return {
            ok: outcome.ok,
            state: outcome.state,
            result: _copy(outcome.result),
            issues: _copy(outcome.issues),
            repeated: !!repeated
        };
    }

    /** Proyeksi yang boleh dibaca pemanggil. Salinan lepas, tiap kali dibuat lagi. */
    function _projectionOf(record) {
        const plan = record.ticket.plan;
        const changes = plan.changes || [];
        return _copy({
            handle: record.handle,
            planFingerprint: record.planFingerprint,
            storyTitle: record.storyTitle,
            chapter: record.chapter,
            languages: record.ticket.languages,
            selection: record.selection,
            newName: record.newName,
            status: plan.status,
            safeToApply: plan.safeToApply,
            verification: record.ticket.verification,
            requiresDecision: record.ticket.requiresDecision,
            documents: record.ticket.documents.map(doc => ({
                role: doc.role,
                lang: doc.lang,
                byteRevision: doc.sourceByteRevision,
                candidateByteRevision: doc.candidateByteRevision,
                changeCount: doc.role === 'source'
                    ? changes.filter(c => c.scope === 'script').length
                    : changes.filter(c => c.scope === 'translation' && c.lang === doc.lang).length
            })),
            declarationMap: plan.declarationMap || [],
            changes,
            references: plan.references || { changed: [], preserved: [], unverifiable: [] },
            limits: plan.limits || [],
            reviewedAt: record.reviewedAt
        });
    }

    /**
     * Proyeksi sesi pembalikan. Bentuknya sengaja BERBEDA dari proyeksi rename.
     *
     * Pembalikan tidak punya rencana planner, jadi tidak ada daftar perubahan per
     * rujukan yang jujur dapat ditampilkan. Mengarang satu rencana kosong untuknya
     * cuma akan membuat pemanggil menyangka ia membaca diff yang pernah disusun.
     * Yang benar-benar diketahui: arah, entri riwayat mana yang dibalik, dan revisi
     * byte tiap dokumen sebelum dan sesudah.
     */
    function _reversalProjectionOf(record, entry) {
        return _copy({
            handle: record.handle,
            operation: record.operation,
            planFingerprint: record.planFingerprint,
            storyTitle: record.storyTitle,
            chapter: record.chapter,
            languages: record.ticket.languages,
            sourceTransactionId: record.sourceTransactionId,
            historyPosition: record.historyPosition,
            entry: {
                transactionId: entry.transactionId,
                selection: entry.selection,
                newName: entry.newName,
                appliedAt: entry.appliedAt,
                state: entry.state
            },
            documents: record.ticket.documents.map(doc => ({
                role: doc.role,
                lang: doc.lang,
                byteRevision: doc.sourceByteRevision,
                candidateByteRevision: doc.candidateByteRevision
            })),
            reviewedAt: record.reviewedAt
        });
    }

    /**
     * Cari sesi milik pemanggil ini. Tiga penolakan yang berbeda, dan bedanya
     * penting bagi yang membaca diagnosisnya.
     */
    function _findSession(handle, owner, issues) {
        const record = typeof handle === 'string' ? sessions.get(handle) : undefined;
        if (!record) {
            issues.push(_issue('SESI_TIDAK_DIKENAL',
                'Tidak ada sesi peninjauan dengan handle itu pada layanan ini. Sesi yang ' +
                'dibuat sebelum aplikasi dimulai ulang, atau yang sudah dilepas, memang ' +
                'tidak berlaku lagi. Tinjau ulang rencananya.'));
            return null;
        }
        if (!sameOwner(record.owner, owner)) {
            issues.push(_issue('SESI_MILIK_DOKUMEN_LAIN',
                'Sesi peninjauan ini milik pembukaan dokumen yang berbeda, jadi persetujuan ' +
                'atasnya tidak berlaku di sini. Chapter yang namanya sama dan dibuka ulang ' +
                'adalah dokumen yang berbeda.'));
            return null;
        }
        return record;
    }

    /**
     * Chapter yang boleh disentuh permintaan ini, sebagai identitas FISIK.
     *
     * Dua sumber identitas pada satu permintaan adalah dua kesempatan untuk tidak
     * cocok. Konteks pemilik menyebut dokumen mana yang sedang dibuka, dan
     * `storyTitle`/`chapter` menyebut apa yang mau dikerjakan; menerimanya apa
     * adanya berarti konteks yang SAH untuk chapter A dapat membuka izin menulis
     * atas chapter B. Ini bukan soal renderer yang memalsukan identitas, melainkan
     * API yang membiarkan keduanya berbeda.
     *
     * Perbandingannya lewat resolver dan kunci produk yang sama, jadi dua ejaan
     * yang menunjuk folder yang sama (junction, symlink, nama pendek 8.3) tetap
     * dokumen yang sama, persis seperti yang berlaku bagi koordinator dan executor.
     *
     * Satu jalur untuk semua pintu masuk, dan itu bukan soal kerapian: penjaga yang
     * disalin per pintu adalah penjaga yang kelak diperbaiki di satu tempat saja.
     */
    function _ownedChapter(req, issues, actionLabel) {
        const owner = _readOwner(req.owner);
        if (!owner) {
            issues.push(_issue('KONTEKS_PEMILIK_TIDAK_SAH',
                actionLabel + ' harus menyebut dokumen pemiliknya (novel, chapter, dan ' +
                'generasi pemuatannya bila ada) dari perakitan yang dipercaya.'));
            return null;
        }
        const target = executor.chapterIdentity({
            storyTitle: req.storyTitle, chapter: req.chapter
        });
        const ownerDocument = executor.chapterIdentity({
            storyTitle: owner.novel, chapter: owner.chapter
        });
        if (!target.ok || !ownerDocument.ok) {
            target.issues.concat(ownerDocument.issues).forEach(issue => issues.push(issue));
            return null;
        }
        if (target.canonicalKey !== ownerDocument.canonicalKey) {
            issues.push(_issue('SASARAN_BUKAN_DOKUMEN_PEMILIK',
                actionLabel + ' ini menyebut chapter yang berbeda dari dokumen yang sedang ' +
                'dibuka pemiliknya, jadi tidak ada yang berhak menyetujuinya.',
                { expected: ownerDocument.canonicalKey, current: target.canonicalKey }));
            return null;
        }
        return { owner, canonicalKey: target.canonicalKey };
    }

    // ------------------------------------------------------------------------
    // 1. Riwayat pembalikan per chapter fisik
    //
    // Satu tumpukan lurus per chapter FISIK, bukan per ejaan path dan bukan per
    // editor: yang dibalik adalah isi disk, dan disk cuma satu. Dua editor yang
    // membuka chapter yang sama lewat dua ejaan berbeda karena itu membaca riwayat
    // yang sama, dan memang harus.
    //
    // Yang masuk riwayat CUMA commit yang terbukti lewat receipt. Rencana yang
    // ditolak tidak pernah menyentuh disk, jadi ia tidak memindahkan apa pun dan
    // tidak memotong cabang Redo. Penerapan yang gagal di tengah juga tidak, walau
    // sebagian dokumennya sempat tertulis: yang menentukan bukan berapa banyak yang
    // sudah ditulis, melainkan apakah transaksinya selesai.
    //
    // Riwayat ini hidup di MEMORI dan berakhir bersama prosesnya. Artefak transaksi
    // di disk tetap ada dan tetap dapat diperiksa maupun dipulihkan sesudah aplikasi
    // dimulai ulang, tetapi Undo tidak ditawarkan lagi untuk rename dari sesi
    // sebelumnya. Batas ini disebut di kontrak 11.7, bukan disamarkan.
    //
    // Panjangnya dibatasi `maxHistoryEntries`, dan batas itu ikut dilaporkan
    // `inspectChapter()` supaya pemakainya tidak perlu menebak berapa langkah yang
    // masih dapat dibatalkan.
    // ------------------------------------------------------------------------

    const histories = new Map();

    /** Riwayat yang sudah ada, atau riwayat kosong yang TIDAK dicatat. */
    function _readHistory(canonicalKey) {
        return histories.get(canonicalKey) || { entries: [], position: 0 };
    }

    /**
     * Riwayat yang siap ditulisi. Cuma jalur commit yang memanggil ini.
     *
     * Membaca riwayat sebuah chapter tidak boleh melahirkan catatannya. Kalau
     * begitu, sekadar membuka chapter satu per satu sudah cukup untuk menumpuk
     * catatan kosong yang tidak pernah dipakai siapa pun.
     */
    function _historyFor(canonicalKey) {
        let history = histories.get(canonicalKey);
        if (!history) {
            history = { entries: [], position: 0, dropped: 0 };
            histories.set(canonicalKey, history);
        }
        return history;
    }

    /**
     * Buang entri PALING TUA sampai panjangnya kembali di dalam batas.
     *
     * Yang dibuang catatan di MEMORI, dan cuma itu. Jurnal, backup, receipt, dan
     * folder artefak transaksinya tidak disentuh sama sekali: rename yang entrinya
     * dibuang tetap berlaku, tetap punya bukti selesai, dan tetap dapat diperiksa
     * lewat artefaknya. Yang hilang cuma TAWARAN membatalkannya. Menghapus artefak
     * di sini akan menukar batas kenyamanan menjadi penghapusan bukti, dan bukti
     * itulah satu-satunya jalan pulih kalau sesuatu terputus belakangan.
     *
     * Yang tertua duluan, karena yang paling mungkin ingin ditarik kembali kreator
     * adalah yang paling baru. `position` ikut bergeser sebanyak yang dibuang, jadi
     * urutan Undo/Redo entri yang tersisa tidak berubah sedikit pun.
     *
     * Saat pemangkasan berjalan, SELURUH entri pasti berstatus `applied`: ia cuma
     * dipanggil sesudah rename committed, dan rename committed memotong cabang Redo
     * lebih dulu. Jadi pemangkasan tidak pernah membuang entri `undone` yang
     * pengulangannya masih ditawarkan. `Math.max()` di bawah menjaga invarian itu
     * tetap benar kalau kelak ada jalur lain yang mendorong entri.
     */
    function _trimHistory(history) {
        const excess = history.entries.length - maxHistoryEntries;
        if (excess <= 0) return;
        history.entries.splice(0, excess);
        history.dropped += excess;
        history.position = Math.max(0, history.position - excess);
    }

    /**
     * Entri yang boleh dibalik sekarang, beserta posisinya.
     *
     * `position` adalah JUMLAH entri yang sedang berlaku, jadi Undo selalu
     * mengerjakan entri di bawahnya dan Redo entri tepat di atasnya. Bentuk itu
     * yang membuat disiplin tumpukannya lurus dengan sendirinya: tidak ada cara
     * mengulang rename kedua selama rename pertama masih dibatalkan.
     *
     * Yang dibalik bukan entrinya, melainkan `currentTransactionId`: transaksi yang
     * keadaan SESUDAH-nya sekarang ada di disk. Untuk entri yang baru diterapkan ia
     * rename itu sendiri; sesudah sebuah Undo committed ia transaksi Undo tadi,
     * yang backup-nya justru memuat hasil rename. Karena itu Redo tidak butuh
     * cabang sendiri, cukup membalik transaksi yang lain.
     */
    function _reversalTarget(history, operation) {
        if (operation === 'undo') {
            if (history.position <= 0) {
                return { ok: false, code: 'TIDAK_ADA_YANG_DAPAT_DIBATALKAN',
                    message: 'Tidak ada rename yang berlaku pada chapter ini untuk ' +
                        'dibatalkan dari sesi aplikasi yang sedang berjalan.' };
            }
            const index = history.position - 1;
            const entry = history.entries[index];
            if (!entry || entry.state !== 'applied') {
                return { ok: false, code: 'RIWAYAT_TIDAK_KONSISTEN',
                    message: 'Catatan riwayat chapter ini tidak sejalan dengan posisinya, ' +
                        'jadi tidak ada pembatalan yang dapat dipertanggungjawabkan.' };
            }
            return { ok: true, entry, index, position: history.position };
        }
        if (history.position >= history.entries.length) {
            return { ok: false, code: 'TIDAK_ADA_YANG_DAPAT_DIULANG',
                message: 'Tidak ada pembatalan pada chapter ini yang dapat diulang.' };
        }
        const index = history.position;
        const entry = history.entries[index];
        if (!entry || entry.state !== 'undone') {
            return { ok: false, code: 'RIWAYAT_TIDAK_KONSISTEN',
                message: 'Catatan riwayat chapter ini tidak sejalan dengan posisinya, jadi ' +
                    'tidak ada pengulangan yang dapat dipertanggungjawabkan.' };
        }
        return { ok: true, entry, index, position: history.position };
    }

    /**
     * Pindahkan riwayat, dan cuma karena commit yang terbukti.
     *
     * Dipanggil tepat sekali per sesi, dari cabang yang mencatat hasil terminalnya.
     * Panggilan kedua atas handle yang sama tidak pernah sampai ke sini: ia sudah
     * dijawab dari hasil yang tersimpan.
     */
    function _recordCommit(record, receipt) {
        const history = _historyFor(record.canonicalKey);
        if (record.operation === 'rename') {
            // Rename baru MEMOTONG cabang Redo. Pembatalan yang belum diulang lalu
            // ditimpa pekerjaan baru tidak dapat diulang lagi: byte sesudahnya
            // disusun di atas isi yang sudah bukan isi itu, dan menawarkannya
            // berarti menawarkan penimpaan yang tidak pernah diminta siapa pun.
            history.entries.length = history.position;
            history.entries.push({
                transactionId: record.transactionId,
                currentTransactionId: record.transactionId,
                planFingerprint: record.planFingerprint,
                selection: _copy(record.selection),
                newName: record.newName,
                state: 'applied',
                appliedAt: receipt && receipt.recordedAt ? receipt.recordedAt : now()
            });
            history.position = history.entries.length;
            _trimHistory(history);
            return;
        }

        const target = _reversalTarget(history, record.operation);
        if (!target.ok || target.entry.currentTransactionId !== record.sourceTransactionId) {
            // Tidak dapat terjadi lewat jalur yang ada: pengikatan di
            // _checkApproval() sudah memastikannya tepat sebelum penerapan, dan
            // layanan ini sinkron. Kalau toh terjadi, yang benar adalah DIAM, bukan
            // menebak entri mana yang dimaksud. Byte-nya sudah ada di disk, dan
            // riwayat yang salah tunjuk akan menawarkan pembalikan berikutnya atas
            // transaksi yang bukan itu.
            return;
        }
        target.entry.currentTransactionId = record.transactionId;
        if (record.operation === 'undo') {
            target.entry.state = 'undone';
            history.position--;
        } else {
            target.entry.state = 'applied';
            history.position++;
        }
    }

    // ------------------------------------------------------------------------
    // 2. Membuka peninjauan
    // ------------------------------------------------------------------------

    /**
     * Susun transaksinya SEKARANG, lalu turunkan diff-nya dari transaksi itu.
     *
     * Urutan ini yang membuat "yang disetujui = yang diterapkan" bukan sekadar
     * harapan. Menyusun diff dari pembacaan terpisah lalu menyiapkan transaksi
     * belakangan berarti kreator menyetujui angka yang lahir dari isi disk yang
     * sudah bukan isi yang akan ditulisi.
     *
     * Tidak ada kunci chapter yang dipegang sesudah fungsi ini pulang. Kreator
     * boleh membaca diff selama yang ia mau, dan selama itu writer lain tetap
     * boleh bekerja: yang menjaga penerapannya nanti adalah pemeriksaan ulang
     * revisi byte milik executor, bukan kunci yang ditahan sepanjang waktu baca.
     */
    function beginReview(request) {
        const issues = [];
        const req = request || {};
        const owned = _ownedChapter(req, issues, 'Peninjauan');
        if (!owned) return { ok: false, issues, review: null };
        const owner = owned.owner;

        _prune(maxSessions - 1);

        const snapshot = executor.readChapterSnapshot({
            storyTitle: req.storyTitle, chapter: req.chapter
        });
        snapshot.issues.forEach(issue => issues.push(issue));
        if (!snapshot.ok) return { ok: false, issues, review: null };

        let prepared;
        try {
            prepared = executor.prepareRenameTransaction({
                snapshot: snapshot.snapshot, selection: req.selection, newName: req.newName
            });
        } finally {
            // Snapshot-nya tidak dibutuhkan lagi sesudah rencananya tersusun, dan
            // handle yang dibiarkan hidup adalah bahan yang sah untuk menyiapkan
            // transaksi lain di belakang layanan ini.
            if (typeof executor.releaseSnapshot === 'function') {
                executor.releaseSnapshot(snapshot.snapshot.snapshotId);
            }
        }
        prepared.issues.forEach(issue => issues.push(issue));

        if (!prepared.ok) return { ok: false, issues, review: null };
        if (prepared.noop) {
            // Nol perubahan bukan kesalahan, dan justru karena itu tidak boleh
            // membuka sesi: sesi adalah izin menulis yang menunggu, dan tidak ada
            // yang perlu ditulis.
            return { ok: true, issues, review: null, noop: true, message: prepared.message };
        }

        const handle = makeHandle();
        const record = {
            handle,
            operation: 'rename',
            transactionId: prepared.transaction.transactionId,
            planFingerprint: prepared.transaction.planFingerprint,
            ticket: prepared.transaction,
            storyTitle: snapshot.snapshot.storyTitle,
            chapter: snapshot.snapshot.chapter,
            // Identitas FISIK chapter saat ditinjau. Ejaan path yang sama boleh
            // menunjuk folder lain sesudah ini, dan executor akan menolaknya; yang
            // disimpan di sini supaya penolakannya dapat diterangkan.
            canonicalKey: snapshot.snapshot.canonicalKey,
            selection: _copy(req.selection),
            newName: req.newName,
            owner,
            status: 'ditinjau',
            outcome: null,
            released: false,
            reviewedAt: now(),
            createdAtMs: clock()
        };
        sessions.set(handle, record);

        return { ok: true, issues, review: _projectionOf(record), noop: false };
    }

    // ------------------------------------------------------------------------
    // 3. Membuka pembatalan dan pengulangan
    //
    // Bentuknya sama persis dengan peninjauan rename, dan itu bukan kebetulan.
    // Sesi yang sama berarti umur izin, sasaran pemilik, pembatalan, pelepasan,
    // penolakan panggilan ganda, dan salinan hasil yang sama pula. Menyalinnya
    // menjadi jalur kedua adalah cara paling gampang membuat salah satu di antara
    // semua itu diam-diam tidak berlaku bagi Undo.
    // ------------------------------------------------------------------------

    function _beginReversal(request, operation) {
        const issues = [];
        const req = request || {};
        const owned = _ownedChapter(req, issues,
            operation === 'undo' ? 'Pembatalan' : 'Pengulangan');
        if (!owned) return { ok: false, issues, review: null };

        const history = _readHistory(owned.canonicalKey);
        const target = _reversalTarget(history, operation);
        if (!target.ok) {
            issues.push(_issue(target.code, target.message));
            return { ok: false, issues, review: null };
        }

        _prune(maxSessions - 1);

        // Yang dioper ke executor CUMA id transaksinya. Path, byte, revisi, dan
        // daftar bahasa dibaca executor dari jurnal dan backup transaksi itu
        // sendiri; layanan ini tidak punya satu pun byte untuk dititipkan, dan
        // memang tidak boleh punya.
        const prepared = executor.prepareRestoreTransaction({
            sourceTransactionId: target.entry.currentTransactionId
        });
        prepared.issues.forEach(issue => issues.push(issue));
        if (!prepared.ok) return { ok: false, issues, review: null };

        const handle = makeHandle();
        const record = {
            handle,
            operation,
            transactionId: prepared.transaction.transactionId,
            planFingerprint: prepared.transaction.planFingerprint,
            ticket: prepared.transaction,
            storyTitle: prepared.transaction.storyTitle,
            chapter: prepared.transaction.chapter,
            canonicalKey: owned.canonicalKey,
            sourceTransactionId: target.entry.currentTransactionId,
            historyPosition: target.position,
            historyEntryId: target.entry.transactionId,
            owner: owned.owner,
            status: 'ditinjau',
            outcome: null,
            released: false,
            reviewedAt: now(),
            createdAtMs: clock()
        };
        sessions.set(handle, record);

        return { ok: true, issues, review: _reversalProjectionOf(record, target.entry),
            noop: false };
    }

    /**
     * Batalkan rename terakhir yang masih berlaku pada chapter ini.
     */
    function beginUndoReview(request) {
        return _beginReversal(request, 'undo');
    }

    /**
     * Ulangi kembali pembatalan terakhir pada chapter ini.
     */
    function beginRedoReview(request) {
        return _beginReversal(request, 'redo');
    }

    // ------------------------------------------------------------------------
    // 4. Menyetujui dan menerapkan
    // ------------------------------------------------------------------------

    /**
     * Apakah persetujuan yang dibawa permintaan ini benar-benar persetujuan untuk
     * operasi INI.
     *
     * Empat pengikatan sekaligus, dan tiap satunya menutup kekeliruan yang berbeda.
     * Arah menutup persetujuan Undo yang dipakai untuk Redo. Sidik jari menutup
     * persetujuan atas pasangan byte, chapter, dan revisi yang lain. Posisi riwayat
     * menutup persetujuan yang lahir sebelum tumpukannya bergeser. Dan pemeriksaan
     * terakhir, yang paling mudah terlewat, menutup posisi yang angkanya kebetulan
     * kembali sama padahal isinya sudah transaksi yang lain.
     *
     * @returns {boolean} true kalau permintaan ini DITOLAK.
     */
    function _checkApproval(record, req, issues) {
        const approval = req.approval;
        if (record.operation === 'rename' || record.operation === 'identity') {
            // Persetujuan pembatalan tidak berlaku untuk rename, dan sebaliknya.
            // Keduanya sama-sama menulis seluruh dokumen chapter ini, jadi tertukar
            // sedikit pun berarti menulis yang tidak disetujui siapa pun. Penerapan
            // identitas mengikuti aturan yang sama dengan arahnya sendiri.
            if (_isPlainObject(approval) && approval.direction !== undefined
                && approval.direction !== record.operation) {
                issues.push(_issue('PERSETUJUAN_BUKAN_UNTUK_ARAH_INI',
                    'Persetujuan ini menyebut arah "' + approval.direction + '", sedangkan ' +
                    'yang ditinjau penerapan ' + record.operation + '.'));
                return true;
            }
            return false;
        }

        if (!_isPlainObject(approval)) {
            issues.push(_issue('PERSETUJUAN_BELUM_ADA',
                'Pembalikan menulis seluruh dokumen chapter ini, jadi ia menuntut ' +
                'persetujuan yang menyebut arah, sidik jari, dan posisi riwayatnya.'));
            return true;
        }
        if (approval.direction !== record.operation) {
            issues.push(_issue('PERSETUJUAN_BUKAN_UNTUK_ARAH_INI',
                'Persetujuan ini menyebut arah "' + approval.direction + '", sedangkan yang ' +
                'ditinjau "' + record.operation + '".'));
            return true;
        }
        if (approval.planFingerprint !== record.planFingerprint) {
            issues.push(_issue('PERSETUJUAN_UNTUK_RENCANA_LAIN',
                'Persetujuan ini terikat ke sidik jari transaksi yang berbeda, jadi ia ' +
                'bukan persetujuan atas pembalikan ini.'));
            return true;
        }
        if (approval.historyPosition !== record.historyPosition) {
            issues.push(_issue('PERSETUJUAN_POSISI_RIWAYAT_LAIN',
                'Persetujuan ini menyebut posisi riwayat yang berbeda dari posisi yang ' +
                'ditinjau, jadi ia bukan persetujuan atas langkah ini.',
                { expected: record.historyPosition, current: approval.historyPosition }));
            return true;
        }

        const history = _readHistory(record.canonicalKey);
        const target = _reversalTarget(history, record.operation);
        if (!target.ok) {
            issues.push(_issue(target.code, target.message));
            return true;
        }
        if (target.position !== record.historyPosition
            || target.entry.currentTransactionId !== record.sourceTransactionId) {
            issues.push(_issue('RIWAYAT_SUDAH_BERGESER',
                'Riwayat chapter ini sudah bergeser sejak pembalikan ini ditinjau, jadi ' +
                'yang teratas sekarang bukan lagi yang disetujui.',
                { expected: record.sourceTransactionId,
                    current: target.entry.currentTransactionId }));
            return true;
        }
        return false;
    }

    /**
     * Terapkan transaksi yang DITINJAU, bukan transaksi yang disusun ulang.
     *
     * Persetujuan wajib menyebut handle dan sidik jari rencana sekaligus. Sidik
     * jari itu mengikat chapter, revisi byte tiap dokumen, daftar bahasa, pilihan
     * rename, dan byte kandidat sekaligus (kontrak 7.3), jadi persetujuan yang
     * menyebut sidik jari lain memang persetujuan untuk rencana lain.
     */
    function approveAndApply(request) {
        return _approve(request, 'rename');
    }

    /**
     * Terapkan penyiapan identitas yang DITINJAU lewat beginIdentityReview().
     * Kebijakan sesinya sama dengan approveAndApply(); pintunya yang terpisah.
     */
    function approveIdentitySetup(request) {
        return _approve(request, 'identity');
    }

    function _approve(request, door) {
        const issues = [];
        const req = request || {};
        const owner = _readOwner(req.owner);
        if (!owner) {
            issues.push(_issue('KONTEKS_PEMILIK_TIDAK_SAH',
                'Persetujuan harus menyebut dokumen pemiliknya dari perakitan yang dipercaya.'));
            return { ok: false, state: 'ditolak', issues, result: null };
        }

        const record = _findSession(req.handle, owner, issues);
        if (!record) return { ok: false, state: 'ditolak', issues, result: null };

        // Pintu dicocokkan LEBIH DULU, sebelum hasil terminal diulang. Pintu rename
        // (yang kelak juga dibuka adapter IPC 3D) tidak boleh menjadi jalan menulis
        // identitas, atau sekadar membaca kembali hasilnya, dan sebaliknya.
        if ((record.operation === 'identity') !== (door === 'identity')) {
            issues.push(_issue('SESI_BUKAN_UNTUK_PINTU_INI',
                'Sesi ini meninjau ' + (record.operation === 'identity' ? 'penyiapan identitas' : 'rename') +
                ', jadi tidak disetujui lewat pintu ' + (door === 'identity' ? 'penyiapan identitas' : 'rename') +
                '.'));
            return { ok: false, state: 'ditolak', issues, result: null };
        }

        // Panggilan kedua TIDAK memulai transaksi kedua. Dua klik pada tombol yang
        // sama adalah kejadian biasa, dan dua transaksi untuk satu persetujuan
        // adalah cara tercepat membuat chapter yang backup-nya saling menimpa.
        if (record.status === 'menerapkan') {
            issues.push(_issue('PENERAPAN_SEDANG_BERJALAN',
                'Penerapan rencana ini sedang berjalan. Tunggu hasilnya; jangan memulai ' +
                'penerapan kedua.'));
            return { ok: false, state: 'ditolak', issues, result: null, inFlight: true };
        }
        // Hasil terminal dibaca SEBELUM umur diperiksa, dan urutan itu disengaja.
        // Umur membatasi izin MENULIS, bukan hak membaca kembali apa yang sudah
        // terjadi. Menjawab "kedaluwarsa" untuk commit yang sudah tercatat akan
        // terbaca sebagai "tidak jadi", dan itu kebalikan dari kenyataannya.
        if (record.status === 'selesai') {
            // Hasilnya diulang apa adanya, bukan dihitung lagi. Yang bertanya dua
            // kali berhak mendapat jawaban yang sama, diagnosisnya sekalian.
            return _outcomeOf(record, true);
        }
        if (record.status === 'dibatalkan') {
            issues.push(_issue('SESI_SUDAH_DIBATALKAN',
                'Peninjauan ini sudah dibatalkan, jadi persetujuannya tidak berlaku lagi.'));
            return { ok: false, state: 'ditolak', issues, result: null };
        }

        // Izin yang sudah lewat umur diperiksa DI SINI, bukan cuma saat sesi baru
        // dibuka. Pemangkasan pada `beginReview()` bergantung pada aktivitas yang
        // tidak ada hubungannya dengan persetujuan ini: kreator yang membuka satu
        // rencana lalu menunggu lama tanpa membuka rencana lain akan tetap punya
        // izin menulis yang tidak pernah ditinjau ulang siapa pun. Membersihkan
        // memori dan membatasi masa berlaku izin adalah dua hal yang berbeda.
        if (_isExpired(record)) {
            issues.push(_issue('SESI_KEDALUWARSA',
                'Peninjauan ini sudah melewati batas umurnya, jadi persetujuannya tidak ' +
                'berlaku lagi. Tinjau ulang rencananya dari isi yang sekarang tersimpan.'));
            _releaseRecord(record);
            return { ok: false, state: 'ditolak', issues, result: null, expired: true };
        }

        if (req.planFingerprint !== record.planFingerprint) {
            issues.push(_issue('SIDIK_JARI_TIDAK_COCOK',
                'Persetujuan ini menyebut sidik jari rencana yang berbeda dari rencana yang ' +
                'ditinjau, jadi ia bukan persetujuan atas rencana ini.'));
            return { ok: false, state: 'ditolak', issues, result: null };
        }

        if (_checkApproval(record, req, issues)) {
            return { ok: false, state: 'ditolak', issues, result: null };
        }

        record.status = 'menerapkan';
        let applied;
        try {
            applied = record.operation === 'identity'
                ? executor.applyIdentityTransaction(record.ticket)
                : executor.applyRenameTransaction(record.ticket, { decision: req.decision });
        } catch (error) {
            // Kegagalan yang tidak terduga pun tidak boleh meninggalkan sesi dalam
            // keadaan "sedang menerapkan" selamanya: panggilan berikutnya akan
            // ditolak terus tanpa ada yang pernah menyelesaikannya.
            record.status = 'ditinjau';
            throw error;
        }

        applied.issues.forEach(issue => issues.push(issue));

        // `ditolak` berarti tidak satu byte pun berubah, dan sesi tetap boleh
        // dicoba lagi sesudah sebabnya dibereskan. Selain itu transaksinya sudah
        // menyentuh disk, jadi sesi ini habis: rencana berikutnya harus disusun
        // dari isi yang sekarang.
        const outcome = {
            ok: applied.ok,
            state: applied.state,
            issues: _copy(issues),
            result: {
                handle: record.handle,
                transactionId: record.transactionId,
                planFingerprint: record.planFingerprint,
                storyTitle: record.storyTitle,
                chapter: record.chapter,
                operation: record.operation,
                state: applied.state,
                committed: applied.state === 'committed',
                receipt: _copy(applied.receipt) || null,
                recovery: applied.recovery
                    ? { ok: !!applied.recovery.ok, state: applied.recovery.state }
                    : null,
                appliedAt: now()
            }
        };

        if (applied.state === 'ditolak') {
            record.status = 'ditinjau';
            return { ok: outcome.ok, state: outcome.state, result: _copy(outcome.result),
                issues, repeated: false };
        }

        record.status = 'selesai';
        record.outcome = outcome;

        // Riwayat bergerak CUMA di sini, dan cuma atas commit yang punya receipt.
        // Penerapan yang berhenti di tengah lalu dipulihkan tidak memindahkan apa
        // pun, walau sebagian dokumennya sempat tertulis: yang menentukan apakah
        // transaksinya selesai, bukan berapa banyak byte yang sudah mendarat.
        // Penerapan identitas tidak pernah masuk riwayat ini.
        if (record.operation !== 'identity' && applied.state === 'committed' && applied.receipt) {
            _recordCommit(record, applied.receipt);
        }

        return _outcomeOf(record, false);
    }

    // ------------------------------------------------------------------------
    // 5. Membatalkan dan melepas
    // ------------------------------------------------------------------------

    /**
     * Batalkan peninjauan yang belum diterapkan.
     *
     * Pembatalan yang datang SESUDAH commit tidak membatalkan apa pun. Byte-nya
     * sudah di disk, receipt-nya sudah tersimpan, dan melaporkannya sebagai
     * "dibatalkan" akan membuat pemanggil menyangka chapternya kembali seperti
     * semula. Yang dikembalikan di sini justru hasil penerapannya, supaya tidak
     * ada yang perlu menebak.
     */
    function cancelReview(request) {
        const issues = [];
        const req = request || {};
        const owner = _readOwner(req.owner);
        if (!owner) {
            issues.push(_issue('KONTEKS_PEMILIK_TIDAK_SAH',
                'Pembatalan harus menyebut dokumen pemiliknya dari perakitan yang dipercaya.'));
            return { ok: false, issues, released: false };
        }
        const record = _findSession(req.handle, owner, issues);
        if (!record) return { ok: false, issues, released: false };

        if (record.status === 'menerapkan') {
            issues.push(_issue('PENERAPAN_SEDANG_BERJALAN',
                'Penerapan rencana ini sedang berjalan dan tidak dapat dibatalkan dari sini.'));
            return { ok: false, issues, released: false };
        }
        if (record.status === 'selesai') {
            const terminal = _outcomeOf(record, false);
            issues.push(_issue('PENERAPAN_SUDAH_SELESAI',
                'Rencana ini sudah diterapkan (' + terminal.state + '), jadi tidak ada yang ' +
                'dibatalkan. Byte yang sudah ditulis tetap ada di disk.'));
            _releaseRecord(record);
            return { ok: false, issues, released: true, outcome: terminal.result,
                outcomeIssues: terminal.issues };
        }

        record.status = 'dibatalkan';
        _releaseRecord(record);
        return { ok: true, issues, released: true };
    }

    /**
     * Lepas seluruh sesi milik sebuah dokumen, mis. saat chapternya ditutup.
     *
     * Yang dicocokkan novel dan chapternya saja, bukan generasinya: begitu sebuah
     * chapter ditutup, SELURUH pembukaan lamanya ikut berakhir. Sesi yang sedang
     * menerapkan dibiarkan, karena melepasnya di tengah penulisan membuang
     * satu-satunya pihak yang tahu penerapan itu sedang berjalan.
     */
    function releaseReviewsFor(request) {
        const req = request || {};
        const novel = req.novel;
        const chapter = req.chapter;
        const released = [];
        [...sessions.values()].forEach((record) => {
            if (record.owner.novel !== novel || record.owner.chapter !== chapter) return;
            if (record.status === 'menerapkan') return;
            released.push(record.handle);
            _releaseRecord(record);
        });
        return { ok: true, released };
    }

    /** Jumlah sesi yang masih hidup. Untuk diagnosis dan test retensi. */
    function activeReviewCount() {
        return sessions.size;
    }

    // ------------------------------------------------------------------------
    // 6. Pemeriksaan dan pemulihan terarah
    //
    // Dua pintu baca-dan-pulihkan untuk chapter yang sedang dibuka pemiliknya.
    // Keduanya memakai penjaga pemilik yang sama dengan peninjauan, dan tidak
    // satu pun menerima path, byte, atau berkas backup dari pemanggil.
    // ------------------------------------------------------------------------

    /**
     * Riwayat pembalikan chapter ini beserta transaksi yang masih menahannya.
     *
     * `ok` berarti keadaan yang menyangkut CHAPTER INI diketahui, bukan "tidak ada
     * masalah" dan bukan "seluruh akar artefak sehat". Transaksi yang keadaannya
     * tidak terbaca tetap muncul di `pending` dengan `stateKnown: false`, dan itu
     * jawaban yang berbeda dari "tidak ada yang tertunda": menyamakan keduanya
     * mengubah kegagalan membaca direktori menjadi lampu hijau.
     *
     * Kegagalan yang beralamat pada chapter LAIN sengaja tidak menjatuhkan jawaban
     * ini. Pemilik chapter yang sehat tidak perlu ikut membaca diagnosis tentang
     * chapter yang tak ada hubungannya dengan permintaannya, apalagi ikut ditahan
     * olehnya. Kegagalan yang TIDAK beralamat tetap menjatuhkannya, karena yang
     * gagal di situ justru pertanyaan "transaksi mana saja yang ada di sini".
     */
    function inspectChapter(request) {
        const issues = [];
        const req = request || {};
        const owned = _ownedChapter(req, issues, 'Pemeriksaan');
        if (!owned) return { ok: false, issues, history: null, pending: [] };

        const history = _readHistory(owned.canonicalKey);
        const discovery = executor.findPendingTransactions();

        // Kegagalan yang TIDAK beralamat menyangkut chapter ini juga: yang gagal
        // justru pertanyaan "transaksi mana saja yang ada di sini". Kegagalan yang
        // beralamat pada chapter lain tidak ikut dibawa ke sini, supaya pemilik
        // chapter ini tidak membaca diagnosis yang bukan urusannya.
        if (!discovery.failuresScoped) {
            discovery.issues.filter(issue => issue.severity === 'error')
                .forEach(issue => issues.push(issue));
        }
        const scoped = discovery.transactions.filter(
            item => item.chapterKey === owned.canonicalKey || item.chapterKey === null);
        scoped.forEach((item) => {
            (item.issues || []).filter(issue => issue.severity === 'error')
                .forEach(issue => issues.push(issue));
        });

        const adaYangTidakDiketahui = scoped.some(item => item.stateKnown === false);
        return {
            ok: discovery.failuresScoped && !adaYangTidakDiketahui,
            issues,
            history: _copy({
                position: history.position,
                limit: maxHistoryEntries,
                // Berapa entri tertua yang sudah dilepas karena batas itu. Nol
                // berarti seluruh rename sesi ini masih dapat dibatalkan.
                dropped: history.dropped || 0,
                canUndo: _reversalTarget(history, 'undo').ok,
                canRedo: _reversalTarget(history, 'redo').ok,
                entries: history.entries.map((entry, index) => ({
                    transactionId: entry.transactionId,
                    currentTransactionId: entry.currentTransactionId,
                    selection: entry.selection,
                    newName: entry.newName,
                    state: entry.state,
                    applied: index < history.position,
                    appliedAt: entry.appliedAt
                }))
            }),
            pending: _copy(scoped.map(item => ({
                transactionId: item.transactionId,
                state: item.state,
                kind: item.kind === undefined ? null : item.kind,
                restoreOf: item.restoreOf === undefined ? null : item.restoreOf,
                stateKnown: item.stateKnown !== false,
                ownedByThisChapter: item.chapterKey === owned.canonicalKey
            })))
        };
    }

    /**
     * Pulihkan satu transaksi tertunda milik chapter yang sedang dibuka.
     *
     * Sasarannya WAJIB transaksi yang ditemukan executor sendiri untuk chapter ini.
     * Pemanggil cuma menunjuk salah satu dari daftar itu; ia tidak menyebutkan
     * berkas backup, target, maupun byte apa pun. Transaksi yang pemiliknya belum
     * terbukti (`chapterKey: null`) juga ditolak: "belum diketahui" bukan berarti
     * "milik chapter ini".
     */
    function recoverPendingTransaction(request) {
        const issues = [];
        const req = request || {};
        const owned = _ownedChapter(req, issues, 'Pemulihan');
        if (!owned) return { ok: false, issues, state: null, restored: [] };

        const transactionId = req.transactionId;
        if (typeof transactionId !== 'string' || transactionId === '') {
            issues.push(_issue('TRANSAKSI_TIDAK_DISEBUT',
                'Pemulihan harus menyebut transaksi mana yang hendak diselesaikan.'));
            return { ok: false, issues, state: null, restored: [] };
        }

        const discovery = executor.findPendingTransactions();
        const found = discovery.transactions.find(item => item.transactionId === transactionId);
        if (!found) {
            discovery.issues.filter(issue => issue.severity === 'error')
                .forEach(issue => issues.push(issue));
            issues.push(_issue('TRANSAKSI_BUKAN_TERTUNDA',
                'Transaksi itu tidak ada dalam daftar transaksi tertunda yang ditemukan ' +
                'layanan, jadi tidak ada yang dipulihkan dari sini.', { transactionId }));
            return { ok: false, issues, state: null, restored: [] };
        }
        if (found.chapterKey !== owned.canonicalKey) {
            issues.push(_issue('TRANSAKSI_BUKAN_MILIK_DOKUMEN_INI',
                'Transaksi itu tidak terbukti milik chapter yang sedang dibuka, jadi ' +
                'pemulihannya tidak berhak dijalankan dari sini.',
                { transactionId, expected: owned.canonicalKey, current: found.chapterKey }));
            return { ok: false, issues, state: null, restored: [] };
        }

        const recovery = executor.recoverTransaction(transactionId);
        recovery.issues.filter(issue => issue.severity === 'error')
            .forEach(issue => issues.push(issue));

        // Keadaan sesudahnya dibaca ULANG dari bukti di disk, bukan diambil dari
        // laporan pemulihan itu sendiri. Keduanya seharusnya sama; kalau tidak,
        // yang dipercaya bukti, dan perbedaannya justru yang perlu dilaporkan.
        const verified = executor.inspectTransaction(transactionId);
        let ok = recovery.ok;
        if (recovery.ok && verified.state !== 'sudah-dipulihkan') {
            issues.push(_issue('PEMULIHAN_TIDAK_TERBUKTI',
                'Pemulihan dilaporkan selesai, tetapi bukti di disk menyebut keadaan "' +
                verified.state + '".', { transactionId, state: verified.state }));
            ok = false;
        }

        // Sesi yang memegang transaksi itu dilepas sesudah pemulihannya terbukti.
        // Transaksinya sudah selesai dan tidak akan pernah diterapkan lagi, jadi
        // izin yang masih menempel padanya tidak menjaga apa pun. Riwayat tidak
        // perlu diselaraskan: yang belum committed tidak pernah memindahkannya.
        const releasedSessions = [];
        if (ok) {
            [...sessions.values()].forEach((record) => {
                if (record.transactionId !== transactionId) return;
                if (record.status === 'menerapkan') return;
                releasedSessions.push(record.handle);
                _releaseRecord(record);
            });
        }

        return {
            ok,
            issues,
            state: verified.state,
            restored: _copy(recovery.restored) || [],
            message: recovery.message,
            releasedSessions
        };
    }

    // ------------------------------------------------------------------------
    // 7. Penyiapan identitas chapter (VN-05 C7)
    //
    // Sesi yang sama, penyusun yang lain. Layanan identitas membaca bahan lewat
    // pembaca C6, menyusun rencana lewat penyusun C6 dan planner paket A, lalu
    // menitipkan byte kandidatnya ke executor. Id calon lahir SEKALI di sana.
    // Persetujuan di _approve() menerapkan byte itu apa adanya; tidak ada generator
    // yang dipanggil lagi, dan pemanggil tidak pernah memegang byte maupun path.
    // ------------------------------------------------------------------------

    function _identityProjectionOf(record) {
        return _copy(Object.assign({}, record.projection, {
            handle: record.handle,
            planFingerprint: record.planFingerprint,
            reviewedAt: record.reviewedAt
        }));
    }

    function beginIdentityReview(request) {
        const issues = [];
        const req = request || {};
        if (!identitySetup || typeof identitySetup.prepareReview !== 'function') {
            issues.push(_issue('LAYANAN_IDENTITAS_TIDAK_TERPASANG',
                'Perakitan ini belum memasang layanan penyiapan identitas chapter.'));
            return { ok: false, issues, review: null };
        }
        const owned = _ownedChapter(req, issues, 'Peninjauan penyiapan identitas');
        if (!owned) return { ok: false, issues, review: null };

        _prune(maxSessions - 1);

        const prepared = identitySetup.prepareReview({
            storyTitle: req.storyTitle, chapter: req.chapter, canonicalKey: owned.canonicalKey
        });
        (prepared.issues || []).forEach(issue => issues.push(issue));
        if (!prepared.ok) return { ok: false, issues, review: null };
        if (prepared.noop) {
            // Sama dengan rename: nol perubahan tidak membuka izin menulis.
            return { ok: true, issues, review: null, noop: true, message: prepared.message };
        }

        const handle = makeHandle();
        const record = {
            handle,
            operation: 'identity',
            transactionId: prepared.transaction.transactionId,
            planFingerprint: prepared.transaction.planFingerprint,
            ticket: prepared.transaction,
            projection: prepared.projection,
            storyTitle: req.storyTitle,
            chapter: req.chapter,
            canonicalKey: owned.canonicalKey,
            owner: owned.owner,
            status: 'ditinjau',
            outcome: null,
            released: false,
            reviewedAt: now(),
            createdAtMs: clock()
        };
        sessions.set(handle, record);

        return { ok: true, issues, review: _identityProjectionOf(record), noop: false };
    }

    return {
        beginReview,
        beginUndoReview,
        beginRedoReview,
        beginIdentityReview,
        approveAndApply,
        approveIdentitySetup,
        cancelReview,
        releaseReviewsFor,
        activeReviewCount,
        inspectChapter,
        recoverPendingTransaction,
        maxSessions,
        maxAgeMs,
        maxHistoryEntries
    };
}

module.exports = { createRenameOperations, sameOwner };
