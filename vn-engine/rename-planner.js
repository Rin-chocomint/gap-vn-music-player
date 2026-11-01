// ============================================================================
// Rename Planner: menyusun rencana penggantian nama label, sub-label, dan phase
// beserta seluruh referensi yang terikat padanya, lalu MEMBUKTIKAN bahwa tujuan
// cerita tidak bergeser. Kontraknya di KONTRAK-NAVIGASI-VN.md bagian 4
// (VN-05 B tahap 2A).
//
// Modul ini MURNI dan berhenti pada rencana. Ia tidak menyentuh disk, tidak
// memutasi apa pun yang diberikan kepadanya, tidak membuat entryId/chapterId,
// dan tidak dipanggil dari mana pun di aplikasi. Executor, kepemilikan draft,
// undo, backup, dan recovery adalah tahap 2B.
//
// Yang membedakannya dari find-and-replace ada di bagian 5. Mengganti nama
// deklarasi beserta semua referensi yang menyebutnya BELUM cukup: referensi milik
// simbol lain bisa ikut berpindah tujuan gara-gara nama baru itu, dan perintah
// batas blok di handleJump() membaca bentuk nama, bukan hasil resolusi. Karena
// itu kandidatnya di-resolve ulang seluruhnya lalu dibandingkan dengan keadaan
// sebelum rename.
//
// Yang juga tidak boleh dilewatkan, dan sempat terlewat: kandidat yang dinyatakan
// siap harus benar-benar dapat diterima gerbang tulis produk. Bagian 3 memanggil
// validator dan lint yang SAMA dengan yang dipakai handler simpan, atas dokumen
// utuh. Rencana yang lolos di sini tetapi ditolak saat disimpan adalah rencana
// yang berbohong.
// ============================================================================

const {
    PHASE_PREFIXES,
    SPECIAL_TARGETS,
    collectSymbols,
    resolveTarget,
    collectReferences
} = require('./story-navigation');
const { lintScriptParity, lintTranslationFields } = require('./translation-parity');
const { validateScript } = require('./schema-validator');
const { ENTRY_ID_FIELD, contentRevision } = require('./story-identity');

const RENAME_PLAN_FORMAT_VERSION = 1;

// Kontrak nama berkas terjemahan produk (`_I18N_LANGUAGE_CODE_PATTERN` di
// novel-crud.js). Nilainya menjadi bagian nama berkas, jadi longgar di sini
// berarti nama berkas yang bisa menunjuk ke luar folder chapter.
const LANGUAGE_CODE_PATTERN = /^[a-z]{2,5}$/;

function _reporter(issues) {
    return (severity, code, message, extra) => {
        issues.push(Object.assign({ severity, code, message }, extra || {}));
    };
}

// JSON.parse TIDAK memanggil setter `__proto__`, ia mendefinisikan properti data,
// jadi kunci JSON `__proto__` milik extension selamat lewat sini. Object.assign
// dan spread TIDAK selamat, dan itu sebabnya kandidat di bawah selalu disunting
// di tempat pada salinan ini, tidak pernah dirakit ulang dari entri baru.
function _copy(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function _isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

// Tabel yang kuncinya berasal dari input. Kode bahasa sudah disaring
// LANGUAGE_CODE_PATTERN sebelum sampai ke sini, jadi `__proto__` tidak akan
// pernah menjadi kunci; tabel tanpa prototype dipakai supaya keamanannya tidak
// bergantung pada satu penjaga saja. Bedanya nyata: `{}['__proto__'] = x`
// mengubah prototype tabel alih-alih membuat own property, sehingga bahasa itu
// hilang dari Object.keys() sementara `changes` tetap mencatatnya seolah ikut.
//
// Ini soal KUNCI BAHASA, bukan soal isi dokumen. Kunci `__proto__` di dalam data
// entri milik extension adalah data kreator dan tetap dipertahankan apa adanya.
function _table() {
    return Object.create(null);
}

// Dipakai HANYA untuk menamai sebab, tidak pernah untuk melonggarkan gerbang.
// Gerbangnya tetap lint atas dokumen utuh di bagian 4.
function _withoutEntryIds(entries) {
    return entries.map((entry) => {
        if (!_isPlainObject(entry)) return entry;
        const copy = Object.create(null);
        for (const key of Object.keys(entry)) {
            if (key === ENTRY_ID_FIELD) continue;
            copy[key] = entry[key];
        }
        return copy;
    });
}

// ============================================================================
// 1. BENTUK NAMA
// ============================================================================

function _parentOf(name) {
    const at = name.lastIndexOf('.');
    return at === -1 ? null : name.slice(0, at);
}

function _splitPhasePrefix(target) {
    for (const prefix of PHASE_PREFIXES) {
        if (target.startsWith(prefix)) return { prefix, name: target.slice(prefix.length) };
    }
    return null;
}

// Bentuk target yang pasti mencapai deklarasi ini kalau memang tunggal. Label
// dialamatkan telanjang; phase lewat prefix, karena nama telanjang selalu kalah
// dari label bernama sama.
function _canonicalTarget(kind, name) {
    return kind === 'phase' ? PHASE_PREFIXES[0] + name : name;
}

// Predikat exit jump PERSIS seperti handleJump(): `##FINISH_PARENT##`,
// `##EXIT_LABEL##`, dan `##SKIP_ALL_LABEL##` mencari jump penutup blok dengan
// membaca AWALAN teks targetnya, bukan hasil resolusinya. `phase:` sengaja tidak
// ikut, karena core memang cuma memeriksa `fase:`; menyamakannya di sini akan
// membuat planner memeriksa aturan yang tidak dijalankan siapa pun.
function _isExitJumpTarget(target) {
    if (typeof target !== 'string' || !target) return false;
    return target.startsWith('fase:') || target.startsWith('##');
}

// ============================================================================
// 2. SIDIK JARI PERILAKU
// Tiga tanda tangan, dan ketiganya perlu. Yang pertama menjawab "referensi ini
// mendarat di entri yang sama?", dua sisanya menjawab pertanyaan yang tidak
// pernah lewat resolver sama sekali.
// ============================================================================

// Indeks yang BENAR-BENAR dipakai runtime. `ambiguous` memakai kandidat pertama
// karena itulah yang dijalankan resolveNavigationTarget(), jadi ia harus ikut
// dibandingkan: rename yang membuat salah satu duplikat menghilang menggeser
// tujuan referensi yang tidak disentuh sama sekali.
function _effectiveIndex(resolution) {
    if (resolution.status === 'found' || resolution.status === 'ambiguous') return resolution.index;
    return -1;
}

// Sengaja HANYA "mendarat di mana". Bentuk `##...##` sempat ikut di sini, dan
// akibatnya sebuah label yang diganti nama menjadi `##KUSTOM##` dilaporkan
// "berpindah" ke entri yang sama persis dengan sebelumnya. Kalimatnya jadi
// membingungkan padahal masalahnya nyata, cuma masalah yang lain. Bentuk punya
// pemeriksaannya sendiri di bagian 5.
function _resolutionSignature(resolution) {
    return resolution.status + '@' + _effectiveIndex(resolution);
}

// Hierarki bertitik menentukan sampai mana blok label membentang, dan
// findEndOfParentBlock()/findEndOfSubLabelBlock() membacanya dari NAMA, bukan
// dari struktur apa pun. Dua hal yang harus tetap sama: label mana yang berupa
// sub-label, dan keturunan siapa masing-masingnya. `AB.X` bukan keturunan `A`,
// jadi perbandingannya memakai `nama + '.'`, sama seperti core.
function _hierarchySignature(script) {
    const labels = [];
    script.forEach((entry, index) => {
        if (!_isPlainObject(entry)) return;
        if (entry.type !== 'label' || typeof entry.name !== 'string') return;
        labels.push({ index, name: entry.name });
    });
    return labels.map((label) => {
        const descendants = labels
            .filter(other => other.name.startsWith(label.name + '.'))
            .map(other => other.index);
        return label.index + ':' + (label.name.includes('.') ? 'sub' : 'induk') +
            ':' + descendants.join(',');
    }).join('|');
}

function _exitJumpSignature(script) {
    const marks = [];
    script.forEach((entry, index) => {
        if (!_isPlainObject(entry) || entry.type !== 'jump') return;
        marks.push(index + ':' + (_isExitJumpTarget(entry.target) ? 'exit' : 'biasa'));
    });
    return marks.join('|');
}

function _referenceKey(reference) {
    return reference.entryIndex + '|' + reference.field;
}

function _describeLanding(resolution) {
    if (resolution.status === 'found' || resolution.status === 'ambiguous') {
        return 'entri nomor ' + resolution.index;
    }
    if (resolution.status === 'missing') return 'tempat yang tidak ada';
    if (resolution.status === 'linear') return 'baris berikutnya';
    if (resolution.status === 'special') return 'perintah navigasi';
    return 'bentuk yang tidak dapat dituju';
}

// Penulisan referensi memakai field yang SAMA dengan yang dibaca layanan, dan
// indeks opsinya diambil dari `optionIndex`, bukan diurai ulang dari string
// `choices[2].jump`. Mengurai teks nama field cuma menambah satu tempat lagi yang
// bisa salah membaca dokumen kreator.
function _writeReference(script, reference, value) {
    const entry = script[reference.entryIndex];
    if (!_isPlainObject(entry)) return;
    if (reference.optionIndex === null || reference.optionIndex === undefined) {
        entry[reference.field] = value;
        return;
    }
    const option = Array.isArray(entry.choices) ? entry.choices[reference.optionIndex] : null;
    if (_isPlainObject(option)) option.jump = value;
}

function _readReference(script, reference) {
    const entry = script[reference.entryIndex];
    if (!_isPlainObject(entry)) return undefined;
    if (reference.optionIndex === null || reference.optionIndex === undefined) {
        return entry[reference.field];
    }
    const option = Array.isArray(entry.choices) ? entry.choices[reference.optionIndex] : null;
    return _isPlainObject(option) ? option.jump : undefined;
}

// ============================================================================
// 3. PENERIMAAN DOKUMEN
// Rencana yang isinya tidak dapat diterima gerbang tulis produk bukan rencana
// yang aman, betapapun rapi perbandingan navigasinya.
// ============================================================================

/**
 * Terima wadah `translations`.
 *
 * Field yang TIDAK ADA berarti "chapter ini tidak punya terjemahan". Field yang
 * ADA tetapi salah bentuk berarti "isinya tidak terbaca", dan itu keadaan yang
 * sama sekali berbeda. Menyamakan keduanya mengubah daftar bahasa yang tidak
 * diketahui menjadi pernyataan pasti bahwa tidak ada bahasa lain yang perlu ikut
 * rename, dan pernyataan itu tidak pernah diperiksa siapa pun.
 */
function _acceptTranslationInput(value, report) {
    if (value === undefined) return { languages: [], ok: true };

    if (!_isPlainObject(value)) {
        report('error', 'TERJEMAHAN_WADAH_TIDAK_TERBACA',
            'Daftar terjemahan diberikan tetapi bentuknya tidak terbaca sebagai pasangan kode ' +
            'bahasa dan isi naskah. Chapter yang memang tidak punya terjemahan dinyatakan dengan ' +
            'tidak menyertakan daftarnya sama sekali, bukan dengan nilai kosong.',
            { scope: 'translation' });
        return { languages: [], ok: false };
    }

    const languages = [];
    let ok = true;
    Object.keys(value).forEach((lang) => {
        if (!LANGUAGE_CODE_PATTERN.test(lang)) {
            // Namanya TIDAK disanitasi menjadi nama lain. Kode bahasa menjadi
            // bagian nama berkas, jadi menebak maksud kreator di sini berarti
            // rencana ini menyebut berkas yang bukan berkas yang dimaksudnya.
            report('error', 'KODE_BAHASA_TIDAK_SAH',
                'Kode bahasa "' + lang + '" di luar kontrak berkas terjemahan (2 sampai 5 huruf ' +
                'kecil, misalnya en, ja, fr).', { scope: 'translation', lang });
            ok = false;
            return;
        }
        languages.push(lang);
    });
    return { languages, ok };
}

/**
 * Bawa diagnosis validateScript() ke dalam rencana.
 *
 * Ini validator PRODUK, bukan aturan kedua yang ditulis di sini. Lint parity dan
 * allowlist memeriksa kesetaraan ANTARDOKUMEN; keduanya menelusuri entri dan opsi
 * sebagai objek, jadi keduanya melewati begitu saja entri `null` dan
 * `choices: [null]`. Handler `i18n:save-translation` memanggil validateScript()
 * lebih dulu persis karena itu, dan planner yang tidak ikut memanggilnya akan
 * menyatakan siap sesuatu yang tidak akan pernah bisa disimpan.
 *
 * @returns {boolean} true bila ada error, jadi pemanggil menggugurkan rencananya
 */
function _carrySchemaIssues(result, report, scope, lang, includeWarnings) {
    let hasError = false;
    const where = scope === 'translation' ? 'Terjemahan "' + lang + '": ' : '';
    result.issues.forEach((issue) => {
        if (issue.severity === 'error') hasError = true;
        else if (!includeWarnings) return;
        // Kode aslinya dipertahankan supaya editor cuma perlu satu perender
        // diagnosis untuk keduanya, bukan dua.
        report(issue.severity, issue.code, where + issue.message, {
            scope, lang: lang || null,
            index: issue.index, field: issue.field
        });
    });
    return hasError;
}

// ============================================================================
// 4. PERENCANAAN
// ============================================================================

/**
 * @typedef {object} RenameRequest
 * @property {Array} script isi script.json, TIDAK dimutasi
 * @property {Object<string,Array>} [translations] script.<kode>.json per kode bahasa.
 *   Tidak menyertakannya berarti chapter ini tidak punya terjemahan; menyertakan
 *   nilai yang bukan objek berarti isinya tidak terbaca, dan itu ditolak.
 * @property {{kind:'label'|'phase', index:number, name:string, entryId?:string}} selection
 *   deklarasi asal beserta LOKASINYA. Nama saja tidak cukup: naskah boleh punya
 *   dua label bernama sama, dan memilihnya dengan findIndex() berarti planner
 *   sendiri yang menebak mana yang dimaksud kreator.
 * @property {string} newName nama pengganti, apa adanya
 * @property {string} [expectedSourceRevision] contentRevision() naskah saat kreator
 *   memilih. Diisi berarti rencana yang disusun di atas naskah yang sudah bergeser
 *   ditolak, bukan diterapkan diam-diam.
 */

/**
 * Susun rencana rename satu simbol beserta seluruh keturunan dan referensinya.
 *
 * @param {RenameRequest} request
 * @returns {object} rencana yang bisa diperiksa. `status: 'tidak-aman'` selalu
 *   berarti `candidate: null`: rencana parsial yang tampak siap diterapkan adalah
 *   cara paling gampang merusak naskah kreator.
 */
function planSymbolRename(request) {
    const issues = [];
    const report = _reporter(issues);
    const changes = [];
    const req = request || {};

    const rejectedPlan = () => ({
        planFormatVersion: RENAME_PLAN_FORMAT_VERSION,
        status: 'tidak-aman',
        safeToApply: false,
        verification: 'tidak-diperiksa',
        issues,
        changes,
        declarationMap: [],
        references: { changed: [], preserved: [], unverifiable: [] },
        candidate: null,
        revisions: null,
        preconditions: null,
        limits: []
    });
    const hasError = () => issues.some(issue => issue.severity === 'error');

    // --- Bentuk permintaan ---
    const sourceScript = req.script;
    if (!Array.isArray(sourceScript)) {
        report('error', 'ROOT_BUKAN_ARRAY', 'Isi script.json harus berupa daftar entri (array).');
        return rejectedPlan();
    }

    const selection = req.selection;
    if (!_isPlainObject(selection) || (selection.kind !== 'label' && selection.kind !== 'phase')
        || !Number.isInteger(selection.index) || typeof selection.name !== 'string') {
        report('error', 'PILIHAN_TIDAK_LENGKAP',
            'Pemilihan simbol harus menyebut jenisnya (label atau phase), posisi entrinya, ' +
            'dan namanya.');
        return rejectedPlan();
    }

    const newName = req.newName;
    if (typeof newName !== 'string' || newName === '') {
        report('error', 'NAMA_BARU_KOSONG',
            'Nama pengganti harus berupa teks yang tidak kosong.', { field: 'newName' });
        return rejectedPlan();
    }

    // --- Revisi dasar ---
    const sourceRevision = contentRevision(sourceScript);
    if (req.expectedSourceRevision !== undefined && req.expectedSourceRevision !== null
        && req.expectedSourceRevision !== sourceRevision) {
        report('error', 'RENCANA_DASAR_BASI',
            'Naskah sudah berubah sejak simbol ini dipilih, jadi lokasi pilihannya tidak dapat ' +
            'dipercaya lagi. Pilih ulang simbolnya dari isi yang sekarang.',
            { field: 'expectedSourceRevision' });
        return rejectedPlan();
    }

    // --- Deklarasi asal ---
    const symbolsBefore = collectSymbols(sourceScript);
    const sourceEntry = sourceScript[selection.index];
    if (!_isPlainObject(sourceEntry) || sourceEntry.type !== selection.kind
        || sourceEntry.name !== selection.name) {
        report('error', 'SIMBOL_ASAL_TIDAK_COCOK',
            'Entri nomor ' + selection.index + ' bukan ' + selection.kind + ' bernama "' +
            selection.name + '". Lokasi pilihan ini sudah tidak menunjuk simbol yang dimaksud.',
            { index: selection.index, field: 'name' });
        return rejectedPlan();
    }
    if (selection.entryId !== undefined && selection.entryId !== null
        && sourceEntry[ENTRY_ID_FIELD] !== selection.entryId) {
        report('error', 'SIMBOL_ASAL_ID_BERBEDA',
            'Entri nomor ' + selection.index + ' membawa identitas yang berbeda dari yang dipilih, ' +
            'jadi ia bukan simbol yang sama walaupun namanya cocok.',
            { index: selection.index, field: ENTRY_ID_FIELD });
        return rejectedPlan();
    }

    const oldName = sourceEntry.name;

    // --- Penerimaan wadah terjemahan ---
    const container = _acceptTranslationInput(req.translations, report);
    if (!container.ok) return rejectedPlan();
    const sourceTranslations = req.translations === undefined ? _table() : req.translations;

    container.languages.forEach((lang) => {
        if (Array.isArray(sourceTranslations[lang])) return;
        report('error', 'TERJEMAHAN_BUKAN_ARRAY',
            'Terjemahan "' + lang + '" bukan daftar entri.', { scope: 'translation', lang });
    });
    if (hasError()) return rejectedPlan();

    // --- Pemeriksaan skema dokumen masuk ---
    // Sebelum apa pun disusun, termasuk sebelum cabang nama sama. Nol perubahan
    // bukan bukti bahwa dokumen yang belum diperiksa memang sudah sah.
    const schemaSource = validateScript(sourceScript);
    let schemaFailed = _carrySchemaIssues(schemaSource, report, 'script', null, false);
    const schemaTranslations = _table();
    container.languages.forEach((lang) => {
        schemaTranslations[lang] = validateScript(sourceTranslations[lang]);
        if (_carrySchemaIssues(schemaTranslations[lang], report, 'translation', lang, false)) {
            schemaFailed = true;
        }
    });
    if (schemaFailed || hasError()) return rejectedPlan();

    // --- Rencana kosong yang sah ---
    // Nama yang sama persis bukan kesalahan dan bukan pula pekerjaan. Yang salah
    // adalah menjawabnya dengan rencana berisi nol perubahan yang tetap ditandai
    // siap diterapkan.
    if (newName === oldName) {
        const noopTranslations = _table();
        container.languages.forEach((lang) => {
            noopTranslations[lang] = _copy(sourceTranslations[lang]);
        });
        _carrySchemaIssues(schemaSource, report, 'script', null, true);
        container.languages.forEach((lang) => {
            _carrySchemaIssues(schemaTranslations[lang], report, 'translation', lang, true);
        });
        return {
            planFormatVersion: RENAME_PLAN_FORMAT_VERSION,
            status: 'tidak-perlu',
            safeToApply: false,
            verification: 'terverifikasi-penuh',
            issues,
            changes,
            declarationMap: [],
            references: { changed: [], preserved: [], unverifiable: [] },
            candidate: { script: _copy(sourceScript), translations: noopTranslations },
            revisions: { source: sourceRevision, candidate: sourceRevision, translations: _table() },
            preconditions: null,
            limits: []
        };
    }

    // --- Simbol yang ikut berganti nama ---
    // Keturunan ditentukan dari NAMA, sama seperti core. `A.X` dan `A.X.Y` ikut
    // rename `A`; `AB.X` tidak, karena `AB.X` tidak diawali `A.`.
    const renameSet = [{
        index: selection.index, kind: selection.kind, from: oldName, to: newName, role: 'dipilih'
    }];

    if (selection.kind === 'label') {
        symbolsBefore.labels.forEach((symbol) => {
            if (symbol.index === selection.index) return;
            if (!symbol.name.startsWith(oldName + '.')) return;
            renameSet.push({
                index: symbol.index, kind: 'label', from: symbol.name,
                to: newName + symbol.name.slice(oldName.length), role: 'keturunan'
            });
        });
    }

    // Deklarasi lain yang kebetulan bernama sama dengan yang dipilih TIDAK ikut.
    // Kreator memilih satu lokasi; menyapu semua yang senama berarti planner
    // memutuskan sendiri bahwa dua deklarasi itu memang satu hal yang sama.
    const renameByIndex = new Map(renameSet.map(item => [item.index, item]));

    // --- Batas bentuk nama baru ---
    // Yang diperiksa di sini cuma yang tidak terjawab oleh pemeriksaan makna di
    // bagian 5: bentuk yang membuat deklarasinya mustahil dituju, dan bentuk yang
    // mengubah operasinya menjadi pemindahan struktur.
    renameSet.forEach((item) => {
        if (SPECIAL_TARGETS.includes(item.to)) {
            report('error', 'NAMA_BARU_PERINTAH_RESMI',
                '"' + item.to + '" adalah perintah navigasi yang dieksekusi sebelum nama simbol ' +
                'dicari, jadi deklarasi bernama itu tidak akan pernah bisa dituju.',
                { index: item.index, field: 'name', to: item.to });
            return;
        }
        if (item.kind !== 'label') return;
        // Cuma yang DIPILIH. Keturunan memang berpindah induk, dan itu justru yang
        // diminta: `Kota.Pasar` menjadi `Ibukota.Pasar` karena induknya yang sedang
        // diganti nama, bukan karena ia dipindahkan ke tempat lain. Yang
        // membuktikan tidak ada yang benar-benar berpindah adalah perbandingan
        // hierarki di bagian 5, bukan perbandingan teks nama induk di sini.
        if (item.role !== 'dipilih') return;

        const wasSubLabel = item.from.includes('.');
        const isSubLabel = item.to.includes('.');
        if (wasSubLabel !== isSubLabel) {
            report('error', 'STRUKTUR_BERUBAH',
                'Mengubah "' + item.from + '" menjadi "' + item.to + '" memindahkan simbol ini ' +
                (isSubLabel ? 'menjadi sub-label' : 'keluar dari induknya') + '. Itu pemindahan ' +
                'struktur, bukan penggantian nama, dan bukan bagian dari operasi ini.',
                { index: item.index, field: 'name', from: item.from, to: item.to });
            return;
        }
        if (wasSubLabel && _parentOf(item.from) !== _parentOf(item.to)) {
            report('error', 'INDUK_BERPINDAH',
                'Sub-label "' + item.from + '" akan berpindah dari induk "' + _parentOf(item.from) +
                '" ke "' + _parentOf(item.to) + '". Pemindahan antar-induk adalah operasi ' +
                'tersendiri, bukan penggantian nama.',
                { index: item.index, field: 'name', from: item.from, to: item.to });
        }
    });

    if (hasError()) return rejectedPlan();

    // --- Kandidat naskah dasar ---
    const candidateScript = _copy(sourceScript);
    renameSet.forEach((item) => {
        candidateScript[item.index].name = item.to;
        changes.push({
            kind: 'DEKLARASI_DIGANTI', scope: 'script', lang: null, index: item.index,
            field: 'name', from: item.from, to: item.to, reason: item.role
        });
    });

    // --- Referensi yang ikut ---
    const inventoryBefore = collectReferences(sourceScript, symbolsBefore);
    const referenceEdits = [];
    const referencesChanged = [];
    const referencesPreserved = [];
    const referencesUnverifiable = [];

    inventoryBefore.references.forEach((reference) => {
        if (reference.form !== 'static') {
            // Target dinamis tidak dapat dibuktikan dari naskah. Yang bisa dihitung
            // cuma kandidatnya: potongan literal `targetConcat` yang memang berbunyi
            // persis salah satu nama lama. Menghitung bukan membuktikan, jadi tidak
            // satu pun dari ini ikut diubah.
            const literalParts = Array.isArray(reference.value)
                ? reference.value.filter(part => typeof part === 'string'
                    && renameSet.some(item => part === item.from))
                : [];
            referencesUnverifiable.push({
                entryIndex: reference.entryIndex,
                entryId: reference.entryId,
                field: reference.field,
                form: reference.form,
                value: _copy(reference.value),
                reason: reference.form === 'dynamic-var'
                    ? 'Tujuannya diambil dari variabel cerita saat dimainkan, jadi isinya tidak ' +
                      'terbaca dari naskah.'
                    : 'Tujuannya dirangkai saat dimainkan, jadi hasilnya tidak terbaca dari naskah.',
                literalMatches: literalParts
            });
            return;
        }

        const boundRename = reference.renameSafe && reference.boundSymbol
            ? renameByIndex.get(reference.boundSymbol.index) : undefined;

        if (!boundRename) {
            referencesPreserved.push({
                entryIndex: reference.entryIndex,
                entryId: reference.entryId,
                field: reference.field,
                value: _copy(reference.value),
                status: reference.resolution.status,
                boundIndex: reference.boundSymbol ? reference.boundSymbol.index : -1
            });
            return;
        }

        // Prefix dipertahankan apa adanya. `fase:` dan `phase:` sama-sama sah bagi
        // resolver, tetapi cuma `fase:` yang dibaca handleJump() sebagai jump
        // penutup blok, jadi menyeragamkannya di sini menggeser batas blok.
        const oldValue = reference.value;
        const prefixed = _splitPhasePrefix(oldValue);
        const newValue = prefixed ? prefixed.prefix + boundRename.to : boundRename.to;

        referenceEdits.push({ reference, newValue });
        referencesChanged.push({
            entryIndex: reference.entryIndex,
            entryId: reference.entryId,
            field: reference.field,
            from: oldValue,
            to: newValue,
            boundIndex: boundRename.index
        });
    });

    referenceEdits.forEach(({ reference, newValue }) => {
        _writeReference(candidateScript, reference, newValue);
        changes.push({
            kind: 'REFERENSI_DIGANTI', scope: 'script', lang: null,
            index: reference.entryIndex, field: reference.field,
            from: reference.value, to: newValue, reason: 'terikat-deklarasi'
        });
    });

    // --- Terjemahan ---
    // Format sekarang menyimpan naskah PENUH per bahasa, bukan lapisan teks di
    // atas dasar. Mengganti nama di sumber saja berarti pemain bahasa lain tetap
    // dikirim ke nama lama yang sudah tidak ada.
    const candidateTranslations = _table();
    const translationRevisions = _table();

    container.languages.forEach((lang) => {
        const content = sourceTranslations[lang];

        const parityErrors = lintScriptParity(sourceScript, content);
        if (parityErrors.length > 0) {
            report('error', 'TERJEMAHAN_TIDAK_SEJAJAR',
                'Terjemahan "' + lang + '" tidak sejajar dengan naskah dasarnya, jadi pasangan ' +
                'entrinya tidak dapat dipastikan dan rename tidak dapat diterapkan ke sana: ' +
                parityErrors.join(' '),
                { scope: 'translation', lang, details: parityErrors });
            return;
        }

        // Dokumen UTUH, tanpa satu field pun dibuang. Ini fungsi yang sama dengan
        // yang dipakai gerbang simpan terjemahan produk, jadi menjalankannya atas
        // dokumen yang sudah dipangkas berarti planner memakai standar yang lebih
        // longgar daripada yang akan menerima hasilnya nanti.
        const fieldErrors = lintTranslationFields(sourceScript, content);
        if (fieldErrors.length > 0) {
            // Sebabnya dinamai tanpa membaca teks pesan: lint yang sama dijalankan
            // ulang atas dokumen yang entryId-nya dibuang. Kalau versi itu bersih,
            // seluruh selisihnya memang identitas, dan kreator perlu tahu bahwa
            // yang dibutuhkannya langkah penyelarasan identitas, bukan menyunting
            // tujuan jump-nya. Yang menjadi gerbang tetap lint atas dokumen utuh.
            const withoutIds = lintTranslationFields(
                _withoutEntryIds(sourceScript), _withoutEntryIds(content));
            if (withoutIds.length === 0) {
                report('error', 'TERJEMAHAN_ID_TIDAK_SEJAJAR',
                    'Identitas entri pada terjemahan "' + lang + '" tidak sejajar dengan naskah ' +
                    'dasarnya: ' + fieldErrors.join(' ') + ' Rename memang tidak menyelaraskan ' +
                    'identitas, jadi ketidaksamaan ini akan tetap ada pada hasilnya lalu ditolak ' +
                    'saat disimpan. Selaraskan identitasnya lebih dulu sebagai langkah tersendiri.',
                    { scope: 'translation', lang, field: ENTRY_ID_FIELD, details: fieldErrors });
                return;
            }
            report('error', 'TERJEMAHAN_MENGUBAH_ALUR',
                'Terjemahan "' + lang + '" mengubah field di luar teks, jadi ia bukan terjemahan ' +
                'dari entri yang sama: ' + fieldErrors.join(' '),
                { scope: 'translation', lang, details: fieldErrors });
            return;
        }

        const copy = _copy(content);
        let languageFailed = false;

        renameSet.forEach((item) => {
            const entry = copy[item.index];
            if (!_isPlainObject(entry) || entry.name !== item.from) {
                report('error', 'TERJEMAHAN_DEKLARASI_BERBEDA',
                    'Entri nomor ' + item.index + ' pada terjemahan "' + lang + '" tidak membawa ' +
                    'deklarasi yang sama dengan naskah dasarnya, jadi rename tidak dapat ' +
                    'diterapkan ke sana.',
                    { scope: 'translation', lang, index: item.index, field: 'name' });
                languageFailed = true;
                return;
            }
            entry.name = item.to;
            changes.push({
                kind: 'DEKLARASI_DIGANTI', scope: 'translation', lang, index: item.index,
                field: 'name', from: item.from, to: item.to, reason: 'mengikuti-dasar'
            });
        });

        referenceEdits.forEach(({ reference, newValue }) => {
            if (_readReference(copy, reference) !== reference.value) {
                report('error', 'TERJEMAHAN_TUJUAN_BERBEDA',
                    'Field ' + reference.field + ' pada entri nomor ' + reference.entryIndex +
                    ' terjemahan "' + lang + '" menuju tempat yang berbeda dari naskah dasarnya.',
                    { scope: 'translation', lang, index: reference.entryIndex,
                        field: reference.field });
                languageFailed = true;
                return;
            }
            _writeReference(copy, reference, newValue);
            changes.push({
                kind: 'REFERENSI_DIGANTI', scope: 'translation', lang,
                index: reference.entryIndex, field: reference.field,
                from: reference.value, to: newValue, reason: 'mengikuti-dasar'
            });
        });

        if (languageFailed) return;

        // Parity dan allowlist diperiksa lagi SESUDAH rename. Yang pertama
        // membuktikan bahan masuknya sejajar; yang ini membuktikan hasilnya masih
        // sejajar, dan itu pertanyaan yang berbeda.
        const parityAfter = lintScriptParity(candidateScript, copy);
        const fieldAfter = lintTranslationFields(candidateScript, copy);
        if (parityAfter.length > 0 || fieldAfter.length > 0) {
            report('error', 'TERJEMAHAN_PECAH_SESUDAH_RENAME',
                'Kandidat terjemahan "' + lang + '" tidak lagi sejajar dengan kandidat naskah ' +
                'dasarnya: ' + parityAfter.concat(fieldAfter).join(' '),
                { scope: 'translation', lang, details: parityAfter.concat(fieldAfter) });
            return;
        }

        candidateTranslations[lang] = copy;
        translationRevisions[lang] = {
            source: contentRevision(content),
            candidate: contentRevision(copy)
        };
    });

    if (hasError()) return rejectedPlan();

    // --- Pemeriksaan skema kandidat ---
    // Dokumen inilah yang kelak benar-benar ditulis, jadi ia yang harus lolos.
    // Peringatannya dibawa dari sini, bukan dari dokumen masuk, supaya satu
    // peringatan tidak muncul dua kali dalam satu rencana.
    let candidateSchemaFailed = _carrySchemaIssues(
        validateScript(candidateScript), report, 'script', null, true);
    Object.keys(candidateTranslations).forEach((lang) => {
        if (_carrySchemaIssues(validateScript(candidateTranslations[lang]),
            report, 'translation', lang, true)) {
            candidateSchemaFailed = true;
        }
    });
    if (candidateSchemaFailed || hasError()) return rejectedPlan();

    // ========================================================================
    // 5. PEMERIKSAAN MAKNA
    // Sampai titik ini yang ada baru kandidat yang BENTUKNYA sah. Yang
    // membuktikan kandidat itu boleh dipakai adalah empat perbandingan di bawah,
    // dan keempatnya menjawab pertanyaan yang berbeda.
    // ========================================================================

    const symbolsAfter = collectSymbols(candidateScript);
    const inventoryAfter = collectReferences(candidateScript, symbolsAfter);

    // (a) Deklarasi yang di-rename harus benar-benar dapat dituju dengan sintaks
    //     tujuan yang berlaku sekarang. Tanpa ini, nama yang sah bentuknya tetapi
    //     tertutup nama lain lolos sebagai rencana yang "tidak mengubah apa pun",
    //     padahal yang terjadi simbolnya hilang dari peta.
    renameSet.forEach((item) => {
        const result = resolveTarget(_canonicalTarget(item.kind, item.to), symbolsAfter);
        if (result.status === 'found' && result.index === item.index) {
            if (item.kind === 'label' && result.shadowed.length > 0) {
                report('warning', 'NAMA_BARU_MENUTUPI_PHASE',
                    'Label "' + item.to + '" bernama sama dengan sebuah phase. Phase itu tetap ' +
                    'dapat dituju lewat "' + PHASE_PREFIXES[0] + item.to + '", tetapi tidak lagi ' +
                    'lewat nama telanjangnya.', { index: item.index, field: 'name', to: item.to });
            }
            return;
        }
        report('error', 'NAMA_BARU_TIDAK_DAPAT_DITUJU',
            'Setelah diganti menjadi "' + item.to + '", deklarasi pada entri nomor ' + item.index +
            ' tidak dapat dicapai oleh tujuan mana pun (' + result.status + '). Nama itu tidak ' +
            'dapat dialamatkan dengan sintaks tujuan yang berlaku sekarang.',
            { index: item.index, field: 'name', to: item.to, status: result.status });
    });

    // (b) SELURUH referensi statis di-resolve ulang, termasuk yang tidak disentuh.
    //     Membuktikan yang diubah masih `found` sama sekali tidak cukup. Contoh
    //     yang paling gampang terlewat: label `Lama` diganti menjadi `Baru`
    //     sementara sudah ada phase `Baru` yang dituju sebuah pilihan. Semua
    //     referensi ke `Lama` ikut diperbarui dengan benar, dan pilihan yang
    //     menuju `Baru` itulah yang diam-diam berpindah ke label.
    const before = new Map();
    inventoryBefore.references.forEach(reference => before.set(_referenceKey(reference), reference));
    const after = new Map();
    inventoryAfter.references.forEach(reference => after.set(_referenceKey(reference), reference));

    before.forEach((reference, key) => {
        const counterpart = after.get(key);
        if (!counterpart) {
            report('error', 'REFERENSI_HILANG',
                'Referensi ' + reference.field + ' pada entri nomor ' + reference.entryIndex +
                ' tidak lagi terbaca sebagai tujuan setelah rename.',
                { index: reference.entryIndex, field: reference.field });
            return;
        }
        const beforeSignature = _resolutionSignature(reference.resolution);
        const afterSignature = _resolutionSignature(counterpart.resolution);
        if (beforeSignature === afterSignature) return;

        report('error', 'REFERENSI_BERPINDAH',
            'Referensi ' + reference.field + ' pada entri nomor ' + reference.entryIndex +
            ' menuju "' + reference.value + '" dan mendarat di ' +
            _describeLanding(reference.resolution) + ' sebelum rename, tetapi ' +
            _describeLanding(counterpart.resolution) + ' sesudahnya.',
            { index: reference.entryIndex, field: reference.field,
                before: beforeSignature, after: afterSignature });
    });

    after.forEach((reference, key) => {
        if (before.has(key)) return;
        report('error', 'REFERENSI_BARU_MUNCUL',
            'Referensi ' + reference.field + ' pada entri nomor ' + reference.entryIndex +
            ' baru muncul setelah rename. Rename tidak boleh menghidupkan tujuan yang tadinya ' +
            'tidak ada.', { index: reference.entryIndex, field: reference.field });
    });

    // Nama biasa dan perintah tidak boleh saling menyamar, walaupun keduanya
    // mendarat di entri yang sama. Sebuah tujuan berbentuk `##...##` yang duduk di
    // entri `jump` dibaca sebagai penutup blok oleh ##FINISH_PARENT##,
    // ##EXIT_LABEL##, dan ##SKIP_ALL_LABEL##, dan lint menilainya dengan aturan
    // yang berbeda pula. Perubahan bentuk karena itu adalah keputusan kreator,
    // bukan efek samping penggantian nama.
    before.forEach((reference, key) => {
        const counterpart = after.get(key);
        if (!counterpart) return;
        if (!!reference.resolution.specialShape === !!counterpart.resolution.specialShape) return;

        report('error', 'BENTUK_PERINTAH_BERUBAH',
            'Referensi ' + reference.field + ' pada entri nomor ' + reference.entryIndex +
            ' berubah dari "' + reference.value + '" menjadi "' + counterpart.value +
            '", sehingga ia ' + (counterpart.resolution.specialShape
                ? 'kini berbentuk perintah navigasi padahal sebelumnya nama biasa.'
                : 'kini nama biasa padahal sebelumnya berbentuk perintah navigasi.'),
            { index: reference.entryIndex, field: reference.field,
                from: reference.value, to: counterpart.value });
    });

    // (c) dan (d) Batas blok. Dua aturan handleJump() yang membaca BENTUK nama,
    //     bukan hasil resolusi, jadi keduanya lolos begitu saja dari (a) dan (b).
    const hierarchyBefore = _hierarchySignature(sourceScript);
    const hierarchyAfter = _hierarchySignature(candidateScript);
    if (hierarchyBefore !== hierarchyAfter) {
        report('error', 'HIERARKI_BERGESER',
            'Hubungan induk dan sub-label berubah setelah rename. Nama baru itu membuat sebuah ' +
            'label menjadi keturunan blok lain, dan batas blok label ditentukan persis dari ' +
            'hubungan itu.', { before: hierarchyBefore, after: hierarchyAfter });
    }

    const exitBefore = _exitJumpSignature(sourceScript);
    const exitAfter = _exitJumpSignature(candidateScript);
    if (exitBefore !== exitAfter) {
        report('error', 'BATAS_BLOK_BERGESER',
            'Rename mengubah jump mana yang dibaca sebagai penutup blok. Perintah ' +
            '##FINISH_PARENT##, ##EXIT_LABEL##, dan ##SKIP_ALL_LABEL## mencari penutup blok dari ' +
            'awalan teks targetnya ("##" atau "fase:"), jadi nama berbentuk begitu mengubah ke ' +
            'mana perintah itu membawa cerita.', { before: exitBefore, after: exitAfter });
    }

    if (hasError()) return rejectedPlan();

    // --- Hasil ---
    const documents = [{ scope: 'script', lang: null, expectedContentRevision: sourceRevision }];
    const candidateLanguages = Object.keys(candidateTranslations).sort();
    candidateLanguages.forEach((lang) => {
        documents.push({
            scope: 'translation', lang,
            expectedContentRevision: translationRevisions[lang].source
        });
    });

    const limits = [];
    if (referencesUnverifiable.length > 0) {
        limits.push('Naskah ini memuat ' + referencesUnverifiable.length + ' tujuan yang baru ' +
            'diketahui saat dimainkan. Rencana ini tidak dapat membuktikan tujuan itu tetap sama.');
    }
    limits.push('Kode extension dapat menyebut nama simbol lewat datanya sendiri. Naskah tidak ' +
        'memuat bukti apa pun tentang itu, jadi rename ini tidak menjangkaunya dan tidak dapat ' +
        'menghitungnya.');

    return {
        planFormatVersion: RENAME_PLAN_FORMAT_VERSION,
        status: 'siap',
        safeToApply: true,
        // Struktur sudah terbukti; jangkauannya belum tentu. Dua pertanyaan yang
        // berbeda, dan menggabungkannya menjadi satu boolean berarti rencana yang
        // melewatkan tujuan dinamis tampil sama meyakinkannya dengan yang tidak.
        verification: referencesUnverifiable.length === 0
            ? 'terverifikasi-penuh' : 'ada-yang-tidak-dapat-dipastikan',
        issues,
        changes,
        declarationMap: renameSet.map(item => ({
            index: item.index, kind: item.kind, from: item.from, to: item.to, role: item.role,
            entryId: typeof sourceScript[item.index][ENTRY_ID_FIELD] === 'string'
                ? sourceScript[item.index][ENTRY_ID_FIELD] : null
        })),
        references: {
            changed: referencesChanged,
            preserved: referencesPreserved,
            unverifiable: referencesUnverifiable
        },
        candidate: { script: candidateScript, translations: candidateTranslations },
        revisions: {
            source: sourceRevision,
            candidate: contentRevision(candidateScript),
            translations: translationRevisions
        },
        preconditions: {
            // Revisi KONTEN, bukan revisi byte. Naskah yang cuma dirapikan
            // indentasinya menghasilkan nilai yang sama, jadi ini tidak pernah
            // cukup sebagai penjaga tulis. Executor 2B tetap wajib membawa revisi
            // byte tiap berkas sendiri.
            contentOnly: true,
            languages: candidateLanguages,
            documents
        },
        limits
    };
}

// ============================================================================
// 6. PRASYARAT
// ============================================================================

/**
 * Bandingkan prasyarat rencana dengan dokumen yang dipegang pemanggil SEKARANG.
 *
 * Rencana yang disusun beberapa suntingan lalu bukan izin menulis sekarang. Satu
 * dokumen yang bergeser menggugurkan SELURUH rencana, bukan cuma dokumennya
 * sendiri: naskah dan terjemahan harus berakhir dengan tujuan yang sejajar, dan
 * menerapkan sebagian dari rencana basi justru memisahkan keduanya.
 *
 * @param {object} plan hasil planSymbolRename()
 * @param {{script:Array, translations?:Object<string,Array>}} current keadaan kini.
 *   Aturan penerimaan wadahnya sama persis dengan planner: tidak menyertakan
 *   `translations` berarti tidak ada terjemahan, sedangkan menyertakan bentuk yang
 *   tidak terbaca berarti keadaannya tidak diketahui, dan itu bukan izin menulis.
 */
function checkRenamePreconditions(plan, current) {
    const issues = [];
    const report = _reporter(issues);

    if (!plan || plan.safeToApply !== true || !plan.preconditions) {
        report('error', 'RENCANA_BELUM_AMAN',
            'Rencana ini sendiri belum dinyatakan aman, jadi keadaan dokumen tidak perlu diperiksa.');
        return { ok: false, issues };
    }

    const now = current || {};
    const container = _acceptTranslationInput(now.translations, report);
    if (!container.ok) return { ok: false, issues };
    const nowTranslations = now.translations === undefined ? _table() : now.translations;

    plan.preconditions.documents.forEach((requirement) => {
        const document = requirement.scope === 'script'
            ? now.script : nowTranslations[requirement.lang];
        const label = requirement.scope === 'script'
            ? 'script.json' : 'terjemahan "' + requirement.lang + '"';

        if (document === undefined) {
            report('error', 'DOKUMEN_TIDAK_DIBACA',
                'Isi ' + label + ' tidak diberikan, jadi rencana ini tidak dapat dinyatakan masih ' +
                'berlaku.', { scope: requirement.scope, lang: requirement.lang });
            return;
        }
        const currentRevision = contentRevision(document);
        if (currentRevision === null) {
            report('error', 'DOKUMEN_RUSAK',
                'Isi ' + label + ' bukan daftar entri, jadi revisinya tidak dapat dihitung.',
                { scope: requirement.scope, lang: requirement.lang });
            return;
        }
        if (currentRevision !== requirement.expectedContentRevision) {
            report('error', 'DOKUMEN_BERUBAH',
                'Isi ' + label + ' sudah berubah sejak rencana disusun. Susun ulang rencananya ' +
                'dari isi yang sekarang.', { scope: requirement.scope, lang: requirement.lang });
        }
    });

    // Bahasa yang MUNCUL sesudah perencanaan sama berbahayanya dengan bahasa yang
    // hilang. Berkas terjemahan baru tidak ikut rencana ini, jadi menerapkannya
    // meninggalkan satu bahasa memakai nama lama sementara yang lain sudah memakai
    // nama baru.
    const planned = plan.preconditions.languages.slice().sort();
    const currentLanguages = container.languages.slice().sort();
    if (planned.join('|') !== currentLanguages.join('|')) {
        report('error', 'DAFTAR_BAHASA_BERUBAH',
            'Daftar bahasa berubah sejak rencana disusun (direncanakan: ' +
            (planned.join(', ') || 'tidak ada') + '; sekarang: ' +
            (currentLanguages.join(', ') || 'tidak ada') + ').',
            { planned, current: currentLanguages });
    }

    return { ok: !issues.some(issue => issue.severity === 'error'), issues };
}

module.exports = {
    RENAME_PLAN_FORMAT_VERSION,
    planSymbolRename,
    checkRenamePreconditions
};
