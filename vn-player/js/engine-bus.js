/**
 * VN Player — Engine Bus
 * Event Bus pusat untuk komunikasi antar modul tanpa tight coupling.
 * Semua modul emit dan listen event melalui bus ini.
 * 
 * Contoh penggunaan:
 *   VNBus.on('display:update', (data) => { ... });
 *   VNBus.emit('display:update', payload);
 *   VNBus.once('engine:ready', () => { ... });
 *   VNBus.off('display:update', handler);
 */

const VNBus = (() => {
    // Event → [{ callback, owner }]. `owner` = id extension yang mendaftarkannya,
    // null untuk engine/halaman; dipakai removeOwner() saat extension dibongkar.
    const listeners = {};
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

    return {
        /**
         * Daftarkan listener untuk event tertentu
         * @param {string} event - Nama event (contoh: 'display:update')
         * @param {Function} callback - Fungsi yang dipanggil saat event terjadi
         */
        on(event, callback) {
            const owner = currentOwner();
            if (owner === false) {
                console.warn(`[VNBus] Listener '${event}' diabaikan: datang dari extension yang sudah dibongkar.`);
                return;
            }
            if (!listeners[event]) listeners[event] = [];
            listeners[event].push({ callback, owner });
        },

        /**
         * Daftarkan listener yang hanya dipanggil sekali
         */
        once(event, callback) {
            // Dilepas SEBELUM callback jalan: callback yang melempar tetap dihitung
            // sudah dipanggil sekali, bukan menyala lagi di emit berikutnya.
            const wrapper = (...args) => {
                this.off(event, wrapper);
                return callback(...args);
            };
            this.on(event, wrapper);
        },

        /**
         * Hapus listener spesifik dari event
         */
        off(event, callback) {
            if (!listeners[event]) return;
            listeners[event] = listeners[event].filter(l => l.callback !== callback);
        },

        /**
         * Emit event dengan data payload
         * @param {string} event - Nama event
         * @param {...*} args - Argumen yang diteruskan ke listeners
         */
        emit(event, ...args) {
            if (!listeners[event]) return;
            // Copy array agar aman kalau listener memodifikasi list saat iterasi
            const cbs = [...listeners[event]];
            cbs.forEach(({ callback }) => {
                try {
                    const result = callback(...args);
                    // Listener async boleh, tapi penolakannya milik bus: tanpa ini
                    // ia jadi unhandled rejection yang tak menyebut event mana pun.
                    if (result && typeof result.then === 'function') {
                        Promise.resolve(result).catch((err) => {
                            console.error(`[VNBus] Listener async '${event}' gagal:`, err);
                        });
                    }
                } catch (err) {
                    console.error(`[VNBus] Error di listener '${event}':`, err);
                }
            });
        },

        /**
         * Cabut semua listener milik satu extension. Idempoten; listener milik
         * engine/halaman (owner null) tidak pernah tersentuh.
         * @returns {number} jumlah listener yang dicabut
         */
        removeOwner(owner) {
            if (!owner) return 0;
            let removed = 0;
            Object.keys(listeners).forEach((key) => {
                const kept = listeners[key].filter((l) => l.owner !== owner);
                removed += listeners[key].length - kept.length;
                listeners[key] = kept;
            });
            return removed;
        },

        /** Dipasang extension-loader: siapa pemilik listener yang sedang didaftarkan. */
        setOwnerResolver(fn) {
            ownerResolver = (typeof fn === 'function') ? fn : null;
        },

        /**
         * Hapus semua listener (untuk cleanup/reset)
         */
        clear() {
            Object.keys(listeners).forEach(key => delete listeners[key]);
        },

        /**
         * Debug: tampilkan semua event yang terdaftar
         */
        debug() {
            const summary = {};
            Object.keys(listeners).forEach(key => {
                summary[key] = listeners[key].length;
            });
            console.log('[VNBus] Registered events:', summary);
            return summary;
        }
    };
})();
