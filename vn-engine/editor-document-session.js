// ============================================================================
// Sesi dokumen editor untuk Profil dan Struktur Chapter (VN-07 C3G).
//
// Registrasi kecil di main, bukan DocumentStore kedua: siapa (frame editor) sedang
// menyunting novel mana (kunci fisik koordinator) pada generasi berapa, dan versi
// disk mana yang ditampilkan tiap domain. Domainnya cuma dua, karena cuma dua
// writer ini yang menulis ulang dokumen dari isi formulir renderer:
//
//   profile   novel-meta.json, tanpa `editorState` (milik handler onboarding)
//   manifest  chapters.json (seluruh byte) + hub-config.json, sebatas
//             chapterConfig[*].hidden/badge yang memang ditulis simpan manifest
//
// Main menerbitkan baseline opaque saat dokumen dimuat. Simpan wajib menyebutnya,
// dan revisinya dibandingkan dengan disk di bawah lease koordinator sebelum write
// pertama. Satu baseline per domain per sesi: yang terbit belakangan menggugurkan
// yang lama, jadi simpan kedua dengan baseline yang sama tidak bisa menimpa simpan
// pertama.
//
// Yang TIDAK bisa diketahui main: ketikan yang belum dikirim renderer. Karena itu
// penulis lain yang bersinggungan (transaksi rujukan aset C3F) meminta renderer
// membeku, lalu menanyakan keadaan TERBARU lewat flush/ack sesudah dialognya
// kembali. Itu protokol untuk renderer produk yang jujur, bukan perlindungan dari
// renderer jahat: laporan "bersih" tetap laporan.
//
// Bukan kunci filesystem dan bukan CAS lintas proses. Penulis di luar aplikasi ini
// tetap bisa menulis di antara pemeriksaan revisi dan rename atomic-writer.
// ============================================================================
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const { validatePathComponent, resolvePathWithinRoot } = require('./path-utils');

// asset-usage me-require novel-crud, dan novel-crud me-require modul ini. Dimuat saat
// dipakai saja; di puncak berkas siklus itu membuat asset-usage menerima ekspor
// novel-crud yang belum lengkap.
function resolveNovelRoot(...args) {
    return require('./asset-usage').resolveNovelRoot(...args);
}

const DOMAINS = Object.freeze(['profile', 'manifest']);
const DOCUMENTS = Object.freeze({
    profile: Object.freeze(['novel-meta.json']),
    manifest: Object.freeze(['chapters.json', 'hub-config.json'])
});
const LABELS = Object.freeze({
    profile: 'Profil novel (novel-meta.json)',
    manifest: 'Struktur Chapter (chapters.json)'
});
// Renderer yang sehat menjawab flush dalam hitungan milidetik. Lima detik cuma
// batas supaya renderer yang macet tidak menahan operasi tulis selamanya; habis
// waktu = tidak dapat dipastikan = tidak ditulis.
const FLUSH_TIMEOUT_MS = 5000;
const MAX_HANDLE_LENGTH = 128;

function rejected(code, message, extra) {
    return Object.assign({ success: false, code, message,
        issues: [{ severity: 'error', code, message }] }, extra || {});
}

function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function sha256(bytes) {
    return crypto.createHash('sha256').update(bytes).digest('hex');
}

// Urutan kunci tidak boleh ikut menentukan revisi proyeksi: dua penulis yang
// menyimpan isi yang sama dengan urutan kunci berbeda bukan perubahan.
function canonical(value) {
    if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
    if (isPlainObject(value)) {
        return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
    }
    return JSON.stringify(value === undefined ? null : value);
}

// ----------------------------------------------------------------------------
// Proyeksi revisi per dokumen
// ----------------------------------------------------------------------------

// `editorState` ditulis handler onboarding novel baru tepat sesudah editor membuka
// novelnya. Simpan Profil tidak pernah menyentuh field itu (dibaca ulang dari disk di
// bawah lease), jadi memasukkannya ke revisi cuma membuat simpan pertama sesudah
// membuat novel selalu ditolak basi.
function profileProjection(value) {
    if (!isPlainObject(value)) throw new Error('novel-meta.json bukan objek JSON');
    const copy = Object.assign({}, value);
    delete copy.editorState;
    return canonical(copy);
}

// Bagian hub-config.json yang ditulis simpan manifest. Sisanya (scene, menu, kunci
// player di chapterConfig) dibaca ulang dari disk di bawah lease dan tidak ditimpa,
// jadi simpan Hub yang tidak mengubah hidden/badge bukan konflik bagi Struktur Chapter.
function chapterMetaOf(value) {
    if (!isPlainObject(value)) throw new Error('hub-config.json bukan objek JSON');
    const config = isPlainObject(value.chapterConfig) ? value.chapterConfig : {};
    const out = {};
    Object.keys(config).sort().forEach((folder) => {
        const entry = isPlainObject(config[folder]) ? config[folder] : {};
        const item = {};
        if (entry.hidden !== undefined) item.hidden = entry.hidden;
        if (entry.badge !== undefined) item.badge = entry.badge;
        if (Object.keys(item).length) out[folder] = item;
    });
    return out;
}

const PROJECTORS = {
    'novel-meta.json': { parse: true, project: (value) => profileProjection(value) },
    'chapters.json': {
        parse: true,
        project: (value, bytes) => {
            if (!Array.isArray(value)) throw new Error('chapters.json bukan daftar JSON');
            return bytes;
        }
    },
    'hub-config.json': { parse: true, project: (value) => canonical(chapterMetaOf(value)) }
};

/**
 * Satu pembacaan, satu jawaban: byte, nilai, dan token revisinya berasal dari Buffer
 * yang sama. Hilang, rusak, dan tidak terbaca adalah tiga keadaan yang berbeda;
 * cuma ENOENT yang berarti hilang.
 *
 * @returns {{name, state:'missing'|'ok'|'corrupt'|'unreadable', token:string, bytes:Buffer|null,
 *   value:*, error:string|null}}
 */
function readDocument(file, name, fsImpl) {
    const projector = PROJECTORS[name];
    if (!projector) throw new Error('Dokumen sesi tidak dikenal: ' + name);
    let bytes;
    try {
        bytes = (fsImpl || fs).readFileSync(file);
    } catch (error) {
        if (error && error.code === 'ENOENT') return { name, state: 'missing', token: 'missing', bytes: null, value: undefined, error: null };
        return { name, state: 'unreadable', token: 'unreadable', bytes: null, value: undefined,
            error: (error && (error.code || error.message)) || String(error) };
    }
    let value;
    try {
        value = JSON.parse(bytes.toString('utf8'));
        const projected = projector.project(value, bytes);
        return { name, state: 'ok', token: 'ok:' + sha256(projected), bytes, value, error: null };
    } catch (error) {
        return { name, state: 'corrupt', token: 'corrupt:' + sha256(bytes), bytes, value: undefined,
            error: error && error.message ? error.message : String(error) };
    }
}

/** Token revisi untuk isi yang BARU SAJA ditulis (bukan dari pembacaan ulang). */
function tokenOfWritten(name, content) {
    const bytes = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
    return PROJECTORS[name] ? 'ok:' + sha256(PROJECTORS[name].project(JSON.parse(bytes.toString('utf8')), bytes)) : null;
}

// ----------------------------------------------------------------------------
// Sesi
// ----------------------------------------------------------------------------

/**
 * @param {object} deps
 * @param {object} deps.ipcMain
 * @param {object} deps.coordinator koordinator perakitan (kunci fisik novel)
 * @param {string} deps.visualNovelsRoot
 * @param {function(object):boolean} deps.isEditorSender penjaga editor produk
 * @param {function} [deps.getMainWindow]
 * @param {function():string} [deps.newHandle]
 * @param {number} [deps.flushTimeoutMs]
 * @param {object} [deps.fsImpl]
 */
function registerHandlers(deps) {
    const options = deps || {};
    const { ipcMain, coordinator, visualNovelsRoot, getMainWindow } = options;
    if (!ipcMain || typeof ipcMain.handle !== 'function') {
        throw new Error('editor-document-session.registerHandlers: ipcMain wajib dioper perakitan engine.');
    }
    if (!coordinator || typeof coordinator.novelKey !== 'function' || typeof visualNovelsRoot !== 'string') {
        throw new Error('editor-document-session.registerHandlers: koordinator dan akar novel wajib dioper perakitan.');
    }
    const senderGuard = typeof options.isEditorSender === 'function' ? options.isEditorSender : () => false;
    const newHandle = typeof options.newHandle === 'function' ? options.newHandle : () => crypto.randomBytes(24).toString('hex');
    const flushTimeoutMs = Number.isInteger(options.flushTimeoutMs) && options.flushTimeoutMs > 0
        ? options.flushTimeoutMs : FLUSH_TIMEOUT_MS;
    const fsImpl = options.fsImpl || fs;

    const sessions = new Map();
    const flushes = new Map();
    let nextGeneration = 0;
    let lifecycleAttached = false;

    function frameKey(event) {
        const sender = event && event.sender;
        const frame = event && event.senderFrame;
        if (!sender || !frame || frame.parent) return null;
        if (!Number.isInteger(sender.id)) return null;
        const routingId = Number.isInteger(frame.routingId) ? frame.routingId : 'main';
        return String(sender.id) + ':' + String(routingId);
    }

    function failFlushes(predicate, code, message) {
        [...flushes.values()].filter(predicate).forEach(pending => pending.finish({ ok: false, code, message }));
    }

    function releaseKey(key, why) {
        sessions.delete(key);
        failFlushes(pending => pending.key === key, 'SESI_EDITOR_BERGANTI',
            'Editor ' + (why || 'dimuat ulang atau berpindah novel') + ' sebelum keadaannya terkonfirmasi.');
    }

    function attachLifecycle() {
        if (lifecycleAttached || typeof getMainWindow !== 'function') return;
        let win;
        try { win = getMainWindow(); } catch (_) { return; }
        const contents = win && win.webContents;
        if (!contents || typeof contents.on !== 'function') return;
        lifecycleAttached = true;
        const releaseContents = (why) => {
            const prefix = String(contents.id) + ':';
            [...sessions.keys()].filter(key => key.indexOf(prefix) === 0).forEach(key => releaseKey(key, why));
            failFlushes(pending => pending.key.indexOf(prefix) === 0, 'SESI_EDITOR_BERGANTI',
                'Jendela editor ' + why + ' sebelum keadaannya terkonfirmasi.');
        };
        // Navigasi di tempat (hash) tidak memuat ulang halaman, jadi formulirnya masih
        // yang sama. Reload dan penutupan jendela membuang semua baseline frame itu.
        contents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
            if (isMainFrame !== false && isInPlace !== true) releaseContents('dimuat ulang');
        });
        contents.on('destroyed', () => releaseContents('ditutup'));
    }
    attachLifecycle();

    function novelKeyOf(novelDir) {
        try { return coordinator.novelKey(novelDir); } catch (_) { return null; }
    }

    function emptyDomains() {
        return { profile: { entry: null, invalidated: null }, manifest: { entry: null, invalidated: null } };
    }

    // ------------------------------------------------------------------------
    // IPC
    // ------------------------------------------------------------------------

    ipcMain.handle('editor-session:bind', async (event, payload) => {
        if (!senderGuard(event)) return rejected('PEMANGGIL_BUKAN_EDITOR', 'Permintaan sesi dokumen tidak datang dari frame editor utama.');
        attachLifecycle();
        const key = frameKey(event);
        if (!key) return rejected('PEMANGGIL_BUKAN_EDITOR', 'Permintaan sesi dokumen tidak datang dari frame editor utama.');
        const novelTitle = isPlainObject(payload) ? payload.novelTitle : undefined;
        let novelDir;
        try {
            novelDir = resolvePathWithinRoot(visualNovelsRoot, validatePathComponent(novelTitle, 'Nama novel'));
        } catch (_) {
            return rejected('NOVEL_TIDAK_SAH', 'Nama novel tidak valid.');
        }
        const located = await resolveNovelRoot(visualNovelsRoot, novelDir, novelTitle);
        if (located.rejection) return rejected(located.rejection.code, located.rejection.message);
        if (!senderGuard(event) || frameKey(event) !== key) {
            return rejected('PEMANGGIL_BUKAN_EDITOR', 'Permintaan sesi dokumen tidak datang dari frame editor utama.');
        }
        releaseKey(key, 'berpindah novel');
        const session = { key, senderId: event.sender.id, novelTitle, novelKey: novelKeyOf(novelDir),
            generation: ++nextGeneration, domains: emptyDomains() };
        sessions.set(key, session);
        return { success: true, session: { novelTitle, generation: session.generation } };
    });

    ipcMain.handle('editor-session:release', (event, payload) => {
        if (!senderGuard(event)) return rejected('PEMANGGIL_BUKAN_EDITOR', 'Permintaan sesi dokumen tidak datang dari frame editor utama.');
        const key = frameKey(event);
        const session = key ? sessions.get(key) : null;
        if (session && isPlainObject(payload) && payload.generation === session.generation) releaseKey(key, 'menutup novel');
        return { success: true };
    });

    // Jawaban renderer atas flush yang diminta main. Bukan pintu tulis: yang dibawanya
    // cuma laporan, dan laporan itu hanya dipakai untuk MENAHAN, tidak pernah untuk
    // meloloskan sesuatu yang sudah ditolak pemeriksaan lain.
    ipcMain.handle('editor-session:ack', (event, payload) => {
        if (!senderGuard(event)) return rejected('PEMANGGIL_BUKAN_EDITOR', 'Jawaban sesi dokumen tidak datang dari frame editor utama.');
        const key = frameKey(event);
        const request = isPlainObject(payload) ? payload : {};
        const pending = typeof request.nonce === 'string' ? flushes.get(request.nonce) : null;
        if (!pending || pending.key !== key) return { success: false, code: 'FLUSH_TIDAK_DIKENAL' };
        if (request.generation !== pending.generation) {
            pending.finish({ ok: false, code: 'SESI_EDITOR_BERGANTI',
                message: 'Editor berpindah novel atau dimuat ulang sebelum keadaannya terkonfirmasi.' });
        } else {
            pending.finish({ ok: true, state: { editorState: request.editorState, session: request.session } });
        }
        return { success: true };
    });

    // ------------------------------------------------------------------------
    // Untuk writer (novel-crud) dan penulis yang bersinggungan (C3F)
    // ------------------------------------------------------------------------

    function readDocuments(novelDir, domain) {
        const out = {};
        DOCUMENTS[domain].forEach((name) => {
            out[name] = readDocument(resolvePathWithinRoot(novelDir, name), name, fsImpl);
        });
        return out;
    }

    /**
     * Terbitkan baseline dari pembacaan yang SAMA dengan data yang dikirim ke
     * renderer. Hanya bila diminta (`request = {generation}`): pembaca lain (daftar
     * chapter achievement, player) tidak boleh menggugurkan baseline editor.
     *
     * @returns {{baseline:{handle:string, generation:number}}|{issue:{code,message}}|null}
     */
    function issue(event, request, domain, novelDir, docs) {
        if (request === undefined || request === null) return null;
        if (!DOMAINS.includes(domain)) throw new Error('Domain sesi tidak dikenal: ' + domain);
        const fail = (code, message) => ({ issue: { code, message } });
        if (!senderGuard(event)) return fail('PEMANGGIL_BUKAN_EDITOR', 'Baseline cuma diterbitkan untuk frame editor utama.');
        const key = frameKey(event);
        const session = key ? sessions.get(key) : null;
        if (!session) return fail('SESI_EDITOR_BELUM_TERIKAT', 'Sesi editor untuk novel ini belum terikat, jadi isi ini tidak dapat disimpan.');
        if (!isPlainObject(request) || request.generation !== session.generation) {
            return fail('SESI_EDITOR_BERGANTI', 'Editor sudah berpindah novel atau dimuat ulang sejak permintaan ini dibuat.');
        }
        if (novelKeyOf(novelDir) !== session.novelKey) {
            return fail('BASELINE_BUKAN_UNTUK_NOVEL_INI', 'Dokumen ini bukan milik novel yang sedang dibuka editor.');
        }
        const revisions = {};
        DOCUMENTS[domain].forEach((name) => { revisions[name] = docs[name].token; });
        const entry = { handle: newHandle(), domain, revisions, generation: session.generation };
        session.domains[domain] = { entry, invalidated: null };
        return { baseline: { handle: entry.handle, generation: session.generation } };
    }

    /**
     * Pemeriksaan pertama simpan, sebelum lease: baseline yang disebut harus baseline
     * TERKINI domain itu di sesi frame pengirim, untuk novel fisik yang sama.
     *
     * @returns {{entry:object, session:object}|{refusal:object}}
     */
    function verify(event, handle, domain, novelDir, prefix) {
        const refuse = (code, message, extra) => ({ refusal: rejected(code, prefix + ' karena ' + message,
            Object.assign({ conflict: false }, extra || {})) });
        if (!senderGuard(event)) return refuse('PEMANGGIL_BUKAN_EDITOR', 'permintaannya tidak datang dari frame editor utama.');
        if (handle === undefined || handle === null) {
            return refuse('BASELINE_WAJIB', 'permintaannya tidak menyebut versi dokumen yang dimuat editor. ' +
                'Muat ulang tampilannya, lalu ulangi.');
        }
        if (typeof handle !== 'string' || !handle || handle.length > MAX_HANDLE_LENGTH) {
            return refuse('BASELINE_TIDAK_SAH', 'versi dokumen yang disebut permintaannya tidak dapat dibaca.');
        }
        const key = frameKey(event);
        const session = key ? sessions.get(key) : null;
        if (!session) {
            return refuse('SESI_EDITOR_BELUM_TERIKAT', 'sesi editor novel ini sudah berakhir (jendela dimuat ulang, ditutup, ' +
                'atau berpindah novel). Buka ulang novelnya.');
        }
        if (novelKeyOf(novelDir) !== session.novelKey) {
            return refuse('BASELINE_BUKAN_UNTUK_NOVEL_INI', 'dokumen yang dituju bukan milik novel yang sedang dibuka editor.');
        }
        const slot = session.domains[domain];
        if (slot.invalidated && (!slot.entry || slot.entry.handle !== handle)) {
            return refuse('BASELINE_DIGUGURKAN', 'isi di disk sudah diubah ' + slot.invalidated + ' sesudah tampilan ini dimuat. ' +
                'Muat ulang tampilannya dulu supaya perubahan itu tidak tertimpa.', { conflict: true });
        }
        if (!slot.entry || slot.entry.handle !== handle) {
            return refuse('BASELINE_TIDAK_BERLAKU', 'versi dokumen yang disebut permintaannya sudah tidak berlaku (sudah ' +
                'dipakai simpan lain, digantikan muatan yang lebih baru, atau bukan terbitan aplikasi ini). Muat ulang ' +
                'tampilannya dulu supaya isi di disk tidak tertimpa.', { conflict: true });
        }
        return { entry: slot.entry, session };
    }

    /**
     * Pemeriksaan kedua, DI BAWAH lease dan sebelum write pertama: dokumen yang akan
     * ditulis masih versi baseline, dan tidak rusak/tidak terbaca.
     */
    function check(entry, docs, names, prefix) {
        for (const name of names) {
            const doc = docs[name];
            const refuse = (code, message, extra) => rejected(code, prefix + ' karena ' + message,
                Object.assign({ conflict: false, document: name }, extra || {}));
            if (doc.state === 'corrupt') {
                return refuse('DOKUMEN_RUSAK', name + ' di disk rusak (' + doc.error + '), jadi tidak ditimpa. ' +
                    'Perbaiki atau pulihkan berkasnya dulu.');
            }
            if (doc.state === 'unreadable') {
                return refuse('DOKUMEN_TIDAK_TERBACA', name + ' tidak dapat dibaca (' + doc.error + '), jadi tidak ditimpa.');
            }
            if (doc.token !== entry.revisions[name]) {
                return refuse('REVISI_BERUBAH', name + ' sudah berubah di disk sejak dimuat editor' +
                    (entry.revisions[name] === 'missing' ? ' (berkasnya dibuat penulis lain)' : (doc.state === 'missing'
                        ? ' (berkasnya dihapus)' : '')) + '. Muat ulang tampilannya dulu supaya perubahan itu tidak tertimpa.',
                { conflict: true });
            }
        }
        return null;
    }

    /** Sesudah tulis sukses: baseline lama gugur, yang baru menunjuk isi yang ditulis. */
    function renew(session, entry, revisions) {
        const slot = session.domains[entry.domain];
        if (sessions.get(session.key) !== session || slot.entry !== entry) return null;
        const next = { handle: newHandle(), domain: entry.domain, revisions: Object.assign({}, entry.revisions, revisions),
            generation: session.generation };
        session.domains[entry.domain] = { entry: next, invalidated: null };
        return { handle: next.handle, generation: session.generation };
    }

    /** Disk berubah tanpa lewat simpan domain itu (transaksi, rollback gagal). */
    function invalidate(novelKey, domains, reason) {
        for (const session of sessions.values()) {
            if (session.novelKey !== novelKey) continue;
            (domains || []).filter(domain => DOMAINS.includes(domain)).forEach((domain) => {
                session.domains[domain] = { entry: null, invalidated: String(reason || 'penulis lain') };
            });
        }
    }

    function sessionOf(key) {
        const session = sessions.get(key);
        if (!session) return null;
        return {
            novelKey: session.novelKey, generation: session.generation,
            handle: domain => (session.domains[domain] && session.domains[domain].entry
                ? session.domains[domain].entry.handle : null),
            invalidated: domain => (session.domains[domain] ? session.domains[domain].invalidated : null)
        };
    }

    /**
     * Minta keadaan TERBARU dari frame editor yang mengirim `event`. Renderer menjawab
     * lewat `editor-session:ack` dengan nonce yang sama. Tidak menjawab, berpindah
     * novel, atau dimuat ulang = `{ok:false}`; pemanggil wajib menahan, bukan menebak.
     */
    function flush(event, generation) {
        return new Promise((resolve) => {
            const key = frameKey(event);
            const sender = event && event.sender;
            if (!key || !sender || typeof sender.send !== 'function'
                || (typeof sender.isDestroyed === 'function' && sender.isDestroyed())) {
                resolve({ ok: false, code: 'EDITOR_TIDAK_DAPAT_DITANYA',
                    message: 'Keadaan editor terbaru tidak dapat ditanyakan ke jendela editor.' });
                return;
            }
            const nonce = crypto.randomBytes(16).toString('hex');
            let done = false;
            const pending = {
                key, generation,
                finish(value) {
                    if (done) return;
                    done = true;
                    clearTimeout(timer);
                    flushes.delete(nonce);
                    resolve(value);
                }
            };
            const timer = setTimeout(() => pending.finish({ ok: false, code: 'EDITOR_TIDAK_MENJAWAB',
                message: 'Editor tidak mengonfirmasi keadaannya dalam ' + Math.round(flushTimeoutMs / 1000) + ' detik.' }),
            flushTimeoutMs);
            flushes.set(nonce, pending);
            try {
                sender.send('editor-session:flush', { nonce, generation });
            } catch (error) {
                pending.finish({ ok: false, code: 'EDITOR_TIDAK_DAPAT_DITANYA',
                    message: 'Keadaan editor terbaru tidak dapat ditanyakan: ' + error.message });
            }
        });
    }

    return {
        readDocuments, issue, verify, check, renew, invalidate, sessionOf, flush, frameKey,
        sessionCount: () => sessions.size,
        pendingFlushes: () => flushes.size
    };
}

module.exports = {
    registerHandlers,
    readDocument,
    tokenOfWritten,
    chapterMetaOf,
    profileProjection,
    DOMAINS,
    DOCUMENTS,
    LABELS,
    FLUSH_TIMEOUT_MS
};
