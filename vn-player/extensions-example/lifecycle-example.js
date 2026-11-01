/**
 * Contoh Extension: lifecycle SDK (VNExtension.define)
 *
 * Cara pakai:
 * 1. Taruh file ini di folder extensions/ novel atau chapter. Kalau folder itu
 *    punya extension.json, cantumkan namanya di "main" atau "files".
 * 2. Di script.json:
 *    { "type": "custom", "command": "contoh_salam", "params": "pembaca" }
 *
 * Yang ditunjukkan:
 * - Registrasi di TOP-LEVEL berkas lewat VNRegistry tercatat milik extension ini
 *   dan dicabut otomatis saat ia dibongkar. Bentuk ini juga yang dikenali editor
 *   untuk dropdown command, transisi, dan efek.
 * - init() async DITUNGGU engine sebelum baris pertama dikirim. Kalau init
 *   melempar, menolak, atau belum selesai dalam 15 detik, chapter tidak mulai:
 *   pemain melihat layar gagal dengan pilihan Coba Lagi, lanjut tanpa extension
 *   ini, atau kembali ke menu.
 * - Yang didaftarkan lewat `ext` (registry, bus, listen, onDispose) ikut dibongkar
 *   saat Coba Lagi, saat chapter berganti di dokumen yang sama, dan saat dokumen
 *   ditutup. Sesudah await, registrasi WAJIB lewat `ext`: VNRegistry global di
 *   luar top-level tercatat milik halaman dan tidak ikut dibongkar.
 *
 * Yang TIDAK dibersihkan engine: timer, listener yang dipasang langsung tanpa
 * `ext.listen`, listener IPC, dan elemen DOM buatanmu sendiri. Bereskan sendiri
 * lewat ext.onDispose().
 *
 * Seluruh isi dibungkus fungsi. Coba Lagi memuat dokumen player baru, jadi di sana
 * deklarasi top-level aman. Tapi chapter yang berganti di dokumen yang SAMA
 * (preview Live) memuat ulang extension di realm yang sama, dan `let`/`const`/`class`
 * di top-level berkas akan gagal dimuat ulang ("has already been declared").
 */
(function () {
    'use strict';

    // Diisi init() sebelum cerita mulai, dipakai command di bawah.
    let salam = null;

    VNRegistry.register('command', 'contoh_salam', function (data, vnapi) {
        VNState.showToast((salam || 'Halo') + ', ' + (data.params || 'pembaca') + '.', 'info');
        vnapi.ipc.send('vn-engine:request-next-line');
    }, {
        description: 'Contoh command yang memakai data hasil init()',
        author: 'Extension Example'
    });

    VNExtension.define({
        async init(ext) {
            // Pekerjaan async yang harus selesai SEBELUM baris pertama tampil,
            // mis. membaca data atau menyiapkan aset.
            salam = await new Promise(function (resolve) {
                setTimeout(function () { resolve('Selamat datang'); }, 50);
            });

            // Sesudah await: lewat `ext`, supaya ikut dibongkar.
            ext.registry.registerHook('player:after-dialogue', function (ctx) {
                document.body.dataset.contohBarisTerakhir = ctx.text || '';
                return ctx;
            });
            ext.listen(window, 'keydown', function (e) {
                if (e.key === 'F9') VNState.showToast(salam, 'info');
            });
            ext.onDispose(function () {
                delete document.body.dataset.contohBarisTerakhir;
                salam = null;
            });
        },

        dispose(ext) {
            console.log('[Extension] Contoh lifecycle dibongkar:', ext.name);
        }
    });
})();
