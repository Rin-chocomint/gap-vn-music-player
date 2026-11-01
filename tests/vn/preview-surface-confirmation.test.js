// VN-04 C: konfirmasi permukaan preview MENENTUKAN boleh tidaknya preview jalan.
//
// Pendaftaran yang sesungguhnya terjadi di main lewat `did-attach-webview`, jauh
// sebelum dom-ready. Itu sengaja, dan bukan alasan menganggap konfirmasi dari
// editor sebagai formalitas: hook di main bisa gagal, dan kalau editor tetap
// menyalakan interpreter di belakang pesan kegagalan, preview yang tidak
// terlindungi menulis progres pemain tanpa satu pun pihak tahu.
//
// Yang dipanggil di sini callback dom-ready PRODUK, diambil dari opsi yang
// diserahkan `initPlayerPreview()` ke PreviewFrame. Test yang cuma memanggil
// helper konfirmasinya sendiri tidak membuktikan apa pun soal keputusan itu.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buatPanelPreviewPlayer, buatWebviewTiruan } = require('./helpers/player-preview-editor');

function tunggu(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Panel + webview yang sudah terpasang, dibereskan otomatis di akhir test. */
function panel(t, opsi = {}) {
    const p = buatPanelPreviewPlayer(opsi);
    t.after(() => p.tutup());
    return p;
}

// =============================================
// Kontrol: ketiga mode benar-benar jalan ketika pendaftarannya beres
// =============================================

test('kontrol: Live berjalan ketika permukaannya terdaftar', async (t) => {
    const p = panel(t);
    const webview = p.pasangWebview(buatWebviewTiruan(7001));

    await p.domReady(webview);
    await tunggu(30);

    assert.ok(p.channel().indexOf('preview:register-surface') >= 0, 'Konfirmasi tetap dikirim.');
    assert.equal(webview.mulaiInterpreter(), true, 'Live menyalakan interpreter di webview-nya.');
    assert.ok(p.channel().indexOf('preview:play-chapter') >= 0,
        'Playthrough tersemat dimulai lewat main, bukan disimulasikan editor.');
});

test('kontrol: Per-scene berjalan ketika permukaannya terdaftar', async (t) => {
    const p = panel(t, { mode: 'per-scene' });
    const webview = p.pasangWebview(buatWebviewTiruan(7001));

    await p.domReady(webview);
    await tunggu(30);

    assert.ok(p.channel().indexOf('preview:script-steps') >= 0,
        'Per-scene memuat entri contoh dari naskah sungguhan.');
    assert.equal(p.channel().indexOf('preview:play-chapter'), -1,
        'Per-scene bukan playthrough: ia tidak boleh mengambil alih state engine.');
});

test('kontrol: preview custom berjalan ketika permukaannya terdaftar', async (t) => {
    // Chapter ber-player.html sendiri: bukan engine bersama, jadi cabangnya lain.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vn04c-custom-'));
    t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* biarkan */ } });
    const markup = path.join(dir, 'player.html');
    fs.writeFileSync(markup, '<!doctype html><title>Player custom</title>');

    const p = panel(t, { viewModel: { success: true, playerKind: 'custom', markupPath: markup } });
    await tunggu(30);   // resolver jenis player dijawab lewat IPC, lalu frame dibangun ulang
    const webview = p.pasangWebview(buatWebviewTiruan(7002));

    await p.domReady(webview);
    await tunggu(420);  // jembatan custom disuntik sesudah jeda 350 ms

    assert.deepEqual(webview.terkirim.map((x) => x.channel), ['vn-engine:set-player-context'],
        'Preview custom digerakkan lewat bridge-nya sendiri.');
});

// =============================================
// Pendaftaran yang tidak beres menghentikan preview
// =============================================

test('pendaftaran yang gagal tidak menjalankan preview apa pun', async (t) => {
    const p = panel(t, { jawabanRegister: () => Promise.resolve({ success: false, message: 'ipcMain belum siap' }) });
    const webview = p.pasangWebview(buatWebviewTiruan(7003));

    await p.domReady(webview);
    await tunggu(30);

    assert.equal(webview.mulaiInterpreter(), false,
        'Interpreter tidak boleh dinyalakan di belakang pesan kegagalan.');
    assert.equal(p.channel().indexOf('preview:play-chapter'), -1);
    assert.deepEqual(webview.terkirim, [], 'Tidak ada scene yang dikirim ke guest.');

    const terakhir = p.toast[p.toast.length - 1];
    assert.ok(terakhir, 'Kegagalan harus terlihat kreator, bukan cuma di konsol main.');
    assert.equal(terakhir.opsi.type, 'error');
    assert.match(terakhir.ringkasan, /ipcMain belum siap/, 'Pesannya menyebut apa yang sebenarnya gagal.');
});

test('invoke yang ditolak diperlakukan sebagai gagal, bukan sebagai sukses', async (t) => {
    const p = panel(t, { jawabanRegister: () => Promise.reject(new Error('kanal tidak terdaftar')) });
    const webview = p.pasangWebview(buatWebviewTiruan(7004));

    await p.domReady(webview);
    await tunggu(30);

    assert.equal(webview.mulaiInterpreter(), false);
    assert.match(p.toast[p.toast.length - 1].ringkasan, /kanal tidak terdaftar/);
});

test('webContents yang tidak tersedia menghentikan preview sebelum bertanya', async (t) => {
    const p = panel(t);
    const webview = p.pasangWebview(buatWebviewTiruan(7005));
    webview.getWebContentsId = () => { throw new Error('webContents sudah hilang'); };

    await p.domReady(webview);
    await tunggu(30);

    assert.equal(p.channel().indexOf('preview:register-surface'), -1,
        'Tidak ada nomor yang bisa didaftarkan; jangan berpura-pura bertanya.');
    assert.equal(webview.mulaiInterpreter(), false);
    assert.match(p.toast[p.toast.length - 1].ringkasan, /webContents/);
});

test('terlindungi tanpa lifecycle terpantau tetap boleh jalan', async (t) => {
    // Tulisannya sudah tertahan, jadi progres pemain aman dan preview tidak perlu
    // dimatikan. Yang belum aman umur identitasnya, dan itu masalah window
    // BERIKUTNYA: menolak preview di sini menukar satu masalah dengan yang lain.
    const p = panel(t, {
        jawabanRegister: () => Promise.resolve({
            success: false, protected: true, tracked: false, webContentsId: 7006,
            message: 'webContents-nya tidak ditemukan'
        })
    });
    const webview = p.pasangWebview(buatWebviewTiruan(7006));

    await p.domReady(webview);
    await tunggu(30);

    assert.equal(webview.mulaiInterpreter(), true, 'Preview yang tulisannya tertahan tetap boleh dilihat.');
    assert.deepEqual(p.toast, [], 'Bukan kegagalan yang harus dihentikan, jadi jangan dijadikan alarm.');
});

// =============================================
// Jawaban yang datang terlambat
// =============================================

test('jawaban untuk webview yang sudah diganti tidak menyalakan webview baru', async (t) => {
    let jawab;
    const p = panel(t, { jawabanRegister: () => new Promise((resolve) => { jawab = resolve; }) });
    const lama = p.pasangWebview(buatWebviewTiruan(7007));

    const selesai = p.domReady(lama);
    // Kreator berpindah target/mode: frame memasang webview lain sebelum jawabannya datang.
    const baru = p.pasangWebview(buatWebviewTiruan(7008));
    jawab({ success: true, protected: true, tracked: true, webContentsId: 7007 });
    await selesai;
    await tunggu(30);

    assert.equal(lama.mulaiInterpreter(), false, 'Permukaan yang sudah dilepas tidak boleh dinyalakan.');
    assert.equal(baru.mulaiInterpreter(), false,
        'Dan jawaban milik permukaan lama tidak boleh menyalakan penggantinya.');
    assert.equal(p.channel().indexOf('preview:play-chapter'), -1);
});

test('jawaban untuk webview yang sudah dilepas dari dokumen ikut diabaikan', async (t) => {
    let jawab;
    const p = panel(t, { jawabanRegister: () => new Promise((resolve) => { jawab = resolve; }) });
    const webview = p.pasangWebview(buatWebviewTiruan(7009));

    const selesai = p.domReady(webview);
    webview.isConnected = false;   // dibongkar bersama panelnya
    jawab({ success: true, protected: true, tracked: true, webContentsId: 7009 });
    await selesai;
    await tunggu(30);

    assert.equal(webview.mulaiInterpreter(), false);
});

// =============================================
// Jalan keluar untuk kreator
// =============================================

test('aksi Coba Lagi memuat ulang webview supaya konfirmasi diulang', async (t) => {
    const p = panel(t, { jawabanRegister: () => Promise.resolve({ success: false, message: 'gagal sekali' }) });
    const webview = p.pasangWebview(buatWebviewTiruan(7010));

    await p.domReady(webview);
    await tunggu(30);

    // Panel bisa memuat ulang webview-nya sendiri karena sebab lain (ganti target,
    // ganti mode), jadi yang dihitung selisihnya, bukan angka mutlaknya.
    const sebelum = webview.dimuatUlang;
    p.tekanAksiToast('Coba Lagi');
    assert.equal(webview.dimuatUlang, sebelum + 1,
        'Diagnosis tanpa jalan keluar cuma memberi tahu kreator bahwa ia terjebak.');
});
