// ============================================================================
// Progress Identity: posisi save dan catatan sudah-dibaca berdasarkan identitas
// entri (VN-05 D1). Kontraknya di KONTRAK-IDENTITAS-VN.md bagian 14.
//
// Modul ini MURNI dan belum dipanggil dari mana pun di aplikasi. Ia tidak membaca
// disk, tidak menulis, tidak membuat id, tidak menyentuh state engine, dan tidak
// menjalankan naskah. Menyambungkannya ke save-system dan seen-tracker adalah
// pekerjaan D2; sampai itu terjadi save dan seen tetap memakai indeks dan sidik
// teks seperti sebelumnya.
//
// Tiga pekerjaan, dan urutannya penting:
//
// 1. Penangkapan: dari save produk plus naskah runtime yang diindeksnya, catat
//    entri mana yang dirujuk tiap posisi. Hanya bermakna SAAT save dibuat, karena
//    sesudah itu naskah yang diindeks save sudah tidak tersedia lagi.
// 2. Rencana pemulihan: petakan catatan itu ke naskah revisi baru. Kandidat hanya
//    keluar bila SEMUA posisi terbukti; satu posisi hilang menahan seluruhnya.
// 3. Catatan sudah-dibaca per identitas entri, plus pemindahan catatan lama yang
//    berbasis sidik teks per nama folder chapter.
//
// Validator identitas, resolver target, mapper posisi, dan allowlist field
// terjemahan dipakai dari modulnya masing-masing. Jangan disalin ke sini: dua
// salinan aturan yang sama adalah cara satu koreksi berhenti di tengah jalan.
// ============================================================================

const {
    ENTRY_ID_FIELD,
    isValidEntryId,
    isValidChapterId,
    isValidProjectId,
    contentRevision,
    validateScriptIdentity,
    validateProjectIdentity,
    validateChapterIdentity
} = require('./story-identity');
const { mapSavedPosition } = require('./identity-migrator');
const { PHASE_PREFIXES, collectSymbols, resolveTarget } = require('./story-navigation');
const { FIELD_TERJEMAHAN_ENTRI, FIELD_TERJEMAHAN_OPSI } = require('./translation-parity');
const { sidikBaris } = require('./seen-tracker');

// Versi blok `identity` di save. Milik blok ini, bukan milik saveSchemaVersion
// dan bukan milik versi aplikasi.
const SAVE_IDENTITY_VERSION = 1;

// Versi catatan sudah-dibaca berbasis identitas. Berkasnya terpisah dari
// seen.json (usulan di kontrak), jadi angkanya juga terpisah.
const SEEN_IDENTITY_VERSION = 1;

// Versi seen.json yang ditulis seen-tracker.js (FORMAT_VERSION di sana). Tidak
// diekspor modul itu, dan menyentuh modul runtime cuma demi satu konstanta bukan
// pertukaran yang sepadan selama paket ini belum disambungkan.
const LEGACY_SEEN_VERSION = 1;

const REVISION_PATTERN = /^sha256-[0-9a-f]{64}$/;
// sidikBaris() memotong sha1 heksadesimal menjadi 16 karakter.
const SEEN_FINGERPRINT_PATTERN = /^[0-9a-f]{16}$/;

function _reporter(issues) {
    return (severity, code, message, extra) => {
        issues.push(Object.assign({ severity, code, message }, extra || {}));
    };
}

function _hasError(issues) {
    return issues.some(issue => issue.severity === 'error');
}

function _isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function _own(object, key) {
    return Object.prototype.hasOwnProperty.call(object, key);
}

// Kunci catatan di sini adalah chapterId dan entryId, dan pola keduanya menerima
// `__proto__`, `constructor`, atau `toString` sebagai id yang sah. Penugasan biasa
// `obj[id] = x` untuk `__proto__` memanggil setter prototype, dan pembacaan
// `obj[id]` untuk `constructor` mengembalikan fungsi bawaan alih-alih "tidak ada".
// Dua-duanya membuat entri yang belum pernah dibaca terhitung sudah, atau catatan
// pemain lenyap tanpa suara. Jadi tulis lewat defineProperty dan baca lewat own.
function _setOwn(object, key, value) {
    Object.defineProperty(object, key, { value, enumerable: true, writable: true, configurable: true });
}

function _getOwn(object, key) {
    return _isPlainObject(object) && _own(object, key) ? object[key] : undefined;
}

function _copy(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

// ============================================================================
// 1. SIDIK ENTRI
// Dua sidik per entri jangkar, dan bedanya yang menentukan kebijakan perubahan.
//
// `revision` menjawab "entri ini persis sama?". `structure` menjawab "yang
// dijalankan runtime dari entri ini sama?": teks dan nama pembicara dibuang
// (allowlist yang sama dengan terjemahan, jadi aturannya punya satu rumah), dan
// tujuan navigasi diganti identitas entri yang ditunjuknya. Tanpa penggantian
// itu, rename label lewat VN-05 B membuat setiap choice yang menunjuknya terlihat
// berubah, padahal kelanjutannya identik.
// ============================================================================

// Bentuknya objek tanpa prototype dengan alasan yang sama seperti
// _canonicalize() di story-identity.js: kunci JSON `__proto__` milik extension
// harus tetap terhitung.
function _withoutKeys(source, skip) {
    const copy = Object.create(null);
    for (const key of Object.keys(source)) {
        if (skip.includes(key)) continue;
        copy[key] = source[key];
    }
    return copy;
}

function _navigationToken(value, symbols) {
    const result = resolveTarget(value, symbols);
    // undefined, null, dan "" dijalankan runtime dengan cara yang sama persis
    // (maju satu baris), jadi ketiganya satu token.
    if (result.status === 'linear') return { linear: true };
    if (result.status === 'found' && result.matches.length === 1 &&
        isValidEntryId(result.matches[0].entryId)) {
        return { kind: result.kind, entryId: result.matches[0].entryId };
    }
    // Hilang, ambigu, perintah khusus, dan bentuk rusak dibandingkan apa adanya.
    // Yang terakhir ini sengaja tidak dinormalisasi: perintah `##...##` maknanya
    // bergantung pada struktur blok di sekitar posisi, dan dua revisi yang
    // menuliskan perintah yang sama belum tentu mendarat di tempat yang sama.
    return { raw: value === undefined ? null : value };
}

function _structureOf(entry, symbols) {
    const copy = _withoutKeys(entry, [ENTRY_ID_FIELD].concat(FIELD_TERJEMAHAN_ENTRI));
    if (Array.isArray(entry.choices)) {
        copy.choices = entry.choices.map((option) => {
            if (!_isPlainObject(option)) return option;
            const out = _withoutKeys(option, FIELD_TERJEMAHAN_OPSI);
            if (_own(option, 'jump')) out.jump = _navigationToken(option.jump, symbols);
            return out;
        });
    }
    if ((entry.type === 'jump' || entry.type === 'call') && _own(entry, 'target')) {
        copy.target = _navigationToken(entry.target, symbols);
    }
    return copy;
}

function _fingerprint(entry, symbols) {
    return {
        type: typeof entry.type === 'string' ? entry.type : null,
        revision: contentRevision([entry]),
        structure: contentRevision([_structureOf(entry, symbols)])
    };
}

// Urutan pemeriksaannya disengaja. Struktur dibandingkan SEBELUM revisi: entri
// yang byte-nya sama persis tetap bisa berubah makna kalau nama label yang
// ditunjuknya sekarang dipakai entri lain di revisi baru.
function _classifyChange(before, after) {
    if (before.type !== after.type) return 'type-changed';
    if (before.structure !== after.structure) return 'changed';
    if (before.revision === after.revision) return 'unchanged';
    return 'equivalent';
}

function _withoutEntryIds(script) {
    return script.map((entry) => {
        if (!_isPlainObject(entry)) return entry;
        return _withoutKeys(entry, [ENTRY_ID_FIELD]);
    });
}

function _positionMapping(script, revision) {
    return {
        sourceRevision: revision,
        entries: script.map((entry, index) => ({
            index,
            entryId: _isPlainObject(entry) && isValidEntryId(entry[ENTRY_ID_FIELD]) ? entry[ENTRY_ID_FIELD] : null,
            type: _isPlainObject(entry) && typeof entry.type === 'string' ? entry.type : null
        }))
    };
}

function _entryIndex(script) {
    const index = new Map();
    script.forEach((entry, position) => {
        if (_isPlainObject(entry) && isValidEntryId(entry[ENTRY_ID_FIELD])) {
            index.set(entry[ENTRY_ID_FIELD], position);
        }
    });
    return index;
}

// ============================================================================
// 2. PENANGKAPAN
// Arti tiap angka di save diambil dari perilaku runtime, bukan dari namanya:
//
// - `index` adalah entri yang akan DIPROSES saat sesi dilanjutkan
//   (vn-engine:ready -> processAndSendVNUpdate). Untuk save dari layar itu entri
//   yang sedang tampil; untuk autosave batas fase atau sesudah pilihan, itu entri
//   berikutnya yang belum tampil. Keduanya "lanjutkan di entri ini".
// - `index === panjang naskah` adalah akhir chapter, bukan entri.
// - Elemen `callStack` adalah `indeks call + 1`. Itu BUKAN entri tujuan: ia
//   berarti "sesudah entri call itu". Disisipkan baris tepat sesudah call, pemain
//   yang kembali memang harus melihat baris itu, persis seperti playthrough baru.
//   Jadi jangkarnya entri call, dan elemen yang entri sebelumnya bukan call tidak
//   punya arti yang bisa dibuktikan.
// - `pendingJump` adalah nama target dari opsi choice ber-autoDialogue yang sudah
//   dijawab tapi belum dikomit; runtime menyelesaikannya dengan nama itu saat
//   request-next-line, di naskah yang sedang dimuat.
// ============================================================================

function _captureCurrent(script, symbols, current) {
    if (current.kind === 'end-of-chapter') {
        if (script.length === 0) return { kind: 'end-of-chapter', lastEntryId: null };
        const last = script[script.length - 1];
        if (!isValidEntryId(last[ENTRY_ID_FIELD])) {
            return { kind: 'unresolved', reason: 'entri-terakhir-tanpa-identitas', index: current.index };
        }
        return { kind: 'end-of-chapter', lastEntryId: last[ENTRY_ID_FIELD] };
    }
    const entry = script[current.index];
    if (!isValidEntryId(entry[ENTRY_ID_FIELD])) {
        return { kind: 'unresolved', reason: 'entri-tanpa-identitas', index: current.index };
    }
    return { kind: 'entry', entryId: entry[ENTRY_ID_FIELD], fingerprint: _fingerprint(entry, symbols) };
}

function _captureReturn(script, symbols, point) {
    const caller = point >= 1 ? script[point - 1] : undefined;
    if (!_isPlainObject(caller) || caller.type !== 'call') {
        return { kind: 'unresolved', reason: 'bukan-titik-kembali-call', point };
    }
    if (!isValidEntryId(caller[ENTRY_ID_FIELD])) {
        return { kind: 'unresolved', reason: 'pemanggil-tanpa-identitas', point };
    }
    return { kind: 'after-call', callEntryId: caller[ENTRY_ID_FIELD], fingerprint: _fingerprint(caller, symbols) };
}

function _capturePendingJump(symbols, raw) {
    if (raw === null) return null;
    if (raw === '') return { kind: 'linear' };
    const result = resolveTarget(raw, symbols);
    if (result.status === 'found' && result.matches.length === 1 &&
        isValidEntryId(result.matches[0].entryId)) {
        return {
            kind: 'symbol',
            target: raw,
            symbolKind: result.kind,
            symbolEntryId: result.matches[0].entryId
        };
    }
    // Ambigu: runtime memang memakai kandidat pertama, tapi menyimpan kandidat
    // pertama sebagai identitas berarti memilih salah satu label bernama sama
    // atas nama pemain. Hilang: runtime maju satu baris di revisi ini, dan revisi
    // lain yang kebetulan punya label itu akan melompat. Perintah khusus:
    // tujuannya dihitung dari struktur blok, bukan dari simbol.
    return { kind: 'unresolved', reason: result.status, target: raw };
}

function _hasUnresolved(anchors) {
    if (anchors.current.kind === 'unresolved') return true;
    if (anchors.returnPoints.some(point => point.kind === 'unresolved')) return true;
    return !!anchors.pendingJump && anchors.pendingJump.kind === 'unresolved';
}

// Dipakai penangkapan DAN target, supaya keduanya membaca "tidak ada" dengan
// arti yang sama. `undefined` artinya pemanggil memang tidak punya berkasnya
// (novel tanpa novel-meta.json, chapter tanpa chapter-meta.json). Nilai lain,
// termasuk null, berasal dari berkas yang ADA; yang tidak sah di situ kerusakan,
// bukan ketiadaan identitas. Disamakan, chapter yang chapterId-nya tersimpan di
// berkas rusak lolos sebagai chapter legacy, dan revisinya saja dianggap bukti.
//
// validateChapterIdentity() sengaja membaca null sebagai "belum ada" untuk
// pemanggil lamanya, jadi bentuk dokumennya diperiksa di sini, bukan dengan
// mengubah validator bersama (pola yang sama dengan koreksi C7 R1).
// Metadata legacy yang sah tanpa id dan metadata chapter versi lebih baru yang
// sah tetap dibaca menurut validatornya.
function _readProjectMeta(meta) {
    if (meta === undefined) {
        return { valid: true, projectId: null, issues: [{ severity: 'warning', code: 'PROYEK_TANPA_ID',
            message: 'novel-meta.json tidak disertakan, jadi identitas novel tidak dicatat.', field: 'id' }] };
    }
    const result = validateProjectIdentity(meta);
    return { valid: result.valid, projectId: result.valid ? result.projectId : null, issues: result.issues };
}

function _readChapterMeta(meta) {
    if (meta === undefined) {
        return { valid: true, chapterId: null, issues: [{ severity: 'warning', code: 'CHAPTER_TANPA_ID',
            message: 'chapter-meta.json tidak disertakan, jadi identitas chapter tidak dicatat.', field: 'chapterId' }] };
    }
    if (!_isPlainObject(meta)) {
        return { valid: false, chapterId: null, issues: [{ severity: 'error', code: 'CHAPTER_META_BUKAN_OBJEK',
            message: 'Isi chapter-meta.json bukan objek.' }] };
    }
    const result = validateChapterIdentity(meta);
    return { valid: result.valid, chapterId: result.valid ? result.chapterId : null, issues: result.issues };
}

/**
 * Catat identitas posisi sebuah save, pada saat save itu dibuat.
 *
 * @param {object} save envelope produk (bentuk bangunSaveData), TIDAK dimutasi
 * @param {{script:Array, projectMeta?:object, chapterMeta?:object, language?:string}} context
 *   `script` WAJIB naskah runtime yang benar-benar diindeks save (currentVNScript,
 *   hasil readChapterScript untuk bahasa aktif), bukan script.json yang dibaca
 *   ulang dari disk.
 * @returns {{status:'lengkap'|'sebagian'|'hanya-revisi'|'gagal', record:object|null, issues:Array}}
 */
function captureSaveIdentity(save, context) {
    const issues = [];
    const report = _reporter(issues);
    const ctx = context || {};
    const script = ctx.script;

    if (!Array.isArray(script)) {
        report('error', 'NASKAH_TIDAK_SAH', 'Naskah yang diindeks save tidak tersedia atau bukan daftar entri.');
        return { status: 'gagal', record: null, issues };
    }
    if (!_isPlainObject(save)) {
        report('error', 'SAVE_BUKAN_OBJEK', 'Isi save bukan data save yang dikenal.');
        return { status: 'gagal', record: null, issues };
    }

    const revision = contentRevision(script);
    // Bentuk posisi diperiksa mapper paket A, dengan kebijakan ada/kosong/rusak
    // yang sama dengan reader save produk.
    const position = mapSavedPosition(_positionMapping(script, revision),
        { index: save.index, contentRevision: revision, state: save.state });
    const shapeErrors = position.issues.filter(issue => issue.severity === 'error');
    if (shapeErrors.length > 0) {
        shapeErrors.forEach(issue => issues.push(issue));
        return { status: 'gagal', record: null, issues };
    }

    const state = _isPlainObject(save.state) ? save.state : {};
    // Salinan posisi yang diterangkan blok ini. Reader nanti menolak blok yang
    // tidak lagi cocok dengan posisi di envelope-nya sendiri.
    const binding = {
        index: save.index,
        callStack: Array.isArray(state.callStack) ? state.callStack.slice() : [],
        pendingJump: typeof state.pendingJump === 'string' ? state.pendingJump : null
    };

    const project = _readProjectMeta(ctx.projectMeta);
    project.issues.forEach(issue => issues.push(Object.assign({ scope: 'project' }, issue)));
    const chapter = _readChapterMeta(ctx.chapterMeta);
    chapter.issues.forEach(issue => issues.push(Object.assign({ scope: 'chapter' }, issue)));
    const scriptIdentity = validateScriptIdentity(script);
    scriptIdentity.issues
        .filter(issue => issue.severity === 'error')
        .forEach(issue => issues.push(Object.assign({ scope: 'script' }, issue)));

    // Input yang rusak tidak diterjemahkan menjadi "belum punya identitas". Blok
    // hanya-revisi adalah klaim bahwa identitasnya memang belum ada, dan klaim itu
    // kelak dipakai sebagai bukti; lebih baik save ini tidak membawa blok sama
    // sekali (terbaca legacy) daripada membawa blok pengganti yang keliru.
    if (!project.valid || !chapter.valid || !scriptIdentity.valid) {
        report('error', 'IDENTITAS_INPUT_TIDAK_SAH',
            'Metadata novel atau chapter, atau identitas entri naskah, ada tetapi tidak sah. Save ini ' +
            'tidak diberi blok identitas pengganti.');
        return { status: 'gagal', record: null, issues };
    }
    const projectId = project.projectId;
    const chapterId = chapter.chapterId;

    let anchors = null;
    if (projectId && chapterId) {
        const symbols = collectSymbols(script);
        anchors = {
            current: _captureCurrent(script, symbols, position.current),
            returnPoints: binding.callStack.map(point => _captureReturn(script, symbols, point)),
            pendingJump: _capturePendingJump(symbols, binding.pendingJump)
        };
    } else {
        report('warning', 'JANGKAR_TIDAK_DIBUAT',
            'Novel atau chapter ini belum mempunyai identitas, jadi save hanya mencatat revisi naskahnya.');
    }

    const record = {
        version: SAVE_IDENTITY_VERSION,
        projectId,
        chapterId,
        language: typeof ctx.language === 'string' && ctx.language ? ctx.language : null,
        contentRevision: revision,
        revisionWithoutEntryIds: contentRevision(_withoutEntryIds(script)),
        binding,
        anchors
    };

    let status;
    if (!anchors) status = 'hanya-revisi';
    else if (_hasUnresolved(anchors)) status = 'sebagian';
    else status = 'lengkap';
    return { status, record, issues };
}

// ============================================================================
// 3. PEMERIKSAAN BLOK IDENTITY
// Blok yang ADA tetapi tidak terbaca tidak pernah diperlakukan seperti save lama.
// Menyamakannya berarti save dari versi lebih baru, atau save yang bloknya rusak,
// turun pangkat diam-diam menjadi "dimuat per indeks", dan itu persis kegagalan
// yang paket ini datang untuk mencegah.
// ============================================================================

function _validFingerprint(value) {
    return _isPlainObject(value) &&
        (value.type === null || typeof value.type === 'string') &&
        typeof value.revision === 'string' && REVISION_PATTERN.test(value.revision) &&
        typeof value.structure === 'string' && REVISION_PATTERN.test(value.structure);
}

function _validCurrentAnchor(anchor) {
    if (!_isPlainObject(anchor)) return false;
    if (anchor.kind === 'entry') return isValidEntryId(anchor.entryId) && _validFingerprint(anchor.fingerprint);
    if (anchor.kind === 'end-of-chapter') return anchor.lastEntryId === null || isValidEntryId(anchor.lastEntryId);
    return anchor.kind === 'unresolved' && typeof anchor.reason === 'string';
}

function _validReturnAnchor(anchor) {
    if (!_isPlainObject(anchor)) return false;
    if (anchor.kind === 'after-call') {
        return isValidEntryId(anchor.callEntryId) && _validFingerprint(anchor.fingerprint);
    }
    return anchor.kind === 'unresolved' && typeof anchor.reason === 'string';
}

function _validPendingAnchor(anchor, raw) {
    if (raw === null) return anchor === null;
    if (!_isPlainObject(anchor)) return false;
    if (raw === '') return anchor.kind === 'linear';
    if (anchor.kind === 'symbol') {
        return anchor.target === raw && (anchor.symbolKind === 'label' || anchor.symbolKind === 'phase') &&
            isValidEntryId(anchor.symbolEntryId);
    }
    return anchor.kind === 'unresolved' && typeof anchor.reason === 'string';
}

function _validateRecord(record, report) {
    if (!_isPlainObject(record)) {
        report('error', 'IDENTITAS_SAVE_RUSAK', 'Blok identitas di dalam save bukan objek.', { field: 'identity' });
        return false;
    }
    if (!Number.isInteger(record.version) || record.version < 1) {
        report('error', 'IDENTITAS_SAVE_RUSAK', 'Versi blok identitas di dalam save tidak dapat dibaca.',
            { field: 'identity.version' });
        return false;
    }
    if (record.version > SAVE_IDENTITY_VERSION) {
        report('error', 'IDENTITAS_SAVE_VERSI_BARU',
            'Blok identitas save ini dibuat versi aplikasi yang lebih baru (' + record.version + '). ' +
            'Posisinya tidak dipetakan dari sini, dan tidak diturunkan menjadi pemuatan per indeks.',
            { field: 'identity.version' });
        return false;
    }

    const binding = record.binding;
    const bindingOk = _isPlainObject(binding) &&
        Number.isInteger(binding.index) && binding.index >= 0 &&
        Array.isArray(binding.callStack) && binding.callStack.every(p => Number.isInteger(p) && p >= 0) &&
        (binding.pendingJump === null || typeof binding.pendingJump === 'string');

    const idsOk = (record.projectId === null || isValidProjectId(record.projectId)) &&
        (record.chapterId === null || isValidChapterId(record.chapterId));
    const revisionsOk = typeof record.contentRevision === 'string' && REVISION_PATTERN.test(record.contentRevision) &&
        typeof record.revisionWithoutEntryIds === 'string' && REVISION_PATTERN.test(record.revisionWithoutEntryIds);
    const languageOk = record.language === null || typeof record.language === 'string';

    let anchorsOk = record.anchors === null;
    if (_isPlainObject(record.anchors) && bindingOk) {
        const anchors = record.anchors;
        anchorsOk = record.projectId !== null && record.chapterId !== null &&
            _validCurrentAnchor(anchors.current) &&
            Array.isArray(anchors.returnPoints) &&
            anchors.returnPoints.length === binding.callStack.length &&
            anchors.returnPoints.every(_validReturnAnchor) &&
            _validPendingAnchor(anchors.pendingJump, binding.pendingJump);
    }

    if (!bindingOk || !idsOk || !revisionsOk || !languageOk || !anchorsOk) {
        report('error', 'IDENTITAS_SAVE_RUSAK',
            'Blok identitas di dalam save ada tetapi bentuknya tidak sah, jadi posisinya tidak dapat ' +
            'dipastikan.', { field: 'identity' });
        return false;
    }
    return true;
}

// Blok ini menerangkan posisi tertentu. Kalau posisi di envelope sudah bergerak
// tanpa bloknya ikut diperbarui, blok itu menerangkan save yang lain.
function _bindingMatches(binding, save) {
    const state = _isPlainObject(save.state) ? save.state : {};
    const stack = state.callStack === undefined || state.callStack === null ? [] : state.callStack;
    const pending = state.pendingJump === undefined || state.pendingJump === null ? null : state.pendingJump;
    return save.index === binding.index &&
        Array.isArray(stack) && stack.length === binding.callStack.length &&
        stack.every((point, depth) => point === binding.callStack[depth]) &&
        pending === binding.pendingJump;
}

// ============================================================================
// 4. RENCANA PEMULIHAN
// Bukti posisi, bukan klaim cerita. Rencana yang `siap` berarti setiap angka di
// kandidat menunjuk entri yang sama (atau tempat sesudah entri yang sama) dengan
// yang ditunjuk save di revisi asalnya. Ia TIDAK berarti cerita sesudah titik itu
// berperilaku sama, dan field `storyEquivalence` ada supaya tidak ada pemanggil
// yang tergoda menyimpulkannya.
// ============================================================================

function _chapterOwnership(target, chapterId, report) {
    if (!Array.isArray(target.chapters)) {
        report('error', 'KONTEKS_TIDAK_LENGKAP',
            'Daftar chapter proyek tujuan tidak disertakan, jadi keunikan identitas chapter tidak ' +
            'dapat dipastikan.', { field: 'chapters' });
        return;
    }
    const holders = [];
    let uncertain = false;
    target.chapters.forEach((item) => {
        if (!_isPlainObject(item) || typeof item.chapter !== 'string') { uncertain = true; return; }
        // `meta` tidak ada berarti chapter-meta.json memang belum ada. Nilai lain,
        // termasuk null, berarti berkasnya ada; yang rusak tidak boleh dianggap
        // chapter tanpa id, karena isinya bisa saja chapterId yang sama.
        if (item.meta === undefined) return;
        if (!_isPlainObject(item.meta)) { uncertain = true; return; }
        const result = validateChapterIdentity(item.meta);
        if (!result.valid) { uncertain = true; return; }
        if (result.chapterId === chapterId) holders.push(item.chapter);
    });
    if (uncertain) {
        report('error', 'CHAPTER_ID_TIDAK_TERPASTIKAN',
            'Ada chapter di proyek tujuan yang metadatanya tidak dapat dibaca, jadi tidak dapat ' +
            'dipastikan hanya satu chapter yang memakai identitas ini.', { field: 'chapters' });
        return;
    }
    if (holders.length > 1) {
        report('error', 'CHAPTER_ID_TIDAK_UNIK',
            'Identitas chapter save ini dipakai ' + holders.length + ' chapter di proyek tujuan (' +
            holders.join(', ') + '). Tidak ada dasar untuk memilih salah satunya.', { field: 'chapters' });
        return;
    }
    if (holders.length === 0 || holders[0] !== target.chapter) {
        report('error', 'CHAPTER_TUJUAN_BUKAN_PEMILIK',
            'Chapter tujuan bukan satu-satunya pemegang identitas chapter save ini di daftar proyek.',
            { field: 'chapters' });
    }
}

function _targetIdentity(target, record, report) {
    // Diperiksa juga untuk blok tanpa identitas: metadata tujuan yang rusak tidak
    // boleh dibaca sebagai "chapter legacy", karena di situlah revisi saja jadi
    // bukti yang tampak cukup.
    const project = _readProjectMeta(target.projectMeta);
    if (!project.valid) {
        report('error', 'PROYEK_TUJUAN_RUSAK', 'novel-meta.json tujuan ada tetapi tidak sah.',
            { details: project.issues.filter(issue => issue.severity === 'error').map(issue => issue.code) });
    }
    const chapter = _readChapterMeta(target.chapterMeta);
    if (!chapter.valid) {
        report('error', 'CHAPTER_TUJUAN_RUSAK', 'chapter-meta.json tujuan ada tetapi tidak sah.',
            { details: chapter.issues.filter(issue => issue.severity === 'error').map(issue => issue.code) });
    }
    const projectId = project.projectId;
    const chapterId = chapter.chapterId;

    if (record.projectId !== null && project.valid) {
        if (!projectId) {
            report('error', 'PROYEK_TUJUAN_TANPA_ID',
                'Save ini milik novel beridentitas, tetapi novel tujuan tidak mempunyai identitas yang sah.');
        } else if (projectId !== record.projectId) {
            report('error', 'PROYEK_BERBEDA',
                'Save ini milik novel lain. Kesamaan identitas chapter atau entri tidak berarti apa pun ' +
                'di luar novelnya sendiri.');
        }
    }
    if (record.chapterId !== null && chapter.valid) {
        if (!chapterId) {
            report('error', 'CHAPTER_TUJUAN_TANPA_ID',
                'Save ini milik chapter beridentitas, tetapi chapter tujuan tidak mempunyai identitas yang sah.');
        } else if (chapterId !== record.chapterId) {
            report('error', 'CHAPTER_BERBEDA', 'Save ini milik chapter lain di novel ini.');
        } else {
            _chapterOwnership(target, chapterId, report);
        }
    }
}

function _rewritePendingTarget(anchor, entry, symbols) {
    const options = [anchor.target];
    const prefix = PHASE_PREFIXES.find(p => anchor.target.startsWith(p));
    if (typeof entry.name === 'string' && entry.name) {
        options.push(prefix && anchor.symbolKind === 'phase' ? prefix + entry.name : entry.name);
    }
    for (const option of options) {
        const result = resolveTarget(option, symbols);
        if (result.status === 'found' && result.matches.length === 1 &&
            result.matches[0].entryId === anchor.symbolEntryId) {
            return option;
        }
    }
    return null;
}

/**
 * Petakan jangkar ke naskah tujuan. Tidak ada tebakan di sini: setiap jangkar
 * terpetakan lewat identitas, atau rencananya ditolak di lokasi jangkar itu.
 */
function _mapAnchors(anchors, binding, targetScript, report, confirm, positions) {
    const symbols = collectSymbols(targetScript);
    const byId = _entryIndex(targetScript);
    const answered = binding.pendingJump !== null;
    const mapped = { index: null, callStack: [], pendingJump: binding.pendingJump };

    const fail = (code, role, message, extra) => {
        report('error', code, message, Object.assign({ role }, extra || {}));
        positions.push(Object.assign({ role, status: 'ditolak', code }, extra || {}));
    };

    // --- posisi berjalan ---
    const current = anchors.current;
    if (current.kind === 'unresolved') {
        fail('JANGKAR_TIDAK_TERBUKTI', 'current',
            'Posisi berjalan save ini tidak dicatat dengan identitas (' + current.reason + '), jadi tidak ' +
            'dapat dipetakan ke revisi lain.', { reason: current.reason });
    } else if (current.kind === 'end-of-chapter') {
        // Akhir chapter tidak punya entri jangkar. Ia sah dibawa hanya bila revisi
        // baru berakhir di entri yang sama; kalau tidak, bisa jadi naskahnya bertambah,
        // dan "sudah tamat" tidak boleh menelan baris yang belum pernah ada.
        const last = targetScript[targetScript.length - 1];
        const lastId = last ? last[ENTRY_ID_FIELD] : null;
        if (current.lastEntryId === lastId) {
            mapped.index = targetScript.length;
            positions.push({ role: 'current', status: 'terpetakan', from: current,
                to: { kind: 'end-of-chapter', index: targetScript.length }, change: 'unchanged' });
        } else {
            fail('AKHIR_CHAPTER_TIDAK_TERBUKTI', 'current',
                'Save ini berada di akhir chapter, tetapi revisi tujuan tidak lagi berakhir di entri yang sama. ' +
                'Akhir chapter tidak dipakai sebagai pengganti posisi yang tidak terbukti.',
                { entryId: current.lastEntryId });
        }
    } else {
        const at = byId.get(current.entryId);
        if (at === undefined) {
            fail('JANGKAR_HILANG', 'current',
                'Entri tempat save ini berhenti sudah tidak ada di revisi tujuan. Entri terdekat tidak ' +
                'dipakai sebagai pengganti.', { entryId: current.entryId });
        } else {
            const change = _classifyChange(current.fingerprint, _fingerprint(targetScript[at], symbols));
            const info = { role: 'current', entryId: current.entryId, from: current,
                to: { kind: 'entry', index: at, entryId: current.entryId }, change };
            if (change === 'type-changed') {
                fail('JANGKAR_BERGANTI_JENIS', 'current',
                    'Entri tempat save ini berhenti berganti jenis di revisi tujuan.', { entryId: current.entryId });
            } else if (change === 'changed' && answered && current.fingerprint.type === 'choice') {
                // Pilihan yang sudah dijawab tapi lompatannya belum dikomit. Opsi
                // yang dipilih pemain bisa saja sudah tidak ada atau berarti lain.
                fail('PILIHAN_TERJAWAB_BERUBAH', 'current',
                    'Pilihan yang sudah dijawab pemain berubah di revisi tujuan, jadi keputusannya tidak ' +
                    'dapat dibawa.', { entryId: current.entryId });
            } else {
                mapped.index = at;
                if (change === 'changed') {
                    const code = current.fingerprint.type === 'choice' ? 'PILIHAN_BERUBAH' : 'JANGKAR_BERUBAH';
                    confirm(code, 'current', current.fingerprint.type === 'choice'
                        ? 'Pilihan yang belum dijawab berubah di revisi tujuan; opsinya akan tampil menurut revisi baru.'
                        : 'Entri tempat save ini berhenti berubah di luar teks.', { entryId: current.entryId });
                    positions.push(Object.assign(info, { status: 'perlu-konfirmasi', code }));
                } else {
                    if (change === 'equivalent') {
                        report('warning', 'JANGKAR_TEKS_BERUBAH',
                            'Teks entri tempat save ini berhenti berubah; posisinya tetap entri yang sama.',
                            { role: 'current', entryId: current.entryId });
                    }
                    positions.push(Object.assign(info, { status: 'terpetakan' }));
                }
            }
        }
    }

    // --- titik kembali call ---
    anchors.returnPoints.forEach((point, depth) => {
        if (point.kind === 'unresolved') {
            fail('JANGKAR_TIDAK_TERBUKTI', 'return',
                'Titik kembali ke-' + depth + ' tidak dicatat dengan identitas (' + point.reason + ').',
                { depth, reason: point.reason });
            return;
        }
        const at = byId.get(point.callEntryId);
        if (at === undefined) {
            fail('JANGKAR_HILANG', 'return',
                'Entri call untuk titik kembali ke-' + depth + ' sudah tidak ada di revisi tujuan.',
                { depth, entryId: point.callEntryId });
            return;
        }
        const change = _classifyChange(point.fingerprint, _fingerprint(targetScript[at], symbols));
        if (change === 'type-changed') {
            fail('JANGKAR_BERGANTI_JENIS', 'return',
                'Entri call untuk titik kembali ke-' + depth + ' bukan call lagi di revisi tujuan.',
                { depth, entryId: point.callEntryId });
            return;
        }
        mapped.callStack[depth] = at + 1;
        const info = { role: 'return', depth, entryId: point.callEntryId, from: point,
            to: { kind: 'after-call', index: at + 1, callIndex: at }, change };
        if (change === 'changed') {
            confirm('PEMANGGIL_BERUBAH', 'return',
                'Entri call untuk titik kembali ke-' + depth + ' berubah di luar teks.',
                { depth, entryId: point.callEntryId });
            positions.push(Object.assign(info, { status: 'perlu-konfirmasi', code: 'PEMANGGIL_BERUBAH' }));
        } else {
            positions.push(Object.assign(info, { status: 'terpetakan' }));
        }
    });

    // --- lompatan tertunda ---
    const pending = anchors.pendingJump;
    if (pending && pending.kind === 'unresolved') {
        fail('JANGKAR_TIDAK_TERBUKTI', 'pending-jump',
            'Tujuan lompatan tertunda "' + pending.target + '" tidak dapat dicatat sebagai identitas (' +
            pending.reason + ').', { reason: pending.reason, target: pending.target });
    } else if (pending && pending.kind === 'linear') {
        positions.push({ role: 'pending-jump', status: 'terpetakan', from: pending,
            to: { kind: 'linear' }, change: 'unchanged' });
    } else if (pending && pending.kind === 'symbol') {
        const at = byId.get(pending.symbolEntryId);
        if (at === undefined) {
            fail('TUJUAN_TERTUNDA_HILANG', 'pending-jump',
                'Label tujuan lompatan tertunda sudah tidak ada di revisi tujuan. Label bernama sama tidak ' +
                'dipakai sebagai pengganti.', { entryId: pending.symbolEntryId, target: pending.target });
        } else if (targetScript[at].type !== pending.symbolKind) {
            fail('TUJUAN_TERTUNDA_BERGANTI_JENIS', 'pending-jump',
                'Tujuan lompatan tertunda berganti jenis di revisi tujuan.',
                { entryId: pending.symbolEntryId, target: pending.target });
        } else {
            const rewritten = _rewritePendingTarget(pending, targetScript[at], symbols);
            if (rewritten === null) {
                fail('TUJUAN_TERTUNDA_TIDAK_TERPETAKAN', 'pending-jump',
                    'Tidak ada nama tujuan yang di revisi tujuan menunjuk tepat satu entri yang sama.',
                    { entryId: pending.symbolEntryId, target: pending.target });
            } else {
                mapped.pendingJump = rewritten;
                positions.push({ role: 'pending-jump', status: 'terpetakan', entryId: pending.symbolEntryId,
                    from: pending, to: { kind: 'symbol', index: at, target: rewritten,
                        rewritten: rewritten !== pending.target }, change: 'unchanged' });
            }
        }
    }

    return mapped;
}

// Field yang dipertahankan apa adanya di kandidat. Disebut eksplisit supaya D2
// dan peninjau tidak perlu menebak mana yang disentuh pemetaan.
function _preservedFields(save) {
    const envelope = Object.keys(save).filter(k => !['index', 'storyTitle', 'chapter', 'identity'].includes(k));
    const state = _isPlainObject(save.state)
        ? Object.keys(save.state).filter(k => k !== 'callStack' && k !== 'pendingJump') : [];
    return { envelope, state };
}

// Posisi yang dibawa tanpa pemetaan karena urutan naskahnya terbukti identik.
function _unchangedPositions(binding, anchors) {
    const positions = [{ role: 'current', status: 'terpetakan', change: 'unchanged',
        from: anchors ? anchors.current : null, to: { index: binding.index } }];
    binding.callStack.forEach((point, depth) => positions.push({ role: 'return', depth,
        status: 'terpetakan', change: 'unchanged', from: anchors ? anchors.returnPoints[depth] : null,
        to: { kind: 'after-call', index: point } }));
    if (binding.pendingJump !== null) {
        positions.push({ role: 'pending-jump', status: 'terpetakan', change: 'unchanged',
            from: anchors ? anchors.pendingJump : null, to: { target: binding.pendingJump, rewritten: false } });
    }
    return positions;
}

function _anchorsAgree(expected, actual) {
    if (!actual) return false;
    const currentId = a => (a.kind === 'entry' ? a.entryId : a.kind + ':' + a.lastEntryId);
    if (currentId(expected.current) !== currentId(actual.current)) return false;
    if (expected.returnPoints.length !== actual.returnPoints.length) return false;
    if (!expected.returnPoints.every((p, i) => p.callEntryId === actual.returnPoints[i].callEntryId)) return false;
    const pending = a => (a ? a.kind + ':' + (a.symbolEntryId || '') : 'none');
    return pending(expected.pendingJump) === pending(actual.pendingJump);
}

/**
 * Rencanakan pemulihan sebuah save ke naskah revisi baru.
 *
 * @param {object} save envelope produk, boleh membawa blok `identity`. TIDAK dimutasi.
 * @param {object} target konteks tujuan yang DIBACA PEMANGGIL:
 *   {storyTitle, chapter, script, projectMeta, chapterMeta, chapters:[{chapter, meta}],
 *    language?, provenSource?: {script}}
 *   `script` naskah runtime tujuan (readChapterScript untuk bahasa yang akan
 *   dipakai). `chapters` daftar seluruh chapter proyek tujuan; `meta` dibiarkan
 *   undefined untuk chapter yang memang belum punya chapter-meta.json.
 *   `provenSource` naskah lain yang revisinya terbukti sama dengan revisi save,
 *   hanya dipakai untuk blok yang belum berjangkar.
 * @returns {object} lihat kontrak bagian 14. `candidate` hanya ada bila setiap
 *   posisi terpetakan; `ready` hanya true untuk status `siap`.
 */
function planSaveRestore(save, target) {
    const issues = [];
    const report = _reporter(issues);
    const positions = [];
    const confirmations = [];
    const confirm = (code, role, message, extra) => {
        confirmations.push(Object.assign({ code, role, message }, extra || {}));
    };
    const base = {
        version: SAVE_IDENTITY_VERSION,
        status: 'ditolak',
        ready: false,
        basis: null,
        storyEquivalence: 'tidak-diklaim',
        positions,
        confirmations,
        relocation: null,
        preserved: null,
        candidate: null,
        legacy: null,
        issues
    };
    const rejected = () => Object.assign(base, { status: 'ditolak', ready: false, candidate: null });

    if (!_isPlainObject(save)) {
        report('error', 'SAVE_BUKAN_OBJEK', 'Isi save bukan data save yang dikenal.');
        return rejected();
    }
    const tgt = _isPlainObject(target) ? target : {};
    if (!Array.isArray(tgt.script) || typeof tgt.storyTitle !== 'string' || !tgt.storyTitle ||
        typeof tgt.chapter !== 'string' || !tgt.chapter) {
        report('error', 'TUJUAN_TIDAK_LENGKAP', 'Naskah, novel, atau chapter tujuan tidak disertakan.');
        return rejected();
    }

    // --- save lama tanpa blok identitas ---
    // "Tidak ada" artinya undefined, dan cuma itu. null adalah nilai yang ditulis
    // seseorang, jadi tempatnya di kelompok rusak; kontrak presence yang sama
    // dengan state.rng di save-system.js.
    if (save.identity === undefined) {
        const targetRevision = contentRevision(tgt.script);
        report('warning', 'SAVE_LEGACY_TANPA_REVISI',
            'Save ini dibuat sebelum identitas posisi dicatat. Indeksnya bisa saja masih dalam rentang ' +
            'naskah, tetapi itu tidak membuktikan entrinya sama.');
        base.legacy = {
            confidence: 'unverified',
            reader: 'indeks',
            requirement: 'Tidak ada revisi yang dapat dibuktikan dari save ini. Reader indeks lama tetap ' +
                'memuatnya seperti sebelumnya; blok identitas baru lahir saat pemain menyimpan lagi dari ' +
                'sesi yang sudah dimuat, dan blok itu menerangkan sesi tersebut, bukan save lama ini.',
            interpretation: mapSavedPosition(_positionMapping(tgt.script, targetRevision),
                { index: save.index, state: save.state })
        };
        return Object.assign(base, { status: 'legacy', ready: false, candidate: null });
    }

    // Disalin dulu: jangkar di dalamnya ikut keluar lewat `positions[].from`, dan
    // pemanggil yang menyunting hasil rencana tidak boleh ikut menyunting save-nya.
    let record;
    try {
        record = _copy(save.identity);
    } catch (err) {
        record = undefined;
    }
    if (!_validateRecord(record, report)) return rejected();
    if (!_bindingMatches(record.binding, save)) {
        report('error', 'IDENTITAS_SAVE_TIDAK_SEJALAN',
            'Blok identitas menerangkan posisi yang berbeda dari posisi di save ini sendiri.',
            { field: 'identity.binding' });
        return rejected();
    }

    const targetIdentity = validateScriptIdentity(tgt.script);
    if (!targetIdentity.valid) {
        targetIdentity.issues
            .filter(issue => issue.severity === 'error')
            .forEach(issue => issues.push(Object.assign({ scope: 'target-script' }, issue)));
        report('error', 'NASKAH_TUJUAN_ID_TIDAK_SAH',
            'Identitas entri di naskah tujuan tidak sah atau ganda, jadi tidak ada posisi yang dapat ' +
            'dipetakan ke sana.');
        return rejected();
    }

    _targetIdentity(tgt, record, report);
    if (record.projectId === null || record.chapterId === null) {
        report('warning', 'IDENTITAS_TIDAK_TERCATAT',
            'Save ini tidak mencatat identitas novel atau chapter; pemiliknya hanya dapat dipastikan dari ' +
            'lokasi berkas save.');
    }
    const relocated = save.storyTitle !== tgt.storyTitle || save.chapter !== tgt.chapter;
    if (relocated) {
        if (record.projectId === null || record.chapterId === null) {
            report('error', 'RELOKASI_TANPA_IDENTITAS',
                'Save ini menyebut novel atau chapter dengan nama folder yang berbeda dari tujuan, dan ' +
                'tidak mencatat identitas yang bisa menggantikan nama itu.');
        } else {
            base.relocation = {
                storyTitle: { from: save.storyTitle, to: tgt.storyTitle },
                chapter: { from: save.chapter, to: tgt.chapter }
            };
            report('warning', 'SAVE_DIPINDAHKAN',
                'Nama folder novel atau chapter berubah sejak save dibuat; pemiliknya dipastikan lewat identitas.');
        }
    }
    if (_hasError(issues)) return rejected();

    // --- dasar pembuktian ---
    const targetRevision = contentRevision(tgt.script);
    let mapped;
    let anchors = record.anchors;

    if (record.contentRevision === targetRevision) {
        base.basis = 'revisi-sama';
        mapped = { index: record.binding.index, callStack: record.binding.callStack.slice(),
            pendingJump: record.binding.pendingJump };
    } else if (anchors === null) {
        if (contentRevision(_withoutEntryIds(tgt.script)) === record.revisionWithoutEntryIds) {
            // Naskahnya sama persis kecuali identitas yang ditambahkan sesudah save
            // dibuat. Urutan dan isi identik, jadi indeksnya terbukti masih sama.
            base.basis = 'sumber-lama-terbukti';
            mapped = { index: record.binding.index, callStack: record.binding.callStack.slice(),
                pendingJump: record.binding.pendingJump };
        } else if (_isPlainObject(tgt.provenSource) && Array.isArray(tgt.provenSource.script) &&
            contentRevision(_withoutEntryIds(tgt.provenSource.script)) === record.revisionWithoutEntryIds) {
            const proven = captureSaveIdentity(save, {
                script: tgt.provenSource.script, projectMeta: tgt.projectMeta, chapterMeta: tgt.chapterMeta
            });
            if (!proven.record || !proven.record.anchors) {
                proven.issues.filter(issue => issue.severity === 'error')
                    .forEach(issue => issues.push(Object.assign({ scope: 'proven-source' }, issue)));
                report('error', 'SUMBER_LAMA_TANPA_IDENTITAS',
                    'Sumber lama terbukti sama, tetapi tidak membawa identitas untuk dijadikan jangkar.');
                return rejected();
            }
            base.basis = 'sumber-lama-terbukti';
            anchors = proven.record.anchors;
        } else {
            report('error', 'REVISI_BERUBAH_TANPA_JANGKAR',
                'Naskah sudah berubah sejak save ini dibuat, dan save tidak mencatat entri mana yang ' +
                'dirujuknya. Memuatnya per indeks tidak terverifikasi.');
            return rejected();
        }
    } else {
        base.basis = 'identitas';
    }

    if (mapped) {
        _unchangedPositions(record.binding, anchors).forEach(position => positions.push(position));
    } else {
        mapped = _mapAnchors(anchors, record.binding, tgt.script, report, confirm, positions);
        if (_hasError(issues)) return rejected();
    }

    // --- kandidat ---
    // Salinan lepas: pemanggil bebas menyuntingnya tanpa menyentuh save sumber
    // atau hasil rencana berikutnya. Yang diganti hanya posisi dan nama folder;
    // variabel, RNG, carry presentasi, history, dan field extension dibawa apa
    // adanya, tanpa janji migrasi apa pun atas isinya.
    const candidate = _copy(save);
    delete candidate.identity;
    candidate.storyTitle = tgt.storyTitle;
    candidate.chapter = tgt.chapter;
    candidate.index = mapped.index;
    if (_isPlainObject(candidate.state)) {
        if (candidate.state.callStack !== undefined && candidate.state.callStack !== null) {
            candidate.state.callStack = mapped.callStack;
        }
        if (mapped.pendingJump !== record.binding.pendingJump) candidate.state.pendingJump = mapped.pendingJump;
    }

    const recapture = captureSaveIdentity(candidate, {
        script: tgt.script,
        projectMeta: tgt.projectMeta,
        chapterMeta: tgt.chapterMeta,
        language: typeof tgt.language === 'string' ? tgt.language : record.language
    });
    // Pemeriksaan silang, bukan formalitas: jangkar kandidat ditangkap ulang dari
    // naskah tujuan dengan aturan yang sama seperti saat save dibuat, dan harus
    // menunjuk entri yang sama dengan hasil pemetaan. Kalau tidak, ada aritmetika
    // posisi yang salah di atas.
    // Pada dasar revisi-sama pemeriksaan yang sama juga menangkap blok yang
    // berbohong: revisinya cocok, tapi jangkarnya menyebut entri lain.
    if (recapture.status === 'gagal' || (anchors && !_anchorsAgree(anchors, recapture.record.anchors))) {
        recapture.issues.filter(issue => issue.severity === 'error').forEach(issue => issues.push(issue));
        report('error', 'PEMETAAN_TIDAK_KONSISTEN',
            'Posisi kandidat tidak menunjuk entri yang sama dengan blok identitas save.');
        positions.length = 0;
        return rejected();
    }
    candidate.identity = recapture.record;

    // Satu-satunya state nonposisi yang ikut menentukan kelanjutan. Ia lahir saat
    // runtime melewati phase ber-isEnding, dan revisi baru tidak bisa diperiksa
    // ulang tanpa menjalankan cerita: kalau penandanya sudah dicabut kreator, sesi
    // yang dipulihkan tetap berakhir di phase berikutnya.
    if (base.basis !== 'revisi-sama' && _isPlainObject(save.state) && save.state.isInEndingPhase === true) {
        report('warning', 'FASE_ENDING_DIPERTAHANKAN',
            'Save ini berada di fase ending; penandanya dibawa apa adanya tanpa diperiksa terhadap revisi baru.');
    }

    base.preserved = _preservedFields(save);
    base.candidate = candidate;
    if (confirmations.length > 0) return Object.assign(base, { status: 'perlu-konfirmasi', ready: false });
    return Object.assign(base, { status: 'siap', ready: true });
}

// ============================================================================
// 5. CATATAN SUDAH-DIBACA
// Catatan lama (seen.json) menyimpan sidik teks per NAMA FOLDER chapter. Itu
// sudah benar untuk reorder, tapi kehilangan seluruh catatan begitu folder
// di-rename, dan menganggap entri baru yang kebetulan berteks sama sebagai sudah
// dibaca.
//
// Catatan identitas menyimpan, per projectId lalu chapterId lalu entryId, sidik
// teks yang BENAR-BENAR dibaca di entri itu. Sebuah entri terbaca hanya bila
// sidik teksnya yang sekarang ada di daftar entri itu sendiri. Akibatnya:
//
// - reorder tidak memindahkan status ke baris lain, karena kuncinya entryId,
// - entri baru belum dibaca, meski teksnya sama dengan baris lain yang sudah,
// - teks yang diubah belum dibaca, sehingga skip hanya-terbaca berhenti di situ,
// - bahasa diperlakukan persis seperti tracker sekarang: yang di-hash teks mentah
//   naskah runtime bahasa aktif, jadi membaca terjemahan tidak menandai sumber.
//   Tidak ada aturan bahasa baru di sini.
// ============================================================================

/** Baris yang ditandai runtime: dialogue/choice bertekst (lihat processAndSendVNUpdate). */
function isTrackableLine(entry) {
    return _isPlainObject(entry) && (entry.type === 'dialogue' || entry.type === 'choice') && !!entry.text;
}

function seenFingerprint(entry) {
    return sidikBaris(entry.speaker, entry.text);
}

function _validateSeenRecord(record, report) {
    if (!_isPlainObject(record) || !Number.isInteger(record.version) || record.version < 1) {
        report('error', 'SEEN_IDENTITAS_RUSAK', 'Catatan sudah-dibaca berbasis identitas tidak dapat dibaca.');
        return false;
    }
    if (record.version > SEEN_IDENTITY_VERSION) {
        report('error', 'SEEN_IDENTITAS_VERSI_BARU',
            'Catatan sudah-dibaca dibuat versi aplikasi yang lebih baru (' + record.version + ').');
        return false;
    }
    const chaptersOk = isValidProjectId(record.projectId) && _isPlainObject(record.chapters) &&
        Object.keys(record.chapters).every((chapterId) => {
            const entries = record.chapters[chapterId];
            return isValidChapterId(chapterId) && _isPlainObject(entries) &&
                Object.keys(entries).every(entryId => isValidEntryId(entryId) &&
                    Array.isArray(entries[entryId]) &&
                    entries[entryId].every(fp => typeof fp === 'string' && SEEN_FINGERPRINT_PATTERN.test(fp)));
        });
    if (!chaptersOk) {
        report('error', 'SEEN_IDENTITAS_RUSAK',
            'Catatan sudah-dibaca berbasis identitas ada tetapi bentuknya tidak sah.');
        return false;
    }
    return true;
}

function _seenContext(context, report) {
    const ctx = context || {};
    const project = validateProjectIdentity(ctx.projectMeta);
    if (!project.projectId) {
        report('error', 'PROYEK_TANPA_ID', 'Novel ini tidak mempunyai identitas yang sah.');
        return null;
    }
    if (!_isPlainObject(ctx.chapterMeta)) {
        report('error', 'CHAPTER_TANPA_ID', 'Chapter ini tidak mempunyai identitas yang sah.');
        return null;
    }
    const chapter = validateChapterIdentity(ctx.chapterMeta);
    if (!chapter.valid || !chapter.chapterId) {
        report('error', 'CHAPTER_TANPA_ID', 'Chapter ini tidak mempunyai identitas yang sah.');
        return null;
    }
    if (!Array.isArray(ctx.script)) {
        report('error', 'NASKAH_TIDAK_SAH', 'Naskah chapter bukan daftar entri.');
        return null;
    }
    return { projectId: project.projectId, chapterId: chapter.chapterId, script: ctx.script,
        scriptValid: validateScriptIdentity(ctx.script).valid };
}

function _entrySeenState(entries, entry, scriptValid) {
    if (!isTrackableLine(entry)) return { seen: false, reason: 'bukan-baris-teks' };
    // Id ganda di naskah: catatan untuk id itu milik entri yang mana tidak dapat
    // diketahui, jadi tidak ada entri yang diberi kredit.
    if (!scriptValid) return { seen: false, reason: 'id-tidak-sah' };
    if (!isValidEntryId(entry[ENTRY_ID_FIELD])) return { seen: false, reason: 'tanpa-identitas' };
    const list = _getOwn(entries, entry[ENTRY_ID_FIELD]);
    if (!Array.isArray(list)) return { seen: false, reason: 'belum-pernah' };
    if (list.includes(seenFingerprint(entry))) return { seen: true, reason: 'terbaca' };
    return { seen: false, reason: 'teks-berubah' };
}

/**
 * Status sudah-dibaca tiap entri sebuah chapter.
 *
 * @param {object|null|undefined} record catatan identitas; undefined berarti belum ada
 * @param {{projectMeta:object, chapterMeta:object, script:Array}} context naskah
 *   runtime bahasa aktif, TIDAK dimutasi
 */
function resolveSeenStatus(record, context) {
    const issues = [];
    const report = _reporter(issues);
    const ctx = _seenContext(context, report);
    if (!ctx) return { usable: false, entries: [], issues };

    let entries = {};
    let usable = true;
    if (record !== undefined) {
        if (!_validateSeenRecord(record, report)) {
            usable = false;
        } else if (record.projectId !== ctx.projectId) {
            report('error', 'SEEN_PROYEK_BERBEDA', 'Catatan sudah-dibaca ini milik novel lain.');
            usable = false;
        } else {
            entries = _getOwn(record.chapters, ctx.chapterId) || {};
        }
    }

    return {
        usable,
        entries: ctx.script.map((entry, index) => {
            const status = usable
                ? _entrySeenState(entries, entry, ctx.scriptValid)
                : { seen: false, reason: 'catatan-tidak-berlaku' };
            return {
                index,
                entryId: _isPlainObject(entry) && isValidEntryId(entry[ENTRY_ID_FIELD]) ? entry[ENTRY_ID_FIELD] : null,
                seen: status.seen,
                reason: status.reason
            };
        }),
        issues
    };
}

/**
 * Tandai satu entri sebagai terbaca, mengikuti kontrak tandaiBaris(): jawabannya
 * "sudah pernah dibaca SEBELUM ini". Mengembalikan catatan BARU; yang lama tidak
 * disentuh.
 */
function markEntrySeen(record, context, index) {
    const issues = [];
    const report = _reporter(issues);
    const ctx = _seenContext(context, report);
    if (!ctx) return { record: null, marked: false, alreadySeen: false, issues };

    let next;
    if (record === undefined) {
        next = { version: SEEN_IDENTITY_VERSION, projectId: ctx.projectId, chapters: {} };
    } else {
        if (!_validateSeenRecord(record, report)) return { record: null, marked: false, alreadySeen: false, issues };
        if (record.projectId !== ctx.projectId) {
            report('error', 'SEEN_PROYEK_BERBEDA', 'Catatan sudah-dibaca ini milik novel lain.');
            return { record: null, marked: false, alreadySeen: false, issues };
        }
        next = _copy(record);
    }

    const entry = ctx.script[index];
    const state = _entrySeenState(_getOwn(next.chapters, ctx.chapterId) || {}, entry, ctx.scriptValid);
    if (state.reason === 'bukan-baris-teks' || state.reason === 'id-tidak-sah' || state.reason === 'tanpa-identitas') {
        report('warning', 'ENTRI_TIDAK_DICATAT',
            'Entri nomor ' + index + ' tidak dicatat (' + state.reason + ').', { index });
        return { record: next, marked: false, alreadySeen: false, issues };
    }
    if (!_own(next.chapters, ctx.chapterId)) _setOwn(next.chapters, ctx.chapterId, {});
    const entries = next.chapters[ctx.chapterId];
    const entryId = entry[ENTRY_ID_FIELD];
    if (!_own(entries, entryId)) _setOwn(entries, entryId, []);
    if (!state.seen) entries[entryId].push(seenFingerprint(entry));
    return { record: next, marked: true, alreadySeen: state.seen, issues };
}

/**
 * Pindahkan catatan seen.json lama ke catatan identitas.
 *
 * Satu-satunya penghubung yang dimiliki catatan lama adalah nama folder chapter
 * dan sidik teks. Nama folder di sini BUKAN pengganti identitas: ia cuma kunci
 * tempat catatan lama itu tersimpan, dan yang dipindahkan hanya entri yang
 * sidik teksnya yang sekarang persis ada di sana. Jadi yang terlewat paling
 * buruk berupa baris yang harus dibaca ulang, bukan baris baru yang ikut di-skip.
 *
 * @param {object} legacyRecord isi seen.json (atau readSeenRecord), TIDAK dimutasi
 * @param {{projectMeta:object, chapters:Array<{chapter:string, chapterMeta:object, script:Array}>}} context
 */
function planSeenMigration(legacyRecord, context) {
    const issues = [];
    const report = _reporter(issues);
    const ctx = context || {};
    const fail = () => ({ status: 'ditolak', record: null, chapters: [], issues });

    if (!_isPlainObject(legacyRecord)) {
        report('error', 'SEEN_LEGACY_RUSAK', 'Isi seen.json bukan objek.');
        return fail();
    }
    if (legacyRecord.version !== undefined && legacyRecord.version !== LEGACY_SEEN_VERSION) {
        report('error', 'SEEN_LEGACY_VERSI_TIDAK_DIKENAL',
            'seen.json memakai versi ' + JSON.stringify(legacyRecord.version) + ' yang tidak dikenal.');
        return fail();
    }
    const legacyChapters = legacyRecord.chapters === undefined ? {} : legacyRecord.chapters;
    if (!_isPlainObject(legacyChapters)) {
        report('error', 'SEEN_LEGACY_RUSAK', 'Daftar chapter di seen.json bukan objek.');
        return fail();
    }

    const project = validateProjectIdentity(ctx.projectMeta);
    if (!project.projectId) {
        report('error', 'PROYEK_TANPA_ID', 'Novel ini tidak mempunyai identitas yang sah.');
        return fail();
    }

    // Inventaris wajib daftar eksplisit. Daftar yang hilang atau tak terbaca
    // tidak membuktikan novel ini tanpa chapter, dan menggantinya dengan [] akan
    // melaporkan migrasi berhasil yang membuang seluruh catatan baca pemain.
    // Kunci seen.json juga tidak dipakai menebak inventaris: kunci itu nama folder.
    if (!Array.isArray(ctx.chapters)) {
        report('error', 'INVENTARIS_CHAPTER_TIDAK_SAH',
            'Daftar chapter novel tidak disertakan atau bukan daftar, jadi catatan baca tidak dapat dipindahkan.',
            { field: 'chapters' });
        return fail();
    }
    const list = ctx.chapters;
    const seenIds = new Map();
    list.forEach((item) => {
        const id = item && _isPlainObject(item.chapterMeta) ? validateChapterIdentity(item.chapterMeta).chapterId : null;
        if (id) seenIds.set(id, (seenIds.get(id) || 0) + 1);
    });

    const record = { version: SEEN_IDENTITY_VERSION, projectId: project.projectId, chapters: {} };
    const chapters = [];
    list.forEach((item) => {
        const name = item && typeof item.chapter === 'string' ? item.chapter : null;
        const meta = item && _isPlainObject(item.chapterMeta) ? validateChapterIdentity(item.chapterMeta) : null;
        const chapterId = meta && meta.valid ? meta.chapterId : null;
        const summary = { chapter: name, chapterId, status: 'dipindahkan', carried: 0,
            withoutIdentity: 0, unmatched: 0 };
        chapters.push(summary);

        if (!name || !chapterId || !Array.isArray(item.script)) {
            summary.status = 'ditolak';
            report('error', 'CHAPTER_TANPA_ID', 'Chapter "' + name + '" tidak mempunyai identitas atau naskah yang sah.',
                { chapter: name });
            return;
        }
        if (seenIds.get(chapterId) > 1) {
            summary.status = 'ditolak';
            report('error', 'CHAPTER_ID_TIDAK_UNIK',
                'Identitas chapter "' + name + '" dipakai lebih dari satu chapter.', { chapter: name });
            return;
        }
        if (!validateScriptIdentity(item.script).valid) {
            summary.status = 'ditolak';
            report('error', 'NASKAH_ID_TIDAK_SAH',
                'Identitas entri chapter "' + name + '" tidak sah atau ganda.', { chapter: name });
            return;
        }

        const raw = _getOwn(legacyChapters, name);
        // Bentuk yang bukan daftar diabaikan pembaca seen-tracker sekarang, jadi di
        // sini juga dibaca sebagai tidak ada, dengan peringatan.
        if (raw !== undefined && !Array.isArray(raw)) {
            report('warning', 'SEEN_LEGACY_CHAPTER_DIABAIKAN',
                'Catatan chapter "' + name + '" di seen.json bukan daftar dan diabaikan.', { chapter: name });
        }
        const legacy = new Set(Array.isArray(raw) ? raw.filter(fp => typeof fp === 'string') : []);
        const used = new Set();
        const entries = {};
        item.script.forEach((entry) => {
            if (!isTrackableLine(entry)) return;
            if (!isValidEntryId(entry[ENTRY_ID_FIELD])) { summary.withoutIdentity++; return; }
            const fp = seenFingerprint(entry);
            if (!legacy.has(fp)) return;
            used.add(fp);
            _setOwn(entries, entry[ENTRY_ID_FIELD], [fp]);
            summary.carried++;
        });
        legacy.forEach((fp) => { if (!used.has(fp)) summary.unmatched++; });
        if (summary.carried > 0) _setOwn(record.chapters, chapterId, entries);
    });

    // Inventaris kosong atau sebagian tetap sah, tapi catatan yang tidak ikut
    // pindah karena chapternya tidak terdaftar disebut, bukan hilang tanpa suara.
    const listed = new Set(chapters.map(c => c.chapter));
    Object.keys(legacyChapters).forEach((name) => {
        if (!listed.has(name) && Array.isArray(legacyChapters[name]) && legacyChapters[name].length > 0) {
            report('warning', 'SEEN_LEGACY_CHAPTER_TANPA_INVENTARIS',
                'Catatan baca chapter "' + name + '" di seen.json tidak dipindahkan karena chapter itu ' +
                'tidak ada di daftar chapter novel.', { chapter: name });
        }
    });

    const status = chapters.some(c => c.status === 'ditolak') ? 'sebagian' : 'siap';
    return { status, record, chapters, issues };
}

module.exports = {
    SAVE_IDENTITY_VERSION,
    SEEN_IDENTITY_VERSION,
    captureSaveIdentity,
    planSaveRestore,
    isTrackableLine,
    seenFingerprint,
    resolveSeenStatus,
    markEntrySeen,
    planSeenMigration
};
