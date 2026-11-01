// ============================================================================
// Translation Overlay: mencocokkan terjemahan ke naskah sumber lewat entryId,
// bukan lewat posisi. Kontraknya ada di KONTRAK-LOCALIZATION-VN.md (VN-05 C1).
//
// Modul ini MURNI dan belum tersambung ke runtime, editor, loader, atau disk.
// Ia tidak menyentuh berkas, tidak memutasi apa pun yang diberikan kepadanya,
// tidak membuat entryId, dan tidak menulis format baru ke mana pun. Yang
// dikerjakannya cuma: dari naskah SUMBER (yang menentukan urutan, alur, kondisi,
// jump, aset, dan seluruh field nonterjemahan) ditambah OVERLAY terjemahan,
// menyusun naskah terkomposisi di mana hanya text/speaker/choices[].text yang
// berasal dari terjemahan. Semua yang lain tetap milik sumber.
//
// Legacy `script.<lang>.json` tidak disentuh dan tidak dibaca di sini. Format
// overlay ini masih USULAN; penyambungannya (loader/editor) dan jalur migrasi
// dari legacy adalah pekerjaan C2.
// ============================================================================

const storyIdentity = require('./story-identity');
const translationParity = require('./translation-parity');

const { ENTRY_ID_FIELD, ENTRY_ID_PATTERN, contentRevision, validateScriptIdentity } = storyIdentity;
// Allowlist terjemahan diambil dari produk, bukan diulang di sini: apa yang boleh
// berbeda antara sumber dan terjemahan sudah dijaga translation-parity.js.
const { FIELD_TERJEMAHAN_ENTRI, FIELD_TERJEMAHAN_OPSI } = translationParity;

// ============================================================================
// 1. FORMAT OVERLAY
// Envelope berversi, terpisah dari lokasi legacy. Pembaca lama membaca
// `script.<lang>.json` sebagai array naskah; menaruh envelope objek di sana akan
// membuat pembaca itu melihat "bukan array". Karena itu format ini TIDAK memakai
// lokasi tersebut. Lokasi fisiknya ditetapkan C2 saat wiring disetujui.
// ============================================================================

const OVERLAY_FORMAT_VERSION = 1;
const SOURCE_HASH_PATTERN = /^sha256-[0-9a-f]{64}$/;

// ============================================================================
// 2. HASH BAHAN SUMBER
// Menjawab satu pertanyaan: "apakah bahan yang DITERJEMAHKAN sudah berubah?"
// Bukan "apakah byte berkasnya berubah" (itu revisi disk untuk gerbang tulis,
// jangan disamakan) dan bukan "apakah ceritanya berubah" (itu contentRevision
// seluruh chapter). Yang masuk hanya bahan terjemahan DAN susunan pilihan:
//
// - text dan speaker sumber: kalau berubah, terjemahannya untuk teks yang lama,
// - choices sumber SELURUHNYA (teks pilihan DAN field nonteks seperti target):
//   choice belum punya id sendiri, jadi pencocokannya di dalam satu entri masih
//   posisional. Memasukkan susunan dan field pembeda pilihan ke hash membuat
//   penyisipan, penghapusan, pengurutan ulang, atau pengubahan target PASTI
//   menjadikan terjemahannya stale, bukan teksnya dipasang ke opsi yang salah.
//
// Yang sengaja TIDAK masuk: field entri nonterjemahan di luar choices (jump,
// condition, background, field extension) dan POSISI entri di chapter. Itulah
// yang membuat urutan sumber boleh berubah dan field nonteks boleh disunting
// tanpa menandai terjemahannya basi. Kekebalan terhadap indentasi dan urutan key
// JSON datang dari proyeksi kanonik contentRevision() yang dipakai ulang di sini.
// ============================================================================

function _own(object, key) {
    return Object.prototype.hasOwnProperty.call(object, key);
}

// Entri yang memang tidak membawa bahan terjemahan (mis. jump, phase, set_var)
// tidak perlu dibunyikan "belum diterjemahkan": tidak ada yang bisa dikerjakan
// penerjemah di situ. Statusnya tetap dihitung, hanya peringatannya ditahan.
function _hasTranslatable(entry) {
    if (_own(entry, 'text') || _own(entry, 'speaker')) return true;
    return _own(entry, 'choices') && Array.isArray(entry.choices) && entry.choices.length > 0;
}

/**
 * @param {object} entry entri sumber, TIDAK dimutasi
 * @returns {string|null} `sha256-...`, atau null bila entry bukan objek entri
 */
function sourceEntryHash(entry) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
    // Bahan dikumpulkan apa adanya lalu diserahkan ke contentRevision(), yang
    // membangun proyeksi kanonik bebas-prototype. `choices` ikut sebagai
    // referensi: contentRevision hanya MEMBACA untuk mengkanonikkan, tidak
    // memutasi, jadi sumber tetap utuh.
    const material = {};
    if (_own(entry, 'text')) material.text = entry.text;
    if (_own(entry, 'speaker')) material.speaker = entry.speaker;
    if (_own(entry, 'choices')) material.choices = entry.choices;
    // Dibungkus array satu elemen karena contentRevision() memang menerima array
    // naskah. Nilainya tetap peka pada isi material dan kebal pada format.
    return contentRevision([material]);
}

// ============================================================================
// 3. SALINAN AMAN
// Output tidak boleh berbagi referensi dengan input, dan own key JSON bernama
// `__proto__` harus bertahan sebagai DATA tanpa memindahkan prototype.
//
// Hasilnya sengaja objek ber-prototype normal, sama bentuknya dengan entri naskah
// produk (yang lahir dari JSON.parse), bukan objek Object.create(null): pembaca
// berikutnya (C2) memperlakukan keluaran ini sebagai entri naskah biasa. Untuk
// kunci `__proto__`, assignment biasa `out.__proto__ = ...` akan memanggil setter
// prototype alih-alih membuat properti; karena itu kunci itu dipasang lewat
// defineProperty sebagai properti data biasa. Prototype `out` tetap Object.prototype
// dan tidak ada yang bocor ke sana.
// ============================================================================

function _deepClone(value) {
    if (Array.isArray(value)) return value.map(_deepClone);
    if (value && typeof value === 'object') {
        const out = {};
        for (const key of Object.keys(value)) {
            const cloned = _deepClone(value[key]);
            if (key === '__proto__') {
                Object.defineProperty(out, '__proto__',
                    { value: cloned, enumerable: true, writable: true, configurable: true });
            } else {
                out[key] = cloned;
            }
        }
        return out;
    }
    return value;
}

// ============================================================================
// 4. DIAGNOSIS
// Bentuknya sama dengan validateScript()/validateScriptIdentity()
// ({severity, code, message, index?, field?, entryId?}) supaya editor cukup
// punya satu perender diagnosis.
// ============================================================================

function _reporter(issues) {
    return (severity, code, message, extra) => {
        issues.push(Object.assign({ severity, code, message }, extra || {}));
    };
}

// ============================================================================
// 5. VALIDASI OVERLAY
// Memeriksa envelope dan tiap record TANPA menyentuh sumber. Record yang sah
// diindeks berdasarkan entryId; record yang bentuk/ID-nya rusak diberi diagnosis
// dan TIDAK pernah menghasilkan pemetaan terverifikasi. Versi format asing
// ditolak eksplisit.
// ============================================================================

function _recordFieldIssues(record, index, report) {
    let bad = false;
    for (const field of FIELD_TERJEMAHAN_ENTRI) {
        if (_own(record, field) && typeof record[field] !== 'string') {
            report('error', 'RECORD_FIELD_SALAH_BENTUK',
                'Record terjemahan nomor ' + index + ' mengisi "' + field +
                '" dengan nilai yang bukan teks.', { index, field });
            bad = true;
        }
    }
    if (_own(record, 'choices')) {
        if (!Array.isArray(record.choices)) {
            report('error', 'RECORD_CHOICES_SALAH_BENTUK',
                'Record terjemahan nomor ' + index + ' memakai choices yang bukan array.',
                { index, field: 'choices' });
            bad = true;
        } else {
            record.choices.forEach((option, optionIndex) => {
                if (option === null || typeof option !== 'object' || Array.isArray(option)) {
                    report('error', 'RECORD_CHOICES_SALAH_BENTUK',
                        'Record terjemahan nomor ' + index + ' opsi nomor ' + optionIndex +
                        ' bukan objek pilihan.', { index, field: 'choices[' + optionIndex + ']' });
                    bad = true;
                    return;
                }
                for (const field of FIELD_TERJEMAHAN_OPSI) {
                    if (_own(option, field) && typeof option[field] !== 'string') {
                        report('error', 'RECORD_FIELD_SALAH_BENTUK',
                            'Record terjemahan nomor ' + index + ' opsi nomor ' + optionIndex +
                            ' mengisi "' + field + '" dengan nilai yang bukan teks.',
                            { index, field: 'choices[' + optionIndex + '].' + field });
                        bad = true;
                    }
                }
            });
        }
    }
    return bad;
}

/**
 * @param {*} overlay envelope overlay apa adanya
 * @returns {{usable:boolean, version:*, lang:(string|null),
 *   byId:Map<string,{record:object, valid:boolean, index:number}>,
 *   issues:Array}}
 *   `usable` berarti envelope-nya dapat diproses (versi dikenal, records array).
 *   Record yang rusak tetap dilaporkan; `valid:false` pada entri byId berarti
 *   pemetaannya tidak boleh dipakai sebagai terverifikasi.
 */
function validateOverlay(overlay) {
    const issues = [];
    const report = _reporter(issues);
    const byId = new Map();

    if (!overlay || typeof overlay !== 'object' || Array.isArray(overlay)) {
        report('error', 'OVERLAY_BUKAN_OBJEK', 'Overlay terjemahan bukan objek envelope.');
        return { usable: false, version: null, lang: null, byId, issues };
    }

    const version = overlay.overlayFormatVersion;
    if (version === undefined || version === null) {
        report('error', 'OVERLAY_VERSI_HILANG',
            'Overlay terjemahan tidak menyebut overlayFormatVersion.',
            { field: 'overlayFormatVersion' });
        return { usable: false, version: null, lang: null, byId, issues };
    }
    if (version !== OVERLAY_FORMAT_VERSION) {
        report('error', 'OVERLAY_VERSI_ASING',
            'Overlay terjemahan memakai format versi "' + version + '" yang tidak dikenal versi ini (' +
            OVERLAY_FORMAT_VERSION + '). Isinya tidak ditafsirkan.',
            { field: 'overlayFormatVersion' });
        return { usable: false, version, lang: null, byId, issues };
    }

    let lang = null;
    if (typeof overlay.lang === 'string' && overlay.lang.trim()) {
        lang = overlay.lang;
    } else {
        report('warning', 'OVERLAY_LANG_TIDAK_SAH',
            'Overlay terjemahan tidak menyebut kode bahasa yang sah pada "lang".', { field: 'lang' });
    }

    if (!Array.isArray(overlay.records)) {
        report('error', 'OVERLAY_RECORDS_BUKAN_ARRAY',
            'Overlay terjemahan tidak memuat daftar records (array).', { field: 'records' });
        return { usable: false, version, lang, byId, issues };
    }

    overlay.records.forEach((record, index) => {
        if (!record || typeof record !== 'object' || Array.isArray(record)) {
            report('error', 'RECORD_BUKAN_OBJEK',
                'Record terjemahan nomor ' + index + ' bukan objek.', { index });
            return;
        }
        const entryId = record[ENTRY_ID_FIELD];
        if (entryId === undefined || entryId === null) {
            report('error', 'RECORD_ENTRY_ID_HILANG',
                'Record terjemahan nomor ' + index + ' tidak membawa entryId.',
                { index, field: ENTRY_ID_FIELD });
            return;
        }
        if (typeof entryId !== 'string' || !ENTRY_ID_PATTERN.test(entryId)) {
            report('error', 'RECORD_ENTRY_ID_RUSAK',
                'Record terjemahan nomor ' + index + ' memakai entryId yang bentuknya tidak sah.',
                { index, field: ENTRY_ID_FIELD });
            return;
        }

        // Hash wajib ada dan berbentuk benar: tanpa itu kesegaran tak dapat
        // dibuktikan, dan terjemahan yang tak terbukti segar tidak boleh diterapkan.
        let hashOk = true;
        if (!_own(record, 'sourceHash')) {
            report('error', 'RECORD_HASH_HILANG',
                'Record terjemahan untuk "' + entryId + '" tidak menyebut sourceHash, jadi ' +
                'kesegarannya tidak dapat dibuktikan.', { index, field: 'sourceHash' });
            hashOk = false;
        } else if (typeof record.sourceHash !== 'string' || !SOURCE_HASH_PATTERN.test(record.sourceHash)) {
            report('error', 'RECORD_HASH_RUSAK',
                'Record terjemahan untuk "' + entryId + '" memakai sourceHash yang bentuknya tidak sah.',
                { index, field: 'sourceHash' });
            hashOk = false;
        }

        const fieldBad = _recordFieldIssues(record, index, report);
        const valid = hashOk && !fieldBad;

        // Record yang disimpan ke hasil adalah SALINAN LEPAS, bukan referensi
        // input: mengubah hasil validator (termasuk choices dan field nested) tidak
        // boleh menyentuh overlay yang dioper pemanggil. Own key __proto__ tetap
        // bertahan sebagai data lewat _deepClone yang sama dengan jalur komposisi.
        if (byId.has(entryId)) {
            // Dua record, satu entryId. Tidak ada cara memilih yang benar, jadi
            // KEDUANYA dicabut dari pemetaan terverifikasi.
            report('error', 'RECORD_ENTRY_ID_BENTROK',
                'Record terjemahan nomor ' + index + ' memakai entryId yang sama dengan record nomor ' +
                byId.get(entryId).index + '.', { index, field: ENTRY_ID_FIELD, entryId });
            byId.get(entryId).valid = false;
            byId.set(entryId, { record: _deepClone(record), valid: false, index });
            return;
        }
        byId.set(entryId, { record: _deepClone(record), valid, index });
    });

    return { usable: true, version, lang, byId, issues };
}

// ============================================================================
// 6. KOMPOSISI
// Sumber menentukan segalanya kecuali text/speaker/choices[].text, dan ketiganya
// hanya diisi dari record yang COCOK entryId-nya DAN segar hash-nya. Entri lain
// jatuh ke teks sumber (fallback) dengan diagnosis. Keadaan dibedakan menjadi
// valid, stale, missing, invalid, dan source-no-id; record tanpa entri sumber
// adalah orphan.
// ============================================================================

function _applyOverlay(clone, record) {
    for (const field of FIELD_TERJEMAHAN_ENTRI) {
        // String kosong yang sengaja diterjemahkan BERBEDA dari field yang absen:
        // yang absen jatuh ke teks sumber, yang "" tetap "". Keduanya dipisah oleh
        // keberadaan own property, bukan oleh truthiness.
        if (_own(record, field)) clone[field] = record[field];
    }
    if (Array.isArray(record.choices) && Array.isArray(clone.choices)) {
        const count = Math.min(record.choices.length, clone.choices.length);
        for (let i = 0; i < count; i++) {
            const option = record.choices[i];
            if (!option || typeof option !== 'object') continue;
            for (const field of FIELD_TERJEMAHAN_OPSI) {
                if (_own(option, field) && clone.choices[i] && typeof clone.choices[i] === 'object') {
                    clone.choices[i][field] = option[field];
                }
            }
        }
    }
}

/**
 * @param {Array} sourceArray isi script.json sumber (idealnya sudah ber-entryId)
 * @param {object} overlay envelope overlay terjemahan
 * @returns {{ok:boolean, lang:(string|null), entries:Array,
 *   records:Array<{index:number, entryId:(string|null), status:string}>,
 *   orphans:Array<{entryId:string}>, issues:Array, stats:object}}
 */
function composeTranslation(sourceArray, overlay) {
    const issues = [];
    const report = _reporter(issues);
    const stats = { valid: 0, stale: 0, missing: 0, invalid: 0, orphan: 0, sourceWithoutId: 0 };

    const identity = validateScriptIdentity(sourceArray);
    identity.issues.forEach(issue => issues.push(issue));

    const overlayResult = validateOverlay(overlay);
    overlayResult.issues.forEach(issue => issues.push(issue));

    if (!Array.isArray(sourceArray)) {
        return { ok: false, lang: overlayResult.lang, entries: [], records: [], orphans: [], issues, stats };
    }

    const byId = overlayResult.byId;
    const usedSourceIds = new Set();
    const entries = [];
    const records = [];

    // ID sumber yang dipakai lebih dari satu entri dikumpulkan LEBIH DULU. Dua
    // entri ber-ID sama tidak dapat dibedakan pemiliknya, jadi SEMUA kemunculannya
    // (bukan cuma yang kedua) memakai teks sumber dan ditandai invalid. Menghitung
    // ini di muka penting: kalau tidak, entri pertama sudah terlanjur diterjemahkan
    // sebelum duplikatnya ditemukan.
    const sourceIdCounts = new Map();
    sourceArray.forEach((entry) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return;
        const id = entry[ENTRY_ID_FIELD];
        if (typeof id === 'string' && ENTRY_ID_PATTERN.test(id)) {
            sourceIdCounts.set(id, (sourceIdCounts.get(id) || 0) + 1);
        }
    });
    const ambiguousSourceIds = new Set();
    for (const [id, count] of sourceIdCounts) {
        if (count > 1) ambiguousSourceIds.add(id);
    }

    sourceArray.forEach((entry, index) => {
        const clone = _deepClone(entry);
        entries.push(clone);

        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
            records.push({ index, entryId: null, status: 'invalid' });
            stats.invalid++;
            return;
        }

        const entryId = entry[ENTRY_ID_FIELD];
        if (typeof entryId !== 'string' || !ENTRY_ID_PATTERN.test(entryId)) {
            // Entri sumber tanpa identitas sah tidak dapat dicocokkan lewat id, dan
            // menebak lewat indeks/nama/teks justru yang kontrak ini hindari.
            // Diagnosis identitasnya sudah dari validateScriptIdentity().
            records.push({ index, entryId: null, status: 'source-no-id' });
            stats.sourceWithoutId++;
            return;
        }
        // Ditandai dipakai agar record-nya tidak salah dibilang orphan: sumber
        // memang memuat id ini, hanya saja ambigu.
        usedSourceIds.add(entryId);

        if (ambiguousSourceIds.has(entryId)) {
            // Pasangan ambigu tidak diterjemahkan dan tidak dilabel terverifikasi.
            // Diagnosis bentroknya sudah dari validateScriptIdentity().
            records.push({ index, entryId, status: 'invalid' });
            stats.invalid++;
            return;
        }

        if (!overlayResult.usable) {
            records.push({ index, entryId, status: 'missing' });
            stats.missing++;
            return;
        }

        const found = byId.get(entryId);
        if (!found) {
            if (_hasTranslatable(entry)) {
                report('warning', 'TERJEMAHAN_HILANG',
                    'Entri "' + entryId + '" belum punya terjemahan; teks sumber dipakai sebagai cadangan.',
                    { index, entryId });
            }
            records.push({ index, entryId, status: 'missing' });
            stats.missing++;
            return;
        }
        if (!found.valid) {
            // Diagnosis record rusaknya sudah dari validateOverlay(); di sini cukup
            // menegaskan entri ini TIDAK terverifikasi dan memakai cadangan.
            records.push({ index, entryId, status: 'invalid' });
            stats.invalid++;
            return;
        }

        if (found.record.sourceHash !== sourceEntryHash(entry)) {
            report('warning', 'TERJEMAHAN_STALE',
                'Terjemahan "' + entryId + '" dibuat untuk versi bahan sumber yang berbeda, jadi ' +
                'teks sumber dipakai sebagai cadangan sampai terjemahannya diperbarui.',
                { index, entryId });
            records.push({ index, entryId, status: 'stale' });
            stats.stale++;
            return;
        }

        _applyOverlay(clone, found.record);
        records.push({ index, entryId, status: 'valid' });
        stats.valid++;
    });

    const orphans = [];
    for (const [entryId, info] of byId) {
        if (usedSourceIds.has(entryId)) continue;
        // Record rusak yang juga tak bertuan cukup dilaporkan sebagai orphan; cacat
        // bentuknya sudah dilaporkan terpisah di validateOverlay().
        if (info.valid) {
            report('warning', 'TERJEMAHAN_ORPHAN',
                'Terjemahan untuk "' + entryId + '" tidak punya entri sumber yang cocok.',
                { entryId });
        }
        orphans.push({ entryId });
        stats.orphan++;
    }

    const ok = overlayResult.usable && identity.valid;
    return { ok, lang: overlayResult.lang, entries, records, orphans, issues, stats };
}

module.exports = {
    OVERLAY_FORMAT_VERSION,
    SOURCE_HASH_PATTERN,
    FIELD_TERJEMAHAN_ENTRI,
    FIELD_TERJEMAHAN_OPSI,
    sourceEntryHash,
    validateOverlay,
    composeTranslation
};
