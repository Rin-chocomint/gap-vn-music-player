// ============================================================================
// Preload webview Spotify
// Pasangan webview-preload.js untuk Spotify. Mengirim kanal yang sama
// (track-changed, playback-update, play-state) supaya player aplikasi, mini
// player, overlay, dan Discord RPC tidak perlu tahu layanan mana yang berbunyi.
// Kontrol datang lewat kanal 'spotify-command' (webview.send), bukan lewat
// objek yang dipasang ke window halaman: skrip Spotify tidak perlu melihat apa
// pun dari aplikasi ini.
// ============================================================================
const { contextBridge, ipcRenderer } = require('electron');

const MEDIA_EVENT = 'gap-spotify-media-state';
const MEDIA_REQUEST_EVENT = 'gap-spotify-media-request';
const TICK_MS = 500;

// Semua selektor bergantung pada atribut data-testid web player Spotify.
// Kalau Spotify mengganti nama atribut ini, judul/kontrol diam tanpa error;
// Media Session tetap jadi sumber judul, artis, album, dan kover.
const SELECTOR = {
    title: '[data-testid="now-playing-widget"] [data-testid="context-item-info-title"]',
    artists: '[data-testid="now-playing-widget"] [data-testid="context-item-info-artist"]',
    cover: '[data-testid="now-playing-widget"] [data-testid="cover-art-image"]',
    playPause: '[data-testid="control-button-playpause"]',
    next: '[data-testid="control-button-skip-forward"]',
    prev: '[data-testid="control-button-skip-back"]',
    generalControls: '[data-testid="general-controls"]',
    // Nilai dan max slider ini dalam milidetik.
    progress: '[data-testid="playback-progressbar"] input[type="range"]'
};

// ============================================================================
// 1. HOOK ELEMEN MEDIA (main world)
// Pemutar Spotify adalah <video> yang tidak pernah ditempel ke DOM, jadi dunia
// preload tidak bisa menemukannya. Fungsi ini diserialkan dan dijalankan di main
// world sebelum skrip Spotify, menangkap elemen saat play() dipanggil, lalu
// melaporkan statusnya lewat CustomEvent. Detail-nya string JSON karena objek
// tidak bisa dibaca lintas world, string bisa.
//
// Preload juga bisa meminta laporan saat itu juga lewat requestEventName.
// dispatchEvent berjalan sinkron di semua world yang berbagi DOM, jadi
// mediaState sudah segar begitu dispatchEvent di preload kembali.
// ============================================================================
function installMediaHook(eventName, requestEventName) {
    let media = null;
    const report = () => {
        if (!media) return;
        document.dispatchEvent(new CustomEvent(eventName, {
            detail: JSON.stringify({ paused: media.paused, currentTime: media.currentTime, duration: media.duration })
        }));
    };
    const originalPlay = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
        // <video> yang tertempel di DOM itu Canvas (video latar tanpa suara),
        // bukan pemutar lagu.
        if (this !== media && !this.isConnected) {
            media = this;
            ['play', 'playing', 'pause', 'ended', 'emptied', 'loadedmetadata'].forEach((type) => {
                this.addEventListener(type, report);
            });
        }
        return originalPlay.apply(this, arguments);
    };
    document.addEventListener(requestEventName, report);
    setInterval(report, 1000);
}

try {
    contextBridge.executeInMainWorld({ func: installMediaHook, args: [MEDIA_EVENT, MEDIA_REQUEST_EVENT] });
} catch (err) {
    console.warn('[Spotify Preload] Hook elemen media gagal dipasang:', err);
}

let mediaState = null;
document.addEventListener(MEDIA_EVENT, (event) => {
    try {
        mediaState = JSON.parse(event.detail);
    } catch (err) {
        mediaState = null;
    }
});

// ============================================================================
// 2. MEMBACA STATUS
// ============================================================================
function textOf(selector) {
    const el = document.querySelector(selector);
    return el ? el.textContent.trim() : '';
}

function largestArtwork(artwork) {
    let best = null;
    let bestSize = 0;
    (artwork || []).forEach((item) => {
        const size = parseInt(String(item.sizes || '').split('x')[0], 10) || 0;
        if (size >= bestSize) {
            best = item.src;
            bestSize = size;
        }
    });
    return best;
}

function readTrack() {
    const md = navigator.mediaSession ? navigator.mediaSession.metadata : null;
    const artistEls = Array.from(document.querySelectorAll(SELECTOR.artists));
    const cover = document.querySelector(SELECTOR.cover);
    return {
        title: (md && md.title) || textOf(SELECTOR.title),
        artist: (md && md.artist) || artistEls.map((a) => a.textContent.trim()).join(', '),
        album: (md && md.album) || '',
        thumbnail: largestArtwork(md && md.artwork) || (cover && cover.src) || '',
        // Saat iklan, Media Session tetap berisi ("Iklan"/"Advertisement") tapi
        // widget tidak punya tautan artis.
        isAd: !!md && artistEls.length === 0
    };
}

// Slider progres web player tidak bisa jadi sumber posisi: di webview ini
// nilainya cuma bergerak kira-kira tiap 5 detik, jadi waktu di player
// aplikasi, mini player, overlay, dan tema ikut melompat 5 detik. currentTime
// elemen media selalu tepat. Slider tetap dipakai untuk durasi, dan sebagai
// cadangan posisi bila durasi media tidak cocok dengannya: saat iklan, atau
// bila elemen yang tertangkap hook ternyata bukan lagu yang tampil.
const MEDIA_DURATION_TOLERANCE_S = 2;

function readProgress() {
    document.dispatchEvent(new CustomEvent(MEDIA_REQUEST_EVENT));
    const media = mediaState && isFinite(mediaState.currentTime) && mediaState.duration > 0 && isFinite(mediaState.duration)
        ? mediaState
        : null;
    const input = document.querySelector(SELECTOR.progress);
    let currentTime = input ? Number(input.value) / 1000 : 0;
    let duration = input ? Number(input.max) / 1000 : 0;
    if (!(duration > 0)) {
        if (media) {
            currentTime = media.currentTime;
            duration = media.duration;
        }
    } else if (media && Math.abs(media.duration - duration) <= MEDIA_DURATION_TOLERANCE_S) {
        currentTime = Math.min(duration, media.currentTime);
    }
    return { currentTime: currentTime || 0, duration: duration || 0 };
}

function formatTime(seconds) {
    const total = Math.max(0, Math.floor(seconds || 0));
    return Math.floor(total / 60) + ':' + String(total % 60).padStart(2, '0');
}

let lastTrackKey = null;

function sendState(force = false) {
    const track = readTrack();
    if (!track.title) return;
    const { currentTime, duration } = readProgress();
    const isPlaying = !!(mediaState && !mediaState.paused);

    const trackId = readCurrentTrackId();
    const trackKey = [track.title, track.artist, track.thumbnail, trackId].join('|');
    if (force || trackKey !== lastTrackKey) {
        lastTrackKey = trackKey;
        ipcRenderer.sendToHost('track-changed', {
            title: track.title, thumbnail: track.thumbnail, duration, artist: track.artist, album: track.album, trackId
        });
    }
    ipcRenderer.sendToHost('playback-update', {
        currentTime,
        duration,
        progressPercent: duration > 0 ? Math.min(100, (currentTime / duration) * 100) : 0,
        timeText: formatTime(currentTime) + ' / ' + formatTime(duration),
        isPlaying,
        title: track.title,
        thumbnail: track.thumbnail,
        artist: track.artist,
        album: track.album,
        isAd: track.isAd,
        trackId
    });
    ipcRenderer.sendToHost('play-state', { playing: isPlaying });
}

setInterval(sendState, TICK_MS);

// Spotify hanya merender sebagian baris saat daftar panjang. Snapshot ini bukan
// antrean aktif dan posisi hanya berlaku untuk konteks yang sedang terbuka.
function getTrackId(link) {
    try {
        const url = link && new URL(link.getAttribute('href'), location.href);
        if (!url || url.origin !== 'https://open.spotify.com') return null;
        const match = url.pathname.match(/^\/(?:intl-[a-zA-Z-]+\/)?track\/([a-zA-Z0-9]{22})\/?$/);
        return match ? match[1] : null;
    } catch (err) {
        return null;
    }
}

function readCurrentTrackId() {
    const widgets = document.querySelectorAll('[data-testid="now-playing-widget"]');
    if (widgets.length !== 1) return null;
    const widget = widgets[0];
    const links = Array.from(widget.querySelectorAll('[data-testid="context-item-info-title"] a[href], a[data-testid="context-item-link"][href]'));
    const ids = Array.from(new Set(links.map(getTrackId).filter(Boolean)));
    return ids.length === 1 ? ids[0] : null;
}

function isSpotifyPlayingMarker(img) {
    try {
        const url = new URL(img.getAttribute('src'), location.href);
        return url.origin === 'https://open.spotifycdn.com' &&
            /^\/cdn\/images\/equaliser-green\.[a-zA-Z0-9]+\.svg$/.test(url.pathname);
    } catch (err) {
        return false;
    }
}

function readRenderedPlaylistView() {
    const empty = { snapshot: { contextUri: null, observedOnly: true, entries: [] }, rows: [], currentPosition: null, currentTrackId: readCurrentTrackId(), observedTrackId: null };
    const path = location.pathname.match(/^\/(?:intl-[a-zA-Z-]+\/)?(playlist|album)\/([a-zA-Z0-9]{22})\/?$/);
    if (!path) return empty;
    const contextUri = `spotify:${path[1]}:${path[2]}`;
    const pages = Array.from(document.querySelectorAll('[data-test-uri]'))
        .filter(element => element.getAttribute('data-test-uri') === contextUri);
    if (pages.length !== 1) return empty;
    const page = pages[0];

    // Rekomendasi bisa punya grid sendiri. Daftar hanya diterima jika induk
    // ber-URI cocok dengan URL dan sumber barisnya tidak ambigu.
    const lists = path[1] === 'playlist'
        ? Array.from(page.querySelectorAll('[data-testid="playlist-tracklist"]'))
        : Array.from(page.querySelectorAll('[data-testid="track-list"][role="grid"]'))
            .filter(element => element.querySelector('[data-testid="tracklist-row"]'));
    if (lists.length !== 1) return empty;
    const entries = [];
    const rows = [];
    const positions = new Set();
    for (const row of lists[0].querySelectorAll('[data-testid="tracklist-row"]')) {
        const wrapper = row.closest('[role="row"][aria-rowindex]');
        const position = wrapper ? Number(wrapper.getAttribute('aria-rowindex')) : NaN;
        const link = row.querySelector('[data-testid="internal-track-link"][href]');
        const trackId = getTrackId(link);
        const title = link && link.textContent.trim();
        if (!Number.isSafeInteger(position) || position < 1 || !trackId || !title || positions.has(position)) return empty;
        positions.add(position);
        const artist = Array.from(row.querySelectorAll('a[href*="/artist/"]'))
            .map(element => element.textContent.trim()).filter(Boolean).join(', ');
        const entry = { position, trackId, title, artist };
        entries.push(entry);
        rows.push({ row, entry });
    }
    entries.sort((a, b) => a.position - b.position);
    const snapshot = { contextUri, observedOnly: true, entries };
    const activeRows = rows.filter(item => Array.from(item.row.querySelectorAll('img[src]')).some(isSpotifyPlayingMarker));
    const track = readTrack();
    let currentPosition = null;
    if (activeRows.length === 1 && activeRows[0].entry.title === track.title &&
        (!empty.currentTrackId || activeRows[0].entry.trackId === empty.currentTrackId)) {
        currentPosition = activeRows[0].entry.position;
    }
    return { snapshot, rows, currentPosition, currentTrackId: empty.currentTrackId,
        observedTrackId: currentPosition === null ? null : activeRows[0].entry.trackId };
}

function validSpotifyRequestId(requestId) {
    return Number.isSafeInteger(requestId) && requestId > 0;
}

function sendRenderedPlaylist(arg) {
    if (!arg || !validSpotifyRequestId(arg.requestId)) return;
    const { snapshot, currentPosition, currentTrackId, observedTrackId } = readRenderedPlaylistView();
    ipcRenderer.sendToHost('spotify-rendered-playlist', { requestId: arg.requestId, snapshot, currentPosition, currentTrackId, observedTrackId });
}

function samePlaylistIdentity(expected, actual) {
    if (!expected || expected.observedOnly !== true || expected.contextUri !== actual.contextUri ||
        !Array.isArray(expected.entries) || expected.entries.length !== actual.entries.length) return false;
    const items = expected.entries.map(entry => entry && [entry.position, entry.trackId]);
    if (items.some(item => !item || !Number.isSafeInteger(item[0]) || typeof item[1] !== 'string')) return false;
    items.sort((a, b) => a[0] - b[0]);
    return items.every((item, index) => item[0] === actual.entries[index].position && item[1] === actual.entries[index].trackId);
}

function playRenderedEntry(arg) {
    if (!arg || !validSpotifyRequestId(arg.requestId)) return;
    const result = { requestId: arg.requestId, ok: false, code: 'invalid-input' };
    const reply = () => ipcRenderer.sendToHost('spotify-play-entry-result', result);
    if (!Number.isSafeInteger(arg.position) || arg.position < 1 || typeof arg.trackId !== 'string' ||
        !/^[a-zA-Z0-9]{22}$/.test(arg.trackId) || !Number.isSafeInteger(arg.expectedPosition) ||
        arg.expectedPosition < 1 || typeof arg.expectedTrackId !== 'string' || !/^[a-zA-Z0-9]{22}$/.test(arg.expectedTrackId)) return reply();
    const view = readRenderedPlaylistView();
    if (!view.snapshot.contextUri || !samePlaylistIdentity(arg.snapshot, view.snapshot) ||
        view.currentPosition !== arg.expectedPosition || view.observedTrackId !== arg.expectedTrackId) {
        result.code = 'stale';
        return reply();
    }
    const matches = view.rows.filter(item => item.entry.position === arg.position && item.entry.trackId === arg.trackId);
    if (matches.length !== 1 || view.currentPosition === arg.position) {
        result.code = matches.length !== 1 ? 'unavailable' : 'already-current';
        return reply();
    }
    // Kolom pertama berisi tombol play; tombol lain pada row mengubah koleksi.
    const buttons = matches[0].row.querySelectorAll('[role="gridcell"][aria-colindex="1"] button');
    if (buttons.length !== 1 || buttons[0].disabled || buttons[0].getAttribute('aria-disabled') === 'true') {
        result.code = 'unavailable';
        return reply();
    }
    Object.assign(result, { contextUri: view.snapshot.contextUri, position: arg.position, trackId: arg.trackId });
    try {
        buttons[0].click();
        result.ok = true;
        result.code = 'dispatched';
    } catch (err) {
        result.code = 'outcome-unknown';
    }
    reply();
}


// ============================================================================
// 3. KONTROL
// ============================================================================
function clickControl(selector) {
    const el = document.querySelector(selector);
    if (el && !el.disabled) el.click();
}

// Tombol acak tidak punya data-testid dan labelnya ikut bahasa (bisa juga
// "Smart Shuffle"). Yang stabil posisinya: tepat sebelum tombol sebelumnya.
function shuffleButton() {
    const buttons = Array.from(document.querySelectorAll(SELECTOR.generalControls + ' button'));
    const prevIndex = buttons.findIndex((b) => b.matches(SELECTOR.prev));
    return prevIndex > 0 ? buttons[prevIndex - 1] : null;
}

// Spotify tidak mendaftarkan handler `seekto` di Media Session, jadi seek lewat
// slider. Slider dikendalikan React: nilai harus lewat setter bawaan supaya
// React melihat perubahannya, lalu event input/change memicu seek.
function seekTo(seconds) {
    const input = document.querySelector(SELECTOR.progress);
    if (!input || !isFinite(seconds)) return;
    const ms = Math.max(0, Math.min(Number(input.max) || 0, Math.round(seconds * 1000)));
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, String(ms));
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
}

const COMMANDS = {
    playPause: () => clickControl(SELECTOR.playPause),
    next: () => clickControl(SELECTOR.next),
    prev: () => clickControl(SELECTOR.prev),
    shuffle: () => {
        const button = shuffleButton();
        if (button) button.click();
    },
    seek: (seconds) => seekTo(seconds),
    scanRenderedPlaylist: (arg) => sendRenderedPlaylist(arg),
    playRenderedEntry: (arg) => playRenderedEntry(arg),
    // Dipakai saat Spotify baru mengambil alih kontrol: judul yang sama tidak
    // akan dikirim ulang dengan sendirinya.
    resendState: () => sendState(true)
};

ipcRenderer.on('spotify-command', (event, payload) => {
    const command = payload && COMMANDS[payload.command];
    if (command) command(payload.arg);
});
