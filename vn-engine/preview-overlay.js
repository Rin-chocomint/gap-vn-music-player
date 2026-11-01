// =============================================
// Rin.js: OVERLAY PROGRES SEMENTARA MILIK PREVIEW
// =============================================
// Gerbang di progress-gate.js menjawab "boleh tidak menulis". Modul ini menjawab
// pertanyaan berikutnya yang belum terjawab: **kalau tidak boleh menulis, lalu
// naskahnya membaca lagi nilai yang barusan ditulisnya, dia dapat apa?**
//
// Tanpa modul ini jawabannya "nilai lama milik pemain", dan itu membuat preview
// berbohong dengan cara yang paling melelahkan: naskah yang men-set flag lalu
// bercabang berdasarkan flag itu mengambil cabang yang SALAH di preview, benar di
// gameplay. Kreator akan mengejar bug yang tidak ada.
//
// BENTUK SIMPANANNYA dokumen utuh, bukan key per key. Tiap berkas progres yang
// dijaga (hub-flags.json, vfs.json, story-vars.json, achievements-state.json)
// punya bentuk JSON-nya sendiri, dan handler yang sudah ada selalu membaca dokumen
// penuh, mengubah satu bagian, lalu menulis dokumen penuh lagi. Overlay yang ikut
// bentuk itu tidak memaksa satu pun handler berubah caranya berpikir.
//
// NISAN, BUKAN SEKADAR HAPUS. Menghapus entri dari overlay berarti pembacaan
// berikutnya jatuh ke disk, dan disk masih memegang nilai yang baru saja dihapus
// preview: nilai yang "dihapus" hidup lagi satu pembacaan kemudian. Karena itu
// penghapusan disimpan sebagai penanda tersendiri (`removed`), dan pembacaan yang
// kena penanda itu berhenti di sini, tidak turun ke disk.
//
// NILAI AWALNYA: potret progres pemain pada saat dokumen itu PERTAMA KALI
// disentuh preview, bukan potret seluruh berkas saat preview dibuka. Pilihan ini
// disengaja karena preview tidak tahu novel mana yang akan dibacanya sebelum
// naskahnya berjalan, dan membaca keempat berkas di muka berarti membebani tiap
// pembukaan preview dengan pekerjaan yang mungkin tidak terpakai. Konsekuensinya
// harus disebut, bukan disembunyikan: kalau gameplay menulis sebuah dokumen yang
// belum pernah disentuh preview, preview akan melihat nilai yang baru itu. Sesudah
// tersentuh sekali, isinya beku milik preview.
//
// MEMBACA ITU MENYENTUH, dan itu bagian dari kebijakan yang sama, bukan tambahan.
// Versi pertama cuma membekukan dokumen yang DITULIS preview, jadi pembacaan yang
// jatuh ke disk tetap mengikuti apa pun yang sedang dilakukan pemain di window
// sebelah. Akibatnya satu preview bisa membaca flag yang sama dua kali dan
// mendapat dua jawaban berbeda, tanpa pernah menulis apa pun sendiri: naskah
// bercabang di tengah sesi karena orang lain menyimpan progresnya. `readOrCapture`
// menutup itu dengan menyimpan salinan lepas begitu dokumennya pertama kali
// dibaca. Termasuk keadaan berkasnya BELUM ADA: yang dipotret dokumen kosong,
// supaya berkas yang lahir dari gameplay sesudahnya tidak tiba-tiba muncul di
// tengah preview yang sedang berjalan.
//
// SALINANNYA LEPAS. Nilai yang masuk dan keluar di-JSON-kan ulang, jadi tidak ada
// satu pun objek yang dipakai bersama dengan state gameplay atau cache pembacaan
// progres pemain. Berbagi referensi di sini berarti preview menulis ke objek yang
// juga dipegang gameplay, dan gerbang mana pun tidak akan menangkapnya.

'use strict';

// Jenis dokumen yang boleh dibayangi. Daftar tertutup: salah ketik nama jenis
// akan diam-diam membuat overlay kedua yang tidak pernah dibaca siapa pun.
const OVERLAY_KINDS = ['hub-flags', 'vfs', 'story-vars', 'achievements-state', 'seen', 'seen-identity'];

let _nextOverlayId = 1;

function _detachedCopy(value) {
    if (value === undefined || value === null) return value;
    return JSON.parse(JSON.stringify(value));
}

/**
 * Satu ruang tulis sementara. Dimiliki tepat satu sesi preview; dua preview yang
 * berdiri sendiri tidak pernah berbagi instance ini.
 */
function createPreviewOverlay(label) {
    const id = _nextOverlayId++;
    // novelTitle -> kind -> { removed: boolean, value: object|null }
    const documents = new Map();
    let disposed = false;

    function _slot(novelTitle) {
        const key = String(novelTitle || '');
        if (!documents.has(key)) documents.set(key, new Map());
        return documents.get(key);
    }

    function _assertKind(kind) {
        if (OVERLAY_KINDS.indexOf(kind) < 0) {
            throw new Error('[Preview Overlay] Jenis dokumen tidak dikenal: ' + kind);
        }
    }

    return {
        id,
        label: label || ('preview-' + id),

        /**
         * @returns {{ hit: boolean, value: object|null }} `hit` false berarti belum
         *   pernah disentuh preview, jadi pemanggil membaca disk. `hit` true dengan
         *   value null berarti preview menghapusnya; JANGAN turun ke disk.
         */
        readDoc(novelTitle, kind) {
            _assertKind(kind);
            if (disposed) return { hit: false, value: null };
            const entry = _slot(novelTitle).get(kind);
            if (!entry) return { hit: false, value: null };
            if (entry.removed) return { hit: true, value: null };
            return { hit: true, value: _detachedCopy(entry.value) };
        },

        /**
         * Pembacaan yang membekukan dokumennya pada sentuhan pertama.
         *
         * Ini satu-satunya pintu baca yang boleh dipakai reader progres selama
         * preview. `readDoc` mentah masih ada untuk diagnosis dan test, tapi
         * memakainya di jalur produk berarti separuh reader membekukan dokumen dan
         * separuh lagi tidak, dan yang tidak akan mengikuti tulisan gameplay di
         * tengah sesi preview.
         *
         * @param {function(): object} loadFromDisk pembaca progres pemain; harus
         *   mengembalikan dokumen utuh, termasuk bentuk kosongnya saat berkasnya
         *   belum ada. Cuma dipanggil pada sentuhan pertama.
         * @returns {object|null} dokumen milik preview, atau null bila preview
         *   sudah menghapusnya (nisan). Null BUKAN "belum ada": pemanggil yang
         *   menerjemahkannya jadi dokumen kosong, bukan jatuh ke disk.
         */
        readOrCapture(novelTitle, kind, loadFromDisk) {
            _assertKind(kind);
            const entry = disposed ? null : _slot(novelTitle).get(kind);
            if (entry) return entry.removed ? null : _detachedCopy(entry.value);
            const fromDisk = loadFromDisk();
            if (!disposed) _slot(novelTitle).set(kind, { removed: false, value: _detachedCopy(fromDisk) });
            return _detachedCopy(fromDisk);
        },

        writeDoc(novelTitle, kind, value) {
            _assertKind(kind);
            if (disposed) return false;
            _slot(novelTitle).set(kind, { removed: false, value: _detachedCopy(value) });
            return true;
        },

        /** Penghapusan yang tidak boleh dihidupkan lagi oleh pembacaan disk. */
        removeDoc(novelTitle, kind) {
            _assertKind(kind);
            if (disposed) return false;
            _slot(novelTitle).set(kind, { removed: true, value: null });
            return true;
        },

        /** Berapa dokumen yang sudah disentuh. Dipakai diagnosis dan test. */
        size() {
            let n = 0;
            documents.forEach((perKind) => { n += perKind.size; });
            return n;
        },

        /**
         * Buang seluruh perubahan sementara. Tidak ada jalur mana pun yang
         * menggabungkannya ke progres pemain, dan itu memang bukan kelalaian:
         * menggabungkan otomatis berarti preview diam-diam menjadi gameplay.
         */
        dispose() {
            disposed = true;
            documents.clear();
        },

        isDisposed() { return disposed; }
    };
}

module.exports = { createPreviewOverlay, OVERLAY_KINDS };
