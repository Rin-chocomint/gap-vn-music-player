'use strict';

// ============================================================================
// Mute iklan Spotify
// Spotify tidak punya tombol skip untuk iklan, jadi yang bisa dilakukan aplikasi
// hanya membisukan webview selama iklan berbunyi dan mengembalikan suaranya
// begitu lagu kembali. Iklan tetap diputar sampai selesai.
//
// Pembisuan di tingkat webContents (setAudioMuted), bukan di elemen media atau
// tombol volume Spotify: tidak bergantung pada DOM Spotify, tidak menyentuh
// volume atau mute yang Spotify simpan sendiri, dan lepas dengan sendirinya
// kalau webview dibuat ulang.
// ============================================================================

// Opsi yang sama dengan YouTube Music: induk "Enable Ad Skipper Helper" dan anak
// "Auto Mute Ads". Dibaca tiap pesan, bukan sekali, karena kotak-kotak itu baru
// dipulihkan dari setelan sesudah halaman dimuat dan berlaku seketika saat diubah.
function adMuteOptionEnabled(doc) {
    const master = doc.getElementById('enable-ad-skipper-checkbox');
    const mute = doc.getElementById('auto-mute-ads-checkbox');
    return !!(master && master.checked && mute && mute.checked);
}

function createSpotifyAdMute({ setMuted, isEnabled, onMute = () => {}, log = () => {} }) {
    let muted = false;
    let adPlaying = false;

    function apply(want, signal) {
        if (want === muted) return;
        try {
            setMuted(want);
        } catch (err) {
            // Webview belum siap menerima perintah. muted tidak berubah, jadi
            // pesan berikutnya mencoba lagi.
            log('setAudioMuted gagal', err && err.message);
            return;
        }
        muted = want;
        log(want ? 'suara dibisukan' : 'suara dikembalikan', signal || '');
        if (want) onMute(signal);
    }

    // Dipanggil tiap pesan status dari halaman Spotify, juga yang ditahan gerbang
    // acceptOnlineState: yang dibisukan adalah suara halaman Spotify, bukan layanan
    // yang kebetulan sedang dikendalikan aplikasi. isEnabled dibaca tiap kali
    // supaya mematikan opsinya di tengah iklan langsung mengembalikan suara.
    function observe(isAd, signal) {
        adPlaying = isAd === true;
        apply(adPlaying && isEnabled(), signal);
    }

    // Lepas pembisuan yang kita pasang: halaman dimuat ulang, atau layanan lain
    // mengambil alih.
    function release() {
        adPlaying = false;
        apply(false);
    }

    return { observe, release, isMuted: () => muted, isAdPlaying: () => adPlaying };
}

module.exports = { createSpotifyAdMute, adMuteOptionEnabled };
