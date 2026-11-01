/**
 * Schema Validator untuk Visual Novel Engine
 * 
 * Modul ini memvalidasi dan menormalisasi data canonical:
 * - novel-meta.json
 * - hub-config.json
 * - script.json entries (set_var, condition, dll)
 * 
 * Juga menyediakan migrator untuk data legacy.
 */

// =============================================
// Schema Definitions & Defaults (dari config-defaults.js)
// =============================================

const {
    NOVEL_META_DEFAULTS,
    HUB_CONFIG_DEFAULTS,
    VALID_SET_VAR_OPS,
    VALID_CONDITION_OPS,
    VALID_ENTRY_TYPES
} = require('./config-defaults');

// =============================================
// Validation Functions
// =============================================

/**
 * Validasi dan normalisasi novel-meta.json
 * @param {object} data - Data mentah dari file
 * @returns {{ valid: boolean, data: object, warnings: string[] }}
 */
function validateNovelMeta(data) {
    const warnings = [];
    const result = JSON.parse(JSON.stringify(NOVEL_META_DEFAULTS));

    if (!data || typeof data !== 'object') {
        return { valid: false, data: result, warnings: ['Data novel-meta.json bukan objek valid'] };
    }

    // Title (wajib)
    if (typeof data.title === 'string' && data.title.trim()) {
        result.title = data.title.trim();
    } else {
        warnings.push('title kosong atau tidak valid');
    }

    // storyDesc (tagline kartu, maks 80 karakter)
    if (data.storyDesc !== undefined) {
        result.storyDesc = String(data.storyDesc).substring(0, 80);
    } else if (data.description) {
        // Fallback: buat storyDesc dari 80 karakter pertama description
        result.storyDesc = String(data.description).substring(0, 80).trim();
    }

    // String fields
    ['description', 'genre', 'author', 'illustrator', 'vnMapper', 'cover', 'promotionalVideo'].forEach(key => {
        if (data[key] !== undefined) {
            result[key] = String(data[key]);
        }
    });

    // `images` (Media Showcase) dihapus 2026-07-21: tidak ada satu pun jalur
    // runtime yang membacanya, dan penulisan otomatis dari upload aset justru
    // mencemari daftar. Galeri/slideshow kini sepenuhnya urusan hub kustom.
    // Field lama sengaja TIDAK disalin ke result → hilang saat meta ditulis ulang.

    // Timestamps
    result.createdAt = data.createdAt || new Date().toISOString();
    if (data.updatedAt) result.updatedAt = data.updatedAt;
    if (data.migratedFromLegacy) result.migratedFromLegacy = true;

    // Editor-only state. This is intentionally persisted with the novel so
    // copied/deleted/recreated novels do not depend on browser localStorage.
    if (data.editorState && typeof data.editorState === 'object') {
        result.editorState = {
            ...result.editorState,
            ...data.editorState
        };

        if (data.editorState.newNovelOnboarding && typeof data.editorState.newNovelOnboarding === 'object') {
            result.editorState.newNovelOnboarding = {
                ...result.editorState.newNovelOnboarding,
                ...data.editorState.newNovelOnboarding
            };
        }
    }

    return { valid: warnings.length === 0, data: result, warnings };
}

/**
 * Validasi dan normalisasi hub-config.json
 * @param {object} data - Data mentah dari file
 * @returns {{ valid: boolean, data: object, warnings: string[] }}
 */
function validateHubConfig(data) {
    const warnings = [];
    const result = JSON.parse(JSON.stringify(HUB_CONFIG_DEFAULTS));

    if (!data || typeof data !== 'object') {
        return { valid: false, data: result, warnings: ['Data hub-config.json bukan objek valid'] };
    }

    // hubType
    if (data.hubType && ['default', 'custom'].includes(data.hubType)) {
        result.hubType = data.hubType;
    }
    result.hubModeConfirmed = data.hubModeConfirmed === true;

    // bootSequence
    if (Array.isArray(data.bootSequence)) {
        result.bootSequence = data.bootSequence;
    }

    // warningScreen
    if (data.warningScreen && typeof data.warningScreen === 'object') {
        result.warningScreen = {
            enabled: !!data.warningScreen.enabled,
            text: String(data.warningScreen.text || ''),
            style: String(data.warningScreen.style || 'default')
        };
    }

    // menu
    if (data.menu && typeof data.menu === 'object') {
        result.menu = {
            bgm: String(data.menu.bgm || ''),
            layout: String(data.menu.layout || ''),
            items: Array.isArray(data.menu.items) ? data.menu.items : [],
            background: data.menu.background && typeof data.menu.background === 'object'
                ? data.menu.background : { type: '', src: '' }
        };
    }

    // chapterConfig
    if (data.chapterConfig && typeof data.chapterConfig === 'object') {
        result.chapterConfig = data.chapterConfig;
    }

    // credits
    if (data.credits && typeof data.credits === 'object') {
        result.credits = {
            lines: Array.isArray(data.credits.lines) ? data.credits.lines.map(line => ({
                type: ['heading', 'text', 'separator'].includes(line.type) ? line.type : 'text',
                text: String(line.text || '')
            })) : []
        };
    }

    // playerProfile (pass-through)
    if (data.playerProfile && typeof data.playerProfile === 'object') {
        result.playerProfile = data.playerProfile;
    }

    return { valid: warnings.length === 0, data: result, warnings };
}

/**
 * Normalisasi satu entry script.json
 * Perbaiki legacy field names dan operator values
 * @param {object} entry - Satu baris entry dari script.json
 * @returns {object} Entry yang sudah dinormalisasi
 */
function normalizeScriptEntry(entry) {
    if (!entry || typeof entry !== 'object') return entry;

    const result = { ...entry };

    // Normalisasi set_var: legacy varName/varOp/varValue → name/op/value
    if (result.type === 'set_var') {
        if (result.varName !== undefined && result.name === undefined) {
            result.name = result.varName;
            delete result.varName;
        }
        if (result.varOp !== undefined && result.op === undefined) {
            result.op = normalizeSetVarOp(result.varOp);
            delete result.varOp;
        }
        if (result.varValue !== undefined && result.value === undefined) {
            result.value = autoDetectType(result.varValue);
            delete result.varValue;
        }
        // Normalisasi op yang sudah di field benar tapi nilainya legacy
        if (result.op) {
            result.op = normalizeSetVarOp(result.op);
        }
        // Auto-detect tipe value
        if (typeof result.value === 'string') {
            result.value = autoDetectType(result.value);
        }
    }

    // Normalisasi condition: string → object
    if (result.condition !== undefined) {
        result.condition = normalizeCondition(result.condition);
    }

    // Normalisasi condition di dalam choices
    if (result.type === 'choice' && Array.isArray(result.choices)) {
        result.choices = result.choices.map(choice => {
            if (choice.condition) {
                choice.condition = normalizeCondition(choice.condition);
            }
            // Normalisasi setVariable di choice
            if (choice.setVariable) {
                if (choice.setVariable.varName && !choice.setVariable.name) {
                    choice.setVariable.name = choice.setVariable.varName;
                    delete choice.setVariable.varName;
                }
                if (choice.setVariable.varOp && !choice.setVariable.op) {
                    choice.setVariable.op = normalizeSetVarOp(choice.setVariable.varOp);
                    delete choice.setVariable.varOp;
                }
                if (choice.setVariable.varValue !== undefined && choice.setVariable.value === undefined) {
                    choice.setVariable.value = autoDetectType(choice.setVariable.varValue);
                    delete choice.setVariable.varValue;
                }
            }
            return choice;
        });
    }

    return result;
}

/**
 * Normalisasi seluruh script.json
 * @param {Array} scriptArray - Array dari entries
 * @returns {Array} Array yang sudah dinormalisasi
 */
function normalizeScript(scriptArray) {
    if (!Array.isArray(scriptArray)) return [];
    return scriptArray.map(normalizeScriptEntry);
}

// =============================================
// Pemeriksaan naskah
//
// Dipisah dari normalisasi dengan sengaja. normalizeScript() bertugas MERAPIKAN
// dan karena itu ia diam saja terhadap apa pun yang tidak dimengertinya: root yang
// bukan array jadi [], kondisi yang tak terbaca jadi hilang. Perilaku itu wajar
// untuk sebuah normalizer, tapi berbahaya kalau hasilnya langsung ditulis ke disk,
// karena "tidak dimengerti" berubah jadi "dihapus" tanpa satu pun pesan.
//
// validateScript() menjawab pertanyaan yang berbeda: apa yang akan hilang atau
// berubah makna kalau dokumen ini diproses. Ia TIDAK memutasi input dan tidak
// menulis apa pun. Pemanggilnya yang memutuskan mau menolak atau sekadar melapor.
// =============================================

/**
 * @typedef {object} MasalahNaskah
 * @property {'error'|'warning'} severity error menahan penulisan, warning hanya melapor
 * @property {string} code kode stabil untuk dicocokkan program, bukan untuk dibaca pengguna
 * @property {number} [index] posisi entri dalam array naskah
 * @property {string} [field] nama field yang bermasalah
 * @property {string} message kalimat untuk kreator, register pengguna
 */

/**
 * Periksa satu dokumen naskah tanpa mengubahnya.
 *
 * Tipe entri yang tidak dikenal sengaja cuma warning. Naskah dari versi yang lebih
 * baru harus tetap bisa dibuka dan disimpan ulang tanpa kehilangan isinya, dan
 * menolaknya justru mengunci kreator dari naskahnya sendiri.
 *
 * @param {*} scriptArray isi script.json apa adanya
 * @returns {{ valid: boolean, issues: MasalahNaskah[] }} valid=false bila ada severity error
 */
function validateScript(scriptArray) {
    const issues = [];
    const catat = (severity, code, message, extra) => {
        issues.push(Object.assign({ severity, code, message }, extra || {}));
    };

    if (!Array.isArray(scriptArray)) {
        catat('error', 'ROOT_BUKAN_ARRAY',
            'Isi script.json harus berupa daftar entri (array), bukan ' + _sebutJenis(scriptArray) + '.');
        return { valid: false, issues };
    }

    scriptArray.forEach((entri, index) => {
        if (!entri || typeof entri !== 'object' || Array.isArray(entri)) {
            catat('error', 'ENTRI_BUKAN_OBJEK',
                'Entri nomor ' + index + ' bukan objek entri.', { index });
            return;
        }
        if (typeof entri.type !== 'string' || !entri.type.trim()) {
            catat('error', 'TIPE_HILANG',
                'Entri nomor ' + index + ' tidak mempunyai type.', { index, field: 'type' });
            return;
        }
        if (!VALID_ENTRY_TYPES.includes(entri.type)) {
            catat('warning', 'TIPE_TIDAK_DIKENAL',
                'Entri nomor ' + index + ' bertipe "' + entri.type + '" yang belum dikenal versi ini. ' +
                'Isinya dipertahankan apa adanya.', { index, field: 'type' });
        }

        _periksaKondisi(entri.condition, catat, index, 'condition');

        if (entri.type === 'set_var') {
            // Bentuk lama `varName/varOp/varValue` dan alias operator seperti `+`
            // masih ditangani normalizeScriptEntry(). Memeriksa field mentah begitu
            // saja berarti gerbang tulis menolak naskah yang selama ini tersimpan
            // baik-baik saja, dan itu kehilangan kemampuan lama, bukan perlindungan.
            // Jadi yang diperiksa adalah bentuk SESUDAH kanonikalisasi, sementara
            // kondisi tetap diperiksa mentah karena di situ normalisasi justru
            // menghapus buktinya.
            const namaVariabel = (typeof entri.name === 'string' && entri.name.trim())
                ? entri.name
                : entri.varName;
            if (typeof namaVariabel !== 'string' || !namaVariabel.trim()) {
                catat('error', 'SET_VAR_TANPA_NAMA',
                    'Entri nomor ' + index + ' mengubah variabel tanpa menyebut namanya.',
                    { index, field: 'name' });
            }
            const operatorMentah = entri.op !== undefined ? entri.op : entri.varOp;
            if (operatorMentah !== undefined &&
                !VALID_SET_VAR_OPS.includes(normalizeSetVarOp(operatorMentah))) {
                catat('error', 'OPERATOR_SET_VAR_TIDAK_DIKENAL',
                    'Entri nomor ' + index + ' memakai operator "' + operatorMentah + '" yang tidak dikenal.',
                    { index, field: 'op' });
            }
        }

        // Satu tipe, dua bentuk. `choice` dengan inputType 'text' adalah kotak isian
        // bebas (mis. nama pemain): ia memang tidak punya daftar choices, dan runtime
        // memperlakukannya sebagai entri linear. Menuntut choices di situ akan menolak
        // naskah yang benar-benar sah.
        if (entri.type === 'choice' && entri.inputType === 'text') {
            if (typeof entri.variable !== 'string' || !entri.variable.trim()) {
                catat('warning', 'ISIAN_TANPA_VARIABEL',
                    'Entri nomor ' + index + ' meminta pemain mengetik sesuatu tetapi tidak menyebut ' +
                    'variabel penampungnya, jadi yang diketik tidak akan tersimpan.',
                    { index, field: 'variable' });
            }
        } else if (entri.type === 'choice') {
            if (!Array.isArray(entri.choices)) {
                catat('error', 'CHOICE_TANPA_DAFTAR',
                    'Entri nomor ' + index + ' adalah pilihan tetapi tidak mempunyai daftar choices.',
                    { index, field: 'choices' });
            } else {
                entri.choices.forEach((opsi, nomorOpsi) => {
                    if (!opsi || typeof opsi !== 'object' || Array.isArray(opsi)) {
                        catat('error', 'OPSI_BUKAN_OBJEK',
                            'Pilihan ke-' + nomorOpsi + ' pada entri nomor ' + index + ' bukan objek.',
                            { index, field: 'choices[' + nomorOpsi + ']' });
                        return;
                    }
                    _periksaKondisi(opsi.condition, catat, index, 'choices[' + nomorOpsi + '].condition');
                });
            }
        }
    });

    return { valid: !issues.some(masalah => masalah.severity === 'error'), issues };
}

// Kondisi adalah tempat paling berbahaya di berkas ini, dan harus diperiksa dari
// bentuk MENTAHNYA. Menanyai normalizeCondition() apakah hasilnya kosong adalah
// pertanyaan yang salah: normalizer memang bertugas membuang anak yang tidak
// terbaca lalu mengembalikan sisanya, jadi `{all:[sah, rusak]}` keluar sebagai
// `{all:[sah]}` yang tampak sehat sempurna padahal separuh syaratnya lenyap.
//
// Operator salah ketik lebih parah lagi. evaluateCondition() di core.js menutup
// switch-nya dengan `default: return true`, jadi operator yang tidak dikenal bukan
// membuat syarat gagal melainkan membuatnya SELALU LOLOS. Entri rahasia yang
// dijaga `op: "typo"` tampil kepada semua pemain, tanpa error di mana pun.
/**
 * @param {boolean} [sebagaiAnak] true bila node ini anak dari not/all/any atau
 *   elemen array. Bedanya menentukan arti `null`, lihat catatan di bawah.
 */
function _periksaKondisi(condition, catat, index, field, sebagaiAnak) {
    if (condition === undefined || condition === null) {
        // Di tingkat entri, tidak punya syarat memang sah dan itu kasus paling umum.
        // Sebagai ANAK, artinya berubah total: `{not: null}` bukan "tanpa syarat"
        // melainkan negasi dari sesuatu yang tidak ada. Normalizer membuang seluruh
        // guard-nya, jadi entri yang tadinya tersembunyi berubah jadi tampil untuk
        // semua pemain. evaluateCondition() menjawab `false` untuk bentuk mentahnya
        // dan `true` sesudah guard-nya lenyap: dua jawaban berbeda, dan yang kedua
        // yang benar-benar dijalankan.
        if (sebagaiAnak) {
            catat('error', 'ANAK_KONDISI_KOSONG',
                'Salah satu bagian syarat pada entri nomor ' + index + ' kosong. ' +
                'Bagian kosong membuat seluruh syaratnya dibuang, bukan diabaikan.',
                { index, field });
        }
        return;
    }

    if (typeof condition === 'string') {
        const bersih = condition.trim();
        if (!bersih) {
            catat('error', 'KONDISI_KOSONG',
                'Syarat pada entri nomor ' + index + ' kosong. Isi syaratnya atau hapus fieldnya.',
                { index, field });
            return;
        }
        // Bentuk lama "a > 1 AND b == 2". Tiap potongannya harus terbaca, bukan
        // cukup salah satunya: potongan yang gagal diparse dibuang diam-diam.
        const potongan = bersih.split(/\s+AND\s+/i);
        potongan.forEach((bagian, i) => {
            if (parseSingleConditionString(bagian.trim())) return;
            catat('error', 'KONDISI_TIDAK_TERBACA',
                'Syarat pada entri nomor ' + index + ' tidak dapat dibaca: "' + bagian.trim() + '".',
                { index, field: potongan.length > 1 ? field + '[' + i + ']' : field });
        });
        return;
    }

    if (Array.isArray(condition)) {
        if (condition.length === 0) {
            catat('error', 'KOMBINATOR_KOSONG',
                'Daftar syarat pada entri nomor ' + index + ' kosong.', { index, field });
            return;
        }
        condition.forEach((anak, i) => _periksaKondisi(anak, catat, index, field + '[' + i + ']', true));
        return;
    }

    if (typeof condition !== 'object') {
        catat('error', 'KONDISI_TIDAK_TERBACA',
            'Syarat pada entri nomor ' + index + ' bukan bentuk syarat yang dikenal.',
            { index, field });
        return;
    }

    for (const kombinator of ['all', 'any']) {
        if (condition[kombinator] === undefined) continue;
        if (!Array.isArray(condition[kombinator]) || condition[kombinator].length === 0) {
            catat('error', 'KOMBINATOR_KOSONG',
                'Kombinator "' + kombinator + '" pada entri nomor ' + index + ' kosong atau bukan daftar.',
                { index, field: field + '.' + kombinator });
            return;
        }
        condition[kombinator].forEach((anak, i) =>
            _periksaKondisi(anak, catat, index, field + '.' + kombinator + '[' + i + ']', true));
        return;
    }
    if ('not' in condition) {
        _periksaKondisi(condition.not, catat, index, field + '.not', true);
        return;
    }

    if (typeof condition.var !== 'string' || !condition.var.trim()) {
        catat('error', 'KONDISI_TANPA_VARIABEL',
            'Syarat pada entri nomor ' + index + ' tidak menyebut variabel yang diperiksa.',
            { index, field: field + '.var' });
    }
    if (!VALID_CONDITION_OPS.includes(condition.op)) {
        catat('error', 'OPERATOR_KONDISI_TIDAK_DIKENAL',
            'Syarat pada entri nomor ' + index + ' memakai operator "' + condition.op + '" yang ' +
            'tidak dikenal. Operator asing membuat syaratnya selalu terpenuhi, jadi entri yang ' +
            'seharusnya dijaga akan tampil untuk semua pemain.',
            { index, field: field + '.op' });
        return;
    }
    // in/!in membandingkan terhadap daftar, between terhadap sepasang batas.
    // Bentuk operand yang salah dijawab core sebagai true, sama seperti operator
    // asing, jadi ia hilang tanpa suara.
    if (condition.op === 'in' || condition.op === '!in') {
        if (!Array.isArray(condition.value)) {
            catat('error', 'OPERAND_KONDISI_TIDAK_SESUAI',
                'Syarat "' + condition.op + '" pada entri nomor ' + index + ' membutuhkan daftar nilai.',
                { index, field: field + '.value' });
        }
    } else if (condition.op === 'between') {
        if (!Array.isArray(condition.value) || condition.value.length < 2) {
            catat('error', 'OPERAND_KONDISI_TIDAK_SESUAI',
                'Syarat "between" pada entri nomor ' + index + ' membutuhkan dua batas.',
                { index, field: field + '.value' });
        }
    }
}

function _sebutJenis(nilai) {
    if (nilai === null) return 'null';
    if (Array.isArray(nilai)) return 'array';
    return typeof nilai;
}

// =============================================
// Internal Helpers
// =============================================

function normalizeSetVarOp(op) {
    const opMap = {
        '+': '+=', 'add': '+=',
        '-': '-=', 'sub': '-=',
        '*': '*=', 'mul': '*=',
        '/': '/=', 'div': '/=',
        '%': '%=', 'mod': '%=',
        '=': '=', 'set': '='
    };
    return opMap[op] || op;
}

function normalizeCondition(condition) {
    if (!condition) return undefined;

    // Sudah object — validasi
    if (typeof condition === 'object' && !Array.isArray(condition)) {
        // Kombinator logika: {all:[...]}, {any:[...]}, {not: cond} — normalisasi isi,
        // JANGAN dibuang (dulu bentuk ini tersapu karena tak punya var+op).
        if (Array.isArray(condition.all)) {
            const all = condition.all.map(c => normalizeCondition(c)).filter(c => c !== undefined);
            return all.length ? { all } : undefined;
        }
        if (Array.isArray(condition.any)) {
            const any = condition.any.map(c => normalizeCondition(c)).filter(c => c !== undefined);
            return any.length ? { any } : undefined;
        }
        if (condition.not !== undefined) {
            const not = normalizeCondition(condition.not);
            return not !== undefined ? { not } : undefined;
        }
        if (condition.var && condition.op) return condition;
        return undefined;
    }

    // Array of conditions — normalisasi masing-masing
    if (Array.isArray(condition)) {
        const normalized = condition
            .map(c => normalizeCondition(c))
            .filter(c => c !== undefined);
        return normalized.length === 0 ? undefined
             : normalized.length === 1 ? normalized[0]
             : normalized;
    }
    
    // Legacy string: "varName op value" atau "var1 > 50 AND var2 == true"
    if (typeof condition === 'string') {
        const trimmed = condition.trim();
        if (!trimmed) return undefined;
        
        // Split AND
        const parts = trimmed.split(/\s+AND\s+/i);
        const parsed = parts
            .map(part => parseSingleConditionString(part.trim()))
            .filter(c => c !== null);
        
        if (parsed.length === 0) return undefined;
        return parsed.length === 1 ? parsed[0] : parsed;
    }
    
    return undefined;
}

function parseSingleConditionString(str) {
    const match = str.match(/^(\S+)\s*(==|!=|>=|<=|>|<|=)\s*(.+)$/);
    if (!match) return null;
    return {
        var: match[1],
        op: match[2] === '=' ? '==' : match[2],
        value: autoDetectType(match[3].trim())
    };
}

function autoDetectType(val) {
    if (typeof val !== 'string') return val;
    if (val === 'true') return true;
    if (val === 'false') return false;
    if (val !== '' && !isNaN(Number(val))) return Number(val);
    return val;
}

// =============================================
// Exports
// =============================================

module.exports = {
    validateNovelMeta,
    validateHubConfig,
    normalizeScriptEntry,
    normalizeScript,
    validateScript,
    normalizeCondition,
    normalizeSetVarOp,
    autoDetectType,
    NOVEL_META_DEFAULTS,
    HUB_CONFIG_DEFAULTS,
    VALID_SET_VAR_OPS,
    VALID_CONDITION_OPS,
    VALID_ENTRY_TYPES
};
