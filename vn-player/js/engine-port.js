/**
 * VN Player - Engine Port (VN-06 C2)
 *
 * Satu pintu transport untuk modul player. Modul lain mengambil `ipcRenderer`
 * dari sini, bukan dari require('electron'), karena dokumen yang sama bisa hidup di
 * dua dunia:
 *
 *   - Dokumen ber-Node (shim chapter, preview Live/Per-scene, Player Preview):
 *     `ipcRenderer` di sini ipcRenderer asli, objek yang sama persis seperti
 *     sebelum port ini ada. Tidak ada perilaku yang berubah.
 *   - Player global terisolasi (sandbox, tanpa Node): yang ada cuma
 *     `window.vnPlayerCapability` dari preload. `ipcRenderer` di sini adapter
 *     kompatibilitas TERTUTUP: kanal lama yang memang dipakai player dipetakan
 *     satu per satu ke operasi bernama; kanal lain ditolak dengan pesan. Ini bukan
 *     IPC umum, dan semua pemeriksaan tetap terjadi di main (pendaftaran dokumen,
 *     skema args, owner dari main). Judul novel yang ikut dikirim kanal lama tidak
 *     dipakai sebagai otoritas; yang tidak cocok dengan context ditolak.
 *
 * Dunia mana yang berlaku ditentukan main lewat jendela yang ia buat. Tidak ada
 * jalan pulang ke Node: dokumen tanpa Node dan tanpa preload capability berhenti
 * dengan pesan, bukan mencoba require.
 */

const VNEnginePort = (() => {
    const nodeRequire = (typeof require === 'function') ? require : null;
    const api = (typeof window !== 'undefined' && window.vnPlayerCapability) ? window.vnPlayerCapability : null;

    if (nodeRequire) {
        return Object.freeze({ isolated: false, ipcRenderer: nodeRequire('electron').ipcRenderer });
    }

    // ------------------------------------------------------------------
    // Dokumen terisolasi
    // ------------------------------------------------------------------
    // Context dari main menggantikan `vn-engine:set-chapter-context`. Preview
    // fallback init.js (ready tanpa context sesudah 300 ms) tidak berlaku di sini:
    // context selalu ada, cuma datangnya async.
    if (typeof window !== 'undefined') window.__vnSuppressPreviewFallback = true;

    const EVENT = Object.freeze({});
    let currentSeq = 0;
    let contextData = null;
    let contextPromise = null;
    let fatalShown = false;

    function showFatal(message) {
        console.error('[EnginePort] ' + message);
        if (fatalShown || typeof document === 'undefined') return;
        fatalShown = true;
        const render = () => {
            const overlay = document.createElement('div');
            overlay.className = 'vn-boot-status';
            overlay.id = 'vn-engine-port-fatal';
            overlay.dataset.bootState = 'failed';
            overlay.setAttribute('role', 'alert');
            const panel = document.createElement('div');
            panel.className = 'vn-boot-panel';
            const title = document.createElement('h2');
            title.textContent = 'Player tidak terhubung ke engine';
            const text = document.createElement('p');
            text.textContent = message;
            panel.appendChild(title);
            panel.appendChild(text);
            if (api) {
                const actions = document.createElement('div');
                actions.className = 'vn-boot-actions';
                const back = document.createElement('button');
                back.type = 'button';
                back.className = 'vn-boot-button';
                back.textContent = 'Kembali ke Menu';
                back.onclick = () => { api.returnToHub(); };
                actions.appendChild(back);
                panel.appendChild(actions);
            }
            overlay.appendChild(panel);
            document.body.appendChild(overlay);
        };
        if (document.body) render();
        else document.addEventListener('DOMContentLoaded', render);
    }

    if (!api) {
        showFatal('Halaman player dibuka tanpa Node dan tanpa layanan player. Tutup player lalu buka lagi chapter ini dari menu.');
    }

    function refusedError(reply, what) {
        const error = new Error((reply && reply.message) || (what + ' ditolak.'));
        error.code = (reply && reply.code) || 'bridge-unavailable';
        return error;
    }

    function unwrap(what) {
        return (reply) => {
            if (reply && reply.ok === true) return reply.data;
            throw refusedError(reply, what);
        };
    }

    function needApi(what) {
        if (!api) throw new Error(what + ': layanan player tidak tersedia.');
        return api;
    }

    function loadContext() {
        if (!contextPromise) {
            contextPromise = Promise.resolve()
                .then(() => needApi('Context player').getContext())
                .then(unwrap('Context player'))
                .then((data) => { contextData = data; return data; });
            contextPromise.catch((error) => {
                showFatal('Context chapter tidak dapat diambil dari main (' + (error.code || 'galat') + '): ' + error.message);
            });
        }
        return contextPromise;
    }

    // Klik ganda, kelanjutan basi, dan dokumen yang sedang diganti memang dijawab
    // main dengan penolakan; itu bukan galat yang perlu diteriakkan.
    const QUIET_CODES = ['stale-display', 'owner-changed', 'revoked'];
    function fire(what, call) {
        let promise;
        try {
            promise = Promise.resolve(call());
        } catch (error) {
            console.error('[EnginePort] ' + what + ' gagal dikirim:', error);
            return undefined;
        }
        promise.then((reply) => {
            if (reply && reply.ok === false && QUIET_CODES.indexOf(reply.code) < 0) {
                console.warn('[EnginePort] ' + what + ' ditolak main (' + reply.code + '): ' + reply.message);
            }
        }, (error) => console.error('[EnginePort] ' + what + ' gagal:', error));
        return undefined;
    }

    function sameStory(title, what) {
        if (title === undefined || title === null || title === '') return;
        if (!contextData || title !== contextData.storyTitle) {
            throw new Error(what + ': novel yang disebut bukan novel dokumen ini.');
        }
    }

    function namespacesOf(payload) {
        const state = payload && payload.extensionState;
        return (state && Array.isArray(state.namespaces)) ? state.namespaces.slice() : [];
    }

    function saveDetails(p) {
        const previewImage = (typeof p.previewImage === 'string' && p.previewImage && !/[\\/]/.test(p.previewImage))
            ? p.previewImage : undefined;
        return {
            previewType: (p.previewType === 'image' || p.previewType === 'video') ? p.previewType : undefined,
            previewImage,
            playerPreferences: (p.playerPreferences && typeof p.playerPreferences === 'object') ? p.playerPreferences : undefined
        };
    }

    // Kanal kirim-saja. Argumen tambahan (amplop token sesi milik jalur lama)
    // sengaja diabaikan: di sini sesi dinilai main lewat dokumen dan seq.
    const SEND = {
        'vn-engine:ready': (payload) => api.ready(namespacesOf(payload)),
        'vn-engine:request-next-line': () => api.next(currentSeq),
        'vn-engine:transition-done': () => api.transitionDone(currentSeq),
        'vn-engine:choice-made': (intent) => api.choose(currentSeq, intent && intent.choiceToken, intent && intent.optionIndex),
        'vn-engine:text-input-submitted': (p) => api.submitText(currentSeq, (p && typeof p.value === 'string') ? p.value : ''),
        'vn-engine:request-prev-line': () => api.prev(currentSeq),
        'vn-engine:save-game': (p) => api.save(p && p.slotId, saveDetails(p || {})),
        'vn-engine:load-game': (p) => api.load(p && p.slotId),
        'vn-engine:play-next-chapter': () => api.playNextChapter(),
        'vn-engine:replay-chapter': () => api.replayChapter(),
        'vn-engine:return-to-hub': (p) => { sameStory(p && p.storyTitle, 'Kembali ke hub'); return api.returnToHub(); },
        'vn-engine:exit-to-manager': () => api.exitToManager(),
        'vn-engine:extension-state-reply': (reply) => api.snapshotReply(reply),
        'window:toggle-fullscreen': (on) => api.setFullscreen(on === true),
        // Status Discord dipasang main sendiri saat ready diterima.
        'update-rpc-activity': () => null
    };

    function loadedContext(what) {
        return loadContext().then((ctx) => {
            if (!ctx) throw new Error(what + ': context belum ada.');
            return ctx;
        });
    }

    const INVOKE = {
        'vn-engine:get-history': () => api.getHistory().then(unwrap('Riwayat')),
        'vn-engine:get-save-slots': () => api.listSaves().then(unwrap('Daftar save')),
        'vn-engine:delete-save-slot': (p) => {
            sameStory(p && p.storyTitle, 'Hapus slot');
            return api.deleteSave(p && p.slotId).then(unwrap('Hapus slot'));
        },
        'vn-engine:retry-boot': () => api.retryBoot().then((reply) => (reply && reply.ok)
            ? reply.data : { ok: false, reason: (reply && reply.message) || 'main tidak memberi alasan.' }),
        'vn-engine:set-variable': (p) => api.setVariable(p && p.name, p && p.op, p && p.value).then((reply) => (reply && reply.ok)
            ? reply.data : { ok: false, reason: (reply && reply.message) || 'ditolak' }),
        'vn-hub:set-story-flag': (p) => {
            sameStory(p && p.novelTitle, 'Flag hub');
            return api.setHubFlag(String(p && p.key), p ? p.value : undefined).then(unwrap('Flag hub'));
        },
        'achievements:unlock': (p) => {
            sameStory(p && p.novelTitle, 'Achievement');
            return api.unlockAchievement(String(p && p.id)).then(unwrap('Achievement'));
        },
        'window:is-fullscreen': () => api.getFullscreen().then(unwrap('Status fullscreen')).then((d) => !!(d && d.on)),
        'vn-engine:get-language': () => loadedContext('Bahasa').then((ctx) => ctx.language),
        'get-hub-config': (title) => loadedContext('Config hub').then((ctx) => {
            sameStory(title, 'Config hub');
            return ctx.hubConfig;
        }),
        'vn-engine:resolve-effective-css': () => loadedContext('CSS efektif').then((ctx) => {
            const out = { cascadeMode: ctx.css ? ctx.css.cascadeMode : 'inherit' };
            ((ctx.css && ctx.css.layers) || []).forEach((layer) => {
                if (layer.label === 'Novel Theme') out.novelUrl = layer.href;
                if (layer.label === 'Chapter Theme') out.chapterUrl = layer.href;
            });
            return out;
        })
    };

    function notice(kind, handler) {
        return api.onNotice((n) => { if (n && n.kind === kind) handler(EVENT, n.data); });
    }

    // Event preview editor dan custom player. Main tidak pernah mengirimnya ke
    // dokumen terisolasi; langganannya diterima supaya modul bersama tidak perlu
    // tahu sedang di dunia mana.
    const NEVER = () => () => {};
    let contextHandler = null;
    let contextScheduled = false;

    const ON = {
        'vn-engine:set-chapter-context': (handler) => {
            contextHandler = handler;
            if (!contextScheduled) {
                contextScheduled = true;
                // Ditunda satu giliran: semua modul yang dimuat sesudah init.js
                // sempat memasang langganannya lebih dulu.
                setTimeout(() => {
                    loadContext().then((ctx) => {
                        if (contextHandler) contextHandler(EVENT, ctx);
                    }, () => { /* pesan sudah ditampilkan showFatal */ });
                }, 0);
            }
            return () => { if (contextHandler === handler) contextHandler = null; };
        },
        'vn-engine:update-display': (handler) => api.onDisplay((d) => { currentSeq = d.seq; handler(EVENT, d.payload); }),
        'vn-engine:execute-transition': (handler) => api.onTransition((d) => { currentSeq = d.seq; handler(EVENT, d.payload); }),
        'vn-engine:end-of-chapter': (handler) => api.onChapterEnd((d) => handler(EVENT, d)),
        'vn-engine:save-success': (handler) => notice('save-success', handler),
        'vn-engine:save-error': (handler) => notice('save-error', handler),
        'vn-engine:load-error': (handler) => notice('load-error', handler),
        'vn-engine:extension-state-request': (handler) => api.onSnapshotRequest((r) => handler(EVENT, r)),
        'global-volume-changed': (handler) => api.onVolume((v) => handler(EVENT, v)),
        'vn-engine:preview-label-finished': NEVER,
        'vn-engine:special-event': NEVER,
        'preview:apply-player-config': NEVER,
        'vn-engine:set-player-context': NEVER
    };

    function unknown(kind, channel) {
        return new Error('Kanal ' + kind + ' "' + String(channel).slice(0, 80) + '" tidak tersedia di player global terisolasi. ' +
            'Yang tersedia cuma operasi player bernama; extension yang butuh IPC mentah tidak didukung di jalur ini.');
    }

    // Metode di prototype, bukan properti sendiri: Proxy hak-maju di
    // display-controller.js membungkus `send`/`invoke`, dan Proxy tidak boleh
    // mengganti properti sendiri yang beku.
    function IsolatedIpc() {
        this._subs = new Map();
    }
    IsolatedIpc.prototype.send = function send(channel, ...args) {
        if (!Object.prototype.hasOwnProperty.call(SEND, channel)) throw unknown('kirim', channel);
        needApi(channel);
        return fire(channel, () => SEND[channel](...args));
    };
    IsolatedIpc.prototype.invoke = function invoke(channel, ...args) {
        if (!Object.prototype.hasOwnProperty.call(INVOKE, channel)) return Promise.reject(unknown('invoke', channel));
        try {
            needApi(channel);
            return Promise.resolve(INVOKE[channel](...args));
        } catch (error) {
            return Promise.reject(error);
        }
    };
    IsolatedIpc.prototype.on = function on(channel, handler) {
        if (!Object.prototype.hasOwnProperty.call(ON, channel)) throw unknown('langganan', channel);
        if (typeof handler !== 'function') throw new TypeError('Handler ' + channel + ' harus fungsi.');
        if (!api) return this;
        if (!this._subs.has(channel)) this._subs.set(channel, new Map());
        const subs = this._subs.get(channel);
        if (subs.has(handler)) return this;
        subs.set(handler, ON[channel](handler));
        return this;
    };
    IsolatedIpc.prototype.removeListener = function removeListener(channel, handler) {
        const subs = this._subs.get(channel);
        const off = subs && subs.get(handler);
        if (!off) return this;
        subs.delete(handler);
        try { off(); } catch (e) { /* unsubscribe idempoten */ }
        return this;
    };
    IsolatedIpc.prototype.off = IsolatedIpc.prototype.removeListener;

    function absoluteUrl(value) {
        return /^(?:[a-z][a-z0-9+.-]*:)/i.test(value);
    }

    function urlAgainst(base, relativePath) {
        if (!relativePath) return '';
        const text = String(relativePath);
        if (absoluteUrl(text)) return text;
        if (!base) return text;
        try { return new URL(text, base).href; } catch (e) { return text; }
    }

    return Object.freeze({
        isolated: true,
        ipcRenderer: new IsolatedIpc(),
        /** Context dari main; null sampai getContext() dijawab. */
        context: () => contextData,
        contextReady: () => loadContext(),
        /** URL aset relatif folder chapter aktif (`vn-player://player/novel/...`). */
        assetUrl: (relativePath) => urlAgainst(contextData && contextData.basePath, relativePath),
        /** URL aset relatif folder novel aktif. */
        novelAssetUrl: (relativePath) => urlAgainst(contextData && contextData.novelPath, relativePath),
        /** Minta persetujuan pemain untuk extension scope ini lewat dialog milik main. */
        approveExtension: (scope) => Promise.resolve()
            .then(() => needApi('Persetujuan extension').approveExtension(scope))
            .then(unwrap('Persetujuan extension'))
            .then((data) => !!(data && data.approved))
    });
})();
