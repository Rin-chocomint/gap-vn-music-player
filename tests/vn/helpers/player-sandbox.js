// Sandbox modul vn-player dengan waktu yang dikendalikan test.
//
// Modul player memakai setTimeout/setInterval/requestAnimationFrame untuk hampir
// semua yang menentukan kapan cerita maju: typewriter, auto, skip, QTE, watchdog
// command, dan delay voice. Memakai waktu asli berarti test yang lambat dan rewel;
// di sini timer disimpan lalu dijalankan test secara eksplisit, jadi urutan
// kejadiannya bisa disusun persis seperti yang mau dibuktikan.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { playerJsDir } = require('./paths');
const { elemenTiruan } = require('./dom-sandbox');

function buatPlayer(opsi = {}) {
    let jam = 100;
    let nomor = 0;
    const timer = new Map();
    const frame = new Map();
    const terkirim = [];
    const elemenDibuat = [];
    const pendengarDokumen = new Map();
    const pendengarJendela = new Map();

    function catatPendengar(peta) {
        return (nama, fn) => {
            if (!peta.has(nama)) peta.set(nama, []);
            peta.get(nama).push(fn);
        };
    }

    // `rincian` melengkapi kejadiannya, mis. `{ key: 'Control' }` untuk papan
    // ketik. Tanpa itu handler yang membaca `e.key` tak bisa diuji sama sekali.
    function picu(peta, nama, rincian) {
        const kejadian = Object.assign({ type: nama, preventDefault() {} }, rincian);
        (peta.get(nama) || []).slice().forEach((fn) => fn(kejadian));
    }

    // Elemen player diambil lewat VNState.dom.<nama>; yang belum pernah diminta
    // dibuatkan sekali lalu dipakai terus, sehingga test bisa membaca elemen yang
    // sama dengan yang dipegang modul.
    const dom = new Proxy({}, {
        get(target, kunci) {
            if (typeof kunci === 'symbol') return undefined;
            if (!target[kunci]) target[kunci] = elemenMedia();
            return target[kunci];
        }
    });

    function elemenMedia(tag) {
        const el = elemenTiruan(tag);
        Object.assign(el, {
            paused: true, src: '', currentTime: 0, duration: 20, volume: 1, loop: false,
            play() { el.paused = false; return Promise.resolve(); },
            pause() { el.paused = true; },
            load() {},
            // Elemen tiruan bersama membiarkan removeAttribute jadi no-op. Untuk
            // audio itu menyesatkan: `stopChannel` menghentikan channel dengan
            // MENCABUT src-nya, dan test yang tidak melihat pencabutan itu akan
            // mengira channel yang sudah mati masih memegang berkasnya.
            removeAttribute(nama) { if (nama in el) el[nama] = ''; },
            querySelector() { return elemenMedia(); }
        });
        return el;
    }

    const state = Object.assign({
        audioFallbackMode: true,
        bgmVolumeMultiplier: 1, voiceVolumeMultiplier: 1, sfxVolumeMultiplier: 1,
        globalVolume: 1, TYPE_SPEED: 10, AUTO_MODE_DELAY: 2000,
        currentData: { type: 'dialogue', seen: false },
        skipSeenOnly: true,
        panelTerbuka: false,
        stageClickEnabled: true
    }, opsi.state);

    const sandbox = {
        console: { log() {}, warn() {}, error() {} },
        URL,
        require(nama) {
            if (nama === 'electron') {
                return {
                    ipcRenderer: {
                        send: (...a) => { terkirim.push(a); },
                        // Riwayat dijawab kosong supaya `openBacklog()` benar-benar
                        // sampai ke baris yang menampilkan panelnya. Channel lain
                        // sengaja TIDAK pernah selesai: `openSaveLoadModal` menampilkan
                        // modalnya lebih dulu lalu menunggu daftar slot, dan yang
                        // diuji di sini keadaan "panel terbuka", bukan isi kartunya.
                        invoke: (channel) => (channel === 'vn-engine:get-history'
                            ? Promise.resolve([])
                            : new Promise(() => {}))
                    }
                };
            }
            throw new Error('Modul tak tersedia di sandbox player: ' + nama);
        },
        VNState: { dom, state, showToast() {} },
        resolveAssetPath: (s) => s,
        VNInput: {
            setStageClickEnabled(v) { state.stageClickEnabled = v; },
            onChoicesShown() {},
            advanceStory() { terkirim.push(['advanceStory']); return true; }
        },
        VNSprites: { processCharSprites() {} },
        VNAudio: new Proxy({}, { get() { return () => {}; } }),
        // `callHandler` di sini cuma meneruskan panggilan. Test yang memakai tiruan
        // ini menguji keputusan pemanggil (epoch, hak maju), bukan isolasi error;
        // isolasinya diuji lewat registry.js produk di handler-isolation.test.js.
        VNRegistry: {
            get() { return null; },
            runHooks(_nama, ctx) { return ctx; },
            callHandler(_jenis, _nama, handler, args) { return handler.apply(undefined, args || []); }
        },
        VNPanels: { isAnyPanelOpen() { return !!state.panelTerbuka; } },
        // Pendengar jendela dicatat, bukan dibuang: pelepasan tahanan Ctrl saat
        // blur dipasang input-controller di sini, dan itu satu-satunya cara test
        // bisa membuktikannya tanpa Electron.
        window: {
            addEventListener: catatPendengar(pendengarJendela),
            removeEventListener() {}
        },
        document: {
            baseURI: 'file:///novel/player.html',
            hidden: false,
            body: elemenTiruan('body'),
            // Dicatat, bukan dibuang: kebijakan jeda saat dokumen tersembunyi
            // dipasang init.js lewat 'visibilitychange', dan itu satu-satunya cara
            // test bisa membuktikannya tanpa Electron.
            addEventListener: catatPendengar(pendengarDokumen),
            removeEventListener() {},
            createElement(tag) { const el = elemenMedia(tag); elemenDibuat.push(el); return el; },
            createTextNode(teks) { return { textContent: teks }; }
        },
        performance: { now: () => jam },
        setTimeout(fn, ms) { const id = ++nomor; timer.set(id, { fn, ms }); return id; },
        clearTimeout(id) { timer.delete(id); },
        setInterval(fn, ms) { const id = ++nomor; timer.set(id, { fn, ms, berulang: true }); return id; },
        clearInterval(id) { timer.delete(id); },
        requestAnimationFrame(fn) { const id = ++nomor; frame.set(id, fn); return id; },
        cancelAnimationFrame(id) { frame.delete(id); }
    };
    vm.createContext(sandbox);

    function muat(berkas, namaGlobal) {
        const sumber = fs.readFileSync(path.join(playerJsDir, berkas), 'utf8');
        vm.runInContext(`${sumber};globalThis.__modulUji = ${namaGlobal};`, sandbox, { filename: berkas });
        return sandbox.__modulUji;
    }

    // Dimuat di sini, bukan diserahkan ke tiap test, karena begitulah keadaannya di
    // player sungguhan: `lifecycle.js` berada di blok script paling awal dan semua
    // modul sesudahnya menjadwalkan timernya lewat modul ini. Test yang memuat
    // display-controller atau audio-manager tanpa itu akan menguji dunia yang tidak
    // pernah ada.
    const lifecycle = muat('lifecycle.js', 'VNLifecycle');

    // `panelTerbuka` menjeda waktu cerita, persis seperti di player sungguhan.
    //
    // Di produk, membuka panel dan menjeda cerita bukan dua langkah yang bisa
    // terpisah: keduanya satu fungsi di `ui-panels.js`. Sandbox memalsukan
    // `VNPanels`, jadi tanpa ini "panel terbuka" di test berarti sesuatu yang tidak
    // pernah ada di produk, dan test yang lulus di sini tak membuktikan apa pun.
    const panelAwal = !!state.panelTerbuka;
    delete state.panelTerbuka;
    Object.defineProperty(state, 'panelTerbuka', {
        get() { return lifecycle.pauseReasons().indexOf('panel') >= 0; },
        set(nilai) { lifecycle.setPause('panel', !!nilai); },
        enumerable: true,
        configurable: true
    });
    state.panelTerbuka = panelAwal;

    return {
        sandbox, state, dom, terkirim, elemenDibuat,
        timer, lifecycle,

        muat,

        /**
         * Majukan jam `performance.now()` yang dibaca modul player.
         *
         * Dipakai untuk membuktikan sisa waktu yang dibekukan: jeda yang benar
         * berarti sepuluh detik yang lewat sama sekali tidak mengurangi hitung
         * mundur QTE maupun jeda auto.
         */
        majukanJam(ms) { jam += ms; return jam; },

        /** Picu satu kejadian dokumen (mis. 'visibilitychange') yang didengar init.js. */
        picuDokumen(nama, rincian) { picu(pendengarDokumen, nama, rincian); },

        /** Picu satu kejadian jendela (mis. 'blur') yang didengar modul player. */
        picuJendela(nama, rincian) { picu(pendengarJendela, nama, rincian); },

        /** Jalankan satu timer yang didaftarkan dengan delay persis `ms`. */
        jalankanTimer(ms) {
            const cocok = [...timer.entries()].find(([, t]) => t.ms === ms);
            if (!cocok) throw new Error(`Tidak ada timer berdelay ${ms} ms.`);
            if (!cocok[1].berulang) timer.delete(cocok[0]);
            cocok[1].fn();
        },

        adaTimer(ms) { return [...timer.values()].some(t => t.ms === ms); },

        jalankanFrame(waktu) {
            jam = waktu;
            const cocok = frame.entries().next().value;
            if (!cocok) throw new Error('Tidak ada frame yang menunggu.');
            frame.delete(cocok[0]);
            cocok[1](waktu);
        }
    };
}

module.exports = { buatPlayer };
