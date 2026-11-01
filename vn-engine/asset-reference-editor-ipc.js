// ============================================================================
// Pintu IPC editor untuk transaksi referensi aset (VN-07 C3F).
//
// Adapter tipis di atas layanan C3E (asset-reference-transaction.js), bukan
// writer kedua. Yang diterima dari renderer cuma PILIHAN: aset asal, aset
// pengganti, handle yang sudah diterbitkan main, dan id transaksi dari daftar yang
// juga diterbitkan main. Rencana penuh, kandidat dokumen, backup, receipt, token
// Undo, dan path tulis tidak pernah lewat renderer, ke arah mana pun.
//
// Tiga hal yang gampang dikira sudah dijaga layanan, padahal tidak:
//
//   1. Izin. Rencana `reviewable` bukan izin. Persetujuan diminta main lewat
//      dialog aplikasi, untuk SATU handle pratinjau, dan handle itu cuma bisa
//      memicu satu penerapan, apa pun hasilnya. Klik kedua, permintaan serentak,
//      dan hasil gagal yang ambigu tidak membuka penerapan kedua.
//   2. Draft. Layanan cuma membaca disk. Ketikan yang belum disimpan ada di
//      renderer dan di journal draft naskah; keduanya diperiksa di sini, dan
//      laporan renderer "bersih" tidak pernah cukup sendirian.
//   3. Pemilik. Konteks frame + generasi + kunci fisik novel. Dialog dan recheck
//      itu async; sesudah keduanya konteks diperiksa ulang, dan jawaban yang lahir
//      untuk editor yang sudah dimuat ulang atau novel lain tidak menulis apa pun.
//   4. Keadaan TERBARU (VN-07 C3G). Potret editorState di permintaan sudah basi begitu
//      dialog persetujuan kembali. Sesudah dialog main meminta flush ke frame editor
//      lewat sesi dokumen (editor-document-session.js) dan menilai jawabannya: editor
//      masih beku oleh operasi ini, baseline Profil/Struktur Chapter masih yang
//      diterbitkan main, urutan suntingannya tidak bergerak. Tidak menjawab = ditahan.
//
// Operasi tulis (terapkan, Undo, pulihkan) berjalan satu per satu untuk seluruh
// aplikasi. Selain menutup klik ganda lintas handle, id transaksi dialokasikan
// lebih dulu lewat slot tunggal (lihat createTransactionIdSlot), dan slot itu
// cuma benar selama tidak ada dua penerapan yang saling menyalip.
// ============================================================================
'use strict';

const crypto = require('crypto');
const { previewPlan } = require('./asset-reference-plan');
const { resolveNovelRoot } = require('./asset-usage');
const { isPathSafe, validatePathComponent, resolvePathWithinRoot, resolveNovelChapterPath } = require('./path-utils');

const TRANSACTION_ID_PATTERN = /^ar_[A-Za-z0-9_-]{1,64}$/;
// Pratinjau yang ditinggal lama tidak boleh disetujui diam-diam belakangan; recheck
// tetap jadi penentu, tapi persetujuan atas tampilan yang sudah lama tidak dilihat
// kreator bukan persetujuan yang sungguh-sungguh.
const PREVIEW_TTL_MS = 30 * 60 * 1000;
const HISTORY_LIMIT = 20;
const DETAIL_DOCUMENTS = 12;
const MAX_SELECTION_LENGTH = 1024;

function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function plain(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function rejected(code, message, extra) {
    return Object.assign({ success: false, outcome: 'ditolak', code, message,
        issues: [{ severity: 'error', code, message }] }, extra || {});
}

function sha256(text) {
    return crypto.createHash('sha256').update(text).digest('hex');
}

/**
 * Id transaksi yang ditentukan pintu ini SEBELUM layanan dipanggil, supaya catatan
 * Undo `applying` bisa ditulis lebih dulu (lihat asset-reference-undo-store.js).
 * Layanan memanggil `take()` tepat sekali per commit; di luar penerapan pintu ini
 * slotnya kosong dan `take()` membuat id baru dengan bentuk bawaan layanan.
 */
function createTransactionIdSlot() {
    let armed = null;
    const fresh = () => 'ar_' + Date.now().toString(36) + '_' + crypto.randomBytes(6).toString('hex');
    return {
        arm() { armed = fresh(); return armed; },
        disarm() { armed = null; },
        take() {
            const id = armed || fresh();
            armed = null;
            return id;
        }
    };
}

const OUTCOMES = {
    committed: 'berhasil',
    stale: 'basi',
    blocked: 'ditahan',
    rejected: 'ditolak',
    'rolled-back': 'dikembalikan',
    'needs-recovery': 'perlu-recovery',
    'undo-conflict': 'konflik',
    recovered: 'dipulihkan',
    'recovery-conflict': 'konflik',
    unknown: 'tidak-dapat-dipastikan'
};

function serviceView(result) {
    const value = result || {};
    // Disalin per field, bukan Object.assign: token Undo hasil commit tidak boleh
    // ikut terkirim ke renderer lewat field yang lupa dibuang.
    return {
        state: value.state || null,
        code: value.code || null,
        message: value.message || null,
        transactionId: value.transactionId || null,
        terminal: value.terminal === true,
        receipt: value.receipt ? plain(value.receipt) : null,
        reasons: plain(value.reasons || []),
        blockers: plain(value.blockers || []),
        pending: plain(value.pending || []),
        restored: plain(value.restored || []),
        conflicts: plain(value.conflicts || []),
        recovery: value.recovery ? plain(value.recovery) : null,
        written: Number.isInteger(value.written) ? value.written : null,
        issues: (value.issues || []).filter(Boolean).map(item => plain({
            severity: item.severity || 'error', code: item.code || null, message: item.message || '',
            document: item.document || undefined
        }))
    };
}

/**
 * @param {object} deps
 * @param {object} deps.ipcMain
 * @param {object|null} deps.service hasil composeAssetReferenceTransactions(), atau
 *   null bila perakitannya gagal; handler tetap dipasang dan menjawab sebabnya
 * @param {string|null} [deps.serviceFailure]
 * @param {object|null} deps.undoStore createAssetReferenceUndoStore()
 * @param {string|null} [deps.undoStoreFailure]
 * @param {object} deps.ids createTransactionIdSlot() yang sama dengan komposisi
 * @param {object} deps.coordinator koordinator perakitan
 * @param {string} deps.visualNovelsRoot
 * @param {object|null} deps.draftService hasil script-draft-ipc.registerHandlers()
 * @param {object|null} deps.editorSessions hasil editor-document-session.registerHandlers(); tanpa
 *   itu semua penulisan ditahan (`SESI_DOKUMEN_TIDAK_TERPASANG`)
 * @param {function(object):boolean} deps.isEditorSender
 * @param {function} deps.getMainWindow
 * @param {object} deps.dialog `showMessageBox`
 * @param {function} [deps.stopPreview]
 * @param {function():number} [deps.clock]
 * @param {function():string} [deps.newHandle]
 */
function registerHandlers(deps) {
    const options = deps || {};
    const { ipcMain, service, undoStore, ids, coordinator, visualNovelsRoot, draftService, editorSessions,
        getMainWindow, dialog, stopPreview } = options;
    if (!ipcMain || typeof ipcMain.handle !== 'function') {
        throw new Error('asset-reference-editor-ipc.registerHandlers: ipcMain wajib dioper perakitan engine.');
    }
    if (!coordinator || typeof coordinator.novelKey !== 'function' || typeof visualNovelsRoot !== 'string') {
        throw new Error('asset-reference-editor-ipc.registerHandlers: koordinator dan akar novel wajib dioper perakitan.');
    }
    const senderGuard = typeof options.isEditorSender === 'function' ? options.isEditorSender : () => false;
    const clock = typeof options.clock === 'function' ? options.clock : () => Date.now();
    const newHandle = typeof options.newHandle === 'function'
        ? options.newHandle : () => crypto.randomBytes(24).toString('hex');
    const slot = ids || createTransactionIdSlot();

    const contexts = new Map();
    const sessions = new Map();
    // Token yang gagal disimpan ke undoStore. Hidup cuma selama proses ini, dan
    // jawaban status menyebutnya begitu; tidak pernah diklaim bertahan lintas restart.
    const memoryTokens = new Map();
    let nextGeneration = 0;
    let busy = null;
    let lifecycleAttached = false;

    // ------------------------------------------------------------------------
    // Konteks pemilik
    // ------------------------------------------------------------------------

    const senderRejected = () => rejected('PEMANGGIL_BUKAN_EDITOR',
        'Permintaan ini tidak datang dari frame editor utama, jadi tidak ada yang dijalankan.');
    const documentChanged = () => rejected('KONTEKS_EDITOR_BERGANTI',
        'Editor sudah dimuat ulang atau berpindah novel sejak permintaan ini dibuat. Tidak ada yang ditulis; ' +
        'buka lagi panel rujukan aset dari novel yang sekarang terbuka.');
    const serviceUnavailable = () => rejected('LAYANAN_TRANSAKSI_ASET_TIDAK_TERPASANG',
        'Layanan transaksi rujukan aset tidak terpasang pada perakitan aplikasi ini' +
        (options.serviceFailure ? ' (' + options.serviceFailure + ')' : '') + '. Tidak ada yang ditulis.');
    const undoUnavailable = () => rejected('PENYIMPANAN_UNDO_TIDAK_TERPASANG',
        'Penyimpanan catatan Undo tidak terpasang' + (options.undoStoreFailure ? ' (' + options.undoStoreFailure + ')' : '') +
        ', jadi perubahan rujukan tidak dijalankan. Tidak ada yang ditulis.');
    const busyRefusal = () => rejected('OPERASI_RUJUKAN_BERJALAN',
        'Operasi rujukan aset lain sedang berjalan. Tunggu sampai selesai, lalu coba lagi.');

    function frameKey(event) {
        const sender = event && event.sender;
        const frame = event && event.senderFrame;
        if (!sender || !frame || frame.parent) return null;
        if (!Number.isInteger(sender.id)) return null;
        const routingId = Number.isInteger(frame.routingId) ? frame.routingId : 'main';
        return String(sender.id) + ':' + String(routingId);
    }

    function dropSessions(predicate) {
        for (const [handle, session] of sessions) if (predicate(session)) sessions.delete(handle);
    }

    function releaseContext(key) {
        contexts.delete(key);
        dropSessions(session => session.key === key);
    }

    function attachLifecycle() {
        if (lifecycleAttached || typeof getMainWindow !== 'function') return;
        let win;
        try { win = getMainWindow(); } catch (_) { return; }
        const contents = win && win.webContents;
        if (!contents || typeof contents.on !== 'function') return;
        lifecycleAttached = true;
        const releaseContents = () => {
            const prefix = String(contents.id) + ':';
            [...contexts.keys()].filter(key => key.indexOf(prefix) === 0).forEach(releaseContext);
        };
        contents.on('did-start-navigation', (_event, _url, _isInPlace, isMainFrame) => {
            if (isMainFrame !== false) releaseContents();
        });
        contents.on('destroyed', releaseContents);
    }
    attachLifecycle();

    function contextFor(event, payload) {
        if (!senderGuard(event)) return { error: senderRejected() };
        const key = frameKey(event);
        const ctx = key ? contexts.get(key) : null;
        if (!ctx) {
            return { error: rejected('KONTEKS_EDITOR_BELUM_TERIKAT',
                'Panel rujukan aset belum terikat ke novel yang terbuka. Tutup panelnya lalu buka lagi.') };
        }
        const request = isPlainObject(payload) ? payload : {};
        if (request.generation !== ctx.generation) return { error: documentChanged() };
        return { key, ctx, request };
    }

    function stillCurrent(event, key, ctx) {
        return senderGuard(event) && contexts.get(key) === ctx;
    }

    function ready() {
        return !!service && typeof service.applyReplaceReference === 'function';
    }

    function novelKeyOf(novelTitle) {
        try {
            return coordinator.novelKey(resolvePathWithinRoot(visualNovelsRoot, validatePathComponent(novelTitle, 'Nama novel')));
        } catch (_) {
            return null;
        }
    }

    function chapterKeyOf(novelTitle, chapter) {
        try {
            const located = resolveNovelChapterPath(visualNovelsRoot, novelTitle, chapter);
            return located.chapterDir ? coordinator.chapterKey(located.chapterDir) : null;
        } catch (_) {
            return null;
        }
    }

    function insideNovel(key, novelKey) {
        return typeof key === 'string' && !!novelKey && (key === novelKey || isPathSafe(key, novelKey));
    }

    function stopTargetPreview() {
        if (typeof stopPreview !== 'function') return;
        try { stopPreview(); } catch (error) {
            console.error('[VN Rujukan Aset] Gagal menghentikan preview sebelum tulis:', error.message);
        }
    }

    // ------------------------------------------------------------------------
    // Penahan: renderer, journal draft, pending
    // ------------------------------------------------------------------------

    // `null` = tidak diketahui. Hanya `false` yang berarti bersih.
    function readEditorState(raw) {
        if (!isPlainObject(raw)) return null;
        const flag = value => (value === true || value === false ? value : null);
        let chapter = null;
        if (raw.chapter !== null && raw.chapter !== undefined) {
            chapter = typeof raw.chapter === 'string' && raw.chapter && raw.chapter.length <= MAX_SELECTION_LENGTH
                ? raw.chapter : undefined;
        }
        return {
            novelTitle: typeof raw.novelTitle === 'string' ? raw.novelTitle : null,
            chapter,
            script: isPlainObject(raw.script)
                ? { open: flag(raw.script.open), dirty: flag(raw.script.dirty), pending: flag(raw.script.pending) } : null,
            translationDirty: flag(raw.translationDirty),
            manifestDirty: flag(raw.manifestDirty),
            profileDirty: flag(raw.profileDirty),
            saving: flag(raw.saving),
            transactionHold: flag(raw.transactionHold),
            reloadRequired: flag(raw.reloadRequired)
        };
    }

    // Laporan sesi dokumen renderer (VN-07 C3G). Bentuk ketat; yang tidak sesuai =
    // tidak diketahui, dan tidak diketahui menahan domain yang disentuh.
    function readSessionAck(raw) {
        if (!isPlainObject(raw) || !Number.isInteger(raw.generation)) return null;
        const flag = value => (value === true || value === false ? value : null);
        const domain = (value) => {
            if (!isPlainObject(value)) return null;
            const baseline = typeof value.baseline === 'string' && value.baseline.length <= 128 ? value.baseline
                : (value.baseline === null ? null : undefined);
            if (baseline === undefined || !Number.isInteger(value.editSeq) || value.editSeq < 0) return null;
            return { loaded: flag(value.loaded), baseline, dirty: flag(value.dirty), saving: flag(value.saving),
                editSeq: value.editSeq };
        };
        const domains = isPlainObject(raw.domains) ? raw.domains : {};
        return { generation: raw.generation, frozen: flag(raw.frozen),
            domains: { profile: domain(domains.profile), manifest: domain(domains.manifest) } };
    }

    const DOMAIN_OF_TOUCH = [['metadata', 'profile', 'Profil novel', 'PROFIL_BELUM_DISIMPAN',
        'Profil atau Hub novel punya perubahan yang belum disimpan. Simpan dulu, lalu tinjau ulang.'],
    ['manifest', 'manifest', 'Struktur Chapter', 'MANIFEST_BELUM_DISIMPAN',
        'Struktur Chapter (chapters.json) punya perubahan yang belum disimpan. Simpan dulu, lalu tinjau ulang.']];

    /**
     * Penahan dari sesi dokumen yang dipegang main: sesi frame ini harus sesi novel
     * konteks, dan untuk tiap domain yang disentuh baseline yang dilaporkan renderer
     * harus baseline terkini terbitan main. `previous` (laporan sebelum dialog) cuma
     * dioper sesudah dialog: urutan suntingan yang bergerak berarti ada ketikan baru.
     */
    function sessionHolds(add, ctx, key, touches, rawAck, check) {
        if (!editorSessions || typeof editorSessions.sessionOf !== 'function') {
            add('SESI_DOKUMEN_TIDAK_TERPASANG', 'Sesi dokumen editor tidak terpasang pada perakitan ini, jadi draft Profil dan ' +
                'Struktur Chapter tidak dapat dipastikan.');
            return;
        }
        const ack = readSessionAck(rawAck);
        if (!ack) {
            add('SESI_EDITOR_TIDAK_DIKETAHUI', 'Keadaan sesi dokumen editor tidak dikirim atau tidak dapat dibaca. Tutup panel, ' +
                'lalu coba lagi.');
            return;
        }
        if (check.requireFrozen && ack.frozen !== true) {
            add('EDITOR_BELUM_DIBEKUKAN', 'Editor tidak sedang dibekukan untuk operasi ini, jadi suntingan baru masih bisa ' +
                'masuk. Tidak ada yang ditulis; coba lagi dari panel.');
        }
        const session = editorSessions.sessionOf(key);
        if (!session || session.novelKey !== ctx.novelKey || session.generation !== ack.generation
            || (check.previous && check.previous.generation !== ack.generation)) {
            add('SESI_EDITOR_TIDAK_COCOK', 'Sesi dokumen editor bukan sesi novel "' + ctx.novelTitle + '" yang sedang dibuka ' +
                '(editor dimuat ulang atau berpindah novel). Tutup panel, buka ulang novelnya, lalu coba lagi.');
            return;
        }
        DOMAIN_OF_TOUCH.forEach(([touch, domain, label, dirtyCode, dirtyMessage]) => {
            if (!touches[touch]) return;
            const view = ack.domains[domain];
            if (!view || view.loaded === null) {
                add('KEADAAN_EDITOR_TIDAK_DIKETAHUI', 'Keadaan ' + label + ' di editor tidak dapat dipastikan. Tutup panel, lalu ' +
                    'coba lagi.');
                return;
            }
            const current = session.handle(domain);
            if (view.loaded && view.baseline !== current) {
                const reason = session.invalidated(domain);
                add('DOKUMEN_EDITOR_BASI', label + ' di editor masih menampilkan isi sebelum perubahan terakhir di disk' +
                    (reason ? ' (' + reason + ')' : '') + '. Muat ulang tampilannya dulu, lalu tinjau ulang.');
            } else if (!view.loaded && current) {
                add('KEADAAN_EDITOR_TIDAK_KONSISTEN', 'Main menerbitkan baseline ' + label + ' untuk editor ini, tetapi editor ' +
                    'melaporkannya belum dimuat. Buka ulang tampilannya, lalu coba lagi.');
            }
            if (view.dirty !== false) add(dirtyCode, dirtyMessage);
            if (view.saving !== false) add('PENYIMPANAN_BERJALAN', 'Penyimpanan dokumen editor sedang berjalan. Tunggu sampai selesai.');
            const before = check.previous ? check.previous.domains[domain] : null;
            if (check.previous && (!before || before.editSeq !== view.editSeq || before.baseline !== view.baseline)) {
                add('SUNTINGAN_BARU_SELAMA_PERSETUJUAN', label + ' disunting atau dimuat ulang selagi persetujuan diminta. Tidak ada ' +
                    'yang ditulis; simpan atau buang suntingannya, lalu tinjau ulang.');
            }
        });
    }

    /**
     * Semua yang menahan penulisan atas `touches`, sebagai daftar alasan. Kosong
     * baru berarti boleh lanjut ke layanan, dan layanan tetap memeriksa lock,
     * pending, dan revisi sendiri di bawah lease.
     *
     * @param {{chapters:string[], chapterKeys:(string|null)[], metadata:boolean, manifest:boolean}} touches
     * @param {string|null} ownTransactionId recovery: transaksinya sendiri tidak menahan
     * @param {object} rawAck laporan sesi dokumen renderer (editorSession)
     * @param {{requireFrozen?:boolean, previous?:object}} [check]
     */
    function holdsFor(ctx, key, touches, rawState, ownTransactionId, rawAck, check) {
        const holds = [];
        // Satu alasan sekali saja: laporan editorState dan laporan sesi bisa menyebut
        // draft yang sama.
        const add = (code, message, extra) => {
            const chapter = extra && extra.chapter;
            if (holds.some(item => item.code === code && item.chapter === chapter)) return;
            holds.push(Object.assign({ code, message }, extra || {}));
        };
        const state = readEditorState(rawState);
        if (!state || state.novelTitle !== ctx.novelTitle || state.chapter === undefined) {
            add('KEADAAN_EDITOR_TIDAK_DIKETAHUI', 'Keadaan dokumen editor tidak dapat dipastikan. Tutup panel, ' +
                'pastikan novel "' + ctx.novelTitle + '" yang terbuka, lalu coba lagi.');
        } else {
            if (state.saving !== false) add('PENYIMPANAN_BERJALAN', 'Penyimpanan dokumen editor sedang berjalan. Tunggu sampai selesai.');
            if (state.transactionHold !== false) add('TRANSAKSI_LAIN_BERJALAN', 'Transaksi editor lain sedang berjalan. Tunggu sampai selesai.');
            if (state.reloadRequired !== false) {
                add('MUAT_ULANG_BELUM_SELESAI', 'Editor masih menampilkan isi sebelum perubahan rujukan terakhir. Muat ulang dokumennya dulu.');
            }
            const openKey = state.chapter ? chapterKeyOf(ctx.novelTitle, state.chapter) : null;
            if (state.chapter && !openKey) {
                add('CHAPTER_TERBUKA_TIDAK_DIKENALI', 'Chapter yang sedang dibuka tidak dapat diidentifikasi. Buka ulang chapter-nya.');
            }
            if (openKey && touches.chapterKeys.includes(openKey)) {
                if (!state.script || state.script.dirty !== false || state.script.pending !== false) {
                    add('NASKAH_BELUM_DISIMPAN', 'Naskah chapter "' + state.chapter + '" yang sedang dibuka punya perubahan ' +
                        'yang belum disimpan. Simpan dulu lewat editor, lalu tinjau ulang.', { chapter: state.chapter });
                }
                if (state.translationDirty !== false) {
                    add('TERJEMAHAN_BELUM_DISIMPAN', 'Tabel terjemahan chapter "' + state.chapter + '" punya perubahan yang ' +
                        'belum disimpan. Simpan dulu, lalu tinjau ulang.', { chapter: state.chapter });
                }
            }
            if (touches.manifest && state.manifestDirty !== false) {
                add('MANIFEST_BELUM_DISIMPAN', 'Struktur Chapter (chapters.json) punya perubahan yang belum disimpan. Simpan dulu, lalu tinjau ulang.');
            }
            if (touches.metadata && state.profileDirty !== false) {
                add('PROFIL_BELUM_DISIMPAN', 'Profil atau Hub novel punya perubahan yang belum disimpan. Simpan dulu, lalu tinjau ulang.');
            }
        }
        sessionHolds(add, ctx, key, touches, rawAck, check || {});

        touches.chapters.forEach((chapter, index) => {
            if (!touches.chapterKeys[index]) {
                add('CHAPTER_TIDAK_DIKENALI', 'Chapter "' + chapter + '" tidak dapat diidentifikasi, jadi draftnya tidak dapat diperiksa.',
                    { chapter });
            }
        });
        const keys = touches.chapterKeys.filter(Boolean);
        if (keys.length > 0) {
            if (!draftService || typeof draftService.holdsForChapters !== 'function') {
                add('LAYANAN_DRAFT_TIDAK_TERPASANG', 'Layanan cadangan draft naskah tidak terpasang, jadi draft yang belum ' +
                    'disimpan tidak dapat diperiksa.');
            } else {
                let found;
                try {
                    found = draftService.holdsForChapters(keys);
                } catch (error) {
                    found = { ok: false, holds: [{ code: 'DRAFT_TIDAK_DAPAT_DIPERIKSA', message: error.message }], bound: [] };
                }
                (found.holds || []).forEach(item => add(item.code, item.message, item.chapterName ? { chapter: item.chapterName } : {}));
                const openKey = state && state.chapter ? chapterKeyOf(ctx.novelTitle, state.chapter) : null;
                (found.bound || []).forEach((item) => {
                    // Main tahu chapter mana yang diikat frame ini dari journal draft.
                    // Renderer yang menyebut chapter lain tidak boleh meloloskan chapter itu.
                    if (item.frameKey !== key) {
                        add('CHAPTER_DIPEGANG_EDITOR_LAIN', 'Chapter "' + item.chapterName + '" sedang terbuka di editor lain.');
                    } else if (openKey !== item.chapterKey) {
                        add('KEADAAN_EDITOR_TIDAK_KONSISTEN', 'Editor sedang memegang chapter "' + item.chapterName + '", ' +
                            'tetapi keadaan yang dilaporkan panel bukan untuk chapter itu. Buka ulang chapter-nya lalu coba lagi.');
                    }
                });
            }
        }

        // Pemeriksaan awal saja; layanan tetap mengambil lock-nya sendiri. Tanpa ini
        // kreator dimintai persetujuan untuk penerapan yang pasti ditolak lock.
        let novelBusy = false;
        try { novelBusy = coordinator.isNovelBusy(ctx.novelKey); } catch (_) { novelBusy = true; }
        if (novelBusy) {
            add('NOVEL_SEDANG_DIPAKAI', 'Novel ini sedang dipakai operasi lain di aplikasi ini. Tunggu sampai selesai, lalu coba lagi.');
        }

        let pending;
        try {
            pending = coordinator.pendingForNovel(ctx.novelKey);
        } catch (error) {
            pending = { ok: false, blocking: [], issues: [{ message: error.message }] };
        }
        const others = (pending.blocking || []).filter(item => !(ownTransactionId && item.transactionId === ownTransactionId));
        if (!pending.ok) {
            const unknownOthers = (pending.blocking || []).length === 0 || others.length > 0
                || (pending.issues || []).some(item => !(ownTransactionId && item && item.transactionId === ownTransactionId));
            if (unknownOthers) {
                add('KEADAAN_TRANSAKSI_TIDAK_PASTI', 'Keadaan transaksi novel ini tidak dapat dipastikan, jadi penulisan ditahan.');
            }
        } else if (others.length > 0) {
            const idsHeld = [...new Set(others.map(item => item.transactionId).filter(Boolean))];
            add('NOVEL_MENUNGGU_RECOVERY', 'Novel ini masih menunggu pemulihan transaksi lain' +
                (idsHeld.length ? ' (' + idsHeld.join(', ') + ')' : '') + '. Selesaikan pemulihannya dulu.', { pending: idsHeld });
        }
        return holds;
    }

    /**
     * Penahan sesudah dialog persetujuan, dari keadaan TERBARU yang dijawab frame editor
     * lewat flush sesi dokumen. Laporan sebelum dialog jadi pembanding: suntingan baru,
     * baseline yang berganti, atau editor yang tidak lagi beku menahan penulisan.
     * Pemanggil tetap memeriksa ulang konteks sesudahnya (flush itu async).
     */
    async function latestHolds(event, key, ctx, touches, request, ownTransactionId) {
        if (!editorSessions || typeof editorSessions.flush !== 'function') {
            return [{ code: 'SESI_DOKUMEN_TIDAK_TERPASANG', message: 'Sesi dokumen editor tidak terpasang, jadi keadaan ' +
                'editor sesudah persetujuan tidak dapat dipastikan.' }];
        }
        const previous = readSessionAck(request.editorSession);
        const answer = await editorSessions.flush(event, previous ? previous.generation : null);
        if (!answer || !answer.ok) {
            return [{ code: 'KEADAAN_EDITOR_TIDAK_DAPAT_DIPASTIKAN', message: ((answer && answer.message) ||
                'Keadaan editor sesudah persetujuan tidak dapat dipastikan.') + ' Tidak ada yang ditulis; coba lagi dari panel.' }];
        }
        const fresh = answer.state || {};
        return holdsFor(ctx, key, touches, fresh.editorState, ownTransactionId, fresh.session,
            { requireFrozen: true, previous: previous || { generation: -1, domains: {} } });
    }

    // Disk dokumen domain itu sudah (atau mungkin sudah) berubah: baseline Profil dan
    // Struktur Chapter yang beredar untuk novel ini tidak lagi menunjuk isi di disk.
    function invalidateBaselines(ctx, touches, result, label) {
        if (!editorSessions || typeof editorSessions.invalidate !== 'function') return;
        if (result && ['stale', 'blocked', 'rejected'].includes(result.state)) return;
        const domains = [];
        if (touches.metadata) domains.push('profile');
        if (touches.manifest) domains.push('manifest');
        if (domains.length) editorSessions.invalidate(ctx.novelKey, domains, label);
    }

    function heldResponse(holds, prefix) {
        const message = (prefix || 'Perubahan rujukan ditahan') + ': ' + holds.map(item => item.message).join(' ');
        return { success: false, outcome: 'ditahan', code: 'DITAHAN_EDITOR', message, holds: plain(holds),
            issues: holds.map(item => ({ severity: 'error', code: item.code, message: item.message })) };
    }

    function touchesOfPlan(plan, novelTitle) {
        const changed = plan.documents.filter(doc => doc.status === 'changed');
        const chapters = [...new Set(changed.map(doc => doc.chapter).filter(Boolean))];
        return {
            chapters,
            chapterKeys: chapters.map(chapter => chapterKeyOf(novelTitle, chapter)),
            metadata: changed.some(doc => doc.source === 'metadata'),
            manifest: changed.some(doc => doc.source === 'chapter-manifest'),
            documents: changed.map(doc => doc.document)
        };
    }

    function touchesOfDescription(described) {
        return {
            chapters: described.chapters.slice(),
            chapterKeys: described.chapterKeys.slice(),
            metadata: described.documents.some(doc => doc.role === 'metadata'),
            manifest: described.documents.some(doc => doc.role === 'chapter-manifest'),
            documents: described.documents.map(doc => doc.document)
        };
    }

    function reloadOf(touches) {
        return { chapters: touches.chapters.slice(), metadata: touches.metadata, manifest: touches.manifest };
    }

    // Draft yang muncul SELAMA operasi (cadangan yang tertunda sempat menulis). Bukan
    // penahan lagi, karena penulisannya sudah terjadi; renderer memakainya untuk
    // tidak memuat ulang chapter itu dan memberi tahu kreator.
    function draftsAfter(touches) {
        if (!draftService || typeof draftService.holdsForChapters !== 'function') return [];
        try {
            return (draftService.holdsForChapters(touches.chapterKeys.filter(Boolean)).holds || [])
                .map(item => item.chapterName).filter(Boolean);
        } catch (_) {
            return [];
        }
    }

    // ------------------------------------------------------------------------
    // Persetujuan
    // ------------------------------------------------------------------------

    async function askConsent(spec) {
        if (!dialog || typeof dialog.showMessageBox !== 'function') {
            return { error: rejected('PERSETUJUAN_TIDAK_DAPAT_DIMINTA',
                'Dialog persetujuan tidak tersedia pada perakitan ini, jadi tidak ada yang ditulis.') };
        }
        let win = null;
        try { win = typeof getMainWindow === 'function' ? getMainWindow() : null; } catch (_) { win = null; }
        const usable = win && !(typeof win.isDestroyed === 'function' && win.isDestroyed());
        const dialogOptions = {
            type: 'question', title: spec.title, message: spec.message, detail: spec.detail,
            buttons: [spec.confirm, 'Batal'], defaultId: 1, cancelId: 1, noLink: true
        };
        try {
            const answer = usable ? await dialog.showMessageBox(win, dialogOptions) : await dialog.showMessageBox(dialogOptions);
            return { accepted: !!answer && answer.response === 0 };
        } catch (error) {
            return { error: rejected('PERSETUJUAN_GAGAL_DIMINTA', 'Dialog persetujuan gagal ditampilkan (' + error.message +
                '). Tidak ada yang ditulis.') };
        }
    }

    function documentLines(documents) {
        const lines = documents.slice(0, DETAIL_DOCUMENTS).map(doc => '- ' + doc.document +
            (doc.fields && doc.fields.length ? ': ' + doc.fields.join(', ') : ''));
        if (documents.length > DETAIL_DOCUMENTS) lines.push('- dan ' + (documents.length - DETAIL_DOCUMENTS) + ' dokumen lain');
        return lines.join('\n');
    }

    function applyConsent(session) {
        const changed = session.summary.documents.filter(doc => doc.status === 'changed');
        const fieldCount = changed.reduce((sum, doc) => sum + doc.changes.length, 0);
        const manual = session.summary.unknowns.length
            ? '\n\nPekerjaan manual yang sudah Anda akui: ' + session.summary.unknowns.length +
              ' kelompok. Bagian itu tidak diubah otomatis.' : '';
        return {
            title: 'Terapkan perubahan rujukan aset',
            message: 'Alihkan rujukan dari "' + session.summary.source + '" ke "' + session.summary.target + '"?',
            detail: fieldCount + ' field di ' + changed.length + ' dokumen akan diubah:\n' +
                documentLines(changed.map(doc => ({ document: doc.document, fields: doc.changes.map(c => c.fieldPath) }))) +
                manual + '\n\nBerkas media tidak dipindah, diganti, atau dihapus. Perubahan ini dapat dibatalkan ' +
                'dengan Undo dari panel rujukan aset.',
            confirm: 'Terapkan'
        };
    }

    // ------------------------------------------------------------------------
    // Riwayat dan transaksi tertunda
    // ------------------------------------------------------------------------

    function pendingOfNovel(ctx) {
        let found;
        try {
            found = service.findPendingTransactions();
        } catch (error) {
            found = { ok: false, failuresScoped: false, transactions: [],
                issues: [{ code: 'ARTEFAK_TIDAK_DAPAT_DIPERIKSA', message: error.message }] };
        }
        const owned = new Map();
        const unknownOwner = new Map();
        (found.transactions || []).forEach((item) => {
            if (!item || typeof item.transactionId !== 'string') return;
            const messages = (item.issues || []).map(issue => issue && issue.message).filter(Boolean);
            if (typeof item.chapterKey !== 'string') {
                unknownOwner.set(item.transactionId, { transactionId: item.transactionId, messages });
                return;
            }
            if (!insideNovel(item.chapterKey, ctx.novelKey)) return;
            const entry = owned.get(item.transactionId) || { transactionId: item.transactionId,
                operation: item.operation || null, state: item.state || 'unknown', stateKnown: item.stateKnown === true,
                messages: [] };
            if (item.stateKnown !== true) entry.stateKnown = false;
            messages.forEach(message => { if (!entry.messages.includes(message)) entry.messages.push(message); });
            owned.set(item.transactionId, entry);
        });
        const scoped = found.ok === true || found.failuresScoped === true;
        return {
            discoveryOk: scoped,
            discoveryMessages: scoped ? [] : (found.issues || []).map(issue => issue && issue.message).filter(Boolean),
            owned,
            unknownOwner
        };
    }

    function inspectState(transactionId) {
        let inspected;
        try {
            inspected = service.inspectTransaction(transactionId);
        } catch (_) {
            return 'unknown';
        }
        if (inspected.ok && inspected.terminal) return inspected.state === 'committed' ? 'committed' : 'recovered';
        return inspected.ok ? 'pending' : 'unknown';
    }

    function tokenOf(transactionId) {
        if (memoryTokens.has(transactionId)) return { token: memoryTokens.get(transactionId), persisted: false, record: null };
        if (!undoStore) return { token: null, reason: 'PENYIMPANAN_UNDO_TIDAK_TERPASANG' };
        const found = undoStore.get(transactionId);
        if (found.status === 'corrupt') return { token: null, reason: 'CATATAN_UNDO_RUSAK' };
        if (found.status !== 'valid') return { token: null, reason: 'UNDO_TIDAK_TERCATAT' };
        const record = found.record;
        if (record.operation !== 'replace-reference') return { token: null, reason: 'UNDO_TIDAK_DIDUKUNG', record };
        if (record.state !== 'committed' || !record.undoToken) return { token: null, reason: 'TOKEN_TIDAK_TERSIMPAN', record };
        return { token: record.undoToken, persisted: true, record };
    }

    // Undo yang sudah committed untuk transaksi ini. Layanan sendiri akan menolak
    // Undo kedua (REVISI_BASI), tapi baru sesudah kreator dimintai persetujuan.
    function alreadyUndone(transactionId) {
        if (!undoStore) return false;
        return undoStore.list().records.some(record => record.operation === 'undo-replace-reference'
            && record.undoOf === transactionId && inspectState(record.transactionId) === 'committed');
    }

    const UNDO_REASONS = {
        SUDAH_DIBATALKAN: 'Perubahan ini sudah dibatalkan dengan Undo.',
        TOKEN_TIDAK_TERSIMPAN: 'Perubahan ini sudah diterapkan, tetapi token Undo-nya tidak sempat disimpan. Undo tidak ' +
            'tersedia; kembalikan rujukannya secara manual bila perlu.',
        CATATAN_UNDO_RUSAK: 'Catatan Undo transaksi ini rusak, jadi Undo ditahan. Berkasnya tidak dihapus.',
        BUKAN_COMMITTED: 'Transaksi ini tidak tercatat committed, jadi tidak dapat di-Undo.',
        UNDO_TIDAK_DIDUKUNG: 'Undo tidak dapat di-Undo lagi.'
    };

    function historyOf(ctx) {
        if (!undoStore) {
            return { ok: false, message: undoUnavailable().message, entries: [], corrupt: 0 };
        }
        const listed = undoStore.list();
        const records = listed.records.filter(record => record.novel.canonicalKey === ctx.novelKey);
        const states = new Map();
        const stateOf = (id) => {
            if (!states.has(id)) states.set(id, inspectState(id));
            return states.get(id);
        };
        const undone = new Set(records.filter(record => record.operation === 'undo-replace-reference'
            && stateOf(record.transactionId) === 'committed').map(record => record.undoOf));
        const entries = records.slice(0, HISTORY_LIMIT).map((record) => {
            const state = stateOf(record.transactionId);
            const undo = { available: false, persisted: false, reason: null, message: null };
            if (record.operation === 'replace-reference' && state === 'committed') {
                if (undone.has(record.transactionId)) {
                    undo.reason = 'SUDAH_DIBATALKAN';
                } else if (memoryTokens.has(record.transactionId)) {
                    undo.available = true;
                    undo.message = 'Token Undo tidak tersimpan; Undo hanya tersedia sampai aplikasi ini ditutup.';
                } else if (record.state === 'committed') {
                    undo.available = true;
                    undo.persisted = true;
                } else {
                    undo.reason = 'TOKEN_TIDAK_TERSIMPAN';
                }
            } else if (record.operation === 'replace-reference' && state !== 'pending') {
                undo.reason = 'BUKAN_COMMITTED';
            } else if (record.operation !== 'replace-reference') {
                undo.reason = 'UNDO_TIDAK_DIDUKUNG';
            }
            if (undo.reason && !undo.message) undo.message = UNDO_REASONS[undo.reason] || null;
            return {
                transactionId: record.transactionId, operation: record.operation, undoOf: record.undoOf,
                source: record.source, target: record.target, documents: record.documents.slice(),
                createdAt: record.createdAt, state, undo
            };
        });
        return { ok: listed.ok, message: listed.ok ? null : 'Catatan Undo tidak dapat dibaca: ' + listed.message,
            entries, corrupt: listed.corrupt.length };
    }

    // ------------------------------------------------------------------------
    // Jawaban
    // ------------------------------------------------------------------------

    function writeResponse(result, extra) {
        const view = serviceView(result);
        const outcome = OUTCOMES[view.state] || 'tidak-dapat-dipastikan';
        const success = (outcome === 'berhasil' || outcome === 'dipulihkan') && !view.terminal;
        return Object.assign({ success, outcome }, view, extra || {});
    }

    function committedMessage(receipt) {
        const documents = receipt && Array.isArray(receipt.documents) ? receipt.documents : [];
        const fields = documents.reduce((sum, doc) => sum + (doc.changes || []).length, 0);
        return fields + ' rujukan di ' + documents.length + ' dokumen dialihkan dari "' + receipt.source + '" ke "' +
            receipt.target + '". Berkas media tidak berubah.';
    }

    // ------------------------------------------------------------------------
    // Handler
    // ------------------------------------------------------------------------

    ipcMain.handle('asset-reference:bind', async (event, payload) => {
        if (!senderGuard(event)) return senderRejected();
        attachLifecycle();
        const key = frameKey(event);
        if (!key) return senderRejected();
        const novelTitle = isPlainObject(payload) ? payload.novelTitle : undefined;
        let novelDir;
        try {
            novelDir = resolvePathWithinRoot(visualNovelsRoot, validatePathComponent(novelTitle, 'Nama novel'));
        } catch (_) {
            return rejected('NOVEL_TIDAK_SAH', 'Nama novel tidak valid.');
        }
        const located = await resolveNovelRoot(visualNovelsRoot, novelDir, novelTitle);
        if (located.rejection) return rejected(located.rejection.code, located.rejection.message);
        if (!senderGuard(event) || frameKey(event) !== key) return senderRejected();
        releaseContext(key);
        const ctx = { key, senderId: event.sender.id, novelTitle, novelKey: coordinator.novelKey(novelDir),
            generation: ++nextGeneration, previewSeq: 0 };
        contexts.set(key, ctx);
        return {
            success: true,
            document: { novelTitle, generation: ctx.generation },
            available: { service: ready(), undo: !!undoStore },
            message: ready() ? null : serviceUnavailable().message
        };
    });

    ipcMain.handle('asset-reference:release', (event, payload) => {
        if (!senderGuard(event)) return senderRejected();
        const key = frameKey(event);
        const ctx = key ? contexts.get(key) : null;
        if (ctx && isPlainObject(payload) && payload.generation === ctx.generation) releaseContext(key);
        return { success: true };
    });

    ipcMain.handle('asset-reference:status', (event, payload) => {
        const found = contextFor(event, payload);
        if (found.error) return found.error;
        if (!ready()) return serviceUnavailable();
        const { ctx } = found;
        const pending = pendingOfNovel(ctx);
        return {
            success: true,
            novelTitle: ctx.novelTitle,
            discovery: { ok: pending.discoveryOk, messages: pending.discoveryMessages },
            pending: [...pending.owned.values()],
            unknownOwner: [...pending.unknownOwner.values()],
            history: historyOf(ctx),
            busy: !!busy
        };
    });

    ipcMain.handle('asset-reference:preview', async (event, payload) => {
        const found = contextFor(event, payload);
        if (found.error) return found.error;
        if (!ready()) return serviceUnavailable();
        const { key, ctx, request } = found;
        const source = request.source;
        const target = request.target;
        if (typeof source !== 'string' || typeof target !== 'string' || !source || !target
            || source.length > MAX_SELECTION_LENGTH || target.length > MAX_SELECTION_LENGTH) {
            return rejected('PERMINTAAN_TIDAK_SAH', 'Pilih aset asal dan aset pengganti yang sudah ada di novel ini.');
        }
        const seq = ++ctx.previewSeq;
        // Satu pratinjau aktif per frame: pratinjau baru menggugurkan persetujuan lama.
        dropSessions(session => session.key === key && session.state !== 'asking');
        let plan;
        try {
            plan = await service.previewReplaceReference({ novelTitle: ctx.novelTitle, operation: 'replace-reference',
                source, target });
        } catch (error) {
            return rejected('PRATINJAU_GAGAL', 'Pratinjau tidak dapat disusun: ' + error.message);
        }
        if (!stillCurrent(event, key, ctx)) return documentChanged();
        if (ctx.previewSeq !== seq) {
            return rejected('PRATINJAU_DIGANTIKAN', 'Pratinjau ini sudah digantikan pratinjau yang lebih baru.');
        }
        if (!plan || plan.success !== true) {
            return rejected((plan && plan.code) || 'PRATINJAU_GAGAL', (plan && plan.message) || 'Pratinjau tidak dapat disusun.');
        }
        const summary = plain(previewPlan(plan));
        const touches = touchesOfPlan(plan, ctx.novelTitle);
        const fingerprint = sha256(JSON.stringify(summary.unknowns.map(item => [item.code, item.count, item.documents])));
        let handle = null;
        if (plan.status === 'reviewable') {
            handle = newHandle();
            sessions.set(handle, {
                handle, key, senderId: ctx.senderId, generation: ctx.generation, novelKey: ctx.novelKey,
                plan, planId: plan.planId, summary, touches,
                requiresAcknowledgement: summary.unknowns.length > 0, manualFingerprint: fingerprint,
                state: 'ready', createdAt: clock()
            });
        }
        return {
            success: true,
            preview: summary,
            handle,
            planId: plan.planId,
            requiresAcknowledgement: summary.unknowns.length > 0,
            manualFingerprint: fingerprint,
            touches: { chapters: touches.chapters, metadata: touches.metadata, manifest: touches.manifest,
                documents: touches.documents },
            holds: plain(holdsFor(ctx, key, touches, request.editorState, null, request.editorSession, { requireFrozen: false }))
        };
    });

    ipcMain.handle('asset-reference:cancel', (event, payload) => {
        const found = contextFor(event, payload);
        if (found.error) return found.error;
        const session = typeof found.request.handle === 'string' ? sessions.get(found.request.handle) : null;
        if (session && session.key === found.key && session.state !== 'asking') sessions.delete(session.handle);
        return { success: true };
    });

    ipcMain.handle('asset-reference:apply', async (event, payload) => {
        const found = contextFor(event, payload);
        if (found.error) return found.error;
        if (!ready()) return serviceUnavailable();
        if (!undoStore) return undoUnavailable();
        const { key, ctx, request } = found;
        const session = typeof request.handle === 'string' ? sessions.get(request.handle) : null;
        if (!session || session.key !== key || session.senderId !== ctx.senderId || session.generation !== ctx.generation
            || session.novelKey !== ctx.novelKey || clock() - session.createdAt > PREVIEW_TTL_MS) {
            return rejected('PERSETUJUAN_TIDAK_BERLAKU', 'Pratinjau ini sudah tidak berlaku (editor dimuat ulang, ' +
                'novel berganti, pratinjau diganti, atau terlalu lama). Tidak ada yang ditulis; tinjau ulang perubahannya.');
        }
        if (session.state === 'asking') {
            return rejected('PERSETUJUAN_SEDANG_DIMINTA', 'Persetujuan untuk pratinjau ini sedang diminta. Jawab dialognya dulu.');
        }
        if (session.state === 'used') {
            return rejected('PERSETUJUAN_SUDAH_DIPAKAI', 'Pratinjau ini sudah dipakai untuk satu penerapan. Tinjau ulang ' +
                'bila ingin menerapkan lagi.');
        }
        if (busy) return busyRefusal();
        const approval = isPlainObject(request.approval) ? request.approval : null;
        if (request.planId !== session.planId || !approval || approval.planId !== session.planId
            || (session.requiresAcknowledgement && (approval.acknowledgedManualWork !== true
                || approval.manualFingerprint !== session.manualFingerprint))) {
            return rejected('PERSETUJUAN_BELUM_ADA', session.requiresAcknowledgement
                ? 'Akui dulu daftar pekerjaan manual pada pratinjau ini sebelum menerapkan.'
                : 'Penerapan membutuhkan persetujuan atas pratinjau yang sedang ditampilkan.');
        }
        if (novelKeyOf(ctx.novelTitle) !== ctx.novelKey) {
            return rejected('NOVEL_BERGANTI', 'Folder novel ini sudah bukan folder yang sama dengan saat panel dibuka. ' +
                'Tidak ada yang ditulis; buka ulang novelnya.');
        }
        const before = holdsFor(ctx, key, session.touches, request.editorState, null, request.editorSession,
            { requireFrozen: true });
        if (before.length) return heldResponse(before);

        busy = { kind: 'apply', key };
        session.state = 'asking';
        try {
            const consent = await askConsent(applyConsent(session));
            if (!stillCurrent(event, key, ctx) || sessions.get(session.handle) !== session) return documentChanged();
            if (consent.error) return consent.error;
            if (!consent.accepted) {
                return { success: false, outcome: 'dibatalkan', code: 'DIBATALKAN_PENGGUNA',
                    message: 'Penerapan dibatalkan. Tidak ada yang ditulis.', issues: [] };
            }
            // Mulai di sini persetujuan sudah terpakai, apa pun hasil di bawah.
            session.state = 'used';
            const used = response => Object.assign(response, { approvalUsed: true });
            const after = await latestHolds(event, key, ctx, session.touches, request, null);
            if (!stillCurrent(event, key, ctx)) return used(documentChanged());
            if (after.length) {
                return used(heldResponse(after,
                    'Perubahan rujukan ditahan sesudah persetujuan (tinjau ulang sesudah penahannya selesai)'));
            }

            const transactionId = slot.arm();
            try {
                undoStore.begin({
                    transactionId, operation: 'replace-reference', undoOf: null,
                    novelTitle: ctx.novelTitle, novelKey: ctx.novelKey,
                    source: session.summary.source, target: session.summary.target,
                    documents: session.touches.documents, chapters: session.touches.chapters
                });
            } catch (error) {
                slot.disarm();
                return used(rejected('CATATAN_UNDO_TIDAK_DAPAT_DISIAPKAN', 'Catatan Undo tidak dapat disiapkan di ' +
                    'penyimpanan aplikasi (' + error.message + '), jadi penerapan tidak dijalankan. Tidak ada dokumen novel ' +
                    'yang ditulis.'));
            }
            stopTargetPreview();
            let result;
            try {
                result = await service.applyReplaceReference(session.plan);
            } catch (error) {
                result = { ok: false, state: 'unknown', code: 'PENERAPAN_TIDAK_DAPAT_DIPASTIKAN',
                    message: 'Penerapan berhenti dengan galat: ' + error.message + '. Periksa transaksi tertunda di ' +
                        'panel ini sebelum menyunting novel.', issues: [] };
            } finally {
                slot.disarm();
            }
            // Pratinjau lain milik novel ini disusun dari isi sebelum penerapan.
            dropSessions(item => item.novelKey === ctx.novelKey);
            invalidateBaselines(ctx, session.touches, result, 'oleh transaksi rujukan aset ' + transactionId);

            const committed = !!result && result.ok === true && result.state === 'committed';
            const undo = { available: false, persisted: false, reason: null, message: null };
            if (committed) {
                const committedId = result.transactionId;
                try {
                    if (committedId !== transactionId) throw new Error('id transaksi tidak sama dengan yang dialokasikan');
                    undoStore.commit(committedId, result.undoToken);
                    undo.available = true;
                    undo.persisted = true;
                } catch (error) {
                    memoryTokens.set(committedId, result.undoToken);
                    undo.available = true;
                    undo.reason = 'TOKEN_TIDAK_TERSIMPAN';
                    undo.message = 'Perubahan sudah diterapkan, tetapi token Undo gagal disimpan (' + error.message +
                        '). Undo hanya tersedia sampai aplikasi ini ditutup.';
                }
                try { undoStore.prune(); } catch (_) { /* batas jumlah dicoba lagi pada commit berikutnya */ }
            } else if (!result || !['needs-recovery', 'unknown'].includes(result.state)) {
                undoStore.discard(transactionId);
            }
            const response = writeResponse(result, {
                undo, reload: committed ? reloadOf(session.touches) : null,
                draftsAppeared: committed ? draftsAfter(session.touches) : []
            });
            if (committed) response.message = committedMessage(response.receipt);
            return used(response);
        } finally {
            if (session.state === 'asking') session.state = 'ready';
            busy = null;
        }
    });

    ipcMain.handle('asset-reference:undo', async (event, payload) => {
        const found = contextFor(event, payload);
        if (found.error) return found.error;
        if (!ready()) return serviceUnavailable();
        if (!undoStore) return undoUnavailable();
        if (busy) return busyRefusal();
        const { key, ctx, request } = found;
        const transactionId = request.transactionId;
        if (typeof transactionId !== 'string' || !TRANSACTION_ID_PATTERN.test(transactionId)) {
            return rejected('PERMINTAAN_TIDAK_SAH', 'Pilih transaksi dari riwayat panel ini.');
        }
        const token = tokenOf(transactionId);
        const described = service.describeTransaction(transactionId);
        // Pemilik dari jurnal yang dibuktikan ulang, bukan dari catatan Undo saja.
        if (!described.ok || described.novelKey !== ctx.novelKey
            || (token.record && token.record.novel.canonicalKey !== ctx.novelKey)) {
            return rejected('TRANSAKSI_BUKAN_MILIK_NOVEL_INI', 'Transaksi itu bukan milik novel yang sedang terbuka, ' +
                'atau jurnalnya tidak dapat dipercaya. Tidak ada yang ditulis.');
        }
        if (!token.token) {
            return rejected('UNDO_TIDAK_TERSEDIA', UNDO_REASONS[token.reason] || 'Undo tidak tersedia untuk transaksi ini.');
        }
        if (alreadyUndone(transactionId)) return rejected('UNDO_TIDAK_TERSEDIA', UNDO_REASONS.SUDAH_DIBATALKAN);
        if (described.operation !== 'replace-reference' || !described.committed) {
            return rejected('UNDO_TIDAK_TERSEDIA', UNDO_REASONS.BUKAN_COMMITTED);
        }
        const touches = touchesOfDescription(described);
        const before = holdsFor(ctx, key, touches, request.editorState, null, request.editorSession, { requireFrozen: true });
        if (before.length) return heldResponse(before, 'Undo ditahan');

        busy = { kind: 'undo', key };
        try {
            const consent = await askConsent({
                title: 'Batalkan perubahan rujukan aset',
                message: 'Kembalikan rujukan dari "' + described.assets.target + '" ke "' + described.assets.source + '"?',
                detail: 'Hanya field yang diubah transaksi ini yang dikembalikan. Rujukan lain ke "' + described.assets.target +
                    '" tetap. Dokumen:\n' + documentLines(described.documents) + '\n\nUndo ditolak tanpa menulis apa pun ' +
                    'bila salah satu dokumen sudah berubah sesudah transaksi.',
                confirm: 'Jalankan Undo'
            });
            if (!stillCurrent(event, key, ctx)) return documentChanged();
            if (consent.error) return consent.error;
            if (!consent.accepted) {
                return { success: false, outcome: 'dibatalkan', code: 'DIBATALKAN_PENGGUNA',
                    message: 'Undo dibatalkan. Tidak ada yang ditulis.', issues: [] };
            }
            const after = await latestHolds(event, key, ctx, touches, request, null);
            if (!stillCurrent(event, key, ctx)) return documentChanged();
            if (after.length) return heldResponse(after, 'Undo ditahan');
            const undoId = slot.arm();
            try {
                undoStore.begin({
                    transactionId: undoId, operation: 'undo-replace-reference', undoOf: transactionId,
                    novelTitle: ctx.novelTitle, novelKey: ctx.novelKey,
                    source: described.assets.target, target: described.assets.source,
                    documents: touches.documents, chapters: touches.chapters
                });
            } catch (error) {
                slot.disarm();
                return rejected('CATATAN_UNDO_TIDAK_DAPAT_DISIAPKAN', 'Catatan Undo tidak dapat disiapkan (' + error.message +
                    '), jadi Undo tidak dijalankan. Tidak ada dokumen novel yang ditulis.');
            }
            stopTargetPreview();
            let result;
            try {
                result = service.undoTransaction({ transactionId, undoToken: token.token });
            } catch (error) {
                result = { ok: false, state: 'unknown', code: 'UNDO_TIDAK_DAPAT_DIPASTIKAN',
                    message: 'Undo berhenti dengan galat: ' + error.message + '.', issues: [] };
            } finally {
                slot.disarm();
            }
            dropSessions(item => item.novelKey === ctx.novelKey);
            invalidateBaselines(ctx, touches, result, 'oleh Undo transaksi rujukan aset ' + transactionId);
            const committed = !!result && result.ok === true && result.state === 'committed';
            if (committed) {
                memoryTokens.delete(transactionId);
                // Undo tidak punya token; catatan ini cuma bukti "sudah dibatalkan".
                try { undoStore.commit(result.transactionId, null); } catch (_) { /* riwayat diterangkan jurnal */ }
            } else if (!result || !['needs-recovery', 'unknown'].includes(result.state)) {
                undoStore.discard(undoId);
            }
            const response = writeResponse(result, { reload: committed ? reloadOf(touches) : null,
                draftsAppeared: committed ? draftsAfter(touches) : [] });
            if (committed) response.message = 'Undo selesai. ' + committedMessage(response.receipt);
            return response;
        } finally {
            busy = null;
        }
    });

    ipcMain.handle('asset-reference:recover', async (event, payload) => {
        const found = contextFor(event, payload);
        if (found.error) return found.error;
        if (!ready()) return serviceUnavailable();
        if (busy) return busyRefusal();
        const { key, ctx, request } = found;
        const transactionId = request.transactionId;
        if (typeof transactionId !== 'string' || !TRANSACTION_ID_PATTERN.test(transactionId)) {
            return rejected('PERMINTAAN_TIDAK_SAH', 'Pilih transaksi tertunda dari daftar panel ini.');
        }
        const pending = pendingOfNovel(ctx);
        const described = pending.owned.has(transactionId) ? service.describeTransaction(transactionId) : null;
        // Cuma transaksi yang SELURUH pemiliknya terbukti di dalam novel ini. Yang
        // pemiliknya tidak diketahui tidak dipulihkan lewat konteks novel mana pun.
        if (!described || !described.ok || described.novelKey !== ctx.novelKey
            || !described.ownerKeys.every(owner => insideNovel(owner, ctx.novelKey))) {
            return rejected('TRANSAKSI_BUKAN_MILIK_NOVEL_INI', 'Transaksi itu bukan transaksi tertunda yang pemiliknya ' +
                'terbukti novel ini. Tidak ada yang ditulis.');
        }
        const touches = touchesOfDescription(described);
        const before = holdsFor(ctx, key, touches, request.editorState, transactionId, request.editorSession,
            { requireFrozen: true });
        if (before.length) return heldResponse(before, 'Pemulihan ditahan');

        busy = { kind: 'recover', key };
        try {
            const consent = await askConsent({
                title: 'Pulihkan transaksi tertunda',
                message: 'Pulihkan transaksi rujukan aset ' + transactionId + ' yang belum selesai?',
                detail: 'Dokumen yang masih berisi perubahan transaksi ini dikembalikan dari backup ke isi sebelum ' +
                    'transaksi. Dokumen yang sudah diubah dengan cara lain tidak ditimpa dan dilaporkan sebagai konflik.\n' +
                    documentLines(described.documents),
                confirm: 'Pulihkan'
            });
            if (!stillCurrent(event, key, ctx)) return documentChanged();
            if (consent.error) return consent.error;
            if (!consent.accepted) {
                return { success: false, outcome: 'dibatalkan', code: 'DIBATALKAN_PENGGUNA',
                    message: 'Pemulihan dibatalkan. Tidak ada yang ditulis.', issues: [] };
            }
            const after = await latestHolds(event, key, ctx, touches, request, transactionId);
            if (!stillCurrent(event, key, ctx)) return documentChanged();
            if (after.length) return heldResponse(after, 'Pemulihan ditahan');
            stopTargetPreview();
            let result;
            try {
                result = service.recoverTransaction(transactionId);
            } catch (error) {
                result = { ok: false, state: 'unknown', code: 'PEMULIHAN_TIDAK_DAPAT_DIPASTIKAN',
                    message: 'Pemulihan berhenti dengan galat: ' + error.message + '.', issues: [] };
            }
            dropSessions(item => item.novelKey === ctx.novelKey);
            invalidateBaselines(ctx, touches, result, 'oleh pemulihan transaksi rujukan aset ' + transactionId);
            if (result && result.ok === true && result.state === 'recovered' && undoStore) undoStore.discard(transactionId);
            const response = writeResponse(result, { reload: reloadOf(touches) });
            if (response.success) {
                response.message = 'Pemulihan selesai. ' + response.restored.length + ' dokumen dikembalikan ke isi ' +
                    'sebelum transaksi.';
            }
            return response;
        } finally {
            busy = null;
        }
    });

    return {
        contextCount: () => contexts.size,
        sessionCount: () => sessions.size,
        isBusy: () => !!busy
    };
}

module.exports = { registerHandlers, createTransactionIdSlot, PREVIEW_TTL_MS };
