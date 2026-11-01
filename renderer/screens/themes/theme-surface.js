// ============================================================================
// 4. PERMUKAAN TEMA GUI (renderer)
// Memilih, memasang, dan menurunkan tema GUI. Tiga tingkat yang dikenal:
//
//   default : DOM aplikasi apa adanya, tanpa tema
//   css     : DOM aplikasi + satu berkas CSS milik tema (perilaku lama)
//   shell   : tema membawa halamannya sendiri di permukaan terisolasi
//
// Permukaan shell adalah tag <webview> dengan partition tersendiri, tanpa Node,
// dan dengan pagar jaringan yang dipasang di main process. Bentuk <webview>
// dipilih setelah diukur: lapisan aplikasi yang berbentuk DOM (options modal,
// popup quit) tetap bisa tampil di atasnya lewat z-index biasa, dan geometrinya
// ikut sendiri saat jendela berubah ukuran. Keduanya tidak berlaku kalau
// permukaan dipasang sebagai WebContentsView.
// ============================================================================

const guiTheme = (() => {
    // Bingkai memegang ukuran, webview memegang isinya. Pemisahan ini wajib:
    // lihat alasannya di theme-surface.css, tag <webview> tidak menurunkan tinggi
    // persen ke halaman tamunya.
    const FRAME_ID = 'gui-theme-surface';
    const SHELL_ID = 'gui-theme-shell';
    const CSS_LINK_ID = 'gui-theme-css';
    const DEFAULT_ID = 'default';

    // Batas tunggu tema memberi kabar hidup. Tema yang lebih lambat dari ini
    // dianggap gagal, bukan sekadar berat: yang berat pun tetap sempat memanggil
    // onReady sebelum menggambar apa pun.
    const READY_TIMEOUT_MS = 8000;

    const preloadUrl = 'file:///' + path.join(__dirname, 'gui-theme', 'shell-preload.js').replace(/\\/g, '/');

    const state = {
        catalog: null,
        requestedId: null,
        activeId: DEFAULT_ID,
        frame: null,
        surface: null,
        wallpaperDimatikanTema: false,
        playerDisembunyikanTema: null,
        readyTimer: null,
        alive: false,
        observer: null
    };

    // ---- Pemetaan perintah navigasi ----
    // Sengaja memakai klik pada elemen yang sudah ada, bukan memanggil ulang
    // logikanya. Dengan begitu tema memakai jalur yang sama persis dengan menu
    // bawaan, termasuk seluruh efek samping yang sudah dirawat di modul lain.
    const NAV_TARGETS = {
        startGame: 'start-game',
        openOptions: 'options',
        openEditor: 'game-editor',
        openCharacter: 'character-menu-button',
        quit: 'quit'
    };

    function runNav(aksi) {
        if (aksi === 'goTitle') {
            if (typeof returnToTitleScreen === 'function') returnToTitleScreen();
            return;
        }
        const id = NAV_TARGETS[aksi];
        if (!id) {
            console.warn('[GuiTheme] Perintah navigasi tidak dikenal:', aksi);
            return;
        }
        const el = document.getElementById(id);
        if (!el) {
            console.warn('[GuiTheme] Elemen tujuan navigasi tidak ada:', id);
            return;
        }
        el.click();
    }

    // ---- Lapisan CSS untuk tema tingkat "css" ----

    function removeThemeStyle() {
        const lama = document.getElementById(CSS_LINK_ID);
        if (lama) lama.remove();
    }

    // Gaya tema disuntikkan sebagai teks, bukan dipasang sebagai href. Bedanya
    // bukan gaya penulisan: berkasnya harus lewat pemeriksaan di main process
    // dulu (lihat prepareStyleSheet), dan href akan membuka jalan memuat isi
    // yang belum diperiksa. Sebagai bonus, muat ulang tinggal mengganti teks,
    // tanpa perlu akal-akalan alamat supaya berkas lama tidak dipakai lagi.
    async function applyThemeStyle(tema) {
        removeThemeStyle();
        if (!tema) return;

        const bagian = tema.tier === 'css' ? 'entry' : (tema.appCss ? 'app' : null);
        if (!bagian) return;

        let hasil;
        try {
            hasil = await ipcRenderer.invoke('gui-theme:stylesheet', tema.id, bagian);
        } catch (e) {
            console.warn('[GuiTheme] Gaya tema gagal dibaca:', e.message);
            return;
        }

        if (!hasil || !hasil.ok) {
            const alasan = (hasil && hasil.reasons || []).join(' ');
            if (!alasan) return;
            console.warn('[GuiTheme] Gaya tema ditolak:', alasan);
            if (typeof showNotification === 'function') {
                showNotification(`Gaya tambahan tema tidak dipakai. ${alasan}`, 'notification-warning');
            }
            return;
        }

        const style = document.createElement('style');
        style.id = CSS_LINK_ID;
        style.textContent = hasil.css;
        document.head.appendChild(style);
    }

    function setMenuThemeClass(id) {
        const mainMenu = document.getElementById('main-menu');
        if (!mainMenu) return;
        mainMenu.className = mainMenu.className
            .split(/\s+/)
            .filter((cls) => cls && !cls.startsWith('theme-'))
            .join(' ');
        if (id && id !== DEFAULT_ID) mainMenu.classList.add('theme-' + id);
    }

    // ---- Permukaan shell ----

    // Permukaan harus tampil persis saat #main-menu seharusnya tampil. Tanpa
    // aturan ini, permukaan yang menutup layar akan ikut menutupi game editor,
    // character menu, dan title screen, karena ketiganya cuma mengandalkan
    // display pada #main-menu untuk bergantian.
    function syncSurfaceVisibility() {
        const mainMenu = document.getElementById('main-menu');
        if (!state.frame || !mainMenu) return;
        const menuTampil = getComputedStyle(mainMenu).display !== 'none';
        state.frame.style.display = menuTampil ? 'flex' : 'none';
    }

    function watchMainMenu() {
        if (state.observer) return;
        const mainMenu = document.getElementById('main-menu');
        if (!mainMenu) return;
        state.observer = new MutationObserver(syncSurfaceVisibility);
        state.observer.observe(mainMenu, { attributes: true, attributeFilter: ['style', 'class'] });
    }

    function unwatchMainMenu() {
        if (!state.observer) return;
        state.observer.disconnect();
        state.observer = null;
    }

    // ---- Mode kapabilitas ----

    // Wallpaper "builtin" berarti wallpaper aplikasi yang dipakai, bukan gambar
    // milik tema. Caranya permukaan dibuat tembus pandang sehingga apa yang ada
    // di belakangnya terlihat. Konsekuensinya halaman tema juga harus tidak
    // mengecat latarnya sendiri, dan itu tanggung jawab temanya.
    function applyCapabilities(tema) {
        const kapabilitas = tema.capabilities || {};
        const tembus = kapabilitas.wallpaper === 'builtin';
        if (state.frame) state.frame.style.backgroundColor = tembus ? 'transparent' : '';
        if (state.surface) state.surface.style.backgroundColor = tembus ? 'transparent' : '';
        // Lihat theme-surface.css: yang boleh tembus cuma wallpapernya.
        document.body.classList.toggle('gui-theme-tembus', tembus);

        // Player milik aplikasi disembunyikan, bukan dihentikan. Tema yang tidak
        // menampilkan player tetap tidak boleh membuat musik yang sedang jalan
        // ikut berhenti: itu dua hal yang berbeda bagi pendengarnya.
        if (kapabilitas.musicPlayer === 'off') {
            const kontrol = document.getElementById('music-control');
            if (kontrol && kontrol.style.display !== 'none') {
                state.playerDisembunyikanTema = kontrol.style.display || '';
                kontrol.style.display = 'none';
            }
        }

        // "off" di sini bukan sekadar menyembunyikan elemen: jalur yang dipakai
        // sama dengan mematikan fitur dari Pengaturan, yang memang melepas
        // decoder videonya.
        if (kapabilitas.videoWallpaper === 'off') {
            const kotak = document.getElementById('enable-video-wallpaper');
            if (kotak && kotak.checked && typeof applyVideoWallpaperState === 'function') {
                state.wallpaperDimatikanTema = true;
                kotak.checked = false;
                applyVideoWallpaperState(false);
            }
        }
    }

    function restoreCapabilities() {
        if (state.playerDisembunyikanTema !== null) {
            const kontrol = document.getElementById('music-control');
            if (kontrol) kontrol.style.display = state.playerDisembunyikanTema;
            state.playerDisembunyikanTema = null;
        }

        if (!state.wallpaperDimatikanTema) return;
        state.wallpaperDimatikanTema = false;
        const kotak = document.getElementById('enable-video-wallpaper');
        if (kotak) kotak.checked = true;
        if (typeof applyVideoWallpaperState === 'function') applyVideoWallpaperState(true);
    }

    function unmountSurface() {
        if (state.readyTimer) {
            clearTimeout(state.readyTimer);
            state.readyTimer = null;
        }
        guiThemeState.stop();
        restoreCapabilities();
        document.body.classList.remove('gui-theme-aktif', 'gui-theme-pemutar-diangkat', 'gui-theme-tembus');
        unwatchMainMenu();
        if (state.frame) {
            state.frame.remove();
            state.frame = null;
        }
        state.surface = null;
        state.alive = false;
    }

    function fallbackToDefault(alasan) {
        // Sengaja TIDAK menyimpan pilihan default ini. Tema pilihan pengguna
        // tetap tercatat supaya ia bisa memperbaikinya lalu mencoba lagi; yang
        // dibatalkan cuma pemakaiannya di sesi ini.
        console.warn('[GuiTheme] Jatuh ke tema default:', alasan);
        applyTheme(DEFAULT_ID, { fromFallback: true });
        const select = document.getElementById('gui-theme-select');
        if (select) select.value = DEFAULT_ID;
        if (typeof showNotification === 'function') {
            showNotification(`Tema GUI tidak bisa dijalankan, tampilan kembali ke Default. ${alasan}`, 'notification-warning');
        }
    }

    function handleGuestMessage(event) {
        const args = event.args && event.args[0];
        switch (event.channel) {
            case 'gui-theme:alive':
                state.alive = true;
                if (state.readyTimer) {
                    clearTimeout(state.readyTimer);
                    state.readyTimer = null;
                }
                break;

            case 'gui-theme:fatal':
                fallbackToDefault((args && args.pesan) || 'Tema melempar error.');
                break;

            case 'gui-theme:nav':
                runNav(args && args.aksi);
                break;

            case 'gui-theme:command':
                guiThemeState.runCommand(args && args.domain, args && args.aksi, args && args.argumen);
                break;

            case 'gui-theme:log':
                console.log('[Tema]', ...((args && args.pesan) || []));
                break;

            case 'gui-theme:storage-write':
                ipcRenderer.invoke('gui-theme:storage-write', state.activeId, (args && args.isi) || {})
                    .then((hasil) => {
                        if (state.surface) {
                            state.surface.send('gui-theme:reply', { requestId: args && args.requestId, hasil });
                        }
                    });
                break;

            default:
                break;
        }
    }

    async function mountSurface(tema, bust) {
        unmountSurface();

        const frame = document.createElement('div');
        frame.id = FRAME_ID;

        const surface = document.createElement('webview');
        surface.id = SHELL_ID;
        surface.setAttribute('partition', state.catalog.partition);
        surface.setAttribute('preload', preloadUrl);
        const penanda = bust ? '?v=' + Date.now() : '';
        surface.setAttribute('src', 'file:///' + tema.entryPath.replace(/\\/g, '/') + penanda);

        frame.appendChild(surface);
        document.body.appendChild(frame);
        state.frame = frame;
        state.surface = surface;
        document.body.classList.add('gui-theme-aktif');
        applyCapabilities(tema);

        surface.addEventListener('ipc-message', handleGuestMessage);
        surface.addEventListener('did-fail-load', (e) => {
            // -3 adalah pembatalan biasa (mis. navigasi disela), bukan kegagalan.
            if (e.errorCode === -3) return;
            fallbackToDefault(`Berkas tema gagal dimuat (${e.errorDescription || e.errorCode}).`);
        });
        surface.addEventListener('crashed', () => fallbackToDefault('Proses tema berhenti mendadak.'));
        surface.addEventListener('render-process-gone', () => fallbackToDefault('Proses tema berhenti mendadak.'));

        surface.addEventListener('dom-ready', async () => {
            const storage = await ipcRenderer.invoke('gui-theme:storage-read', tema.id);
            surface.send('gui-theme:context', {
                id: tema.id,
                name: tema.name,
                version: tema.version,
                baseUrl: 'file:///' + tema.dir.replace(/\\/g, '/'),
                capabilities: tema.capabilities || {},
                implemented: state.catalog.implemented || [],
                storage: storage || {},
                state: guiThemeState.snapshot()
            });

            guiThemeState.start((domain, data) => {
                if (!state.surface) return;
                state.surface.send('gui-theme:state', { domain, data });
            });
        });

        state.readyTimer = setTimeout(() => {
            if (state.alive) return;
            fallbackToDefault('Tema tidak memberi kabar dalam 8 detik.');
        }, READY_TIMEOUT_MS);

        watchMainMenu();
        syncSurfaceVisibility();
    }

    // ---- Penerapan tema ----

    function resolveTheme(id) {
        if (!state.catalog) return null;
        return state.catalog.themes.find((t) => t.id === id) || null;
    }

    function applyResolved(id, bust) {
        const tema = resolveTheme(id);
        if (!tema) {
            // Tema tersimpan yang folder-nya sudah tidak ada. Bukan alasan untuk
            // gagal boot; yang penting pengguna diberi tahu kenapa tampilannya
            // kembali biasa.
            if (id !== DEFAULT_ID) {
                console.warn('[GuiTheme] Tema tersimpan tidak ditemukan:', id);
                if (typeof showNotification === 'function') {
                    showNotification(`Tema GUI "${id}" tidak ditemukan, tampilan memakai Default.`, 'notification-warning');
                }
            }
            unmountSurface();
            removeThemeStyle();
            setMenuThemeClass(DEFAULT_ID);
            state.activeId = DEFAULT_ID;
            watchThemeFolder(DEFAULT_ID);
            return;
        }

        state.activeId = tema.id;
        watchThemeFolder(tema.id);

        if (tema.tier === 'shell') {
            setMenuThemeClass(DEFAULT_ID);
            applyThemeStyle(tema);
            mountSurface(tema, bust);
            return;
        }

        unmountSurface();
        if (tema.tier === 'css') {
            applyThemeStyle(tema);
            setMenuThemeClass(tema.id);
            return;
        }

        removeThemeStyle();
        setMenuThemeClass(DEFAULT_ID);
    }

    // ---- Hot reload ----

    function watchThemeFolder(id) {
        ipcRenderer.invoke('gui-theme:watch', id === DEFAULT_ID ? null : id)
            .catch((e) => console.warn('[GuiTheme] Pemantauan folder tema gagal dipasang:', e.message));
    }

    async function reloadActiveTheme() {
        const id = state.activeId;
        if (id === DEFAULT_ID) return;

        let katalogBaru;
        try {
            katalogBaru = await ipcRenderer.invoke('gui-theme:list');
        } catch (e) {
            console.warn('[GuiTheme] Daftar tema gagal disegarkan:', e.message);
            return;
        }

        const tema = katalogBaru.themes.find((t) => t.id === id);
        if (!tema) {
            // Manifest sedang salah karena masih diketik. Menjatuhkan tema ke
            // Default di sini justru menghukum yang sedang menggarapnya: layarnya
            // hilang di tengah jalan padahal ia tinggal menutup satu kurung.
            // Tampilan lama ditahan, alasannya saja yang diberitahukan.
            const ditolak = (katalogBaru.rejected || []).find((d) => d.id === id);
            const alasan = ditolak ? ditolak.reasons.join(' ') : 'Tema tidak lagi terbaca.';
            console.warn('[GuiTheme] Muat ulang dibatalkan:', alasan);
            if (typeof showNotification === 'function') {
                showNotification(`Tema belum bisa dimuat ulang. ${alasan}`, 'notification-warning');
            }
            return;
        }

        state.catalog = katalogBaru;
        fillSelect();
        applyResolved(id, true);
    }

    function applyTheme(id, opsi = {}) {
        const target = id || DEFAULT_ID;
        if (!opsi.fromFallback) state.requestedId = target;

        // Katalog dimuat asinkron, sementara pemulihan setelan bisa datang lebih
        // dulu. Permintaan yang datang duluan disimpan, lalu dijalankan begitu
        // katalognya siap.
        if (!state.catalog) return;
        applyResolved(target);
    }

    function fillSelect() {
        const select = document.getElementById('gui-theme-select');
        if (!select || !state.catalog) return;

        const nilaiSebelumnya = state.requestedId || select.value || DEFAULT_ID;
        select.innerHTML = '';

        const grupBawaan = document.createElement('optgroup');
        grupBawaan.label = 'Bawaan';
        const grupPengguna = document.createElement('optgroup');
        grupPengguna.label = 'Tema kamu';

        for (const tema of state.catalog.themes) {
            const opsi = document.createElement('option');
            opsi.value = tema.id;
            opsi.textContent = tema.tier === 'shell' ? `${tema.name} (shell)` : tema.name;
            (tema.origin === 'pengguna' ? grupPengguna : grupBawaan).appendChild(opsi);
        }

        select.appendChild(grupBawaan);
        if (grupPengguna.children.length) select.appendChild(grupPengguna);

        select.value = resolveTheme(nilaiSebelumnya) ? nilaiSebelumnya : DEFAULT_ID;
    }

    function reportRejected() {
        const ditolak = (state.catalog && state.catalog.rejected) || [];
        if (!ditolak.length) return;
        for (const item of ditolak) {
            console.warn(`[GuiTheme] Tema "${item.id}" ditolak:`, item.reasons.join(' '));
        }
        if (typeof showNotification === 'function') {
            const daftar = ditolak.map((d) => d.id).join(', ');
            showNotification(`Ada tema GUI yang tidak bisa dipakai: ${daftar}. Alasannya ada di konsol.`, 'notification-warning');
        }
    }

    async function init() {
        try {
            state.catalog = await ipcRenderer.invoke('gui-theme:list');
        } catch (e) {
            console.error('[GuiTheme] Daftar tema gagal dimuat:', e);
            return;
        }
        fillSelect();
        reportRejected();

        const tombolDevTools = document.getElementById('open-theme-devtools');
        if (tombolDevTools) tombolDevTools.addEventListener('click', toggleThemeDevTools);
        applyResolved(state.requestedId || DEFAULT_ID);
    }

    // Safe mode dari dalam permukaan tema. Pemicunya dipasang di main process
    // lewat before-input-event supaya tema yang menelan semua keydown, atau tema
    // yang script-nya sudah mati, tetap bisa ditinggalkan.
    ipcRenderer.on('gui-theme:changed', reloadActiveTheme);

    ipcRenderer.on('gui-theme:force-default', (_event, data) => {
        fallbackToDefault((data && data.alasan) || 'Safe mode diminta.');
    });

    // Jalur kedua untuk safe mode dan DevTools tema: saat fokus masih di DOM
    // aplikasi. Jalur pertamanya dipasang di main process, supaya keduanya tetap
    // bisa dipanggil walau fokus sedang di dalam halaman tema.
    document.addEventListener('keydown', (e) => {
        if (!e.ctrlKey || !e.altKey) return;
        const tombol = String(e.key).toLowerCase();

        if (tombol === 't') {
            if (state.activeId === DEFAULT_ID) return;
            fallbackToDefault('Safe mode diminta lewat Ctrl+Alt+T.');
            return;
        }

        if (tombol === 'i') toggleThemeDevTools();
    });

    // DevTools halaman tema. DevTools jendela utama tidak bisa memeriksa isinya:
    // permukaan tema adalah halaman lain dengan prosesnya sendiri.
    function toggleThemeDevTools() {
        if (!state.surface) {
            if (typeof showNotification === 'function') {
                showNotification('Tidak ada tema shell yang sedang aktif.', 'notification-warning');
            }
            return;
        }
        if (state.surface.isDevToolsOpened()) state.surface.closeDevTools();
        else state.surface.openDevTools();
    }

    document.addEventListener('DOMContentLoaded', init);

    return {
        applyTheme,
        toggleDevTools: toggleThemeDevTools,
        getCatalog: () => state.catalog,
        getActiveId: () => state.activeId,
        forceDefault: fallbackToDefault
    };
})();

// Dipanggil dari settings.js saat boot dan saat dropdown #gui-theme-select
// berubah. Nama lama dipertahankan supaya pemanggilnya tidak perlu ikut berubah.
function applyGuiTheme(id) {
    guiTheme.applyTheme(id);
}
