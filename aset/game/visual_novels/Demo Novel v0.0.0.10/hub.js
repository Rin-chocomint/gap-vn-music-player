// ====================================================================
// hub.js — JavaScript kustom Hub (global). Di-link otomatis oleh engine
// di AKHIR hub.html, jadi berjalan setelah runtime & semua scene siap.
// ====================================================================
//
// Struktur scene & atribut markup (data-scene-id/type, data-node,
// data-action, data-bind) dijelaskan di komentar atas hub.html.
//
// Sudah ditangani runtime bawaan (tak perlu kamu tulis ulang):
//   - Alur scene: splash/warning tampil dulu, lalu scene terminal.
//   - Tombol data-action: "start" (mainkan chapter pertama), "chapter-select",
//     "exit", "continue" (lanjut dari splash/warning), "back" (kembali ke menu).
//   - data-bind: mengisi teks dari metadata novel (title, storyDesc, description,
//     genre, author, illustrator, vnMapper, version).
//
// API jembatan lewat objek global VNHub, mis.:
//   VNHub.getNovelMeta() · VNHub.getChapterList() · VNHub.playChapter(nama)
//   VNHub.showChapterSelect() · VNHub.exitToManager() · VNHub.resolveAsset(path)
//   VNHub.playAudio(src,{volume}) · VNHub.getProgress() · VNHub.showSettings()
//
// Tulis logika tambahanmu di dalam blok ready() di bawah (context novel siap).
(function () {
  function ready(cb) {
    if (window.VNHub && VNHub.isReady && VNHub.isReady()) { cb(); return; }
    if (window.VNHub) { VNHub.onReady(cb); return; }
    window.addEventListener('vnhub:api-ready', function () { VNHub.onReady(cb); }, { once: true });
  }

  ready(function () {
    // === Logika kustom Hub-mu di sini ===
    // var meta = VNHub.getNovelMeta();
    // VNHub.playAudio("audio/bgm.mp3", { volume: 0.6 });
  });
})();
