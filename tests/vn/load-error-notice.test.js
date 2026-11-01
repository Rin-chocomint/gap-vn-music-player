// VN-05 D3: alasan penolakan muat sampai ke pemain.
//
// save-system mengirim `vn-engine:load-error` berbentuk `{ slotId, error }`. Smoke
// D3 (hub produk dan player produk di Electron) menemukan dua ujung yang diam:
// pendengar player membaca `message`, jadi yang tampil selalu pesan umum, dan
// VNHub API tidak mendengarkan kanal itu sama sekali, jadi kartu slot yang ditolak
// diklik tanpa akibat apa pun. Test ini menjaga kedua pendengar terhadap bentuk
// payload yang benar-benar dikirim handler produk.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const { buatPlayerInit } = require('./helpers/player-init');
const { playerJsDir } = require('./helpers/paths');

const DIAGNOSIS = 'Gagal memuat save: Naskah chapter ini berubah di bagian yang menentukan kelanjutan save ' +
    '(Entri tempat save ini berhenti berubah di luar teks.) Memuatnya butuh persetujuan yang belum tersedia ' +
    'di versi ini, jadi save tidak dimuat dan berkasnya tidak diubah.';

test('player: diagnosis load-error dari save-system tampil di toast, bukan pesan umum', () => {
    const player = buatPlayerInit();
    const toast = [];
    player.sandbox.VNState.showToast = (...args) => { toast.push(args); };

    player.kirim('vn-engine:load-error', { slotId: 3, error: DIAGNOSIS });
    assert.equal(toast.length, 1);
    assert.equal(toast[0][0], DIAGNOSIS);
    assert.equal(toast[0][1], 'error');
    assert.ok(toast[0][2] > 5000, 'Alasan dua-tiga kalimat diberi waktu baca lebih lama dari toast biasa.');

    // Pengirim lama yang memakai `message` tetap terbaca; payload kosong jatuh ke pesan umum.
    player.kirim('vn-engine:load-error', { slotId: 1, message: 'Pesan lama' });
    player.kirim('vn-engine:load-error', { slotId: 1 });
    player.kirim('vn-engine:load-error', null);
    assert.deepEqual(toast.slice(1).map(t => t[0]), ['Pesan lama', 'Gagal memuat save.', 'Gagal memuat save.']);
});

/** VNHub API apa adanya di jsdom, dengan ipcRenderer yang menyimpan pendengarnya. */
function loadHubApi() {
    const dom = new JSDOM('<!doctype html><body><div id="hub-root"></div></body>', { runScripts: 'outside-only' });
    const listeners = new Map();
    const sent = [];
    dom.window.require = (name) => {
        if (name !== 'electron') throw new Error('Modul tak tersedia: ' + name);
        return {
            ipcRenderer: {
                on: (channel, fn) => listeners.set(channel, fn),
                send: (...args) => sent.push(args),
                invoke: async () => null
            }
        };
    };
    dom.window.eval(fs.readFileSync(path.join(playerJsDir, 'vn-hub-api.js'), 'utf8') + '\n;window.__VNHub = VNHub;');
    return {
        window: dom.window,
        document: dom.window.document,
        VNHub: dom.window.__VNHub,
        sent,
        emit(channel, data) {
            const fn = listeners.get(channel);
            assert.ok(fn, 'VNHub API mendengarkan ' + channel);
            fn({}, data);
        }
    };
}

test('hub: load-error dari handler produk tampil di DOM hub sebagai pesan untuk pemain', (t) => {
    const hub = loadHubApi();
    t.after(() => hub.window.close());
    // Overlay error kreator dimatikan: pesan untuk pemain tidak boleh ikut padam.
    hub.VNHub.setErrorOverlay(false);

    hub.emit('vn-engine:load-error', { slotId: 3, error: DIAGNOSIS });
    const notices = hub.document.querySelectorAll('#vnhub-load-error');
    assert.equal(notices.length, 1);
    const notice = notices[0];
    assert.equal(notice.textContent, DIAGNOSIS);
    assert.equal(notice.getAttribute('role'), 'alert');
    assert.notEqual(notice.style.display, 'none');
    assert.equal(hub.document.getElementById('vnhub-error-overlay'), null, 'Bukan overlay error kreator.');

    // Penolakan berikutnya mengganti isi, bukan menumpuk kotak baru.
    hub.emit('vn-engine:load-error', { slotId: 4, error: 'Gagal memuat save: Posisi save ini tidak dapat dibuktikan.' });
    assert.equal(hub.document.querySelectorAll('#vnhub-load-error').length, 1);
    assert.equal(notice.textContent, 'Gagal memuat save: Posisi save ini tidak dapat dibuktikan.');

    // Klik menutupnya; penolakan sesudahnya tampil lagi.
    notice.dispatchEvent(new hub.window.MouseEvent('click', { bubbles: true }));
    assert.equal(hub.document.getElementById('vnhub-load-error'), null);
    hub.emit('vn-engine:load-error', { slotId: 9 });
    assert.equal(hub.document.getElementById('vnhub-load-error').textContent, 'Save tidak dapat dimuat.');
    hub.emit('vn-engine:load-error', { slotId: 9, message: 'Pesan lama' });
    assert.equal(hub.document.getElementById('vnhub-load-error').textContent, 'Pesan lama');

    // Mendengarkan tidak mengubah apa yang dikirim hub.
    assert.deepEqual(hub.sent, []);
});
