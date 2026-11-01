// ============================================================================
// HUD BEBAN KERJA (debug)
// Teks mengambang di pojok kiri atas jendela utama: CPU dan RAM tiap proses
// Electron, plus pekerjaan yang sedang berjalan di jendela ini (musik, video
// wallpaper, AudioContext, webview, FPS). Dinyalakan dari Pengaturan > Debug
// dan hanya bertahan selama sesi berjalan (sessionStorage).
//
// Selama mati, HUD tidak boleh menambah beban apa pun: tidak ada timer, rAF,
// atau listener webview. Alat ukur yang ikut membebani yang diukur bikin salah
// simpul, jadi semuanya baru dipasang saat dinyalakan dan dilepas saat dimatikan.
// Sewaktu hidup, HUD sendiri memang menambah sedikit kerja di jendela utama
// (satu loop rAF untuk FPS dan satu IPC per detik).
// ============================================================================

const debugHud = (() => {
    const INTERVAL_MS = 1000;
    const STORAGE_KEY = 'savedDebugHud';
    const ELEMENT_ID = 'debug-hud';
    const MAX_PROCESS_ROWS = 10;
    const NAME_WIDTH = 24;

    const WEBVIEW_LABELS = {
        'external-webview': 'YouTube Music',
        'spotify-webview': 'Spotify',
        'gui-theme-shell': 'Tema GUI'
    };

    const state = {
        enabled: false,
        el: null,
        timer: null,
        rafId: 0,
        frames: 0,
        fpsSince: 0,
        ipc: new Map(),
        ipcSince: 0,
        busy: false
    };

    // ---- Pengumpul data jendela utama ----

    function countFrame() {
        state.frames += 1;
        state.rafId = requestAnimationFrame(countFrame);
    }

    function takeFps(now) {
        const elapsed = now - state.fpsSince;
        const fps = elapsed > 0 ? (state.frames * 1000) / elapsed : null;
        state.frames = 0;
        state.fpsSince = now;
        return fps;
    }

    function webviewLabel(el) {
        return WEBVIEW_LABELS[el.id] || el.id || 'webview';
    }

    // Laju pesan webview -> jendela utama. Preload YouTube Music pernah tercatat
    // ratusan pesan per detik, dan itu tidak terlihat di CPU proses mana pun
    // sampai dihitung langsung di sini.
    function watchWebviews() {
        document.querySelectorAll('webview').forEach((el) => {
            if (state.ipc.has(el)) return;
            const entry = { count: 0, handler: null };
            entry.handler = () => { entry.count += 1; };
            el.addEventListener('ipc-message', entry.handler);
            state.ipc.set(el, entry);
        });
    }

    function unwatchWebviews() {
        state.ipc.forEach((entry, el) => el.removeEventListener('ipc-message', entry.handler));
        state.ipc.clear();
    }

    function takeWebviewRows(now) {
        const seconds = Math.max(0.001, (now - state.ipcSince) / 1000);
        state.ipcSince = now;
        const rows = [];
        state.ipc.forEach((entry, el) => {
            const src = el.getAttribute('src') || '';
            const loaded = el.isConnected && src && src !== 'about:blank';
            rows.push({ label: webviewLabel(el), loaded, rate: entry.count / seconds });
            entry.count = 0;
        });
        return rows;
    }

    function readMusic() {
        const mode = (typeof controlMode !== 'undefined') ? controlMode : 'local';
        if (mode === 'webview') {
            const service = (typeof controlledMusicService !== 'undefined' && controlledMusicService === 'spotify') ? 'Spotify' : 'YouTube Music';
            const playing = (typeof webviewIsPlaying !== 'undefined') && webviewIsPlaying;
            return `${service}, ${playing ? 'berbunyi' : 'dijeda'}`;
        }
        const audio = document.getElementById('background-audio');
        if (!audio || !(audio.currentSrc || audio.getAttribute('src'))) return 'lokal, tidak ada lagu';
        return `lokal, ${audio.paused ? 'dijeda' : 'berbunyi'}`;
    }

    function readAudioContext() {
        const ctx = (typeof audioCtx !== 'undefined') ? audioCtx : null;
        if (!ctx) return 'belum dibuat';
        const bars = (typeof currentVisualizerData !== 'undefined' && Array.isArray(currentVisualizerData)) ? currentVisualizerData : [];
        const active = bars.some((v) => v > 0);
        return `${ctx.state}, data visualizer ${active ? 'mengalir' : 'diam'} (${bars.length} bar)`;
    }

    function readVideoWallpaper() {
        const video = document.getElementById('character-background');
        if (!video || !(video.currentSrc || video.getAttribute('src'))) return 'tidak dimuat';
        const size = video.videoWidth ? ` ${video.videoWidth}x${video.videoHeight}` : '';
        if (getComputedStyle(video).display === 'none') return `dimuat tapi tersembunyi${size}`;
        return video.paused ? `dijeda${size}` : `diputar, decode aktif${size}`;
    }

    function readTheme() {
        if (typeof guiTheme === 'undefined' || typeof guiTheme.getActiveId !== 'function') return 'tidak diketahui';
        return guiTheme.getActiveId();
    }

    function readHeap() {
        const m = performance.memory;
        if (!m) return 'tidak tersedia';
        return `${formatMb(m.usedJSHeapSize / 1024)} / ${formatMb(m.totalJSHeapSize / 1024)}`;
    }

    // ---- Penyusun teks ----

    function formatMb(kb) {
        return `${(kb / 1024).toFixed(kb >= 1024 * 100 ? 0 : 1)} MB`;
    }

    function formatCpu(value) {
        return value === null || value === undefined ? '  ...' : `${value.toFixed(1).padStart(5)}%`;
    }

    function processName(p) {
        if (p.label) return p.label;
        if (p.type === 'Browser') return 'Main process';
        if (p.type === 'GPU') return 'GPU';
        if (p.type === 'Utility') return p.name ? `Utility: ${p.name}` : 'Utility';
        return p.name ? `${p.type}: ${p.name}` : p.type;
    }

    function buildText(metrics, local) {
        const lines = [];
        const processes = (metrics && Array.isArray(metrics.processes)) ? metrics.processes : [];
        const cores = (metrics && metrics.logicalCores) || 1;
        const measured = processes.filter((p) => typeof p.cpu === 'number');
        const cpuTotal = measured.reduce((sum, p) => sum + p.cpu, 0);
        const wsTotal = processes.reduce((sum, p) => sum + (p.workingSetKb || 0), 0);
        const privTotal = processes.reduce((sum, p) => sum + (p.privateKb || 0), 0);

        lines.push('HUD Beban Kerja');
        if (!metrics) {
            lines.push('Metrik proses tidak terbaca dari main process.');
        } else {
            const cpuText = measured.length ? `${cpuTotal.toFixed(1)}% inti (${(cpuTotal / cores).toFixed(1)}% dari ${cores} inti)` : 'mengukur...';
            lines.push(`CPU total ${cpuText}`);
            lines.push(`RAM total ${formatMb(wsTotal)} working set, ${formatMb(privTotal)} privat`);
            lines.push(`${processes.length} proses, ${metrics.windows} jendela, ${metrics.webContents} webContents`);
            lines.push('');
            lines.push(`${'Proses'.padEnd(NAME_WIDTH)}    CPU        RAM`);
            const sorted = processes.slice().sort((a, b) => ((b.cpu || 0) - (a.cpu || 0)) || (b.workingSetKb - a.workingSetKb));
            sorted.slice(0, MAX_PROCESS_ROWS).forEach((p) => {
                lines.push(`${processName(p).slice(0, NAME_WIDTH).padEnd(NAME_WIDTH)} ${formatCpu(p.cpu)}  ${formatMb(p.workingSetKb || 0).padStart(9)}`);
            });
            if (sorted.length > MAX_PROCESS_ROWS) lines.push(`(+${sorted.length - MAX_PROCESS_ROWS} proses lain)`);
        }

        lines.push('');
        lines.push('Jendela utama');
        lines.push(`FPS ${local.fps === null ? '...' : Math.round(local.fps)}, heap JS ${local.heap}, ${local.domNodes} node DOM`);
        lines.push(`Tema GUI: ${local.theme}`);
        lines.push(`Musik: ${local.music}`);
        lines.push(`AudioContext: ${local.audioContext}`);
        lines.push(`Video wallpaper: ${local.videoWallpaper}`);
        local.webviews.forEach((w) => {
            lines.push(`Webview ${w.label}: ${w.loaded ? 'dimuat' : 'belum dimuat'}, ${Math.round(w.rate)} pesan/dtk`);
        });
        return lines.join('\n');
    }

    // ---- Siklus hidup ----

    async function tick() {
        if (!state.enabled || state.busy) return;
        state.busy = true;
        const now = performance.now();
        watchWebviews();
        const local = {
            fps: takeFps(now),
            heap: readHeap(),
            domNodes: document.getElementsByTagName('*').length,
            theme: readTheme(),
            music: readMusic(),
            audioContext: readAudioContext(),
            videoWallpaper: readVideoWallpaper(),
            webviews: takeWebviewRows(now)
        };
        let metrics = null;
        try {
            metrics = await ipcRenderer.invoke('debug-hud:get-metrics');
        } catch (e) {
            metrics = null;
        }
        state.busy = false;
        // Bisa saja dimatikan selama menunggu main; jangan tulis ke elemen yang
        // sudah dilepas.
        if (!state.enabled || !state.el) return;
        state.el.textContent = buildText(metrics, local);
    }

    function enable() {
        if (state.enabled) return;
        state.enabled = true;
        const el = document.createElement('div');
        el.id = ELEMENT_ID;
        el.setAttribute('aria-hidden', 'true');
        el.textContent = 'HUD Beban Kerja\nmengukur...';
        document.body.appendChild(el);
        state.el = el;
        const now = performance.now();
        state.frames = 0;
        state.fpsSince = now;
        state.ipcSince = now;
        state.rafId = requestAnimationFrame(countFrame);
        watchWebviews();
        state.timer = setInterval(tick, INTERVAL_MS);
        tick();
    }

    function disable() {
        if (!state.enabled) return;
        state.enabled = false;
        clearInterval(state.timer);
        state.timer = null;
        cancelAnimationFrame(state.rafId);
        state.rafId = 0;
        unwatchWebviews();
        if (state.el) state.el.remove();
        state.el = null;
    }

    function setEnabled(on) {
        try {
            sessionStorage.setItem(STORAGE_KEY, on ? 'true' : 'false');
        } catch (e) {
            // sessionStorage tidak tersedia: HUD tetap bekerja untuk sesi ini.
        }
        if (on) enable();
        else disable();
    }

    function init() {
        const checkbox = document.getElementById('toggle-debug-hud-checkbox');
        let saved = false;
        try {
            saved = sessionStorage.getItem(STORAGE_KEY) === 'true';
        } catch (e) {
            saved = false;
        }
        if (checkbox) {
            checkbox.checked = saved;
            checkbox.addEventListener('change', () => setEnabled(checkbox.checked));
        }
        if (saved) enable();
    }

    document.addEventListener('DOMContentLoaded', init);

    return { setEnabled, isEnabled: () => state.enabled, buildText };
})();
