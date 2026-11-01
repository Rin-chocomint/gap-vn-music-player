// ============================================================================
// Chapter Script Reader: satu jalur pembacaan naskah chapter dari disk yang
// mengomposisikan overlay terjemahan C1 (vn-engine/translation-overlay.js) di
// atas sumber. Dipakai bersama oleh gameplay engine, restore save, dan preview
// yang memuat chapter dari disk, supaya ketiganya melihat naskah yang sama untuk
// bahasa yang sama.
//
// Kontrak lengkap ada di KONTRAK-LOCALIZATION-VN.md (VN-05 C2). Ringkasnya:
//
// - Sumber `script.json` SELALU pemilik urutan dan alur. Overlay hanya mengisi
//   text/speaker/choices[].text per entri yang cocok entryId dan segar hash-nya.
// - Overlay disimpan terpisah di `<chapter>/locales/<lang>.overlay.json`, BUKAN
//   di lokasi legacy `script.<lang>.json` (pembaca lama mengira itu array).
// - Overlay hanya dibaca saat bahasa non-default diminta DAN berkasnya ada.
//   Default tetap `script.json`. Modul ini tidak pernah menulis saat membaca.
// - Urutan: baca sumber -> komposisi overlay di atas sumber mentah -> normalisasi
//   hasil komposisi. Normalisasi paling akhir, karena hash overlay dihitung atas
//   bahan sumber MENTAH (C1), jadi komposisi wajib terjadi sebelum normalisasi.
// - Prioritas: default=sumber; non-default dengan overlay=komposisi; non-default
//   tanpa overlay=perilaku legacy (script.<lang>.json lalu script.json).
// - Overlay yang bermasalah (tak terbaca/format/versi/identitas/bahasa) jatuh ke
//   SUMBER dengan diagnosis, TIDAK pernah diam-diam beralih ke legacy yang alurnya
//   mungkin berbeda. Berkas legacy yang ADA tetapi gagal dibaca adalah error
//   pemuatan (perilaku lama dipertahankan), bukan dianggap tidak ada. Sumber yang
//   rusak selalu error pemuatan, bukan naskah kosong.
// ============================================================================

const fs = require('fs');
const path = require('path');
const { resolvePathWithinRoot } = require('./path-utils');
const { normalizeScript } = require('./schema-validator');
const { validateOverlay, composeTranslation } = require('./translation-overlay');

// Aturan kode bahasa yang SUDAH dipakai produk (`_I18N_LANGUAGE_CODE_PATTERN` di
// novel-crud.js, `LANGUAGE_CODE_PATTERN` di rename-executor.js). Bahasa bukan
// komponen path bebas: hanya kode yang lolos pola ini yang boleh jadi nama berkas.
const LANGUAGE_CODE_PATTERN = /^[a-z]{2,5}$/;

const OVERLAY_DIR = 'locales';

function _issue(severity, code, message, extra) {
    return Object.assign({ severity, code, message }, extra || {});
}

function _readJsonArray(fsImpl, filePath) {
    const raw = fsImpl.readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
        const error = new Error('root bukan array');
        error.code = 'ROOT_BUKAN_ARRAY';
        throw error;
    }
    return parsed;
}

/**
 * Baca naskah chapter, komposisikan overlay bila berlaku.
 *
 * @param {object} options
 * @param {string} options.chapterDir folder chapter (sudah diresolusi caller)
 * @param {string} [options.language] kode bahasa aktif, atau 'default'
 * @param {object} [options.fsImpl] fs pengganti untuk test
 * @returns {{ok:boolean, script:(Array|null), provenance:string, lang:string,
 *   issues:Array, overlay:{used:boolean, path?:string, stats?:object}, error?:string}}
 *   `ok:false` ketika naskah yang DIPILIH jalur pemuatan tidak dapat dibaca (sumber
 *   rusak, atau berkas legacy yang ada tetapi gagal dibaca). Overlay yang
 *   bermasalah tetap `ok:true` dengan jatuh ke sumber dan diagnosis.
 */
function readChapterScript(options) {
    const opts = options || {};
    const fsImpl = opts.fsImpl || fs;
    const chapterDir = opts.chapterDir;
    const lang = (opts.language === undefined || opts.language === null)
        ? 'default' : String(opts.language || 'default');
    const issues = [];
    const sourcePath = path.join(chapterDir, 'script.json');

    // Hasil "pakai sumber": dipakai untuk default, bahasa tak dikenal, dan saat
    // overlay/legacy tidak berlaku. Sumber yang rusak selalu error pemuatan.
    function sourceResult(provenance) {
        let source;
        try {
            source = _readJsonArray(fsImpl, sourcePath);
        } catch (error) {
            return { ok: false, script: null, provenance: 'error', lang, issues,
                overlay: { used: false }, error: 'script.json tidak dapat dibaca: ' + error.message };
        }
        return { ok: true, script: normalizeScript(source), provenance, lang,
            issues, overlay: { used: false } };
    }

    // Bahasa default: sumber apa adanya, tanpa menyentuh overlay/legacy sama sekali.
    if (!lang || lang === 'default') return sourceResult('source');

    // Kode bahasa yang tidak didukung produk tidak diperlakukan sebagai path.
    if (!LANGUAGE_CODE_PATTERN.test(lang)) {
        issues.push(_issue('warning', 'LANG_CODE_TIDAK_SAH',
            'Kode bahasa "' + lang + '" tidak dikenal, jadi naskah sumber dipakai.', { lang }));
        return sourceResult('source');
    }

    let overlayPath;
    try {
        overlayPath = resolvePathWithinRoot(chapterDir, OVERLAY_DIR, lang + '.overlay.json');
    } catch (error) {
        // Tidak seharusnya terjadi karena lang sudah lolos pola; dijaga saja.
        issues.push(_issue('warning', 'OVERLAY_PATH_TIDAK_SAH',
            'Lokasi overlay untuk "' + lang + '" tidak dapat dibentuk, jadi naskah sumber dipakai.', { lang }));
        return sourceResult('source');
    }

    if (fsImpl.existsSync(overlayPath)) {
        // Overlay ADA: berkomitmen pada jalur sumber-atau-overlay. Tidak pernah
        // diam-diam beralih ke legacy `script.<lang>.json` yang alurnya mungkin beda.
        // Sumber WAJIB untuk komposisi; sumber rusak tetap error pemuatan.
        let source;
        try {
            source = _readJsonArray(fsImpl, sourcePath);
        } catch (error) {
            return { ok: false, script: null, provenance: 'error', lang, issues,
                overlay: { used: false }, error: 'script.json tidak dapat dibaca: ' + error.message };
        }

        let overlayParsed;
        try {
            overlayParsed = JSON.parse(fsImpl.readFileSync(overlayPath, 'utf-8'));
        } catch (error) {
            issues.push(_issue('error', 'OVERLAY_TIDAK_TERBACA',
                'Overlay "' + lang + '" ada tetapi tidak dapat dibaca (' + error.message +
                '), jadi naskah sumber dipakai.', { lang }));
            return { ok: true, script: normalizeScript(source), provenance: 'source-overlay-unreadable',
                lang, issues, overlay: { used: false, path: overlayPath } };
        }

        // Kode bahasa envelope wajib sama dengan yang diminta. Overlay bahasa lain
        // bukan terjemahan untuk bahasa ini.
        const envelopeLang = (overlayParsed && typeof overlayParsed === 'object' && !Array.isArray(overlayParsed))
            ? overlayParsed.lang : undefined;
        if (envelopeLang !== lang) {
            issues.push(_issue('error', 'OVERLAY_LANG_TIDAK_COCOK',
                'Overlay di ' + OVERLAY_DIR + '/' + lang + '.overlay.json menyebut bahasa "' +
                String(envelopeLang) + '", bukan "' + lang + '", jadi naskah sumber dipakai.', { lang }));
            return { ok: true, script: normalizeScript(source), provenance: 'source-overlay-lang-mismatch',
                lang, issues, overlay: { used: false, path: overlayPath } };
        }

        // Format/versi/struktur envelope yang tidak sah: pakai SUMBER, bukan legacy.
        const envelope = validateOverlay(overlayParsed);
        if (!envelope.usable) {
            envelope.issues.forEach(issue => issues.push(issue));
            return { ok: true, script: normalizeScript(source), provenance: 'source-overlay-invalid',
                lang, issues, overlay: { used: false, path: overlayPath } };
        }

        // Envelope dapat dipakai: komposisi per entri. Missing/stale/invalid/
        // duplikat ditangani C1 per entri (sumber + diagnosis), termasuk ID sumber
        // ambigu yang semua kemunculannya jatuh ke sumber.
        const composed = composeTranslation(source, overlayParsed);
        composed.issues.forEach(issue => issues.push(issue));
        return { ok: true, script: normalizeScript(composed.entries), provenance: 'overlay',
            lang, issues, overlay: { used: true, path: overlayPath, stats: composed.stats } };
    }

    // Tidak ada overlay: pertahankan perilaku legacy, script.<lang>.json lalu sumber.
    let legacyPath;
    try {
        legacyPath = resolvePathWithinRoot(chapterDir, 'script.' + lang + '.json');
    } catch (error) {
        return sourceResult('source');
    }
    if (fsImpl.existsSync(legacyPath)) {
        try {
            const legacy = _readJsonArray(fsImpl, legacyPath);
            return { ok: true, script: normalizeScript(legacy), provenance: 'legacy', lang,
                issues, overlay: { used: false } };
        } catch (error) {
            // Legacy ADA tetapi gagal dibaca. Perilaku lama dipertahankan: ini error
            // pemuatan, bukan dianggap tidak ada lalu diam-diam memakai sumber yang
            // alurnya bisa berbeda dari terjemahan penuh itu.
            return { ok: false, script: null, provenance: 'error', lang, issues,
                overlay: { used: false },
                error: 'script.' + lang + '.json tidak dapat dibaca: ' + error.message };
        }
    }

    return sourceResult('source');
}

// ============================================================================
// Diagnosis pembacaan untuk caller
// ============================================================================
// Reader mengumpulkan `issues` per pemuatan; caller (gameplay/restore/preview)
// yang menyalurkannya ke log produk. Tanpa ini, overlay yang jatuh ke sumber
// (versi asing, bahasa envelope salah, berkas rusak) membuat teks sumber muncul
// tanpa sebab yang bisa ditemukan kreator. Satu ringkasan per pemuatan, BUKAN per
// baris: issues sudah diagregasi reader, helper ini cuma memilih yang perlu
// disuarakan lalu merangkainya jadi kalimat beserta tingkat lognya.
//
// Mengembalikan daftar {level, message}. Kosong untuk pemuatan default atau legacy
// yang bersih, supaya novel yang memang tidak punya terjemahan bahasa itu tidak
// membanjiri log.
function summarizeReaderDiagnostics(read) {
    if (!read || !read.lang || read.lang === 'default') return [];
    const overlay = read.overlay || {};
    if (overlay.used && overlay.stats) {
        const s = overlay.stats;
        return [{ level: 'log',
            message: 'Overlay terjemahan "' + read.lang + '" dipakai (valid ' + s.valid +
                ', stale ' + s.stale + ', missing ' + s.missing + ', invalid ' + s.invalid + ').' }];
    }
    // Overlay tidak jadi dipakai dan teks sumber tampil. Yang paling perlu
    // disuarakan adalah error (envelope ditolak, bahasa/versi/format salah, berkas
    // gagal dibaca); kalau cuma peringatan (mis. kode bahasa tak dikenal) tetap
    // disebut sekali supaya kreator tahu kenapa terjemahannya tidak muncul.
    const issues = read.issues || [];
    const pick = issues.find(i => i && i.severity === 'error') ||
        issues.find(i => i && i.severity === 'warning');
    if (!pick) return [];
    return [{ level: 'warn',
        message: 'Overlay terjemahan "' + read.lang +
            '" tidak dipakai, naskah sumber ditampilkan: ' + pick.message }];
}

module.exports = {
    LANGUAGE_CODE_PATTERN,
    OVERLAY_DIR,
    readChapterScript,
    summarizeReaderDiagnostics
};
