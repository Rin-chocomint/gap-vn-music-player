// ============================================================================
// Translation Exchange: pertukaran terjemahan berbasis entryId. Dari naskah
// SUMBER ber-id ia menyiapkan bahan yang bisa disunting penerjemah (export),
// memeriksa hasil yang dikembalikan sebelum dinyatakan siap (import), dan
// merencanakan konversi berkas terjemahan legacy yang sejajar menjadi overlay C1
// (planLegacyConversion). Kontraknya ada di KONTRAK-LOCALIZATION-VN.md (VN-05 C3).
//
// Modul ini MURNI, sama seperti C1: tidak menyentuh disk, tidak memutasi input,
// tidak membuat entryId, dan tidak memasang apa pun ke locales. Hasilnya memakai
// FORMAT OVERLAY C1 apa adanya (overlayFormatVersion + records ber-entryId +
// sourceHash), bukan format paralel baru. Yang belum ada dan memang bukan paket
// ini: writer filesystem, IPC, UI, penerbit entryId, dan perubahan reader C2.
//
// Pembagian kerjanya: hash, bentuk record, dan komposisi dipinjam dari C1; parity
// dan allowlist dari translation-parity; identitas dari story-identity. Modul ini
// hanya merangkai ketiganya untuk tiga pertanyaan di atas, bukan menyalin ulang
// logikanya.
// ============================================================================

const storyIdentity = require('./story-identity');
const translationParity = require('./translation-parity');
const translationOverlay = require('./translation-overlay');
const schemaValidator = require('./schema-validator');

const { ENTRY_ID_FIELD, ENTRY_ID_PATTERN, validateScriptIdentity } = storyIdentity;
const { FIELD_TERJEMAHAN_ENTRI, FIELD_TERJEMAHAN_OPSI,
    lintScriptParity, lintTranslationFields } = translationParity;
const { OVERLAY_FORMAT_VERSION, sourceEntryHash,
    validateOverlay, composeTranslation } = translationOverlay;
// Validator BENTUK naskah produk. Parity cuma membandingkan sebagian field, jadi
// ia tidak membuktikan dokumen sumber/legacy berbentuk sah (opsi [null], choices
// bukan array, kondisi rusak). Validasi bentuk masuk sebelum menyusun kandidat,
// bukan digantikan parity.
const { validateScript } = schemaValidator;

// Aturan kode bahasa yang SUDAH dipakai produk (`_I18N_LANGUAGE_CODE_PATTERN` di
// novel-crud.js, `LANGUAGE_CODE_PATTERN` di rename-executor.js dan
// chapter-script-reader.js). Bahasa bukan field bebas: C3 memakai aturan yang
// sama, bukan aturan baru yang diam-diam melebarkan apa yang diterima.
const LANGUAGE_CODE_PATTERN = /^[a-z]{2,5}$/;

function _own(object, key) {
    return Object.prototype.hasOwnProperty.call(object, key);
}

function _reporter(issues) {
    return (severity, code, message, extra) => {
        issues.push(Object.assign({ severity, code, message }, extra || {}));
    };
}

// Entri yang tidak membawa bahan terjemahan (jump, phase, set_var) tidak punya
// yang bisa diekspor atau dikonversi: tidak ada text/speaker dan tidak ada
// pilihan. Sama persis dengan yang C1 anggap tak perlu dibunyikan missing.
function _hasTranslatable(entry) {
    if (_own(entry, 'text') || _own(entry, 'speaker')) return true;
    return _own(entry, 'choices') && Array.isArray(entry.choices) && entry.choices.length > 0;
}

// entryId sumber yang dipakai lebih dari satu entri. Id ambigu tidak punya pemilik
// tunggal, jadi tidak bisa jadi bahan ekspor maupun sasaran konversi. Dihitung di
// muka, seperti composeTranslation, supaya entri pertama tidak terlanjur diproses.
function _ambiguousSourceIds(sourceArray) {
    const counts = new Map();
    sourceArray.forEach((entry) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return;
        const id = entry[ENTRY_ID_FIELD];
        if (typeof id === 'string' && ENTRY_ID_PATTERN.test(id)) {
            counts.set(id, (counts.get(id) || 0) + 1);
        }
    });
    const out = new Set();
    for (const [id, n] of counts) if (n > 1) out.add(id);
    return out;
}

// Record overlay dari entri sumber + sumber teksnya. `sourceText` boleh entri yang
// berbeda (dokumen legacy) selama posisinya sejajar; untuk ekspor murni ia sama
// dengan `sourceEntry`. entryId dan sourceHash SELALU dari sumber; hanya field
// allowlist yang dipungut dari sumber teks. Nilai string disalin apa adanya (own
// property, jadi "" yang disengaja ikut utuh), dan objek pilihan dibangun baru
// supaya keluaran tidak pernah berbagi referensi nested dengan input.
function _buildRecord(sourceEntry, entryId, sourceText) {
    const record = { entryId, sourceHash: sourceEntryHash(sourceEntry) };
    const from = (sourceText && typeof sourceText === 'object' && !Array.isArray(sourceText))
        ? sourceText : {};
    for (const field of FIELD_TERJEMAHAN_ENTRI) {
        if (_own(from, field) && typeof from[field] === 'string') record[field] = from[field];
    }
    if (_own(sourceEntry, 'choices') && Array.isArray(sourceEntry.choices)) {
        const fromChoices = Array.isArray(from.choices) ? from.choices : [];
        // Jumlah slot mengikuti pilihan SUMBER: itu yang menjaga urutan pemetaan
        // tetap sama saat diimpor. Teks diambil posisional dari sumber teks.
        record.choices = sourceEntry.choices.map((_option, i) => {
            const slot = {};
            const opt = fromChoices[i];
            if (opt && typeof opt === 'object' && !Array.isArray(opt)) {
                for (const field of FIELD_TERJEMAHAN_OPSI) {
                    if (_own(opt, field) && typeof opt[field] === 'string') slot[field] = opt[field];
                }
            }
            return slot;
        });
    }
    return record;
}

// Field terjemahan (text/speaker/choices[].text) yang HADIR tetapi bukan string.
// validateScript tidak menutup ini (teks bukan field yang diperiksanya) dan
// _buildRecord cuma menyalin string, jadi nilai rusak akan hilang tanpa suara.
// Dilaporkan berlokasi supaya bukan dibuang diam-diam untuk terlihat sah.
function _translationFieldTypeIssues(entry, index, report, code, context) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
    let bad = false;
    for (const field of FIELD_TERJEMAHAN_ENTRI) {
        if (_own(entry, field) && typeof entry[field] !== 'string') {
            report('error', code,
                context + ' nomor ' + index + ' mengisi "' + field + '" dengan nilai yang bukan teks.',
                { index, field });
            bad = true;
        }
    }
    if (_own(entry, 'choices') && Array.isArray(entry.choices)) {
        entry.choices.forEach((opt, optionIndex) => {
            if (!opt || typeof opt !== 'object' || Array.isArray(opt)) return;
            for (const field of FIELD_TERJEMAHAN_OPSI) {
                if (_own(opt, field) && typeof opt[field] !== 'string') {
                    report('error', code,
                        context + ' nomor ' + index + ' opsi nomor ' + optionIndex +
                        ' mengisi "' + field + '" dengan nilai yang bukan teks.',
                        { index, field: 'choices[' + optionIndex + '].' + field });
                    bad = true;
                }
            }
        });
    }
    return bad;
}

// ============================================================================
// 1. EKSPOR BAHAN
// Dari sumber ber-id menghasilkan overlay C1 yang sudah berisi entryId, sourceHash,
// dan teks sumber sebagai titik awal yang disunting penerjemah. Entri non-translatable
// dilewati (tak ada yang diterjemahkan). ID sumber rusak/ambigu, atau entri
// translatable tanpa id sah, membuat ekspor TIDAK dinyatakan siap: tidak ada id
// yang diterbitkan otomatis dan tidak ada pencocokan lewat teks.
// ============================================================================

/**
 * @param {Array} sourceArray isi script.json sumber (idealnya sudah ber-entryId)
 * @param {{lang?:string}} [options] kode bahasa target ekspor
 * @returns {{ready:boolean, lang:(string|null),
 *   overlay:({overlayFormatVersion:number, lang:(string|null), records:Array}|null),
 *   issues:Array, stats:object}}
 *   `ready` berarti bahan siap diserahkan ke penerjemah; ia tidak menyembunyikan
 *   isi diagnosis. Overlay tetap dikembalikan walau belum siap, untuk ditinjau.
 */
function exportTranslationMaterial(sourceArray, options) {
    const opts = options || {};
    const issues = [];
    const report = _reporter(issues);
    const stats = { exported: 0, skippedNoTranslatable: 0, blockedNoId: 0, blockedAmbiguous: 0, blockedBadField: 0 };

    const lang = (typeof opts.lang === 'string') ? opts.lang : null;
    let langOk = true;
    if (!lang || !LANGUAGE_CODE_PATTERN.test(lang)) {
        report('error', 'EXPORT_LANG_TIDAK_SAH',
            'Kode bahasa target ekspor tidak sah menurut aturan produk (dua sampai lima huruf kecil).',
            { field: 'lang' });
        langOk = false;
    }

    const identity = validateScriptIdentity(sourceArray);
    identity.issues.forEach(issue => issues.push(issue));

    if (!Array.isArray(sourceArray)) {
        return { ready: false, lang, overlay: null, issues, stats };
    }

    const ambiguousSourceIds = _ambiguousSourceIds(sourceArray);
    const records = [];

    sourceArray.forEach((entry, index) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
            // Bentuk entri sudah dilaporkan validateScriptIdentity sebagai error;
            // cukup lewati di sini supaya tidak jadi record.
            return;
        }
        if (!_hasTranslatable(entry)) {
            stats.skippedNoTranslatable++;
            return;
        }
        const entryId = entry[ENTRY_ID_FIELD];
        if (typeof entryId !== 'string' || !ENTRY_ID_PATTERN.test(entryId)) {
            report('error', 'EXPORT_ENTRI_TANPA_ID',
                'Entri nomor ' + index + ' membawa teks untuk diterjemahkan tetapi belum ber-entryId sah, ' +
                'jadi tidak dapat diekspor tanpa menerbitkan identitas lebih dulu.',
                { index, field: ENTRY_ID_FIELD });
            stats.blockedNoId++;
            return;
        }
        if (ambiguousSourceIds.has(entryId)) {
            report('error', 'EXPORT_ENTRI_ID_AMBIGU',
                'Entri nomor ' + index + ' memakai entryId "' + entryId + '" yang dipakai lebih dari satu ' +
                'entri sumber, jadi bahan terjemahannya tidak punya pemetaan tunggal.',
                { index, field: ENTRY_ID_FIELD, entryId });
            stats.blockedAmbiguous++;
            return;
        }
        // Field teks sumber yang rusak (bukan string) akan diam-diam dibuang oleh
        // _buildRecord. Dilaporkan dan menahan "ready", bukan dibiarkan lewat.
        if (_translationFieldTypeIssues(entry, index, report,
            'EXPORT_FIELD_SUMBER_SALAH_BENTUK', 'Entri sumber')) {
            stats.blockedBadField++;
        }
        records.push(_buildRecord(entry, entryId, entry));
        stats.exported++;
    });

    // identity.valid sudah menutup id duplikat/rusak (error). blockedNoId dan
    // blockedBadField terpisah karena keduanya cuma warning/absen di validator lain,
    // tetapi untuk EKSPOR jadi pemblokir: bahannya tak punya kunci pemetaan atau
    // teksnya hilang diam-diam.
    const ready = langOk && identity.valid &&
        stats.blockedNoId === 0 && stats.blockedAmbiguous === 0 && stats.blockedBadField === 0;
    const overlay = { overlayFormatVersion: OVERLAY_FORMAT_VERSION, lang, records };
    return { ready, lang, overlay, issues, stats };
}

// ============================================================================
// 2. IMPOR / VALIDASI HASIL PENERJEMAH
// Memeriksa envelope, bahasa yang diminta, id, hash, tipe field, dan allowlist
// SEBELUM menyatakan kandidat siap. Tambahan jump/condition/command atau field
// extension pada record adalah upaya perubahan cerita: C1 memang mengabaikannya
// saat komposisi, tetapi mengabaikan DIAM-DIAM berarti penerjemah tak pernah tahu
// kirimannya ditolak. Jadi field asing ditolak dengan lokasi. Kesegaran
// (stale/missing/orphan) dipisah dari validitas format: dilaporkan lewat stats,
// tidak melipat seluruh diagnosis jadi satu boolean.
// ============================================================================

const _ENVELOPE_ALLOWED_KEYS = new Set(['overlayFormatVersion', 'lang', 'records']);
const _RECORD_ALLOWED_KEYS = new Set([ENTRY_ID_FIELD, 'sourceHash', ...FIELD_TERJEMAHAN_ENTRI, 'choices']);
const _OPTION_ALLOWED_KEYS = new Set(FIELD_TERJEMAHAN_OPSI);

// Deteksi field di luar allowlist pada ENVELOPE, record, dan pilihannya. Membaca
// overlay apa adanya (tidak memutasi). Own key JSON `__proto__` ikut Object.keys
// karena lahir dari JSON.parse sebagai properti data, jadi ia TERLIHAT di sini
// (tidak lenyap) dan dilaporkan asing, bukan diam-diam mengubah prototype. Field
// asing di tingkat envelope (mis. `command`) pun tidak dieksekusi, tetapi menerima
// diam-diam lalu membuangnya adalah kebalikan dari kontrak field asing.
function _foreignFieldIssues(overlay, report) {
    if (!overlay || typeof overlay !== 'object' || Array.isArray(overlay)) {
        return false;   // bentuk envelope ditangani validateOverlay
    }
    let foreign = false;
    for (const key of Object.keys(overlay)) {
        if (!_ENVELOPE_ALLOWED_KEYS.has(key)) {
            report('error', 'ENVELOPE_FIELD_ASING',
                'Envelope overlay membawa field "' + key + '" yang bukan bagian format C1 ' +
                '(hanya overlayFormatVersion, lang, dan records).', { field: key });
            foreign = true;
        }
    }
    if (!Array.isArray(overlay.records)) return foreign;
    overlay.records.forEach((record, index) => {
        if (!record || typeof record !== 'object' || Array.isArray(record)) return;
        const entryId = (typeof record[ENTRY_ID_FIELD] === 'string') ? record[ENTRY_ID_FIELD] : undefined;
        const located = entryId ? { entryId } : {};
        for (const key of Object.keys(record)) {
            if (!_RECORD_ALLOWED_KEYS.has(key)) {
                report('error', 'RECORD_FIELD_ASING',
                    'Record terjemahan nomor ' + index + ' membawa field "' + key +
                    '" yang bukan teks terjemahan. Terjemahan tidak boleh mengubah alur, kondisi, ' +
                    'aset, atau field extension cerita.',
                    Object.assign({ index, field: key }, located));
                foreign = true;
            }
        }
        if (Array.isArray(record.choices)) {
            record.choices.forEach((opt, optionIndex) => {
                if (!opt || typeof opt !== 'object' || Array.isArray(opt)) return;
                for (const key of Object.keys(opt)) {
                    if (!_OPTION_ALLOWED_KEYS.has(key)) {
                        report('error', 'RECORD_OPSI_FIELD_ASING',
                            'Record terjemahan nomor ' + index + ' opsi nomor ' + optionIndex +
                            ' membawa field "' + key + '" yang bukan teks pilihan.',
                            Object.assign({ index, field: 'choices[' + optionIndex + '].' + key }, located));
                        foreign = true;
                    }
                }
            });
        }
    });
    return foreign;
}

/**
 * @param {Array} sourceArray isi script.json sumber
 * @param {*} overlay envelope hasil penerjemah
 * @param {{lang?:string}} [options] kode bahasa yang diminta
 * @returns {{ready:boolean, lang:(string|null), requestedLang:(string|null),
 *   langMatch:boolean, formatValid:boolean,
 *   stats:object, records:Array, orphans:Array, issues:Array}}
 *   `ready` = format sah DAN bahasa cocok; ia TIDAK menilai kesegaran. Periksa
 *   `stats` (stale/missing/invalid/orphan) untuk kelengkapan terjemahannya.
 */
function importTranslation(sourceArray, overlay, options) {
    const opts = options || {};
    const issues = [];
    const report = _reporter(issues);

    const requestedLang = (typeof opts.lang === 'string') ? opts.lang : null;
    let langOk = true;
    if (!requestedLang || !LANGUAGE_CODE_PATTERN.test(requestedLang)) {
        report('error', 'IMPORT_LANG_TIDAK_SAH',
            'Bahasa yang diminta untuk impor tidak sah menurut aturan produk.', { field: 'lang' });
        langOk = false;
    }

    // validateOverlay dipakai untuk versi/id/hash/tipe field dan untuk mengetahui
    // usable + bahasa envelope. Issue-nya TIDAK di-push di sini: composeTranslation
    // di bawah memanggil validateOverlay lagi dan sudah meneruskannya, jadi cukup
    // satu salinan yang sampai ke caller.
    const overlayResult = validateOverlay(overlay);

    let langMatch = false;
    if (langOk) {
        if (overlayResult.lang === requestedLang) {
            langMatch = true;
        } else {
            report('error', 'IMPORT_LANG_TIDAK_COCOK',
                'Overlay menyebut bahasa "' + String(overlayResult.lang) + '", bukan "' + requestedLang +
                '" yang diminta.', { field: 'lang' });
        }
    }

    const foreign = _foreignFieldIssues(overlay, report);

    // Kesegaran lewat komposisi C1: hash kiriman TIDAK dihitung ulang terhadap
    // sumber, jadi terjemahan basi tetap terbaca stale (bukan dibuat seolah segar).
    // Missing/stale/invalid/orphan dilaporkan dan fallback sumber dipertahankan.
    const composed = composeTranslation(sourceArray, overlay);
    composed.issues.forEach(issue => issues.push(issue));

    // Error format record (bentuk/hash/id/versi) datang dari validateOverlay. Kalau
    // ada, formatnya belum sah, terpisah dari sekadar stale/missing.
    const recordErrors = overlayResult.issues.some(issue => issue.severity === 'error');
    const formatValid = overlayResult.usable && !foreign && !recordErrors;
    // Kandidat "siap" butuh format sah, bahasa cocok, DAN sumber yang bisa diproses:
    // `composed.ok` = envelope usable + identitas sumber sah. Hash dicek terhadap
    // sumber ini, jadi sumber yang rusak/ber-id bentrok membuat kandidat tak
    // dapat divalidasi. Kesegaran (stale/missing/orphan) sengaja TIDAK ikut ke
    // sini; itu dibaca dari `stats`, supaya satu boolean tidak menelan diagnosis.
    const ready = langOk && langMatch && formatValid && composed.ok;

    return {
        ready,
        lang: overlayResult.lang,
        requestedLang,
        langMatch,
        formatValid,
        stats: composed.stats,
        records: composed.records,
        orphans: composed.orphans,
        issues
    };
}

// ============================================================================
// 3. KONVERSI LEGACY -> OVERLAY C1
// Dari berkas terjemahan legacy (array sejajar `script.<lang>.json`) menyusun
// RENCANA overlay C1. Sumber wajib ber-id sah. Struktur, parity, dan allowlist
// diperiksa atas sumber/terjemahan LENGKAP sebelum record apa pun disusun.
//
// Yang penting dan gampang salah: hash record dihitung dari sumber SEKARANG, jadi
// kita tidak punya bukti bahwa teks legacy ini memang untuk sumber ini. Riwayat
// pergeserannya sudah tak berbekas. Karena itu hasil konversi SELALU berstatus
// `unverified` dan wajib ditinjau manusia sebelum writer kelak memasangnya. Jumlah
// entri yang sama BUKAN bukti alignment historis. Dokumen tanpa id terjemahan cuma
// dicocokkan posisional, dan itu pun hanya bila strukturnya sejajar. Id terjemahan
// yang ada tapi beda, setengah ber-id, atau duplikat MENGGAGALKAN rencana, tidak
// diabaikan. Modul ini tidak menghapus legacy dan tidak memasang apa pun.
// ============================================================================

// Proyeksi tanpa entryId, untuk membandingkan field cerita. entryId adalah
// identitas, bukan konten cerita, dan dokumen legacy lahir sebelum identitas ada;
// membandingkannya sebagai field biasa akan salah menuduh "field entryId berbeda"
// padahal itu memang keadaan wajar. Identitasnya diperiksa terpisah di
// _analyzeLegacyIds. Salinan dangkal, dipakai hanya untuk lint (read-only), lalu
// dibuang. Own key `__proto__` dipasang lewat defineProperty agar tidak menyentuh
// prototype dan tetap ikut dibandingkan.
function _withoutEntryId(entry) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
    const copy = {};
    for (const key of Object.keys(entry)) {
        if (key === ENTRY_ID_FIELD) continue;
        if (key === '__proto__') {
            Object.defineProperty(copy, '__proto__',
                { value: entry[key], enumerable: true, writable: true, configurable: true });
        } else {
            copy[key] = entry[key];
        }
    }
    return copy;
}

function _stripEntryIds(arr) {
    return Array.isArray(arr) ? arr.map(_withoutEntryId) : arr;
}

// Periksa id pada dokumen TERJEMAHAN. Legacy biasanya tidak ber-id (positional).
// Kalau justru ber-id, id itu tidak boleh diabaikan: beda dari sumber, setengah
// ber-id, atau duplikat semuanya menandakan pemetaan yang tidak cocok.
function _analyzeLegacyIds(sourceArray, legacyArray, report) {
    const n = Math.min(sourceArray.length, legacyArray.length);
    const seen = new Map();
    let withId = 0;
    let ok = true;

    for (let i = 0; i < n; i++) {
        const legacyEntry = legacyArray[i];
        if (!legacyEntry || typeof legacyEntry !== 'object' || Array.isArray(legacyEntry)) continue;
        // Field yang benar-benar tidak ada ATAU bernilai undefined dianggap "belum
        // ber-id" (posisional). Kebijakan undefined dinyatakan khusus untuk API
        // in-memory: JSON tidak pernah menghasilkannya, jadi setara dengan absen.
        if (!_own(legacyEntry, ENTRY_ID_FIELD)) continue;
        const id = legacyEntry[ENTRY_ID_FIELD];
        if (id === undefined) continue;
        // Nilai yang HADIR tetapi bukan string (termasuk null) bukan "belum ber-id".
        // Kontrak identitas (VN-05 A) menyatakan nilai bukan-string bisa milik data
        // lain, jadi tidak boleh diam-diam dianggap absen lalu ditimpa id sumber.
        if (typeof id !== 'string') {
            report('error', 'KONVERSI_ID_TERJEMAHAN_MILIK_LAIN',
                'Entri terjemahan nomor ' + i + ' memakai field entryId untuk nilai yang bukan teks, ' +
                'jadi tidak dapat dianggap belum ber-identitas.', { index: i, field: ENTRY_ID_FIELD });
            ok = false;
            continue;
        }
        withId++;

        if (seen.has(id)) {
            report('error', 'KONVERSI_ID_TERJEMAHAN_DUPLIKAT',
                'Dokumen terjemahan memakai entryId "' + String(id) + '" di entri nomor ' + i +
                ' dan nomor ' + seen.get(id) + '.', { index: i, field: ENTRY_ID_FIELD });
            ok = false;
        } else {
            seen.set(id, i);
        }

        const sourceEntry = sourceArray[i];
        const sourceId = (sourceEntry && typeof sourceEntry === 'object' && !Array.isArray(sourceEntry))
            ? sourceEntry[ENTRY_ID_FIELD] : undefined;
        if (id !== sourceId) {
            report('error', 'KONVERSI_ID_TERJEMAHAN_BERBEDA',
                'Entri terjemahan nomor ' + i + ' memakai entryId "' + String(id) +
                '" yang berbeda dari entryId sumber "' + String(sourceId) + '" pada posisi yang sama.',
                { index: i, field: ENTRY_ID_FIELD });
            ok = false;
        }
    }

    if (withId > 0 && withId < n) {
        report('error', 'KONVERSI_TERJEMAHAN_SETENGAH_BER_ID',
            'Dokumen terjemahan hanya memberi entryId pada sebagian entri (' + withId + ' dari ' + n +
            '), jadi pemetaannya tidak konsisten dan tidak dapat dipercaya.', { field: ENTRY_ID_FIELD });
        ok = false;
    }

    return { ok, matching: withId === 0 ? 'positional' : 'explicit-id' };
}

/**
 * @param {Array} sourceArray isi script.json sumber (wajib ber-entryId sah)
 * @param {Array} legacyArray isi `script.<lang>.json` legacy yang sejajar
 * @param {{lang?:string}} [options] kode bahasa terjemahan legacy
 * @returns {{ok:boolean, lang:(string|null), status:('unverified'|'rejected'),
 *   matching:('positional'|'explicit-id'|null), requiresHumanReview:boolean,
 *   overlay:({overlayFormatVersion:number, lang:(string|null), records:Array}|null),
 *   records:Array<{index:number, entryId:string, status:string}>,
 *   issues:Array, stats:object}}
 *   `status` tidak pernah `verified`: konversi yang lolos struktur tetap
 *   `unverified` dan `requiresHumanReview`.
 */
function planLegacyConversion(sourceArray, legacyArray, options) {
    const opts = options || {};
    const issues = [];
    const report = _reporter(issues);
    const stats = { converted: 0, skippedNoTranslatable: 0, sourceWithoutId: 0 };

    const requestedLang = (typeof opts.lang === 'string') ? opts.lang : null;
    let langOk = true;
    if (!requestedLang || !LANGUAGE_CODE_PATTERN.test(requestedLang)) {
        report('error', 'KONVERSI_LANG_TIDAK_SAH',
            'Kode bahasa terjemahan legacy tidak sah menurut aturan produk.', { field: 'lang' });
        langOk = false;
    }

    // Sumber wajib ber-id sah: identitas yang error (duplikat/rusak/bukan array)
    // membatalkan rencana sejak awal.
    const identity = validateScriptIdentity(sourceArray);
    identity.issues.forEach(issue => issues.push(issue));

    // Validasi BENTUK dokumen dengan validator produk, SEBELUM menyusun kandidat.
    // Parity cuma membandingkan sebagian field; ia tidak membuktikan dokumen
    // berbentuk sah (opsi [null], choices bukan array, kondisi rusak). Warning
    // yang sah dipertahankan; hanya error yang menahan konversi.
    const sourceShape = validateScript(sourceArray);
    const legacyShape = validateScript(legacyArray);
    sourceShape.issues.forEach(issue => issues.push(Object.assign({ doc: 'source' }, issue)));
    legacyShape.issues.forEach(issue => issues.push(Object.assign({ doc: 'translation' }, issue)));

    // Field teks yang rusak tidak ditutup validator di atas; diperiksa terpisah agar
    // tidak hilang diam-diam saat _buildRecord hanya menyalin string.
    let fieldTypeBad = false;
    if (Array.isArray(sourceArray)) {
        sourceArray.forEach((entry, index) => {
            if (_translationFieldTypeIssues(entry, index, report,
                'KONVERSI_FIELD_SUMBER_SALAH_BENTUK', 'Entri sumber')) fieldTypeBad = true;
        });
    }
    if (Array.isArray(legacyArray)) {
        legacyArray.forEach((entry, index) => {
            if (_translationFieldTypeIssues(entry, index, report,
                'KONVERSI_FIELD_TERJEMAHAN_SALAH_BENTUK', 'Entri terjemahan')) fieldTypeBad = true;
        });
    }

    // Parity dan allowlist atas dokumen LENGKAP. Pakai modul parity produk.
    // Allowlist dibandingkan atas proyeksi tanpa entryId (lihat _withoutEntryId);
    // parity tidak melihat entryId jadi tak perlu dilucuti.
    const parityErrors = lintScriptParity(sourceArray, legacyArray);
    const allowlistErrors = lintTranslationFields(_stripEntryIds(sourceArray), _stripEntryIds(legacyArray));
    parityErrors.forEach(msg => report('error', 'KONVERSI_PARITY', msg));
    allowlistErrors.forEach(msg => report('error', 'KONVERSI_ALLOWLIST', msg));

    const structureOk = Array.isArray(sourceArray) && Array.isArray(legacyArray) &&
        sourceShape.valid && legacyShape.valid && !fieldTypeBad &&
        parityErrors.length === 0 && allowlistErrors.length === 0;

    const idAnalysis = structureOk
        ? _analyzeLegacyIds(sourceArray, legacyArray, report)
        : { ok: false, matching: null };

    const records = [];
    const planRecords = [];
    if (structureOk) {
        sourceArray.forEach((entry, index) => {
            if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return;
            if (!_hasTranslatable(entry)) { stats.skippedNoTranslatable++; return; }
            const entryId = entry[ENTRY_ID_FIELD];
            if (typeof entryId !== 'string' || !ENTRY_ID_PATTERN.test(entryId)) {
                report('error', 'KONVERSI_SUMBER_TANPA_ID',
                    'Entri sumber nomor ' + index + ' membawa teks tetapi belum ber-entryId sah, ' +
                    'jadi konversi legacy tidak dapat memetakannya.', { index, field: ENTRY_ID_FIELD });
                stats.sourceWithoutId++;
                return;
            }
            records.push(_buildRecord(entry, entryId, legacyArray[index]));
            planRecords.push({ index, entryId, status: 'converted' });
            stats.converted++;
        });
    }

    const ok = langOk && structureOk && identity.valid &&
        idAnalysis.ok && stats.sourceWithoutId === 0;

    if (!ok) {
        return { ok: false, lang: requestedLang, status: 'rejected', matching: idAnalysis.matching,
            requiresHumanReview: true, overlay: null, records: planRecords, issues, stats };
    }

    report('warning', 'KONVERSI_UNVERIFIED',
        'Konversi legacy "' + requestedLang + '" tersusun secara ' +
        (idAnalysis.matching === 'explicit-id' ? 'id eksplisit' : 'posisional') +
        ', tetapi kesegarannya terhadap sumber tidak dapat dibuktikan dari berkas lama. ' +
        'Tandai sebagai perlu ditinjau manusia sebelum writer memasangnya.', { lang: requestedLang });

    const overlay = { overlayFormatVersion: OVERLAY_FORMAT_VERSION, lang: requestedLang, records };
    return { ok: true, lang: requestedLang, status: 'unverified', matching: idAnalysis.matching,
        requiresHumanReview: true, overlay, records: planRecords, issues, stats };
}

module.exports = {
    LANGUAGE_CODE_PATTERN,
    exportTranslationMaterial,
    importTranslation,
    planLegacyConversion
};
