'use strict';

// ============================================================================
// Analyser Spotify (eksperimental)
// Sakelar per sesi untuk analyser yang dipasang spotify-preload.js pada elemen
// pemutar Spotify, plus penerjemah statusnya menjadi log dan notifikasi.
//
// Sengaja tidak masuk user-settings.json. Menyalakannya mengalihkan suara
// pemutar Spotify lewat Web Audio, dan pengalihan itu tidak bisa dibatalkan
// sampai halaman Spotify dimuat ulang. Selama belum terbukti aman di akun
// sungguhan, hanya sessionStorage yang menyimpannya: mulai ulang aplikasi
// selalu mengembalikan keadaan mati.
// ============================================================================

const STORAGE_KEY = 'savedSpotifyAnalyser';

// Hanya keadaan yang perlu perhatian pengguna yang bersuara. 'off' dan sebagian
// besar alasan 'waiting' cukup masuk log. Notifikasi yang bermasalah membawa
// rincian keadaan pemutar, karena toastnya cuma tampil beberapa detik.
const NOTICES = {
    running: {
        text: 'Analyser Spotify aktif. Visualizer mengikuti lagu yang diputar di Spotify.',
        type: 'notification-success'
    },
    silent: {
        text: 'Analyser Spotify terpasang, tetapi tidak menerima suara dari pemutar Spotify. Visualizer tidak akan bergerak.',
        type: 'notification-warning',
        details: true
    }
};

const WAITING_NOTICES = {
    'not-tappable': 'Analyser Spotify menunggu pemutar yang bisa disambung, tetapi elemen media yang tertangkap bukan sumber MSE/EME.'
};

const FAILURE_NOTICES = {
    'context-not-running': 'Analyser Spotify tidak dapat dijalankan karena AudioContext tidak aktif. Suara Spotify tidak diubah.',
    'no-audio-context': 'Analyser Spotify tidak didukung oleh webview ini. Suara Spotify tidak diubah.',
    'tap-failed': 'Analyser Spotify tidak dapat dipasang pada pemutar Spotify. Suara Spotify tidak diubah, tetapi visualizer tidak akan bergerak.',
    'context-suspended': 'AudioContext analyser Spotify terhenti saat lagu diputar. Jika suara Spotify hilang, matikan analyser lalu mulai ulang aplikasi.'
};
const FALLBACK_FAILURE = 'Analyser Spotify gagal dijalankan. Periksa log aplikasi untuk rinciannya.';

// Potret keadaan pemutar dari preload, ditulis sebagai kalimat pendek supaya
// penyebabnya terbaca di toast tanpa membuka konsol.
function describeInfo(info) {
    if (!info || typeof info !== 'object') return [];
    const player = info.media ? (info.paused ? 'dijeda' : 'berbunyi') : 'belum tertangkap';
    const lines = [
        `Pemutar: ${player}, kunci EME ${info.keys ? 'ada' : 'tidak ada'}, sumber ${String(info.src || '-').slice(0, 20)}`,
        `AudioContext: ${info.ctx || 'belum dibuat'}${info.rate ? `, ${info.rate} Hz` : ''}, tersambung: ${info.tapped ? 'ya' : 'tidak'}`,
        `Frame terbaca: ${info.frames || 0}, puncak tertinggi sejak dinyalakan: ${info.maxPeak || 0}`
    ];
    if (typeof info.decoded === 'number') lines.splice(1, 0, `Byte audio terdecode: ${info.decoded}`);
    if (info.error) lines.push(`Galat: ${String(info.error).slice(0, 200)}`);
    return lines;
}

function createSpotifyAnalyserSwitch({ storage, send, notify, log = () => {}, isAdPlaying = () => false }) {
    let enabled = false;
    try {
        enabled = storage.getItem(STORAGE_KEY) === 'true';
    } catch (err) {
        enabled = false;
    }
    // Satu notifikasi per keadaan untuk tiap muatan halaman. Status 'silent' dan
    // 'running' bisa bergantian selama lagu berganti, dan itu tidak perlu
    // diumumkan berulang.
    const announced = new Set();

    function deliver() {
        try {
            send('setAnalyser', { enabled });
        } catch (err) {
            log('perintah belum terkirim, webview Spotify belum siap');
        }
    }

    // Preload memulai dengan analyser mati di tiap muatan halaman, jadi yang
    // perlu dikirim ulang hanya keadaan menyala.
    function apply() {
        announced.clear();
        if (enabled) deliver();
    }

    function setEnabled(on) {
        enabled = !!on;
        try {
            storage.setItem(STORAGE_KEY, enabled ? 'true' : 'false');
        } catch (err) {
            // sessionStorage tidak tersedia: sakelar tetap berlaku untuk sesi ini.
        }
        announced.clear();
        deliver();
    }

    function receiveStatus(status) {
        if (!status || typeof status.state !== 'string') return;
        const reason = typeof status.reason === 'string' ? status.reason : '';
        log(status.state, reason, status.info || '');
        if (!enabled) return;
        // Iklan yang dibisukan atau tidak berbunyi lewat jalur ini bukan kabar buruk
        // untuk analyser; yang dilaporkan hanya lagu yang diam.
        if (status.state === 'silent' && isAdPlaying()) return;
        const kind = reason.split(':')[0];
        const key = `${status.state}:${kind}`;
        let notice = null;
        if (status.state === 'failed') {
            notice = { text: FAILURE_NOTICES[kind] || FALLBACK_FAILURE, type: 'notification-error', details: true };
        } else if (status.state === 'waiting') {
            if (WAITING_NOTICES[kind]) notice = { text: WAITING_NOTICES[kind], type: 'notification-warning', details: true };
        } else {
            notice = NOTICES[status.state];
        }
        if (!notice || announced.has(key)) return;
        announced.add(key);
        notify(notice.text, notice.type, notice.details ? describeInfo(status.info) : undefined);
    }

    // Detak berkala dari preload selama sakelar menyala. Hanya masuk log: ini yang
    // membedakan "analyser diam karena menunggu" dari "perintah tidak pernah sampai".
    function receiveDiag(payload) {
        if (!payload || !payload.info || typeof payload.info !== 'object') return;
        log('diag', payload.info);
    }

    return { isEnabled: () => enabled, setEnabled, apply, receiveStatus, receiveDiag };
}

module.exports = { createSpotifyAnalyserSwitch, describeInfo, STORAGE_KEY };
