'use strict';

// ============================================================================
// Jembatan Spotify untuk mode native
// native-player.html dalam varian Spotify (?service=spotify) memakai modul ini
// untuk semua yang khusus Spotify: persiapan DRM sebelum halaman dimuat, mute
// iklan, sakelar analyser, dan laporan status iklan ke main. Dependensinya
// disuntik supaya logikanya bisa diuji tanpa GUI.
// ============================================================================

const { createSpotifyAdMute } = require('./spotify-ad-mute.js');
const { createSpotifyAnalyserSwitch } = require('./spotify-analyser.js');

const SPOTIFY_URL = 'https://open.spotify.com';

// webview: elemen <webview> (getAttribute, reload, send, setAudioMuted, addEventListener)
// invoke/send: ipcRenderer.invoke dan ipcRenderer.send
// ui: { showStatus(text, { retry, skip }), hideStatus() } milik halaman
// notify(message, type): notifikasi global, type 'default' | 'warning' | 'error'
// adOptions(): { master, mute } dari kotak centang di panel pengaturan
function createNativeSpotifyBridge({ webview, invoke, send, ui, notify, adOptions, log = () => {} }) {
    let adMuteAnnounced = false;
    let reportedAd = null;

    const adMute = createSpotifyAdMute({
        setMuted: (muted) => webview.setAudioMuted(muted),
        isEnabled: () => {
            const options = adOptions();
            return !!(options && options.master && options.mute);
        },
        // Satu toast per sesi aplikasi; iklan berikutnya cukup masuk log.
        onMute: () => {
            if (adMuteAnnounced) return;
            adMuteAnnounced = true;
            notify('Iklan Spotify terdeteksi. Suara dibisukan sampai lagu kembali.', 'default');
        },
        log: (...args) => log('[Spotify Iklan]', ...args)
    });

    // Tidak disimpan: yang menentukan menyala atau tidak adalah kebutuhan fitur
    // (mini player, rhythm overlay), dan itu dihitung ulang tiap aplikasi dibuka.
    const analyser = createSpotifyAnalyserSwitch({
        storage: { getItem: () => null, setItem: () => {} },
        send: (command, arg) => webview.send('spotify-command', { command, arg }),
        // Yang bersuara hanya masalah. "Analyser aktif" di tiap pembukaan aplikasi
        // cuma menjadi gangguan, dan rincian keadaan pemutar sudah masuk log.
        notify: (message, type) => {
            if (type === 'notification-success') return;
            notify(message, type === 'notification-error' ? 'error' : 'warning');
        },
        log: (...args) => log('[Spotify Analyser]', ...args),
        isAdPlaying: () => adMute.isAdPlaying()
    });

    function reportAd(isAd) {
        if (reportedAd === isAd) return;
        reportedAd = isAd;
        send('native-ad-state', isAd);
    }

    function release() {
        adMute.release();
        reportAd(false);
    }

    function load() {
        ui.hideStatus();
        // Spotify memeriksa DRM sekali, sesaat sesudah halaman dimuat. Halaman yang
        // terlanjur dimuat sebelum CDM siap harus dimuat ulang.
        if (webview.getAttribute('src')) webview.reload();
        else webview.src = SPOTIFY_URL;
    }

    async function start() {
        ui.showStatus('Menyiapkan modul pemutaran Spotify...');
        let result;
        try {
            result = await invoke('spotify:prepare');
        } catch (err) {
            result = { ok: false, message: 'Modul pemutaran Spotify gagal disiapkan: ' + (err && err.message) };
        }
        if (result && result.ok) {
            load();
            return;
        }
        ui.showStatus((result && result.message) || 'Modul pemutaran Spotify belum siap.', { retry: start, skip: load });
    }

    webview.addEventListener('did-fail-load', (e) => {
        // -3 itu navigasi yang dibatalkan (mis. dialihkan), bukan kegagalan.
        if (!e.isMainFrame || e.errorCode === -3) return;
        ui.showStatus('Spotify gagal dimuat (' + e.errorDescription + '). Periksa koneksi internet, lalu coba lagi.', { retry: load });
    });
    // Preload memulai dengan analyser mati di tiap muatan halaman.
    webview.addEventListener('dom-ready', () => analyser.apply());
    // Navigasi di tempat (pushState) terjadi tiap pindah halaman di Spotify dan
    // tidak boleh melepas bisu di tengah iklan.
    webview.addEventListener('did-start-navigation', (e) => {
        if (e.isMainFrame && !e.isInPlace) release();
    });
    webview.addEventListener('destroyed', release);
    webview.addEventListener('render-process-gone', release);

    return {
        start,
        load,
        isAdMuted: () => adMute.isMuted(),

        // Dipanggil untuk tiap playback-update dari preload Spotify.
        onPlaybackUpdate(data) {
            const isAd = !!data && data.isAd === true;
            adMute.observe(isAd, data && data.adSignal);
            reportAd(isAd);
        },

        // Kotak centang iklan diubah: berlaku seketika, termasuk di tengah iklan.
        reevaluateAdMute() {
            adMute.observe(adMute.isAdPlaying(), '');
        },

        onAnalyserMessage(channel, payload) {
            if (channel === 'analyser-status') analyser.receiveStatus(payload);
            else if (channel === 'analyser-diag') analyser.receiveDiag(payload);
        },

        // Iklan yang dibisukan tidak boleh menggerakkan visualizer.
        frameForVisualizer(bins) {
            return adMute.isMuted() ? new Array(bins.length).fill(0) : bins;
        },

        setAnalyserWanted(wanted) {
            if ((wanted === true) === analyser.isEnabled()) return;
            analyser.setEnabled(wanted === true);
        }
    };
}

module.exports = { createNativeSpotifyBridge, SPOTIFY_URL };
