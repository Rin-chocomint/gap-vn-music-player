// Papan cacat yang SUDAH direproduksi tapi belum diperbaiki.
//
// Semuanya ditulis sebagai `todo` dengan nomor paket yang akan menutupnya. Isi
// asersinya adalah perilaku yang BENAR, bukan perilaku sekarang, jadi begitu paket
// terkait selesai test-nya berubah hijau sendiri dan penanda `todo`-nya tinggal
// dicabut. Runner melaporkannya sebagai todo, bukan gagal, supaya suite tetap bisa
// dipakai sebagai gerbang tanpa menyembunyikan apa yang masih rusak.
//
// Jangan menambah `todo` baru untuk cacat yang belum pernah direproduksi. Yang di
// sini semuanya berasal dari probe audit yang benar-benar dijalankan.
//
// PAPANNYA SEDANG KOSONG. Penghuni terakhirnya F05 (undian yang tidak ikut mundur
// saat rollback), ditutup VN-04 A dan pindah ke `rng-determinisme.test.js`. Yang
// pindah bukan cuma satu asersinya: versi lama menambal Math.random dan karena itu
// akan tetap hijau seandainya engine kembali memakai urutan global. Cacat yang
// sudah ditutup memang harus keluar dari papan ini, kalau tidak `todo`-nya berhenti
// berarti "masih rusak" dan berhenti dibaca orang.
