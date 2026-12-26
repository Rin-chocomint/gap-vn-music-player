# Gap VN & Music Player

**Codename: VN 0**

Gap adalah aplikasi Windows yang menggabungkan pemutar musik dan engine visual novel. Novel disusun lewat editor visual di dalam aplikasi, sedangkan musik dapat diputar dari berkas lokal, YouTube Music, atau Spotify. Repositori ini berisi kode sumbernya, yang dikembangkan oleh Rd/Rin Chocomint.

> **Status: alpha.** Perbaikan dirilis bertahap lewat jalur pra-rilis. Bug masih mungkin muncul, dan sebagian fitur dapat berubah di versi berikutnya.

## Fitur

**Pemutar musik**

- Playlist dari berkas MP3 lokal, serta YouTube Music dan Spotify lewat webview.
- Mode Native yang hanya membuka YouTube Music atau Spotify, untuk pemakaian daya yang lebih hemat.
- Mini player dan overlay yang dapat ditumpuk di atas aplikasi lain, termasuk GIF/Media Overlay Studio untuk gambar, video, dan audio.
- Visualizer WebGPU dan wallpaper video sebagai latar.
- Discord Rich Presence.

**Engine visual novel**

- Editor visual untuk dialog, pilihan bercabang, sprite berlapis, transisi, variabel cerita, achievement, dan galeri.
- Naskah disimpan sebagai JSON dan disunting lewat editor itu, tanpa perlu menulis kode.
- Menu utama novel dapat dipilih dari pustaka template.
- Kreator yang membutuhkan kendali lebih dapat menulis `player.html` sendiri atau menambahkan extension JavaScript.
- Antarmuka pemutar novel tersedia dalam bahasa Indonesia, Inggris, dan Jepang.

## Unduhan

Paket siap pakai untuk Windows 64-bit tersedia di halaman **[Releases](../../releases)**. Versi terbaru ditandai **Pre-release** dan berada di urutan paling atas.

1. Unduh arsip ZIP dari rilis yang dipilih.
2. Ekstrak seluruh isinya ke folder kosong.
3. Jalankan `Gap.exe`. Aplikasi berjalan langsung dari folder itu tanpa proses pemasangan.

Cara menambah musik dan wallpaper, memakai musik online, serta memperbarui aplikasi dijelaskan di berkas `resources/app/Petunjuk cara pakai aplikasi (Baca Akuu).txt` di dalam arsip.

Paket rilis dilengkapi halaman About yang memuat sejarah pengembangan proyek ini. Repositori hanya memuat kode sumbernya tanpa konten pribadi tersebut, sehingga siap dikembangkan ulang oleh pengembang lain.

## Pembaruan

Di mode Native dan GIF/Media Overlay Studio, aplikasi memeriksa pembaruan saat dibuka. Di mode Game, pemeriksaan dijalankan dari **Options > Update**.

Repositori ini menjadi sumber bagi updater. Aplikasi tidak dibungkus ASAR, sehingga setiap berkas di `resources/app/` memiliki jalur yang sama dengan berkas di repositori.

- **Pembaruan per berkas (Tier-1).** Updater membaca `versions.json` pada tag rilis terbaru, membandingkan hash SHA-256 setiap berkas terkelola, lalu hanya mengunduh yang berubah. Semua berkas diverifikasi sebelum ditulis. Jika satu berkas gagal, pembaruan dibatalkan tanpa mengubah apa pun.
- **Paket penuh (Tier-2).** Jalur ini dipakai untuk perubahan yang tidak dapat dipasang per berkas, seperti pergantian versi Electron atau dependensi. Aplikasi mengunduh dan memverifikasi paket lengkap, lalu memasangnya setelah ditutup. Jika versi baru gagal dibuka, versi sebelumnya dipulihkan. Versi yang belum mendukung pemasangan otomatis mengarahkan pengguna ke halaman rilis.

Novel, musik, wallpaper, karakter, dan save game tidak dikelola updater, sehingga pembaruan tidak menimpa atau menghapusnya. Daftar pengecualiannya ada di `updater.excludePaths` pada `versions.json`.

## Untuk pengembang

Kode ini diuji di Windows 64-bit dengan Node.js 24.

1. Clone repositori ini.
2. Jalankan `npm install` untuk mengunduh dependensi.
3. Jalankan `npm start` untuk membuka aplikasi.
4. Jalankan `node --test "tests/**/*.test.js"` untuk menjalankan seluruh test. Penjelasannya ada di [tests/README.md](./tests/README.md).
5. Jalankan `npm run build` untuk membuat paket Windows di `dist/Gap-win32-x64/`.

Perintah build menyalin seluruh isi folder, termasuk berkas yang diabaikan git. Gunakan clone yang bersih supaya novel, musik, dan save game pribadi Anda tidak ikut masuk ke paket.

### Memutar Spotify dari kode sumber

Spotify memerlukan Widevine, sehingga aplikasi ini memakai Electron dari castLabs. Biner hasil `npm install` hanya memiliki tanda tangan VMP untuk pengembangan: login ke Spotify berhasil, tetapi lagunya tidak dapat diputar. Tandatangani biner tersebut dengan alat `castlabs-evs`, yang memerlukan akun EVS:

```powershell
python -m castlabs_evs.vmp sign-pkg node_modules/electron/dist
```

Ulangi langkah ini setiap kali `npm install` mengganti Electron. Paket hasil build juga perlu ditandatangani setelah selesai dibuat.

### Struktur kode

| Folder | Isi |
|---|---|
| `vn-engine/` | proses utama untuk sisi visual novel, termasuk updater |
| `vn-player/` | runtime novel: engine, tema, palet, template, dan extension |
| `aset/game/` | editor novel (`vnManager`), modulnya, dan template menu utama |
| `aset/game/visual_novels/` | novel contoh dan novel buatan Anda |
| `renderer/` | antarmuka aplikasi utama |
| `gui-theme/` | pemuat tema antarmuka |
| `tests/` | test otomatis |

Folder `aset/` di repositori ini hanya membawa satu novel contoh dan berkas sampel. Gantilah dengan aset Anda sendiri saat membuat proyek baru.

## Kontribusi

Proyek ini dikembangkan sebagai sarana belajar dan hobi. Laporan bug dan usulan perbaikan dapat dikirim lewat *Issue* atau *Pull Request* di repositori ini.

## Dukung kami

Jika Anda menyukai proyek yang kami kerjakan, Anda dapat mentraktir kami jajanan lewat Trakteer atau secangkir kopi lewat Ko-fi.

<a href="https://trakteer.id/rin_chocomint">
  <img src="https://cdn.trakteer.id/images/embed/trbtn-red-1.png" width="200px" alt="Dukung kami di Trakteer">
</a>
&nbsp; <a href="https://ko-fi.com/rinchocomint">
  <img src="https://storage.ko-fi.com/cdn/kofi2.png?v=3" width="200px" alt="Dukung kami di Ko-fi">
</a>

## Lisensi

Perangkat lunak ini dirilis di bawah **ISC License (Modified)**. Anda bebas menggunakan, memodifikasi, dan mendistribusikannya untuk keperluan pribadi maupun komersial dengan syarat berikut:

1. **Atribusi.** Anda wajib menyertakan berkas `LICENSE` asli dan memberikan kredit kepada pencipta asli (**Rd Chocomint / Rin Chocomint**) di bagian kredit aplikasi atau game Anda.
2. **Modifikasi.** Jika Anda memodifikasi engine ini, Anda dianjurkan untuk tetap mencantumkan "Powered by Gap VN Engine".

Ketentuan lengkapnya ada di berkas [LICENSE](./LICENSE).

---

**Copyright © 2026 Rd Chocomint / Rin Chocomint.**
