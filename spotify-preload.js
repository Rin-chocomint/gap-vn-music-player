// ============================================================================
// Preload webview Spotify
// Pasangan webview-preload.js untuk Spotify. Mengirim kanal yang sama
// (track-changed, playback-update, play-state, dan analyser-data bila
// dinyalakan) supaya player aplikasi, mini player, overlay, dan Discord RPC
// tidak perlu tahu layanan mana yang berbunyi.
// Kontrol datang lewat kanal 'spotify-command' (webview.send), bukan lewat
// objek yang dipasang ke window halaman: skrip Spotify tidak perlu melihat apa
// pun dari aplikasi ini.
// ============================================================================
const { contextBridge, ipcRenderer } = require('electron');

const MEDIA_EVENT = 'gap-spotify-media-state';
const MEDIA_REQUEST_EVENT = 'gap-spotify-media-request';
const ANALYSER_EVENT = 'gap-spotify-analyser';
const ANALYSER_COMMAND_EVENT = 'gap-spotify-analyser-command';
const TICK_MS = 500;

// Analyser visualizer. Objek ini dikirim ke main world sebagai argumen karena
// fungsi hook diserialkan dan tidak boleh merujuk konstanta di luarnya.
const ANALYSER_SAMPLE_MS = 16;
const ANALYSER_CONFIG = {
    // Sama dengan analyser YouTube Music: 32 bin, dipetakan visualizer ke 42 batang.
    fftSize: 64,
    // AnalyserNode menghaluskan per pembacaan, bukan per detik. Dibaca sekitar 60
    // kali per detik, 0,5 memberi jejak yang kira-kira segesit YouTube Music yang
    // dibaca jauh lebih sering dengan 0,8.
    smoothing: 0.5,
    sampleMs: ANALYSER_SAMPLE_MS,
    // Tiga detik tanpa sinyal selagi lagu berbunyi dianggap senyap.
    silentFrames: Math.round(3000 / ANALYSER_SAMPLE_MS),
    // Detak diagnosis: potret keadaan analyser dikirim ke host selama menyala.
    diagMs: 5000,
    // resume() yang tidak selesai selama ini dianggap gagal.
    resumeTimeoutMs: 2000
};

// Semua selektor bergantung pada atribut data-testid web player Spotify.
// Kalau Spotify mengganti nama atribut ini, judul/kontrol diam tanpa error;
// Media Session tetap jadi sumber judul, artis, album, dan kover.
//
// Widget Now Playing punya dua versi, now-playing-widget dan now-playing-widget-v2
// (uji coba bertahap; akun yang sama bisa mendapat yang mana saja). Selektor anak
// di bawah hanya cadangan. Deteksi iklan memakai ada-tidaknya elemen di dalam
// widget, bukan nama testid anaknya, karena isi versi 2 belum dipetakan.
const WIDGET = ':is([data-testid="now-playing-widget"], [data-testid="now-playing-widget-v2"])';
const SELECTOR = {
    widget: WIDGET,
    title: WIDGET + ' [data-testid="context-item-info-title"]',
    artists: WIDGET + ' [data-testid="context-item-info-artist"]',
    cover: WIDGET + ' [data-testid="cover-art-image"]',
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
//
// Analyser untuk visualizer ikut hidup di fungsi yang sama karena butuh elemen
// yang ditangkap hook ini. Ia mati sampai host memintanya (perintah
// setAnalyser), lalu frame dan statusnya pulang lewat analyserEventName dan
// diteruskan ke host oleh pendengar di bawah.
// ============================================================================
function installMediaHook(eventName, requestEventName, analyserEventName, analyserCommandName, analyserConfig) {
    let media = null;
    const report = () => {
        if (!media) return;
        document.dispatchEvent(new CustomEvent(eventName, {
            detail: JSON.stringify({ paused: media.paused, currentTime: media.currentTime, duration: media.duration })
        }));
    };

    // --- Analyser untuk visualizer ---
    // Begitu createMediaElementSource dipanggil, suara elemen itu hanya lewat
    // AudioContext dan tidak bisa dikembalikan. Karena itu context dipastikan
    // berjalan dulu sebelum elemen disambung: context yang macet tidak boleh
    // sempat membisukan lagu.
    const watched = new WeakSet();
    const tapped = new WeakSet();
    let wanted = false;
    let audioCtx = null;
    let analyser = null;
    let bins = null;
    let timer = 0;
    let diagTimer = 0;
    let quietFrames = 0;
    let framesSent = 0;
    let maxPeak = 0;
    let seen = 0;
    let lastError = '';
    let lastStatus = '';
    let queue = Promise.resolve();

    const emit = (message) => {
        document.dispatchEvent(new CustomEvent(analyserEventName, { detail: JSON.stringify(message) }));
    };

    const errorText = (err) => String((err && err.name) || 'Error') + ': ' + String((err && err.message) || '').slice(0, 120);

    // Potret keadaan untuk diagnosis. Yang ikut hanya skema sumber media (blob,
    // https, ...), bukan URL-nya.
    const describe = () => {
        const el = media;
        return {
            media: !!el,
            paused: el ? el.paused : null,
            keys: el ? !!el.mediaKeys : null,
            src: el ? String(el.currentSrc || el.src || '').split(':')[0] : null,
            ready: el ? el.readyState : null,
            decoded: el && typeof el.webkitAudioDecodedByteCount === 'number' ? el.webkitAudioDecodedByteCount : null,
            connected: el ? el.isConnected : null,
            parked: el ? !!el.closest('#video-player-parking-surface') : null,
            domMedia: document.querySelectorAll('video,audio').length,
            tapped: el ? tapped.has(el) : null,
            ctx: audioCtx ? audioCtx.state : null,
            rate: audioCtx ? audioCtx.sampleRate : null,
            seen,
            frames: framesSent,
            maxPeak,
            error: lastError
        };
    };

    const sendDiag = () => emit({ type: 'diag', info: describe() });

    const announce = (state, reason) => {
        const key = state + ':' + (reason || '');
        if (key === lastStatus) return;
        lastStatus = key;
        emit({ type: 'status', state, reason: reason || '', info: describe() });
    };

    const sendFrame = (data, playing) => {
        emit({ type: 'frame', data, playing });
    };

    // Hanya sumber MSE/EME yang boleh disambung. Sumber lintas origin tanpa CORS
    // dibisukan Web Audio, dan itu berarti suaranya hilang, bukan cuma visualizer
    // yang diam.
    const canTap = (el) => !!el.mediaKeys || /^blob:/.test(el.currentSrc || el.src || '');

    // Alasan analyser belum bisa jalan, atau string kosong bila elemen siap disambung.
    const blocker = () => {
        if (!media) return 'no-media';
        if (media.paused) return 'paused';
        return canTap(media) ? '' : 'not-tappable';
    };

    // Mengembalikan alasan gagal, atau string kosong bila context berjalan.
    // resume() yang tidak pernah selesai (kebijakan autoplay, tanpa perangkat
    // suara) dihitung gagal juga: tanpa batas waktu, analyser menggantung diam
    // dan tidak ada yang melaporkan apa-apa.
    const prepareContext = async () => {
        if (!audioCtx) {
            const Ctor = window.AudioContext || window.webkitAudioContext;
            if (!Ctor) {
                lastError = 'AudioContext tidak tersedia di halaman ini';
                return 'no-audio-context';
            }
            audioCtx = new Ctor({ latencyHint: 'playback' });
            analyser = audioCtx.createAnalyser();
            analyser.fftSize = analyserConfig.fftSize;
            analyser.smoothingTimeConstant = analyserConfig.smoothing;
            analyser.connect(audioCtx.destination);
            bins = new Uint8Array(analyser.frequencyBinCount);
        }
        if (audioCtx.state === 'running') return '';
        let failure = '';
        let expiry = 0;
        try {
            await Promise.race([
                audioCtx.resume(),
                new Promise((resolve) => { expiry = setTimeout(resolve, analyserConfig.resumeTimeoutMs); })
            ]);
        } catch (err) {
            failure = errorText(err);
        }
        clearTimeout(expiry);
        if (audioCtx.state === 'running') return '';
        lastError = failure || 'resume() tidak membuat context berjalan (state ' + audioCtx.state + ')';
        return 'context-not-running';
    };

    const tapNow = async (el) => {
        if (tapped.has(el)) return true;
        try {
            const failure = await prepareContext();
            if (failure) {
                announce('failed', failure);
                return false;
            }
            audioCtx.createMediaElementSource(el).connect(analyser);
            tapped.add(el);
            return true;
        } catch (err) {
            lastError = errorText(err);
            announce('failed', 'tap-failed:' + ((err && err.name) || 'Error'));
            return false;
        }
    };

    // Satu per satu, supaya dua elemen yang main hampir bersamaan (mis. iklan
    // lalu lagu) tidak berebut membuat context.
    const tap = (el) => {
        queue = queue.then(() => tapNow(el)).catch(() => false);
        return queue;
    };

    // Frame nol terakhir wajib: host menyimpan frame terakhir apa adanya, jadi
    // tanpa ini batang visualizer macet di ketinggian terakhir saat lagu dijeda.
    const stopSampling = () => {
        if (timer) {
            clearInterval(timer);
            timer = 0;
        }
        sendFrame(new Array(bins ? bins.length : analyserConfig.fftSize / 2).fill(0), false);
    };

    const sample = () => {
        if (!analyser || !media || media.paused) {
            stopSampling();
            return;
        }
        // Context bisa terhenti setelah elemen disambung. Selama itu suara
        // elemen ikut diam, jadi lanjutkan terus dan laporkan.
        if (audioCtx.state !== 'running') {
            audioCtx.resume().catch(() => {});
            announce('failed', 'context-suspended');
            return;
        }
        analyser.getByteFrequencyData(bins);
        let peak = 0;
        for (let i = 0; i < bins.length; i++) {
            if (bins[i] > peak) peak = bins[i];
        }
        framesSent++;
        if (peak > maxPeak) maxPeak = peak;
        if (peak > 0) {
            quietFrames = 0;
            announce('running');
        } else if (++quietFrames >= analyserConfig.silentFrames) {
            announce('silent');
        }
        sendFrame(Array.from(bins), true);
    };

    // setInterval, bukan requestAnimationFrame: rAF berhenti total saat webview
    // tersembunyi, dan webview Spotify memang sering ditutup selagi lagu jalan.
    const startSampling = () => {
        quietFrames = 0;
        if (!timer) timer = setInterval(sample, analyserConfig.sampleMs);
    };

    const wake = () => {
        if (!wanted) return;
        const why = blocker();
        if (why) {
            announce('waiting', why);
            return;
        }
        const el = media;
        tap(el).then((ok) => {
            if (ok && wanted && media === el && !el.paused) startSampling();
        });
    };

    const watchForAnalyser = (el) => {
        if (watched.has(el)) return;
        watched.add(el);
        seen++;
        el.addEventListener('playing', () => {
            if (el === media) wake();
        });
        ['pause', 'ended', 'emptied'].forEach((type) => {
            el.addEventListener(type, () => {
                if (wanted && el === media) stopSampling();
            });
        });
    };

    // Yang dianggap pemutar lagu: elemen yang lepas dari DOM, yang diparkir di
    // permukaan parkir pemutar Spotify (terpasang di DOM tapi di luar layar), atau
    // yang membawa kunci EME atau sumber blob. <video> Canvas (latar tanpa suara)
    // terpasang di DOM tanpa ketiganya, jadi tidak ikut.
    const isPlayerElement = (el) => !el.isConnected ||
        !!el.closest('#video-player-parking-surface') ||
        !!el.mediaKeys ||
        /^blob:/.test(el.currentSrc || el.src || '');

    const adopt = (el) => {
        if (el === media || !isPlayerElement(el)) return false;
        media = el;
        ['play', 'playing', 'pause', 'ended', 'emptied', 'loadedmetadata'].forEach((type) => {
            el.addEventListener(type, report);
        });
        watchForAnalyser(el);
        return true;
    };

    const originalPlay = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
        adopt(this);
        return originalPlay.apply(this, arguments);
    };

    // Cadangan untuk elemen yang sudah terpasang di DOM dan baru membawa kunci EME
    // sesudah play() dipanggil. Event media tidak menggelembung, tapi fase capture
    // di document tetap menerimanya; pendengar yang dipasang adopt() ikut kebagian
    // event yang sedang berjalan.
    document.addEventListener('playing', (event) => {
        if (event.target instanceof HTMLMediaElement) adopt(event.target);
    }, true);
    document.addEventListener(requestEventName, report);
    setInterval(report, 1000);

    document.addEventListener(analyserCommandName, (event) => {
        let enabled;
        try {
            enabled = !!JSON.parse(event.detail).enabled;
        } catch (err) {
            return;
        }
        if (enabled === wanted) return;
        wanted = enabled;
        if (enabled) {
            framesSent = 0;
            maxPeak = 0;
            lastError = '';
            announce('waiting', blocker() || 'tapping');
            wake();
            sendDiag();
            diagTimer = setInterval(sendDiag, analyserConfig.diagMs);
        } else {
            clearInterval(diagTimer);
            diagTimer = 0;
            stopSampling();
            announce('off');
        }
    });
}

try {
    contextBridge.executeInMainWorld({
        func: installMediaHook,
        args: [MEDIA_EVENT, MEDIA_REQUEST_EVENT, ANALYSER_EVENT, ANALYSER_COMMAND_EVENT, ANALYSER_CONFIG]
    });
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

// Frame, status, dan detak diagnosis analyser dari main world. Status dan detak
// juga ditulis ke konsol webview ini, jadi terbaca di DevTools Spotify tanpa
// membuka DevTools jendela utama.
document.addEventListener(ANALYSER_EVENT, (event) => {
    let message = null;
    try {
        message = JSON.parse(event.detail);
    } catch (err) {
        return;
    }
    if (!message) return;
    if (message.type === 'frame' && Array.isArray(message.data)) {
        ipcRenderer.sendToHost('analyser-data', { data: message.data, isPlaying: message.playing === true });
    } else if (message.type === 'status') {
        console.log('[Spotify Analyser]', message.state, message.reason || '', JSON.stringify(message.info || {}));
        ipcRenderer.sendToHost('analyser-status', { state: message.state, reason: message.reason, info: message.info });
    } else if (message.type === 'diag') {
        console.log('[Spotify Analyser] diag', JSON.stringify(message.info || {}));
        ipcRenderer.sendToHost('analyser-diag', { info: message.info });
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

// Penanda iklan. Dua penanda eksplisit yang tidak bergantung bahasa akun
// dipercaya langsung: atribut data-testadtype di bilah Now Playing ("ad-type-ad"
// saat iklan, "ad-type-none" saat lagu biasa; keduanya teramati), dan tautan
// konteks widget bertipe "ad". Aturan cadangan hanya untuk saat bilah tidak
// menjawab (atribut hilang atau bernilai yang belum dikenal): widget tanpa gambar
// sampul dan tanpa tautan artis, sementara Media Session juga tanpa artis. Lagu
// dan episode biasa selalu punya ketiganya. Media Session sendiri tidak cukup:
// iklan pun mengisinya (judul "Iklan", sampul iklan).
function readAdSignals(md) {
    const bar = document.querySelector('[data-testid="now-playing-bar"]');
    const adType = bar ? bar.getAttribute('data-testadtype') : null;
    const explicit = adType === 'ad-type-ad' ||
        !!document.querySelector(WIDGET + ' [data-context-item-type="ad"]');
    // "none" adalah jawaban eksplisit bahwa ini bukan iklan, jadi aturan cadangan
    // tidak boleh menimpanya: file lokal dan episode tanpa sampul atau tautan
    // artis bukan iklan.
    const notAd = adType === 'ad-type-none';
    const widgets = Array.from(document.querySelectorAll(WIDGET));
    const heuristic = !explicit && !notAd && !!md && widgets.length > 0 &&
        !(md.artist && String(md.artist).trim()) &&
        !widgets.some((widget) => widget.querySelector('img')) &&
        !widgets.some((widget) => widget.querySelector('a[href*="/artist/"]'));
    return { explicit, heuristic };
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
        ad: readAdSignals(md)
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

// Aturan cadangan iklan harus bertahan sebentar: saat lagu berganti widget
// sempat kosong, dan itu bukan iklan.
const AD_HEURISTIC_MS = 900;
let adHeuristicSince = 0;
let lastTrackKey = null;

function sendState(force = false) {
    const track = readTrack();
    if (!track.title) return;
    const { currentTime, duration } = readProgress();
    const isPlaying = !!(mediaState && !mediaState.paused);

    if (track.ad.heuristic) {
        if (!adHeuristicSince) adHeuristicSince = Date.now();
    } else {
        adHeuristicSince = 0;
    }
    const heuristicAd = adHeuristicSince > 0 && Date.now() - adHeuristicSince >= AD_HEURISTIC_MS;
    const isAd = track.ad.explicit || heuristicAd;
    const adSignal = track.ad.explicit ? 'explicit' : (heuristicAd ? 'heuristic' : '');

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
        isAd,
        adSignal,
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
    const widgets = document.querySelectorAll(SELECTOR.widget);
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
    // Dikirim host saat sakelar sesi berubah dan tiap halaman Spotify selesai
    // dimuat, karena preload ini memulai analyser dalam keadaan mati di tiap muatan.
    setAnalyser: (arg) => {
        document.dispatchEvent(new CustomEvent(ANALYSER_COMMAND_EVENT, {
            detail: JSON.stringify({ enabled: !!(arg && arg.enabled) })
        }));
    },
    // Dipakai saat Spotify baru mengambil alih kontrol: judul yang sama tidak
    // akan dikirim ulang dengan sendirinya.
    resendState: () => sendState(true)
};

ipcRenderer.on('spotify-command', (event, payload) => {
    const command = payload && COMMANDS[payload.command];
    if (command) command(payload.arg);
});
