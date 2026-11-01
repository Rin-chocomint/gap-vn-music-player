// === editorDocumentSession.js ===
// Sesi dokumen editor untuk Profil dan Struktur Chapter (VN-07 C3G), sisi renderer.
//
// Main yang memegang baseline (versi disk yang sedang ditampilkan tiap domain) dan
// generasi sesi; modul ini cuma menyimpan handle opaque terbitan main, menghitung
// urutan suntingan per domain, dan menjawab flush main dengan keadaan TERBARU.
//
// Baseline bukan penanda kotor. Kotor tetap milik pelacak domainnya
// (`_profileIsDirty`, `_manifestIsDirty`). Simpan yang sukses mengganti baseline
// walau ada ketikan baru selama simpan berjalan, karena disk memang sudah berisi
// versi yang disimpan; ketikan baru itu tetap kotor di atasnya.

(function initEditorDocumentSession() {
    'use strict';

    const DOMAINS = ['profile', 'manifest'];
    // Wrapper view tiap domain: input/change di dalamnya = suntingan domain itu.
    const WRAPPERS = { profile: '#novel-profile-wrapper', manifest: '#chapter-manifest-wrapper' };
    const DIRTY = { profile: '_profileIsDirty', manifest: '_manifestIsDirty' };

    let bound = null;
    let bindSeq = 0;
    let stateProvider = null;
    const domains = {};
    const loadedChecks = {};
    DOMAINS.forEach((domain) => {
        domains[domain] = { baseline: null, novel: null, generation: null, editSeq: 0, saving: 0 };
    });

    function transport() {
        if (typeof ipcRenderer !== 'undefined') return ipcRenderer;
        return window.ipcRenderer || null;
    }

    function forget(domain) {
        const d = domains[domain];
        if (!d) return;
        d.baseline = null;
        d.novel = null;
        d.generation = null;
    }

    async function bind(novel) {
        const seq = ++bindSeq;
        bound = null;
        DOMAINS.forEach(forget);
        let res;
        try {
            res = await transport().invoke('editor-session:bind', { novelTitle: novel });
        } catch (error) {
            res = { success: false, message: error && error.message ? error.message : String(error) };
        }
        if (seq !== bindSeq) return null;
        if (res && res.success && res.session && Number.isInteger(res.session.generation)) {
            bound = { novel, generation: res.session.generation };
        } else {
            console.warn('[VN Sesi Dokumen] Sesi editor tidak terikat; Profil dan Struktur Chapter tidak dapat disimpan:',
                res && res.message);
        }
        return res;
    }

    // Isi `session` untuk pembaca yang diminta menerbitkan baseline. undefined = tidak
    // meminta, jadi pembacaan tetap jalan tanpa baseline (dan simpannya ditolak main).
    function request(novel) {
        return bound && bound.novel === novel ? { generation: bound.generation } : undefined;
    }

    /**
     * Pasang baseline dari jawaban pembacaan/simpan. Ditolak bila sesi sudah berganti
     * sejak permintaannya dikirim: jawaban untuk novel atau generasi lama tidak boleh
     * menjadi baseline dokumen yang sekarang.
     *
     * Jawaban simpan menyebut `replaces` (baseline yang dikirim simpannya). Bila view
     * sudah memasang baseline lain selagi simpan berjalan (muat ulang dari disk), jawaban
     * itu sudah disusul: main juga sudah menggugurkan baseline yang ia bawa, jadi
     * memasangnya cuma membuat simpan berikutnya ditolak basi.
     */
    function adopt(domain, novel, req, baseline, options) {
        if (!domains[domain] || !bound || !req || bound.novel !== novel || bound.generation !== req.generation) return false;
        if (options && options.replaces !== undefined && baselineOf(domain, novel) !== options.replaces) return false;
        if (!baseline || typeof baseline.handle !== 'string' || baseline.generation !== bound.generation) {
            forget(domain);
            return false;
        }
        Object.assign(domains[domain], { baseline: baseline.handle, novel, generation: bound.generation });
        return true;
    }

    function baselineOf(domain, novel) {
        const d = domains[domain];
        if (!d || !bound || !d.baseline || d.novel !== novel || d.generation !== bound.generation) return null;
        return d.baseline;
    }

    function bump(domain) {
        if (domains[domain]) domains[domain].editSeq++;
    }

    function editSeq(domain) {
        return domains[domain] ? domains[domain].editSeq : null;
    }

    // Penanda simpan berjalan per domain; dilepas tepat sekali oleh pemanggilnya.
    function beginSave(domain) {
        const d = domains[domain];
        d.saving++;
        let released = false;
        return function endSave() {
            if (released) return;
            released = true;
            d.saving = Math.max(0, d.saving - 1);
        };
    }

    function isSaving(domain) {
        return !!domains[domain] && domains[domain].saving > 0;
    }

    // Domain memberi tahu apakah view-nya sedang menampilkan isi dari disk untuk novel
    // yang terikat. Tanpa pendaftaran, keberadaan baseline yang dipakai.
    function registerDomain(domain, checks) {
        if (domains[domain] && checks && typeof checks.loaded === 'function') loadedChecks[domain] = checks.loaded;
    }

    function flagOf(name) {
        const check = window[name];
        if (typeof check !== 'function') return null;
        try { return !!check(); } catch (_) { return null; }
    }

    /** Laporan sesi untuk main. `frozen` cuma diisi pemegang hold operasi tulis. */
    function ack(frozen) {
        if (!bound) return null;
        const out = { generation: bound.generation, frozen: frozen === true, domains: {} };
        DOMAINS.forEach((domain) => {
            let loaded = null;
            try {
                loaded = loadedChecks[domain] ? loadedChecks[domain]() === bound.novel : !!baselineOf(domain, bound.novel);
            } catch (_) {
                loaded = null;
            }
            out.domains[domain] = {
                loaded,
                baseline: baselineOf(domain, bound.novel),
                dirty: loaded === false ? false : flagOf(DIRTY[domain]),
                saving: isSaving(domain),
                editSeq: domains[domain].editSeq
            };
        });
        return out;
    }

    function provideState(fn) {
        stateProvider = typeof fn === 'function' ? fn : null;
    }

    function track(event) {
        const target = event && event.target;
        if (!target || typeof target.closest !== 'function') return;
        DOMAINS.forEach((domain) => {
            if (target.closest(WRAPPERS[domain])) bump(domain);
        });
    }
    document.addEventListener('input', track, true);
    document.addEventListener('change', track, true);

    // Flush dari main: jawab dengan keadaan sekarang, dihitung saat pesan tiba. Tidak
    // ada yang ditunda atau disimpan di sini; jawaban yang terlambat ditolak main.
    const ipc = transport();
    if (ipc && typeof ipc.on === 'function') {
        ipc.on('editor-session:flush', (_event, message) => {
            const nonce = message && typeof message.nonce === 'string' ? message.nonce : null;
            if (!nonce) return;
            let state = null;
            try { state = stateProvider ? stateProvider() : null; } catch (_) { state = null; }
            const payload = {
                nonce,
                generation: bound ? bound.generation : null,
                editorState: state ? state.editorState : null,
                session: state && state.session !== undefined ? state.session : ack(false)
            };
            Promise.resolve().then(() => ipc.invoke('editor-session:ack', payload)).catch((error) => {
                console.warn('[VN Sesi Dokumen] Jawaban flush gagal dikirim:', error && error.message);
            });
        });
    }

    window.VNEditorSession = Object.freeze({
        bind,
        current: () => (bound ? Object.assign({}, bound) : null),
        request,
        adopt,
        forget,
        baseline: baselineOf,
        bump,
        editSeq,
        beginSave,
        isSaving,
        registerDomain,
        ack,
        provideState
    });
})();
