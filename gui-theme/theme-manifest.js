// ============================================================================
// 1. MANIFEST TEMA GUI
// Skema `theme.json` beserta validatornya. Modul ini murni: tidak menyentuh
// Electron, tidak menyentuh disk kecuali lewat `fsImpl` yang disuntikkan, jadi
// bisa diuji tanpa menjalankan aplikasi.
// ============================================================================

const path = require('path');
const fs = require('fs');

// Versi kontrak GapShell yang dimengerti engine ini. Tema menyebut angka yang
// sama di `engineApi`. Angka tema yang lebih besar berarti tema dibuat untuk
// engine yang lebih baru: tolak, jangan coba-coba jalankan separuh.
const ENGINE_API = 1;

// Katalog kapabilitas versi 1. Nama di sini adalah kontrak: begitu tema pihak
// ketiga memakainya, ia tidak boleh berganti nama tanpa jalur kompatibilitas.
// Yang benar-benar SUDAH ada isinya di engine ada di IMPLEMENTED_CAPABILITIES;
// sisanya dikenali manifest supaya tema bisa mendeklarasikannya lebih dulu,
// tapi `GapShell.theme.has()` tetap jujur bilang belum tersedia.
const KNOWN_CAPABILITIES = [
    'nav',
    'profile',
    'wallpaper',
    'videoWallpaper',
    'musicPlayer',
    'visualizer',
    'ping',
    'system',
    'overlay',
    'boot',
    'options'
];

const IMPLEMENTED_CAPABILITIES = ['nav', 'profile', 'wallpaper', 'videoWallpaper', 'musicPlayer', 'ping', 'system', 'options'];

// Mode "builtin" berarti aplikasi yang menggambar isinya di dalam dokumen tema,
// dan itu menuntut komponen tersendiri yang belum ditulis untuk semua
// kapabilitas. Yang sudah punya jalannya cuma wallpaper: permukaan tema dibuat
// tembus pandang sehingga wallpaper aplikasi terlihat di belakangnya.
// Sisanya ditolak dengan jelas, bukan diterima lalu diam-diam jadi "custom".
const BUILTIN_READY = ['wallpaper'];

const CAPABILITY_MODES = ['builtin', 'custom', 'off'];
const TIERS = ['css', 'shell'];
const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

// Id tema bawaan yang berarti "jangan pakai tema apa pun". Bukan folder, dan
// tidak boleh dipakai ulang oleh tema lain.
const DEFAULT_THEME_ID = 'default';

function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Memvalidasi isi theme.json.
 *
 * Mengembalikan `{ ok: true, theme }` atau `{ ok: false, reasons: [...] }`.
 * Alasan ditulis dengan register pengguna karena ia muncul di notifikasi dan di
 * daftar tema, bukan cuma di konsol.
 */
function validateManifest(raw, { folderId, themeDir, fsImpl = fs } = {}) {
    const reasons = [];

    if (!isPlainObject(raw)) {
        return { ok: false, reasons: ['Berkas theme.json tidak berisi objek JSON yang sah.'] };
    }

    const id = typeof raw.id === 'string' ? raw.id.trim() : '';
    if (!ID_PATTERN.test(id)) {
        reasons.push('Kolom "id" harus berupa huruf kecil, angka, atau tanda hubung, dan diawali huruf atau angka.');
    } else if (id === DEFAULT_THEME_ID) {
        reasons.push('Id "default" dipakai aplikasi untuk tampilan bawaan dan tidak bisa dipakai tema lain.');
    } else if (folderId && id !== folderId) {
        // Id yang tidak sama dengan nama foldernya membuat dua tema bisa saling
        // menimpa di setelan tersimpan. Lebih baik ditolak daripada ditebak.
        reasons.push(`Kolom "id" (${id}) harus sama dengan nama folder temanya (${folderId}).`);
    }

    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    if (!name || name.length > 64) {
        reasons.push('Kolom "name" wajib diisi dan panjangnya maksimal 64 karakter.');
    }

    if (typeof raw.version !== 'string' || !raw.version.trim()) {
        reasons.push('Kolom "version" wajib diisi, misalnya "1.0.0".');
    }

    const engineApi = raw.engineApi;
    if (!Number.isInteger(engineApi) || engineApi < 1) {
        reasons.push('Kolom "engineApi" wajib berupa bilangan bulat, minimal 1.');
    } else if (engineApi > ENGINE_API) {
        reasons.push(`Tema ini dibuat untuk engine versi ${engineApi}, sedangkan aplikasi ini mendukung sampai versi ${ENGINE_API}.`);
    }

    const tier = typeof raw.tier === 'string' ? raw.tier : '';
    if (!TIERS.includes(tier)) {
        reasons.push('Kolom "tier" harus "css" atau "shell".');
    }

    const entry = typeof raw.entry === 'string' ? raw.entry.trim() : '';
    if (!entry) {
        reasons.push('Kolom "entry" wajib diisi, berisi nama berkas utama tema.');
    } else if (path.isAbsolute(entry) || entry.split(/[\\/]/).includes('..')) {
        // Entry yang boleh keluar folder tema berarti tema bisa menunjuk berkas
        // aplikasi mana pun sebagai dirinya sendiri.
        reasons.push('Kolom "entry" harus menunjuk berkas di dalam folder tema itu sendiri.');
    } else if (tier === 'css' && !entry.toLowerCase().endsWith('.css')) {
        reasons.push('Tema bertingkat "css" harus menunjuk berkas .css pada kolom "entry".');
    } else if (tier === 'shell' && !entry.toLowerCase().endsWith('.html')) {
        reasons.push('Tema bertingkat "shell" harus menunjuk berkas .html pada kolom "entry".');
    } else if (themeDir && !fsImpl.existsSync(path.join(themeDir, entry))) {
        reasons.push(`Berkas "${entry}" yang disebut pada kolom "entry" tidak ditemukan di folder tema.`);
    }

    // Lembar gaya tambahan yang berlaku pada DOKUMEN APLIKASI, bukan pada
    // halaman tema. Ini yang membuat tema shell bisa ikut menata options modal,
    // popup, dan notifikasi. Isinya diperiksa saat dimuat (lihat theme-loader),
    // jadi di sini cukup bentuk pathnya.
    let appCss = '';
    if (raw.appCss !== undefined) {
        appCss = typeof raw.appCss === 'string' ? raw.appCss.trim() : '';
        if (!appCss) {
            reasons.push('Kolom "appCss" harus berupa nama berkas .css di dalam folder tema.');
        } else if (tier !== 'shell') {
            reasons.push('Kolom "appCss" hanya berlaku untuk tema bertingkat "shell". Tema "css" sudah memakai kolom "entry" untuk itu.');
        } else if (path.isAbsolute(appCss) || appCss.split(/[\\/]/).includes('..')) {
            reasons.push('Kolom "appCss" harus menunjuk berkas di dalam folder tema itu sendiri.');
        } else if (!appCss.toLowerCase().endsWith('.css')) {
            reasons.push('Kolom "appCss" harus menunjuk berkas berakhiran .css.');
        } else if (themeDir && !fsImpl.existsSync(path.join(themeDir, appCss))) {
            reasons.push(`Berkas "${appCss}" yang disebut pada kolom "appCss" tidak ditemukan di folder tema.`);
        }
    }

    const capabilities = {};
    if (raw.capabilities !== undefined) {
        if (!isPlainObject(raw.capabilities)) {
            reasons.push('Kolom "capabilities" harus berupa objek.');
        } else {
            for (const [nama, mode] of Object.entries(raw.capabilities)) {
                if (!KNOWN_CAPABILITIES.includes(nama)) {
                    reasons.push(`Kapabilitas "${nama}" tidak dikenal oleh aplikasi ini.`);
                    continue;
                }
                if (!CAPABILITY_MODES.includes(mode)) {
                    reasons.push(`Kapabilitas "${nama}" harus bernilai "builtin", "custom", atau "off".`);
                    continue;
                }
                if (mode === 'builtin' && !BUILTIN_READY.includes(nama)) {
                    reasons.push(`Mode "builtin" belum tersedia untuk kapabilitas "${nama}" di aplikasi versi ini.`);
                    continue;
                }
                capabilities[nama] = mode;
            }
        }
    }

    if (reasons.length) return { ok: false, reasons };

    return {
        ok: true,
        theme: {
            id,
            name,
            version: raw.version.trim(),
            author: typeof raw.author === 'string' ? raw.author.trim() : '',
            engineApi,
            tier,
            entry,
            appCss,
            capabilities
        }
    };
}

module.exports = {
    ENGINE_API,
    KNOWN_CAPABILITIES,
    IMPLEMENTED_CAPABILITIES,
    BUILTIN_READY,
    CAPABILITY_MODES,
    TIERS,
    DEFAULT_THEME_ID,
    validateManifest
};
