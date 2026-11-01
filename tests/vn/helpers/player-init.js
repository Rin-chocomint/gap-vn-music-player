// Sandbox yang menjalankan `init.js` sungguhan, bukan cuma modul yang dipanggilnya.
//
// `player-sandbox.js` cukup untuk modul yang bisa dipanggil langsung (audio, display,
// skip). Yang tidak bisa diuji dari sana adalah KABELNYA: handler IPC mana yang
// menaikkan epoch, callback mana yang digerbang, dan apa yang terjadi kalau dua
// channel datang berurutan. Itu semua hidup di dalam `registerIPCListener` di
// init.js, dan sampai sekarang cuma bisa dibaca dari kode.
//
// Di sini `ipcRenderer.on` menyimpan handler-nya ke peta, jadi test bisa "mengirim"
// payload seperti main process dan melihat akibatnya. `VNDisplay` sengaja diganti
// pencatat: yang diuji keputusan init.js soal BOLEH atau TIDAK menggambar, bukan
// hasil gambarnya. Yang itu punya display-controller dan sudah diuji terpisah.
const path = require('node:path');
const { buatPlayer } = require('./player-sandbox');
const { playerJsDir } = require('./paths');

/**
 * `opsi.tersembunyi` menyetel `document.hidden` SEBELUM init.js dievaluasi.
 *
 * Bukan kenyamanan: dokumen yang sudah tersembunyi saat modul dimuat adalah
 * keadaan awal yang tak akan pernah dikoreksi kejadian visibilitas, karena
 * keadaannya memang tidak berubah. Menyetelnya sesudah init.js jalan menguji
 * keadaan yang berbeda.
 */
function buatPlayerInit(opsi = {}) {
    const player = buatPlayer(opsi);
    const s = player.sandbox;
    // Hanya bila memang diminta. Menulis tanpa syarat akan menimpa nilai yang sudah
    // disetel pemanggil lewat jalur lain, dan yang tertimpa justru keadaan yang
    // sedang diuji.
    if (opsi.tersembunyi !== undefined) s.document.hidden = !!opsi.tersembunyi;

    const pendengar = new Map();
    const digambar = [];
    // Handler transisi yang menahan callback titik-tengahnya, supaya test bisa
    // menjalankannya kapan pun: sebelum atau sesudah entri berganti.
    const transisiTertunda = [];

    s.require = (nama) => {
        if (nama === 'electron') {
            return {
                ipcRenderer: {
                    on: (channel, fn) => pendengar.set(channel, fn),
                    removeListener: (channel) => pendengar.delete(channel),
                    send: (...args) => { player.terkirim.push(args); }
                }
            };
        }
        if (nama === 'path') return path;
        if (nama === 'fs') return {};   // jalur yang diuji di sini tidak menyentuh disk
        throw new Error('Modul tak tersedia di sandbox init: ' + nama);
    };
    // Sama seperti di Electron: `__dirname` untuk script renderer adalah folder
    // DOKUMENNYA (vn-player/), bukan folder berkas script-nya.
    s.__dirname = path.dirname(playerJsDir);
    s.document.querySelector = () => null;

    Object.assign(s.VNSprites, {
        updateResponsiveScaling() {}, refreshSpriteScales() {},
        clearDynamicCharSprites() {}, clearAllSprites() {}
    });
    s.VNPanels.setupUIListeners = () => {};
    s.VNInput.setupKeyboard = () => {};
    s.VNDisplay = {
        renderContent: (data) => { digambar.push(data.text); },
        playBackgroundImage: (src) => { digambar.push(src); },
        playBackgroundVideo: (src) => { digambar.push(src); }
    };
    s.VNRegistry.get = (jenis, nama) => {
        if (jenis !== 'transition') return null;
        // 'cut' selesai seketika, seperti aslinya. Sisanya menahan callback-nya.
        if (nama === 'cut') return (cb) => cb();
        return (cb) => { transisiTertunda.push(cb); };
    };

    player.muat('init.js', 'VNLifecycle');

    return Object.assign({}, player, {
        digambar,
        transisiTertunda,
        /** Kirim payload ke satu channel IPC, seperti main process. */
        kirim(channel, data) {
            const fn = pendengar.get(channel);
            if (!fn) throw new Error('init.js tidak mendengarkan channel: ' + channel);
            return fn({}, data);
        }
    });
}

module.exports = { buatPlayerInit };
