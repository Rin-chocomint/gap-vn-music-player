// ============================================================================
// Story Navigation: satu tempat untuk membaca simbol naskah dan menyelesaikan
// tujuan navigasi. Kontrak lengkapnya di KONTRAK-NAVIGASI-VN.md (VN-05 B tahap 1).
//
// Modul ini MURNI. Ia menerima dokumen dan konteks eksplisit, tidak membaca disk,
// tidak menyentuh state global, tidak menulis, dan tidak membuat ID.
//
// Alasannya ada: sebelum ini runtime, lint editor, dan graph editor masing-masing
// punya aturan sendiri. Yang paling kelihatan, graph tidak mengenal prefix
// `phase:` dan tidak punya fallback ke phase untuk nama telanjang, jadi tujuan
// yang berhasil dijalankan runtime digambar sebagai node 404 di editor.
//
// Yang TIDAK pindah ke sini: eksekusi perintah `##...##` dan seluruh aturan batas
// blok label/sub-label. Hasilnya bergantung pada posisi saat itu, bukan pada
// pencarian simbol, jadi rumahnya tetap handleJump() di core.js. Layanan ini cuma
// mengenali perintahnya.
// ============================================================================

// ============================================================================
// 1. BENTUK TARGET
// ============================================================================

// Prefix yang berarti "cari phase bernama X". Dua-duanya sudah lama diterima
// runtime; dropdown editor menuliskan bentuk Indonesia.
const PHASE_PREFIXES = ['fase:', 'phase:'];

// Perintah yang benar-benar dieksekusi handleJump(). Daftar ini bukan hiasan:
// bentuk `##...##` di luar daftar diperlakukan runtime sebagai nama label biasa,
// yang hampir pasti hilang, lalu cerita diam-diam maju satu baris.
const SPECIAL_TARGETS = [
    '##CONTINUE_PARENT##',
    '##EXIT_SUB_LABEL##',
    '##CONTINUE_PARENT_FLOW##',
    '##FINISH_PARENT##',
    '##EXIT_LABEL##',
    '##SKIP_ALL_LABEL##'
];

const SPECIAL_PATTERN = /^##.*##$/;

// Field yang benar-benar dipakai runtime untuk menavigasi. Sengaja sesempit ini.
// `choices[].target` TIDAK ada di sini: tidak satu pun jalur runtime membacanya,
// dan menggambarnya sebagai cabang membuat editor menjanjikan percabangan yang
// tidak pernah terjadi saat dimainkan.
const NAVIGATING_ENTRY_TYPES = ['jump', 'call'];

function _isPlainEntry(entry) {
    return !!entry && typeof entry === 'object' && !Array.isArray(entry);
}

function _splitPhasePrefix(target) {
    for (const prefix of PHASE_PREFIXES) {
        if (target.startsWith(prefix)) {
            // Dipotong persis sepanjang prefiksnya, tanpa trim. `fase: Penutup`
            // menunjuk phase bernama " Penutup", dan kalau itu tidak ada
            // jawabannya `missing`, bukan tebakan ke "Penutup".
            return { prefix, name: target.slice(prefix.length) };
        }
    }
    return null;
}

// ============================================================================
// 2. INVENTARIS SIMBOL
// Scope-nya satu dokumen naskah. Nama folder bukan identitas dan tidak pernah
// dibaca di sini.
// ============================================================================

/**
 * @typedef {object} Symbol
 * @property {'label'|'phase'} kind
 * @property {string} name apa adanya, tanpa trim atau normalisasi apa pun
 * @property {number} index posisi entri dalam array naskah
 * @property {boolean} isSub label bertitik, mis. `Bab.Cabang`
 * @property {string|null} parent bagian sebelum titik terakhir, null untuk non-sub
 * @property {string|null} entryId bila naskahnya memang sudah membawa identitas
 */

/**
 * Kumpulkan seluruh label dan phase beserta lokasinya.
 *
 * @param {*} script isi script.json apa adanya
 * @returns {{labels: Symbol[], phases: Symbol[], duplicates: object[], valid: boolean}}
 */
function collectSymbols(script) {
    const labels = [];
    const phases = [];
    const duplicates = [];

    if (!Array.isArray(script)) {
        return { labels, phases, duplicates, valid: false };
    }

    script.forEach((entry, index) => {
        if (!_isPlainEntry(entry)) return;
        if (entry.type !== 'label' && entry.type !== 'phase') return;
        if (typeof entry.name !== 'string' || !entry.name) return;

        const isSub = entry.type === 'label' && entry.name.includes('.');
        const symbol = {
            kind: entry.type,
            name: entry.name,
            index,
            isSub,
            parent: isSub ? entry.name.slice(0, entry.name.lastIndexOf('.')) : null,
            entryId: typeof entry.entryId === 'string' ? entry.entryId : null
        };
        (entry.type === 'label' ? labels : phases).push(symbol);
    });

    for (const group of [labels, phases]) {
        const seen = new Map();
        for (const symbol of group) {
            const previous = seen.get(symbol.name);
            if (previous) {
                previous.indexes.push(symbol.index);
                continue;
            }
            seen.set(symbol.name, { kind: symbol.kind, name: symbol.name, indexes: [symbol.index] });
        }
        for (const record of seen.values()) {
            if (record.indexes.length > 1) duplicates.push(record);
        }
    }

    return { labels, phases, duplicates, valid: true };
}

function _asSymbols(scriptOrSymbols) {
    if (scriptOrSymbols && Array.isArray(scriptOrSymbols.labels) && Array.isArray(scriptOrSymbols.phases)) {
        return scriptOrSymbols;
    }
    return collectSymbols(scriptOrSymbols);
}

function _matchesIn(list, name) {
    return list.filter(symbol => symbol.name === name);
}

// ============================================================================
// 3. RESOLUSI TARGET
// Tujuh status, dan itu memang perlu. `index: -1` saja tidak bisa membedakan
// "salah ketik", "belum bisa dipastikan", dan "memang tidak ke mana-mana".
// ============================================================================

function _result(status, extra) {
    return Object.assign({
        status,
        target: null,
        kind: null,
        name: null,
        index: -1,
        matches: [],
        shadowed: [],
        special: null,
        recognized: null,
        specialShape: false,
        symbol: null,
        fallback: null
    }, extra || {});
}

function _resolveSymbolName(target, symbols) {
    const phasePrefix = _splitPhasePrefix(target);

    if (phasePrefix) {
        // Prefix berarti "cari phase", titik. Menunjuk label dengan prefix ini
        // tidak akan sampai ke mana pun saat dimainkan, jadi label bernama sama
        // tidak boleh ikut dipertimbangkan.
        const matches = _matchesIn(symbols.phases, phasePrefix.name);
        if (matches.length === 0) {
            return _result('missing', { target, kind: 'phase', name: phasePrefix.name });
        }
        if (matches.length > 1) {
            return _result('ambiguous', {
                target, kind: 'phase', name: phasePrefix.name,
                index: matches[0].index, matches
            });
        }
        return _result('found', {
            target, kind: 'phase', name: phasePrefix.name,
            index: matches[0].index, matches
        });
    }

    // Tanpa prefix: label lebih dulu, phase sebagai fallback. Fallback itu
    // mempertahankan naskah lama yang choice-nya menyimpan nama phase mentah.
    const labelMatches = _matchesIn(symbols.labels, target);
    const phaseMatches = _matchesIn(symbols.phases, target);

    if (labelMatches.length > 0) {
        const status = labelMatches.length > 1 ? 'ambiguous' : 'found';
        return _result(status, {
            target, kind: 'label', name: target,
            index: labelMatches[0].index,
            matches: labelMatches,
            // Phase bernama sama BUKAN duplicate, itu aturan prioritas. Tapi
            // kreator perlu tahu phase itu tidak akan pernah tercapai lewat nama
            // telanjang.
            shadowed: phaseMatches
        });
    }

    if (phaseMatches.length > 0) {
        const status = phaseMatches.length > 1 ? 'ambiguous' : 'found';
        return _result(status, {
            target, kind: 'phase', name: target,
            index: phaseMatches[0].index, matches: phaseMatches
        });
    }

    return _result('missing', { target, kind: 'label', name: target });
}

/**
 * Selesaikan satu nilai target menjadi tujuan.
 *
 * @param {*} target nilai mentah dari naskah
 * @param {object|Array} scriptOrSymbols hasil collectSymbols() atau naskahnya langsung
 */
function resolveTarget(target, scriptOrSymbols) {
    const symbols = _asSymbols(scriptOrSymbols);

    // Tidak ada target sama sekali. Ini bukan kesalahan: handleJump() membiarkan
    // indeks maju satu, dan commitChoiceTarget() melakukan hal yang sama untuk
    // opsi choice tanpa tujuan.
    if (target === undefined || target === null || target === '') {
        return _result('linear', { target: target === undefined ? null : target });
    }

    if (typeof target !== 'string') {
        // Runtime memperlakukannya sebagai kelanjutan linear juga, tetapi bentuknya
        // memang salah dan itu layak dibedakan dari `linear` yang disengaja.
        return _result('invalid', { target: null });
    }

    if (SPECIAL_PATTERN.test(target)) {
        // Bentuk `##...##` TIDAK otomatis berarti perintah. handleJump() cuma
        // menyaring enam nama yang benar-benar dikenalnya; sisanya jatuh ke lookup
        // simbol biasa lengkap dengan prioritas label lalu phase. Sebuah label yang
        // memang dinamai `##CUSTOM##` karena itu bisa dituju, dan menyatakan semua
        // pola ini `special` akan membuat cabang cerita yang selama ini berjalan
        // dilewati begitu saja.
        const symbol = _resolveSymbolName(target, symbols);
        if (SPECIAL_TARGETS.includes(target)) {
            // Lookup-nya tetap dibawa. Adapter runtime memerlukannya untuk menjawab
            // persis seperti fungsi lama, yang memang tidak mengenal konsep
            // perintah sama sekali.
            return _result('special', {
                target, special: target, recognized: true, specialShape: true, symbol
            });
        }
        symbol.recognized = false;
        symbol.specialShape = true;
        symbol.special = target;
        return symbol;
    }

    return _resolveSymbolName(target, symbols);
}

/**
 * Selesaikan tujuan sebuah entri `jump`/`call`, mengikuti prioritas core:
 * `targetVar` lebih dulu, lalu `targetConcat`, lalu `target`.
 *
 * @param {object} entry entri naskah, TIDAK dimutasi
 * @param {object|Array} scriptOrSymbols
 * @param {{variables?: object, resolveOperand?: function}} [options] konteks runtime
 *   opsional. Tanpa itu target dinamis dijawab `dynamic`, bukan `missing`.
 */
function resolveEntryTarget(entry, scriptOrSymbols, options) {
    const symbols = _asSymbols(scriptOrSymbols);
    const opts = options || {};
    const variables = opts.variables;

    if (!_isPlainEntry(entry)) return _result('invalid', {});

    if (entry.targetVar) {
        // Fallback statisnya ikut diperiksa. Core memakai `line.target` begitu
        // variabelnya kosong atau tidak ada, jadi fallback yang menunjuk label
        // hilang tetap layak dilaporkan walaupun jalur utamanya dinamis.
        const fallback = resolveTarget(entry.target, symbols);

        if (variables && typeof variables === 'object') {
            const value = variables[entry.targetVar];
            if (value !== undefined && value !== null && String(value) !== '') {
                return Object.assign(resolveTarget(String(value), symbols), { via: 'targetVar' });
            }
            return Object.assign({}, fallback, { via: 'targetVar-fallback' });
        }

        return _result('dynamic', { via: 'targetVar', name: entry.targetVar, fallback });
    }

    if (Array.isArray(entry.targetConcat)) {
        // Tidak ada fallback di jalur ini: core mengembalikan hasil concat apa
        // adanya. Merangkainya butuh resolveOperand milik core, dan menariknya ke
        // sini akan membuat layanan bergantung balik pada interpreter.
        if (variables && typeof opts.resolveOperand === 'function') {
            const value = String(opts.resolveOperand({ concat: entry.targetConcat }, variables));
            return Object.assign(resolveTarget(value, symbols), { via: 'targetConcat' });
        }
        return _result('dynamic', { via: 'targetConcat' });
    }

    return Object.assign(resolveTarget(entry.target, symbols), { via: 'target' });
}

// ============================================================================
// 4. DAFTAR REFERENSI
// Yang dibaca hanya field yang memang dipakai runtime untuk menavigasi. Memindai
// seluruh string lalu menyebutnya referensi akan membuat rename tahap dua
// mengganti kalimat cerita yang kebetulan sama dengan nama label.
// ============================================================================

/**
 * @typedef {object} NavigationReference
 * @property {number} entryIndex
 * @property {string|null} entryId
 * @property {string} entryType
 * @property {string} field mis. `target`, `targetVar`, `choices[2].jump`
 * @property {'static'|'dynamic-var'|'dynamic-concat'} form
 * @property {*} value nilai mentah field itu
 * @property {object} resolution hasil resolveTarget/resolveEntryTarget
 * @property {boolean} staticField nilainya tertulis di field statis, jadi secara
 *   mekanis dapat ditulis ulang. Termasuk target hilang dan target ambigu.
 * @property {boolean} renameSafe terikat ke tepat satu simbol yang diketahui, jadi
 *   rename simbol itu boleh ikut mengganti nilai ini
 * @property {object|null} boundSymbol simbol yang ditunjuk, hanya bila tunggal dan pasti
 */

function _reference(entry, entryIndex, field, form, value, resolution, optionIndex) {
    return {
        entryIndex,
        entryId: typeof entry.entryId === 'string' ? entry.entryId : null,
        entryType: entry.type,
        field,
        // Indeks opsi choice dibawa terpisah supaya pemanggil tidak perlu mengurai
        // kembali string `choices[2].jump` cuma untuk mengambil teks opsinya.
        optionIndex: optionIndex === undefined ? null : optionIndex,
        form,
        value,
        resolution,
        // DUA pertanyaan, dan menggabungkannya jadi satu boolean adalah cara paling
        // gampang membuat rename tahap dua merusak naskah.
        //
        // `staticField`: nilainya tertulis di field statis, jadi secara mekanis ia
        //   BISA ditulis ulang. Target hilang dan target ambigu tetap masuk sini.
        // `renameSafe`: referensinya terikat ke tepat satu simbol yang diketahui,
        //   jadi mengganti nama simbol itu boleh ikut mengganti nilai ini. Target
        //   hilang tidak terikat ke simbol mana pun, dan target ambigu terikat ke
        //   lebih dari satu; keduanya menuntut keputusan kreator, bukan penulisan
        //   otomatis.
        staticField: form === 'static',
        renameSafe: form === 'static' && resolution.status === 'found',
        // Simbol yang benar-benar ditunjuk, hanya bila tunggal dan pasti.
        boundSymbol: resolution.status === 'found' && resolution.matches.length === 1
            ? resolution.matches[0] : null
    };
}

/**
 * Tingkat dan kode diagnosis untuk satu referensi, atau null bila tidak bermasalah.
 *
 * Dipisah supaya keputusannya cuma punya SATU rumah. Lint editor menyusun kalimatnya
 * sendiri karena ia punya konteks yang tidak dimiliki layanan (nama blok, teks opsi),
 * tetapi ia tidak boleh ikut memutuskan apa yang salah dan seberapa parah. Waktu
 * penilaian itu ikut disalin ke lint, satu koreksi di layanan berhenti di tengah
 * jalan dan yang tampil ke kreator tetap yang lama.
 *
 * @param {NavigationReference} reference
 * @returns {{severity:'error'|'warning', code:string}|null}
 */
function classifyReference(reference) {
    const resolution = (reference && reference.resolution) || null;
    if (!resolution) return null;

    // Nama berbentuk `##...##` yang bukan perintah resmi DAN tidak punya simbol.
    // Sebelum paket ini ia lolos tanpa keluhan apa pun, jadi menaikkannya menjadi
    // error akan menolak naskah yang selama ini tersimpan baik-baik saja.
    if (resolution.specialShape && resolution.recognized === false
        && resolution.status === 'missing') {
        return { severity: 'warning', code: 'PERINTAH_KHUSUS_TIDAK_DIKENAL' };
    }
    if (resolution.status === 'missing') return { severity: 'error', code: 'TUJUAN_HILANG' };
    if (resolution.status === 'ambiguous') return { severity: 'error', code: 'TUJUAN_AMBIGU' };
    if (resolution.status === 'invalid') return { severity: 'error', code: 'TUJUAN_BUKAN_TEKS' };
    return null;
}

/**
 * Kumpulkan seluruh referensi navigasi beserta diagnosisnya.
 *
 * @param {*} script isi script.json apa adanya, TIDAK dimutasi
 * @param {object} [scriptOrSymbols] hasil collectSymbols() bila sudah dihitung
 * @returns {{references: NavigationReference[], callStackUses: object[],
 *   issues: object[], symbols: object}}
 */
function collectReferences(script, scriptOrSymbols) {
    const symbols = _asSymbols(scriptOrSymbols || script);
    const references = [];
    const callStackUses = [];
    const issues = [];
    const report = (severity, code, message, extra) => {
        issues.push(Object.assign({ severity, code, message }, extra || {}));
    };

    if (!Array.isArray(script)) {
        report('error', 'ROOT_BUKAN_ARRAY', 'Isi script.json harus berupa daftar entri (array).');
        return { references, callStackUses, issues, symbols };
    }

    symbols.duplicates.forEach((duplicate) => {
        report('error', 'SIMBOL_DUPLIKAT',
            (duplicate.kind === 'label' ? 'Label' : 'Fase') + ' "' + duplicate.name +
            '" dideklarasikan ' + duplicate.indexes.length + ' kali (entri nomor ' +
            duplicate.indexes.join(', ') + '). Tujuan yang menyebut nama itu tidak dapat ' +
            'dipastikan yang mana.',
            { kind: duplicate.kind, name: duplicate.name, indexes: duplicate.indexes });
    });

    script.forEach((entry, entryIndex) => {
        if (!_isPlainEntry(entry) || typeof entry.type !== 'string') return;

        if (entry.type === 'return') {
            // Bukan referensi simbol. `return` memakai call stack, jadi ia tidak
            // pernah ikut daftar yang boleh di-rename tahap dua.
            callStackUses.push({
                entryIndex,
                entryId: typeof entry.entryId === 'string' ? entry.entryId : null,
                entryType: entry.type
            });
            return;
        }

        if (NAVIGATING_ENTRY_TYPES.includes(entry.type)) {
            const resolution = resolveEntryTarget(entry, symbols);
            let field = 'target';
            let form = 'static';
            let value = entry.target;
            if (entry.targetVar) {
                field = 'targetVar';
                form = 'dynamic-var';
                value = entry.targetVar;
            } else if (Array.isArray(entry.targetConcat)) {
                field = 'targetConcat';
                form = 'dynamic-concat';
                value = entry.targetConcat;
            }
            references.push(_reference(entry, entryIndex, field, form, value, resolution));

            // Fallback statis di balik targetVar adalah referensi tersendiri: ia
            // punya nilai sendiri, bisa hilang sendiri, dan kelak bisa di-rename
            // sendiri.
            if (form === 'dynamic-var' && resolution.fallback
                && resolution.fallback.status !== 'linear') {
                references.push(_reference(entry, entryIndex, 'target', 'static',
                    entry.target, resolution.fallback));
            }
            return;
        }

        if (entry.type === 'choice' && Array.isArray(entry.choices)) {
            entry.choices.forEach((option, optionIndex) => {
                if (!_isPlainEntry(option)) return;
                const field = 'choices[' + optionIndex + '].jump';
                const resolution = resolveTarget(option.jump, symbols);
                references.push(_reference(entry, entryIndex, field, 'static', option.jump,
                    resolution, optionIndex));
            });
        }
    });

    references.forEach((reference) => {
        const vonis = classifyReference(reference);
        if (!vonis) return;

        const where = 'Entri nomor ' + reference.entryIndex + ' (' + reference.field + ')';
        const resolution = reference.resolution;
        const extra = { entryIndex: reference.entryIndex, field: reference.field };

        if (vonis.code === 'PERINTAH_KHUSUS_TIDAK_DIKENAL') {
            report(vonis.severity, vonis.code,
                where + ' memakai "' + resolution.special + '" yang bukan perintah yang dikenal ' +
                'dan bukan nama simbol mana pun. Saat dimainkan, cerita akan melanjutkan ke baris ' +
                'berikutnya tanpa pesan apa pun.', extra);
            return;
        }
        if (vonis.code === 'TUJUAN_HILANG') {
            report(vonis.severity, vonis.code,
                where + ' menuju "' + resolution.target + '" yang tidak ada di chapter ini.', extra);
            return;
        }
        if (vonis.code === 'TUJUAN_AMBIGU') {
            report(vonis.severity, vonis.code,
                where + ' menuju "' + resolution.target + '" yang dideklarasikan lebih dari ' +
                'sekali (entri nomor ' + resolution.matches.map(m => m.index).join(', ') + ').', extra);
            return;
        }
        report(vonis.severity, vonis.code,
            where + ' mempunyai tujuan yang bentuknya bukan teks.', extra);
    });

    return { references, callStackUses, issues, symbols };
}

module.exports = {
    PHASE_PREFIXES,
    classifyReference,
    SPECIAL_TARGETS,
    NAVIGATING_ENTRY_TYPES,
    collectSymbols,
    resolveTarget,
    resolveEntryTarget,
    collectReferences
};
