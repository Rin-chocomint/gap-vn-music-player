// ============================================================================
// 6. PENGATURAN UNTUK TEMA (renderer)
// Kapabilitas `options`: tema menggambar halaman Pengaturan sendiri, tapi
// setelannya tetap milik engine. Katalognya sama luas dengan modal Pengaturan
// Default, karena Default memang contoh lengkap dari semua yang engine sediakan.
//
// Kunci di FIELDS dan ACTIONS adalah kontrak untuk tema. Untuk setelan yang
// tersimpan, kuncinya sama dengan kunci user-settings.json, sehingga kontraknya
// tidak ikut berubah kalau penerapannya nanti pindah ke layanan sungguhan.
// Untuk sekarang penerapannya lewat kontrol modal Default: itu satu-satunya
// jalur yang sudah benar menerapkan tiap setelan (listener langsung, Apply,
// efek samping ke main process). Menulis ulang semuanya di sini berarti dua
// implementasi yang lama-lama berbeda diam-diam.
//
// Label dan deskripsi dibaca dari modal Default saat itu juga, jadi setelan baru
// di Default ikut terbawa begitu kuncinya didaftarkan di sini.
// ============================================================================

const guiThemeOptions = (() => {
    const GROUPS = [
        { id: 'game', pane: 'game-options' },
        { id: 'display', pane: 'display-options' },
        { id: 'wallpaper', pane: 'wallpaper-options' },
        { id: 'musicPlayer', pane: 'music-player-options' },
        { id: 'network', pane: 'network-options' },
        { id: 'update', pane: 'update-options' },
        { id: 'debug', pane: 'debug-options' }
    ];

    const WP = '#wallpaper-options-pane';
    const FIELDS = [
        { key: 'guiTheme', group: 'game', type: 'select', selector: '#gui-theme-select' },
        { key: 'idleReturn', group: 'game', type: 'toggle', selector: '#idle-return-checkbox' },
        { key: 'snowFeatureEnabled', group: 'game', type: 'toggle', selector: '#snow-effect-checkbox' },
        { key: 'rpcEnabled', group: 'game', type: 'toggle', selector: '#enable-rpc-checkbox' },
        { key: 'enableGifOverlay', group: 'game', type: 'toggle', selector: '#enable-gif-overlay-checkbox' },
        { key: 'gameGifInteractionLock', group: 'game', type: 'toggle', selector: '#game-gif-interaction-lock' },

        { key: 'resolution', group: 'display', type: 'select', selector: '#resolution-select' },
        { key: 'isFullscreen', group: 'display', type: 'toggle', selector: '#fullscreen-checkbox' },
        { key: 'webgpuEnabled', group: 'display', type: 'toggle', selector: '#webgpu-acceleration-checkbox' },
        { key: 'webgpuVisualizerStyle', group: 'display', type: 'select', selector: '#webgpu-visualizer-style' },

        { key: 'enableVideoWallpaper', group: 'wallpaper', type: 'toggle', selector: '#enable-video-wallpaper' },
        { key: 'enableHiddenWallpaperSettings', group: 'wallpaper', type: 'toggle', selector: '#enable-hidden-wallpaper-settings' },
        { key: 'followMusic', group: 'wallpaper', type: 'toggle', selector: `${WP} .follow-music-title` },
        { key: 'autoChangeWallpaper', group: 'wallpaper', type: 'toggle', selector: `${WP} .auto-change-wallpaper` },
        // Satu baris Default memuat dua kontrol; label barisnya milik checkbox.
        { key: 'autoChangeInterval', group: 'wallpaper', type: 'number', selector: `${WP} .auto-change-interval`, label: 'Auto Change Interval (min)' },
        { key: 'randomWallpaperOrder', group: 'wallpaper', type: 'toggle', selector: `${WP} .random-wallpaper-order` },
        { key: 'darkness', group: 'wallpaper', type: 'range', selector: `${WP} .wallpaper-darkness` },
        { key: 'wallpaperBlur', group: 'wallpaper', type: 'range', selector: `${WP} .wallpaper-blur` },
        { key: 'wallpaperGrayscale', group: 'wallpaper', type: 'range', selector: `${WP} .wallpaper-grayscale` },
        { key: 'wallpaperZoom', group: 'wallpaper', type: 'range', selector: `${WP} .wallpaper-zoom` },

        { key: 'miniPlayerFeatureEnabled', group: 'musicPlayer', type: 'toggle', selector: '#mini-player-effect-checkbox' },
        { key: 'miniPlayerHideOnCursor', group: 'musicPlayer', type: 'toggle', selector: '#mini-player-hide-on-cursor' },
        { key: 'overlayEnabled', group: 'musicPlayer', type: 'toggle', selector: '#enable-overlay-checkbox' },
        { key: 'rhythmOverlayEnabled', group: 'musicPlayer', type: 'toggle', selector: '#enable-rhythm-overlay-checkbox' },
        { key: 'rhythmHideNowPlaying', group: 'musicPlayer', type: 'toggle', selector: '#rhythm-hide-nowplaying-checkbox' },
        { key: 'dynamicThemeEnabled', group: 'musicPlayer', type: 'toggle', selector: '#enable-dynamic-theme-checkbox' },
        { key: 'dynamicThemeMode', group: 'musicPlayer', type: 'select', selector: '#dynamic-theme-mode-select' },
        { key: 'playbackSpeed', group: 'musicPlayer', type: 'select', selector: '#playback-speed-select' },
        { key: 'dynamicMusicPlayerStylingEnabled', group: 'musicPlayer', type: 'toggle', selector: '#enable-dynamic-music-player-checkbox' },
        { key: 'adSkipperEnabled', group: 'musicPlayer', type: 'toggle', selector: '#enable-ad-skipper-checkbox' },
        { key: 'autoMuteAds', group: 'musicPlayer', type: 'toggle', selector: '#auto-mute-ads-checkbox' },
        { key: 'autoSkipAds', group: 'musicPlayer', type: 'toggle', selector: '#auto-skip-ads-checkbox' },

        { key: 'showLogOverlay', group: 'debug', type: 'toggle', selector: '#toggle-log-overlay-checkbox' },
        { key: 'debugHud', group: 'debug', type: 'toggle', selector: '#toggle-debug-hud-checkbox' }
    ];

    const ACTIONS = [
        { key: 'rememberSettings', group: 'game', selector: '#remember-settings-toggle' },
        { key: 'clearRememberedSettings', group: 'game', selector: '#clear-remembered-settings' },
        { key: 'connectInternet', group: 'network', selector: '#connect-button', label: 'Connect to Internet' },
        { key: 'disconnectInternet', group: 'network', selector: '#disconnect-button', label: 'Disconnect' },
        { key: 'checkUpdate', group: 'update', selector: '#check-update-btn' },
        { key: 'openDevTools', group: 'debug', selector: '#open-main-devtools' },
        { key: 'openThemeDevTools', group: 'debug', selector: '#open-theme-devtools' }
    ];

    const FIELD_BY_KEY = new Map(FIELDS.map((f) => [f.key, f]));
    const ACTION_BY_KEY = new Map(ACTIONS.map((a) => [a.key, a]));

    const state = {
        synced: false,
        pending: false,
        // Perintah datang beruntun dari tema tanpa menunggu hasil. Rantai ini
        // menjaga urutannya: set sesudah sinkron, apply sesudah semua set.
        chain: Promise.resolve()
    };

    function enqueue(job) {
        state.chain = state.chain.then(job).catch((e) => {
            console.warn('[GuiTheme] Perintah pengaturan gagal:', e && e.message);
        });
        return state.chain;
    }

    // ---- Membaca modal Default ----

    function rowOf(el) {
        return el ? el.closest('.option-row, .option-row-checkbox') : null;
    }

    // Modal Default menulis label dengan tiga bentuk berbeda, tergantung siapa
    // yang menambahkan barisnya.
    function labelOf(el, entry) {
        if (entry.label) return entry.label;
        const row = rowOf(el);
        const label = row ? row.querySelector('.label-text, .label-text-wrapper, label') : null;
        const teks = label ? label.textContent : (el ? el.textContent : '');
        return teks.replace(/\s+/g, ' ').trim() || entry.key;
    }

    function groupLabel(group) {
        const nav = document.querySelector(`.options-navbar-item[data-pane="${group.pane}"]`);
        return nav ? nav.textContent.trim() : group.id;
    }

    function readField(entry) {
        const el = document.querySelector(entry.selector);
        if (!el) return null;
        const row = rowOf(el);
        const item = {
            key: entry.key,
            type: entry.type,
            label: labelOf(el, entry),
            description: (row && row.dataset.description) || '',
            disabled: !!el.disabled
        };
        if (entry.type === 'toggle') {
            item.value = !!el.checked;
        } else if (entry.type === 'select') {
            item.value = el.value;
            item.choices = Array.from(el.options).map((o) => ({ value: o.value, label: o.textContent.trim() }));
        } else {
            const angka = (attr) => {
                const v = parseFloat(el.getAttribute(attr));
                return Number.isFinite(v) ? v : null;
            };
            item.value = Number(el.value);
            item.min = angka('min');
            item.max = angka('max');
            item.step = angka('step');
        }
        return item;
    }

    function readAction(entry) {
        const el = document.querySelector(entry.selector);
        if (!el) return null;
        const row = rowOf(el);
        return {
            key: entry.key,
            type: 'action',
            label: entry.label || labelOf(el, entry),
            description: (row && row.dataset.description) || '',
            disabled: !!el.disabled
        };
    }

    function snapshot() {
        const groups = GROUPS.map((group) => ({
            id: group.id,
            label: groupLabel(group),
            items: [
                ...FIELDS.filter((f) => f.group === group.id).map(readField),
                ...ACTIONS.filter((a) => a.group === group.id).map(readAction)
            ].filter(Boolean)
        }));
        const versi = document.getElementById('update-current-version');
        return {
            groups,
            synced: state.synced,
            pending: state.pending,
            status: {
                internetAllowed: !!window.internetConnectionAllowed,
                appVersion: versi ? versi.textContent.trim() : ''
            }
        };
    }

    // ---- Perintah ----

    async function refresh() {
        if (typeof syncOptionsUiFromSettings === 'function') await syncOptionsUiFromSettings();
        // Baseline diff notifikasi Apply, sama dengan saat modal Default dibuka.
        if (typeof getOptionsUIPartialSnapshot === 'function') {
            optionsUiBaselineSnapshot = getOptionsUIPartialSnapshot();
        }
        state.synced = true;
        state.pending = false;
    }

    function fire(el, ...names) {
        names.forEach((name) => el.dispatchEvent(new Event(name, { bubbles: true })));
    }

    // Nilai divalidasi di sini, bukan dipercaya dari tema: kontrol Default
    // tidak menolak nilai aneh yang di-set lewat script, dan Apply akan
    // menyimpannya apa adanya.
    function writeField(key, value) {
        const entry = FIELD_BY_KEY.get(key);
        if (!entry) throw new Error(`kunci pengaturan tidak dikenal: ${key}`);
        const el = document.querySelector(entry.selector);
        if (!el) throw new Error(`kontrol untuk ${key} tidak ada`);
        if (el.disabled) throw new Error(`${key} sedang tidak bisa diubah`);

        if (entry.type === 'toggle') {
            if (typeof value !== 'boolean') throw new Error(`${key} butuh true/false`);
            if (el.checked === value) return;
            el.checked = value;
            fire(el, 'change');
        } else if (entry.type === 'select') {
            const pilihan = Array.from(el.options).map((o) => o.value);
            if (!pilihan.includes(String(value))) throw new Error(`${key} tidak punya pilihan ${value}`);
            if (el.value === String(value)) return;
            el.value = String(value);
            fire(el, 'change');
        } else {
            let angka = Number(value);
            if (!Number.isFinite(angka)) throw new Error(`${key} butuh angka`);
            const min = parseFloat(el.getAttribute('min'));
            const max = parseFloat(el.getAttribute('max'));
            if (Number.isFinite(min)) angka = Math.max(min, angka);
            if (Number.isFinite(max)) angka = Math.min(max, angka);
            el.value = String(angka);
            fire(el, 'input', 'change');
        }
        state.pending = true;
    }

    function set(key, value) {
        return enqueue(async () => {
            if (!state.synced) await refresh();
            writeField(key, value);
        });
    }

    function apply() {
        return enqueue(async () => {
            if (!state.synced) await refresh();
            const tombol = document.getElementById('apply-options');
            if (!tombol) throw new Error('tombol Apply tidak ada');
            tombol.click();
            state.pending = false;
        });
    }

    function run(key) {
        return enqueue(async () => {
            const entry = ACTION_BY_KEY.get(key);
            if (!entry) throw new Error(`aksi pengaturan tidak dikenal: ${key}`);
            const el = document.querySelector(entry.selector);
            if (!el) throw new Error(`tombol untuk ${key} tidak ada`);
            if (el.disabled) throw new Error(`${key} sedang tidak bisa dijalankan`);
            el.click();
        });
    }

    return {
        snapshot,
        refresh: () => enqueue(refresh),
        set,
        apply,
        run,
        keys: () => ({ fields: FIELDS.map((f) => f.key), actions: ACTIONS.map((a) => a.key) })
    };
})();
