// ============================================================================
// Translation Parity: apa yang boleh dan tidak boleh berbeda antara
// `script.json` dan `script.<kode>.json`.
//
// Dipindahkan keluar dari novel-crud.js supaya pemakai kedua bisa memanggilnya
// tanpa ikut menyeret seluruh handler IPC, template hub, dan resolver player.
// novel-crud.js tetap mengekspor kedua fungsi ini apa adanya; pemakai lamanya
// tidak perlu tahu rumahnya pindah.
//
// Modul ini murni: tidak menyentuh disk, tidak memutasi input, dan tidak
// memutuskan apa pun. Ia mengembalikan daftar kalimat kesalahan, dan pemanggil
// yang menentukan mau menolak atau sekadar melapor.
// ============================================================================

// Field yang boleh berbeda antara script.json dan script.<kode>.json.
//
// Semua yang lain WAJIB sama persis dengan dasarnya. Alasannya bukan kerapian:
// runtime memuat berkas terjemahan sebagai naskah utuh, bukan sebagai lapisan
// teks di atas dasar, jadi apa pun yang berbeda di situ benar-benar dijalankan.
// Satu jump yang diubah di berkas terjemahan mengirim pemain bahasa itu ke
// cabang cerita yang lain, dan tidak ada satu pun tempat di editor yang
// menampilkan perbedaan itu.
//
// Editor terjemahan sendiri memang sudah membangun berkasnya dengan meng-clone
// dasar dan hanya menimpa field ini, jadi pemeriksaan ini tak pernah menghalangi
// alur normal. Yang dijaganya adalah berkas hasil suntingan tangan dan impor.
const FIELD_TERJEMAHAN_ENTRI = ['text', 'speaker'];
const FIELD_TERJEMAHAN_OPSI = ['text'];

function _samaIsinya(a, b) {
    if (a === b) return true;
    if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    if (Array.isArray(a)) {
        return a.length === b.length && a.every((nilai, i) => _samaIsinya(nilai, b[i]));
    }
    const kunci = Object.keys(a);
    if (kunci.length !== Object.keys(b).length) return false;
    // Urutan kunci sengaja diabaikan: berkas hasil suntingan tangan sering
    // menuliskannya dengan urutan lain, dan itu bukan perubahan makna.
    return kunci.every(k => Object.prototype.hasOwnProperty.call(b, k) && _samaIsinya(a[k], b[k]));
}

/**
 * Cari field di berkas terjemahan yang menyimpang dari dasar di luar allowlist.
 * Tidak memutasi apa pun; pemanggil yang memutuskan menolak atau melapor.
 */
function lintTranslationFields(base, trans) {
    const errors = [];
    if (!Array.isArray(base) || !Array.isArray(trans)) return errors;

    const jumlah = Math.min(base.length, trans.length);
    for (let i = 0; i < jumlah; i++) {
        const dasar = base[i];
        const terjemahan = trans[i];
        if (!dasar || typeof dasar !== 'object' || !terjemahan || typeof terjemahan !== 'object') continue;

        const semuaKunci = new Set(Object.keys(dasar).concat(Object.keys(terjemahan)));
        for (const kunci of semuaKunci) {
            if (FIELD_TERJEMAHAN_ENTRI.includes(kunci) || kunci === 'choices') continue;
            if (_samaIsinya(dasar[kunci], terjemahan[kunci])) continue;
            errors.push(`Entri #${i}: field "${kunci}" berbeda dari naskah dasar. ` +
                'Terjemahan hanya boleh mengubah teks dan nama pembicara.');
        }

        if (!Array.isArray(dasar.choices) || !Array.isArray(terjemahan.choices)) continue;
        const jumlahOpsi = Math.min(dasar.choices.length, terjemahan.choices.length);
        for (let j = 0; j < jumlahOpsi; j++) {
            const opsiDasar = dasar.choices[j];
            const opsiTerjemahan = terjemahan.choices[j];
            if (!opsiDasar || typeof opsiDasar !== 'object') continue;
            if (!opsiTerjemahan || typeof opsiTerjemahan !== 'object') continue;
            const kunciOpsi = new Set(Object.keys(opsiDasar).concat(Object.keys(opsiTerjemahan)));
            for (const kunci of kunciOpsi) {
                if (FIELD_TERJEMAHAN_OPSI.includes(kunci)) continue;
                if (_samaIsinya(opsiDasar[kunci], opsiTerjemahan[kunci])) continue;
                errors.push(`Entri #${i} opsi #${j}: field "${kunci}" berbeda dari naskah dasar. ` +
                    'Terjemahan hanya boleh mengubah teks pilihannya.');
            }
        }
    }
    return errors;
}

function lintScriptParity(base, trans) {
    const errors = [];
    if (!Array.isArray(trans)) { errors.push('File terjemahan bukan array JSON.'); return errors; }
    if (!Array.isArray(base)) { errors.push('Script dasar bukan array JSON.'); return errors; }
    if (base.length !== trans.length) {
        errors.push(`Jumlah entri beda: dasar ${base.length}, terjemahan ${trans.length}.`);
    }
    const n = Math.min(base.length, trans.length);
    for (let i = 0; i < n; i++) {
        const b = base[i] || {}, t = trans[i] || {};
        if (b.type !== t.type) {
            errors.push(`Entri #${i}: tipe beda (dasar "${b.type}", terjemahan "${t.type}").`);
        }
        if (Array.isArray(b.choices)) {
            const bl = b.choices.length;
            const tl = Array.isArray(t.choices) ? t.choices.length : 0;
            if (bl !== tl) errors.push(`Entri #${i}: jumlah opsi choice beda (dasar ${bl}, terjemahan ${tl}).`);
        }
    }
    return errors;
}

module.exports = {
    FIELD_TERJEMAHAN_ENTRI,
    FIELD_TERJEMAHAN_OPSI,
    lintScriptParity,
    lintTranslationFields
};
