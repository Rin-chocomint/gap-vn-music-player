/**
 * VN Player — Registry
 * Registry pattern untuk registrasi handler yang bisa di-extend.
 * Dipakai untuk: transitions, effects, dan nanti extensions.
 *
 * Contoh:
 *   VNRegistry.register('transition', 'fade_black', handlerFn);
 *   const handler = VNRegistry.get('transition', 'fade_black');
 *   VNRegistry.list('transition'); // ['cut', 'fade_black', ...]
 */

const VNRegistry = (() => {
    // Namespace → { name → entri[] }. Entri TERAKHIR yang berlaku; yang di bawahnya
    // menunggu muncul lagi. Tumpukan, bukan satu slot: extension yang menimpa
    // transisi atau command bawaan lalu dibongkar (gagal disiapkan, ganti chapter
    // di webview preview yang sama) harus mengembalikan milik engine, bukan
    // meninggalkan namanya kosong.
    const registries = {};
    // Hook point → [{handler, priority, owner}] sorted by priority
    const hooks = {};

    // Pemilik registrasi: id extension (string), null untuk engine/halaman, atau
    // false untuk extension yang sudah dibongkar. Yang menjawab extension-loader
    // lewat setOwnerResolver(); registry sendiri tidak tahu script mana yang
    // sedang berjalan.
    let ownerResolver = null;

    function currentOwner() {
        if (!ownerResolver) return null;
        try {
            const owner = ownerResolver();
            return owner === false ? false : (owner || null);
        } catch (e) {
            return null;
        }
    }

    function refuseStaleOwner(what) {
        console.warn(`[VNRegistry] ${what} diabaikan: datang dari extension yang sudah dibongkar.`);
    }

    function topEntry(namespace, name) {
        const stack = registries[namespace] && registries[namespace][name];
        return stack && stack.length ? stack[stack.length - 1] : null;
    }

    function isThenable(value) {
        return value !== null && (typeof value === 'object' || typeof value === 'function') &&
            typeof value.then === 'function';
    }

    function reportHookProblem(point, entry, kind, error) {
        const who = entry.owner ? `extension ${entry.owner}` : 'engine/halaman';
        if (kind === 'async') {
            console.error(`[VNRegistry] Hook '${point}' (${who}) mengembalikan Promise. Hook wajib sinkron: ` +
                `hasilnya diabaikan dan context diteruskan apa adanya ke hook berikutnya.`);
        } else if (kind === 'reject') {
            console.error(`[VNRegistry] Promise dari hook '${point}' (${who}) ditolak:`, error);
        } else {
            console.error(`[VNRegistry] Hook '${point}' (${who}) melempar error; dilewati, hook lain tetap jalan:`, error);
        }
        if (typeof VNBus !== 'undefined') {
            VNBus.emit('extension:hook-error', {
                point, owner: entry.owner, kind,
                message: error && error.message ? String(error.message) : ''
            });
        }
    }

    function reportHandlerProblem(namespace, name, owner, kind, error) {
        const who = owner ? `extension ${owner}` : 'engine/halaman';
        const how = kind === 'reject' ? 'menolak Promise' : 'melempar error';
        console.error(`[VNRegistry] Handler ${namespace} '${name}' (${who}) ${how}; fallback engine yang dipakai:`, error);
        if (typeof VNBus !== 'undefined') {
            VNBus.emit('extension:handler-error', {
                namespace, name, owner, kind,
                message: error && error.message ? String(error.message) : ''
            });
        }
    }

    return {
        /**
         * Daftarkan handler di namespace tertentu
         * @param {string} namespace - Kategori (contoh: 'transition', 'effect')
         * @param {string} name - Nama handler (contoh: 'fade_black')
         * @param {Function} handler - Fungsi handler
         * @param {Object} [meta] - Metadata opsional (deskripsi, author, dll)
         */
        register(namespace, name, handler, meta = {}) {
            const owner = currentOwner();
            if (owner === false) { refuseStaleOwner(`Registrasi '${namespace}:${name}'`); return; }
            if (!registries[namespace]) registries[namespace] = {};
            const stack = registries[namespace][name] || (registries[namespace][name] = []);

            if (stack.length) {
                console.warn(`[VNRegistry] Override handler '${namespace}:${name}'`);
            }

            // Pemilik yang sama mendaftar ulang: entrinya sendiri diganti dan naik ke
            // atas, bukan ditumpuk. Tanpa ini extension yang dimuat dua kali
            // menyisakan dua lapis dirinya.
            const own = stack.findIndex((e) => e.owner === owner);
            if (own >= 0) stack.splice(own, 1);
            stack.push({ handler, meta, owner });
            console.log(`[VNRegistry] Terdaftar: ${namespace}:${name}`);
        },

        /**
         * Ambil handler function dari registry
         * @returns {Function|null} Handler function, atau null kalau gak ketemu
         */
        get(namespace, name) {
            const entry = topEntry(namespace, name);
            return entry ? entry.handler : null;
        },

        /**
         * Ambil handler beserta metadata dan pemiliknya (`owner`: id extension, atau
         * null untuk engine/halaman)
         */
        getEntry(namespace, name) {
            return topEntry(namespace, name);
        },

        /**
         * Cek apakah handler terdaftar
         */
        has(namespace, name) {
            return !!topEntry(namespace, name);
        },

        /**
         * List semua nama handler dalam namespace
         * @returns {string[]}
         */
        list(namespace) {
            return Object.keys(registries[namespace] || {});
        },

        /**
         * List semua namespace yang terdaftar
         */
        listNamespaces() {
            return Object.keys(registries);
        },

        /**
         * Hapus handler spesifik, seluruh lapisannya (perilaku lama). Untuk mencabut
         * milik satu extension saja, pakai removeOwner().
         */
        unregister(namespace, name) {
            if (registries[namespace]) {
                delete registries[namespace][name];
            }
        },

        /**
         * Panggil handler transisi atau efek yang sudah diambil lewat get(), dengan
         * kegagalannya diisolasi.
         *
         * Kontrak handler tidak berubah: dipanggil sinkron dengan argumen yang sama,
         * dan nilai baliknya tidak dipakai. Yang berubah cuma nasib kegagalannya.
         * Dulu throw sinkron lolos ke listener IPC pemanggil dan memotong sisa
         * pekerjaannya (render baris, jadwal pembersih efek), sedangkan Promise yang
         * ditolak hilang sebagai unhandled rejection. Keduanya kini dilaporkan ke
         * console dan VNBus 'extension:handler-error', lalu `onFailure(error, kind)`
         * dipanggil supaya pemanggil menjalankan fallback-nya sendiri. Yang tahu
         * fallback yang benar cuma pemanggil: render seperti cut, titik tengah, atau
         * permintaan baris berikutnya.
         *
         * Penolakan bisa datang jauh sesudah barisnya berganti, jadi `onFailure`
         * pemanggil wajib digerbang epoch. Nilai balik yang bukan thenable tidak
         * disentuh: handler sehat hampir selalu mengembalikan undefined.
         */
        callHandler(namespace, name, handler, args, onFailure) {
            const top = topEntry(namespace, name);
            const owner = (top && top.handler === handler) ? top.owner : null;
            const fail = (kind, error) => {
                reportHandlerProblem(namespace, name, owner, kind, error);
                if (typeof onFailure !== 'function') return;
                try {
                    onFailure(error, kind);
                } catch (e) {
                    console.error(`[VNRegistry] Fallback untuk ${namespace} '${name}' ikut gagal:`, e);
                }
            };
            let result;
            try {
                result = handler.apply(undefined, args || []);
            } catch (error) {
                fail('throw', error);
                return;
            }
            if (isThenable(result)) {
                Promise.resolve(result).catch((error) => fail('reject', error));
            }
        },

        /**
         * Hapus semua handler dalam namespace
         */
        clearNamespace(namespace) {
            delete registries[namespace];
        },

        /**
         * Debug: tampilkan semua registry
         */
        debug() {
            const summary = {};
            Object.keys(registries).forEach(ns => {
                summary[ns] = Object.keys(registries[ns]);
            });
            console.log('[VNRegistry] Registered:', summary);
            return summary;
        },

        // ================================================================
        // HOOK SYSTEM — Interceptor pattern
        // registerHook(point, handler, priority?) — handler(context) → context | false
        // runHooks(point, context) — sequential by priority, returns final context or false
        // ================================================================

        /**
         * Daftarkan hook pada hook point tertentu.
         * @param {string} point - Nama hook point (contoh: 'player:before-dialogue')
         * @param {Function} handler - Hook handler: fn(context) → modified context | false (cancel)
         * @param {number} [priority=100] - Prioritas eksekusi (rendah=duluan). 0-99=before built-in, 100=default, 101+=after.
         */
        registerHook(point, handler, priority = 100) {
            const owner = currentOwner();
            if (owner === false) { refuseStaleOwner(`Hook '${point}'`); return; }
            if (!hooks[point]) hooks[point] = [];
            hooks[point].push({ handler, priority, owner });
            hooks[point].sort((a, b) => a.priority - b.priority);
            console.log(`[VNRegistry] Hook terdaftar: ${point} (priority: ${priority})`);
        },

        /**
         * Jalankan semua hooks pada hook point secara sequential.
         * Setiap handler menerima context dan bisa:
         * - Return object → replace context untuk handler berikutnya
         * - Return false → cancel chain (stop semua hooks berikutnya)
         * - Return undefined/null → context tidak berubah, lanjut ke handler berikutnya
         *
         * Kontraknya SINKRON dan tetap sinkron: pemanggilnya (render dialog, transisi,
         * layar akhir) memakai hasilnya saat itu juga. Dua penyimpangan diisolasi,
         * dilaporkan ke console dan VNBus 'extension:hook-error', lalu rantai lanjut
         * dengan context yang sama:
         * - handler melempar → handler itu dilewati;
         * - handler mengembalikan Promise (mis. `async function`) → hasilnya
         *   DIABAIKAN, bukan dijadikan context. Dulu Promise itu diteruskan ke hook
         *   berikutnya sebagai context, dan pemanggil membaca `.text` dari Promise.
         *   Penolakannya ditangkap supaya tidak jadi unhandled rejection.
         *
         * @param {string} point - Nama hook point
         * @param {*} context - Data context yang akan di-pass ke setiap handler
         * @returns {*} Final context setelah semua hooks, atau false jika cancelled
         */
        runHooks(point, context) {
            const chain = hooks[point];
            if (!chain || chain.length === 0) return context;

            let current = context;
            // Salinan: hook yang mendaftar atau dibongkar di tengah rantai tidak
            // menggeser urutan yang sedang berjalan.
            for (const entry of chain.slice()) {
                if (entry.removed) continue;
                let result;
                try {
                    result = entry.handler(current);
                } catch (error) {
                    reportHookProblem(point, entry, 'throw', error);
                    continue;
                }
                if (isThenable(result)) {
                    if (!entry.asyncReported) {
                        entry.asyncReported = true;
                        reportHookProblem(point, entry, 'async', null);
                    }
                    Promise.resolve(result).catch((error) => reportHookProblem(point, entry, 'reject', error));
                    continue;
                }
                if (result === false) {
                    console.log(`[VNRegistry] Hook chain '${point}' cancelled oleh handler (priority: ${entry.priority})`);
                    return false;
                }
                if (result !== undefined && result !== null) {
                    current = result;
                }
            }
            return current;
        },

        /**
         * Hapus semua hooks pada hook point tertentu
         */
        clearHooks(point) {
            delete hooks[point];
        },

        /**
         * List semua hook points yang terdaftar
         */
        listHooks() {
            const summary = {};
            Object.keys(hooks).forEach(point => {
                summary[point] = hooks[point].length;
            });
            return summary;
        },

        /**
         * Cabut semua handler dan hook milik satu extension. Lapisan di bawahnya
         * (bawaan engine, milik halaman, extension lain) muncul kembali. Idempoten;
         * pemilik null (engine/halaman) tidak pernah dicabut lewat sini.
         * @returns {number} jumlah entri yang dicabut
         */
        removeOwner(owner) {
            if (!owner) return 0;
            let removed = 0;
            Object.keys(registries).forEach((ns) => {
                Object.keys(registries[ns]).forEach((name) => {
                    const stack = registries[ns][name];
                    const kept = stack.filter((e) => e.owner !== owner);
                    removed += stack.length - kept.length;
                    if (kept.length) registries[ns][name] = kept;
                    else delete registries[ns][name];
                });
                if (Object.keys(registries[ns]).length === 0) delete registries[ns];
            });
            Object.keys(hooks).forEach((point) => {
                hooks[point].forEach((e) => { if (e.owner === owner) e.removed = true; });
                const kept = hooks[point].filter((e) => e.owner !== owner);
                removed += hooks[point].length - kept.length;
                if (kept.length) hooks[point] = kept;
                else delete hooks[point];
            });
            return removed;
        },

        /** Dipasang extension-loader: siapa pemilik registrasi yang sedang terjadi. */
        setOwnerResolver(fn) {
            ownerResolver = (typeof fn === 'function') ? fn : null;
        }
    };
})();
