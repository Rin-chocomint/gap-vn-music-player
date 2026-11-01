// ============================================================================
// 2. LOADER TEMA GUI (main process)
// Memindai tema bawaan dan tema pengguna, memagari sesi permukaan tema, dan
// menyediakan penyimpanan kecil per-tema. Renderer tidak pernah membaca folder
// tema sendiri: semua lewat IPC di sini supaya satu tempat saja yang memutuskan
// berkas mana yang boleh dibaca.
// ============================================================================

const path = require('path');
const fs = require('fs');
const { app, ipcMain, session } = require('electron');

const { validateManifest, ENGINE_API, IMPLEMENTED_CAPABILITIES, DEFAULT_THEME_ID } = require('./theme-manifest');

// Sesi terpisah untuk permukaan tema. Dipakai dua kali: sebagai partition pada
// tag <webview> di renderer, dan sebagai pegangan untuk memasang pagar jaringan
// di bawah. Keduanya harus persis sama, jadi nilainya diekspor.
const THEME_PARTITION = 'gui-theme';

const USER_THEME_DIRECTORY_NAME = 'gui-themes';
const STORAGE_FILE_NAME = 'gui-theme-storage.json';

// Batas penyimpanan per tema. Angkanya sengaja kecil: ini tempat menyimpan
// preferensi tampilan milik tema (tab terakhir, posisi panel), bukan tempat
// menitipkan data.
const MAX_STORAGE_BYTES = 256 * 1024;

// Skema yang dipakai halaman tema. file: untuk berkasnya sendiri, data: dan
// blob: untuk aset yang ia rakit sendiri. Selain ini diblokir: tema cuma boleh
// memakai kapabilitas yang disediakan aplikasi, dan jaringan bukan salah satunya.
const ALLOWED_SCHEMES = ['file:', 'data:', 'blob:', 'devtools:'];

function builtinThemeDirectory() {
    return path.join(__dirname, '..', 'renderer', 'screens', 'themes');
}

function userThemeDirectory() {
    return path.join(app.getPath('userData'), USER_THEME_DIRECTORY_NAME);
}

function storageFilePath() {
    return path.join(app.getPath('userData'), STORAGE_FILE_NAME);
}

// ---- Pemindaian ----

function readThemeFolder(baseDir, folderId, origin) {
    const themeDir = path.join(baseDir, folderId);
    const manifestPath = path.join(themeDir, 'theme.json');
    if (!fs.existsSync(manifestPath)) return null;

    let raw;
    try {
        raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (e) {
        return { ok: false, id: folderId, origin, reasons: [`Berkas theme.json tidak bisa dibaca: ${e.message}`] };
    }

    const hasil = validateManifest(raw, { folderId, themeDir });
    if (!hasil.ok) return { ok: false, id: folderId, origin, reasons: hasil.reasons };

    return {
        ok: true,
        origin,
        dir: themeDir,
        entryPath: path.join(themeDir, hasil.theme.entry),
        ...hasil.theme
    };
}

function scanDirectory(baseDir, origin) {
    const diterima = [];
    const ditolak = [];
    if (!fs.existsSync(baseDir)) return { diterima, ditolak };

    for (const nama of fs.readdirSync(baseDir)) {
        let statInfo;
        try {
            statInfo = fs.statSync(path.join(baseDir, nama));
        } catch (e) {
            continue;
        }
        if (!statInfo.isDirectory()) continue;

        const hasil = readThemeFolder(baseDir, nama, origin);
        if (!hasil) continue;
        (hasil.ok ? diterima : ditolak).push(hasil);
    }
    return { diterima, ditolak };
}

/**
 * Daftar tema yang bisa dipilih pengguna.
 *
 * Tema bawaan selalu menang saat id-nya bentrok dengan tema pengguna. Alasannya
 * bukan gengsi: tema bawaan ikut paket rilis, jadi kalau tema pengguna boleh
 * menimpanya, satu folder salah nama bisa mematikan tampilan bawaan tanpa jejak
 * yang jelas.
 */
function listThemes() {
    const bawaan = scanDirectory(builtinThemeDirectory(), 'bawaan');

    const dirPengguna = userThemeDirectory();
    try {
        // Dibuat sekali supaya pengguna punya tempat yang jelas untuk menaruh tema.
        if (!fs.existsSync(dirPengguna)) fs.mkdirSync(dirPengguna, { recursive: true });
    } catch (e) {
        console.warn('[GuiTheme] Folder tema pengguna tidak bisa dibuat:', e.message);
    }
    const pengguna = scanDirectory(dirPengguna, 'pengguna');

    const idBawaan = new Set(bawaan.diterima.map((t) => t.id));
    const ditolak = [...bawaan.ditolak, ...pengguna.ditolak];
    const diterima = [...bawaan.diterima];

    for (const tema of pengguna.diterima) {
        if (idBawaan.has(tema.id)) {
            ditolak.push({
                ok: false,
                id: tema.id,
                origin: 'pengguna',
                reasons: [`Id "${tema.id}" sudah dipakai tema bawaan. Ganti nama folder dan kolom "id" tema ini.`]
            });
            continue;
        }
        diterima.push(tema);
    }

    const bawaanDefault = {
        ok: true,
        id: DEFAULT_THEME_ID,
        name: 'Default',
        version: app.getVersion(),
        author: '',
        engineApi: ENGINE_API,
        tier: 'default',
        entry: '',
        entryPath: '',
        dir: '',
        origin: 'bawaan',
        capabilities: {}
    };

    return {
        engineApi: ENGINE_API,
        partition: THEME_PARTITION,
        implemented: IMPLEMENTED_CAPABILITIES,
        themes: [bawaanDefault, ...diterima],
        rejected: ditolak,
        userDirectory: dirPengguna
    };
}

// ---- Penyimpanan kecil per tema ----

function readStorageFile() {
    try {
        const isi = fs.readFileSync(storageFilePath(), 'utf8');
        const data = JSON.parse(isi);
        return data && typeof data === 'object' ? data : {};
    } catch (e) {
        return {};
    }
}

function writeStorageFile(data) {
    const target = storageFilePath();
    const sementara = `${target}.tmp`;
    fs.writeFileSync(sementara, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(sementara, target);
}

function readThemeStorage(themeId) {
    const semua = readStorageFile();
    const milik = semua[themeId];
    return milik && typeof milik === 'object' ? milik : {};
}

function writeThemeStorage(themeId, isi) {
    const teks = JSON.stringify(isi || {});
    if (Buffer.byteLength(teks, 'utf8') > MAX_STORAGE_BYTES) {
        return { ok: false, alasan: 'Penyimpanan tema melebihi batas 256 KB.' };
    }
    const semua = readStorageFile();
    semua[themeId] = isi || {};
    try {
        writeStorageFile(semua);
        return { ok: true };
    } catch (e) {
        return { ok: false, alasan: e.message };
    }
}

// ---- Pagar ----

function installSessionFence() {
    const sesi = session.fromPartition(THEME_PARTITION);

    // Pagar jaringan. Node sudah tidak ada di permukaan tema karena
    // nodeIntegration mati, tapi fetch/XHR/WebSocket tetap API web biasa.
    // Membiarkannya berarti tema masih bisa menelepon keluar, dan itu di luar
    // janji "cuma kapabilitas yang disediakan aplikasi".
    sesi.webRequest.onBeforeRequest((detail, callback) => {
        let skema = '';
        try {
            skema = new URL(detail.url).protocol;
        } catch (e) {
            skema = '';
        }
        if (ALLOWED_SCHEMES.includes(skema)) return callback({ cancel: false });

        console.warn(`[GuiTheme] Permintaan keluar dari tema diblokir: ${detail.url}`);
        callback({ cancel: true });
    });

    // Tema tidak punya alasan meminta kamera, mikrofon, lokasi, atau notifikasi
    // sistem. Semua yang butuh izin sistem seharusnya lewat kapabilitas.
    sesi.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    sesi.setPermissionCheckHandler(() => false);

    return sesi;
}

/**
 * Hotkey safe mode yang tidak bisa ditelan tema.
 *
 * Dipasang di main process lewat `before-input-event`, bukan lewat listener
 * keydown di halaman. Bedanya nyata: tema yang memanggil preventDefault pada
 * semua keydown, atau tema yang script-nya mati total, tetap bisa ditinggalkan.
 */
function installSafeModeHotkey(sesiTema) {
    app.on('web-contents-created', (_event, contents) => {
        if (contents.session !== sesiTema) return;

        contents.on('before-input-event', (_e, input) => {
            if (input.type !== 'keyDown') return;
            if (!input.control || !input.alt) return;
            if (String(input.key).toLowerCase() !== 't') return;

            const host = typeof contents.hostWebContents === 'object' ? contents.hostWebContents : null;
            if (host && !host.isDestroyed()) {
                host.send('gui-theme:force-default', { alasan: 'Safe mode diminta lewat Ctrl+Alt+T.' });
            }
        });
    });
}

/**
 * DevTools untuk halaman tema.
 *
 * DevTools jendela utama tidak bisa memeriksa isi permukaan tema: itu halaman
 * lain dengan proses sendiri. Tanpa jalan masuk tersendiri, pembuat tema tidak
 * punya cara melihat elemennya sama sekali. Dipasang di main process dengan
 * alasan yang sama seperti safe mode: harus tetap bisa dipanggil walau fokus
 * sedang berada di dalam halaman tema.
 */
function installDevToolsHotkey(sesiTema) {
    app.on('web-contents-created', (_event, contents) => {
        if (contents.session !== sesiTema) return;

        contents.on('before-input-event', (_e, input) => {
            if (input.type !== 'keyDown') return;
            if (!input.control || !input.alt) return;
            if (String(input.key).toLowerCase() !== 'i') return;
            if (contents.isDevToolsOpened()) contents.closeDevTools();
            else contents.openDevTools({ mode: 'detach' });
        });
    });
}

// ---- Lembar gaya milik tema ----

// CSS bukan kode, tapi CSS bisa menelepon keluar: `@import url(https://...)`,
// `background: url(https://.../?x)`, dan `@font-face` semuanya permintaan
// jaringan sungguhan. Dipasangkan dengan selektor atribut, itu cukup untuk
// membocorkan isi field ke luar.
//
// Halaman tema sudah dipagari sesinya sendiri, tapi lembar gaya ini berlaku di
// DOKUMEN APLIKASI yang memang butuh jaringan untuk hal lain. Jadi pagarnya
// tidak bisa di lapisan sesi, melainkan di sini: isinya dibaca, diperiksa, baru
// diserahkan ke renderer sebagai teks. Berkasnya sendiri tidak pernah dijadikan
// href, supaya tidak ada jalan memuat sesuatu yang belum lewat pemeriksaan ini.
const MAX_STYLESHEET_BYTES = 512 * 1024;
const URL_TOKEN_RE = /url\(\s*(['"]?)([^'")]*)\1\s*\)/gi;

function prepareStyleSheet(themeDir, relPath) {
    const target = path.join(themeDir, relPath);
    let css;
    try {
        css = fs.readFileSync(target, 'utf8');
    } catch (e) {
        return { ok: false, reasons: [`Berkas gaya "${relPath}" tidak bisa dibaca: ${e.message}`] };
    }

    if (Buffer.byteLength(css, 'utf8') > MAX_STYLESHEET_BYTES) {
        return { ok: false, reasons: [`Berkas gaya "${relPath}" melebihi batas 512 KB.`] };
    }

    if (/@import/i.test(css)) {
        return { ok: false, reasons: [`Berkas gaya "${relPath}" memakai @import, dan itu tidak diizinkan. Satukan isinya ke satu berkas.`] };
    }

    // Jaring kasar tapi efektif: alamat apa pun yang berbentuk skema tidak punya
    // urusan di lembar gaya tema. Path relatif dan data: URI tidak pernah memuat
    // "://", jadi yang tersaring memang cuma yang menunjuk keluar.
    if (/:\/\//.test(css)) {
        return { ok: false, reasons: [`Berkas gaya "${relPath}" memuat alamat internet. Tema tidak boleh memuat berkas dari luar folder temanya sendiri.`] };
    }

    const baseUrl = 'file:///' + themeDir.replace(/\\/g, '/');
    const alasan = [];

    // Gaya ini disuntikkan ke dokumen aplikasi, jadi path relatif di dalamnya
    // akan dicari relatif terhadap index.html, bukan folder tema. Diubah jadi
    // alamat penuh di sini supaya aset tema tetap ketemu.
    const hasil = css.replace(URL_TOKEN_RE, (cocok, kutip, nilai) => {
        const bersih = String(nilai || '').trim();
        if (!bersih || /^data:/i.test(bersih) || bersih.startsWith('#')) return cocok;
        if (path.isAbsolute(bersih) || bersih.startsWith('/') || bersih.split(/[\\/]/).includes('..')) {
            alasan.push(`Berkas gaya "${relPath}" menunjuk berkas di luar folder tema: ${bersih}`);
            return cocok;
        }
        const segmen = bersih.split(/[\\/]/).map(encodeURIComponent).join('/');
        return `url("${baseUrl}/${segmen}")`;
    });

    if (alasan.length) return { ok: false, reasons: alasan };

    return { ok: true, css: hasil };
}

// ---- Gambar sampul dari alamat luar ----

// Sampul lagu online berupa alamat https milik layanan musiknya. Halaman tema
// dipagari dari jaringan, jadi alamat itu tidak akan pernah termuat di sana:
// yang terlihat cuma kotak kosong. Gambarnya diambil di sini lalu diserahkan
// sebagai data URI, sehingga pagarnya tetap utuh dan temanya tetap dapat sampul.
//
// Alamatnya bukan dari tema: ia datang dari keadaan pemutar milik aplikasi.
// Tema tidak punya cara meminta alamat sembarangan lewat jalur ini.
const MAX_COVER_BYTES = 4 * 1024 * 1024;
const COVER_TIMEOUT_MS = 8000;

function fetchCoverAsDataUrl(url) {
    return new Promise((resolve) => {
        let alamat;
        try {
            alamat = new URL(String(url));
        } catch (e) {
            return resolve(null);
        }
        if (alamat.protocol !== 'https:' && alamat.protocol !== 'http:') return resolve(null);

        const modul = alamat.protocol === 'https:' ? require('https') : require('http');
        const permintaan = modul.get(alamat.href, (respons) => {
            const tipe = String(respons.headers['content-type'] || '');
            if (respons.statusCode !== 200 || !tipe.startsWith('image/')) {
                respons.resume();
                return resolve(null);
            }

            const potongan = [];
            let ukuran = 0;
            respons.on('data', (bagian) => {
                ukuran += bagian.length;
                if (ukuran > MAX_COVER_BYTES) {
                    permintaan.destroy();
                    return resolve(null);
                }
                potongan.push(bagian);
            });
            respons.on('end', () => {
                const isi = Buffer.concat(potongan);
                resolve(`data:${tipe.split(';')[0]};base64,${isi.toString('base64')}`);
            });
        });

        permintaan.on('error', () => resolve(null));
        permintaan.setTimeout(COVER_TIMEOUT_MS, () => {
            permintaan.destroy();
            resolve(null);
        });
    });
}

// ---- Pemantauan berkas tema ----

let activeWatch = null;

function stopWatching() {
    if (!activeWatch) return;
    if (activeWatch.timer) clearTimeout(activeWatch.timer);
    try {
        activeWatch.watcher.close();
    } catch (e) { /* watcher sudah mati duluan, tidak apa-apa */ }
    activeWatch = null;
}

/**
 * Memantau folder tema yang sedang dipakai, lalu memberi kabar ke renderer tiap
 * ada berkas berubah. Ini yang membuat menggarap tema tidak perlu tutup-buka
 * aplikasi terus.
 *
 * Yang dipantau hanya tema aktif. Memantau seluruh folder tema berarti menahan
 * watcher untuk tema yang tidak sedang dilihat siapa pun.
 */
function startWatching(themeId, sender) {
    stopWatching();
    if (!themeId || themeId === DEFAULT_THEME_ID) return { watching: false };

    const tema = listThemes().themes.find((t) => t.id === themeId);
    if (!tema || !tema.dir) return { watching: false };

    let watcher;
    try {
        watcher = fs.watch(tema.dir, { recursive: true }, () => {
            if (!activeWatch) return;
            if (activeWatch.timer) clearTimeout(activeWatch.timer);
            // Penyunting teks jarang menulis sekali. Sebagian menulis berkas
            // sementara dulu lalu rename, sebagian menulis dua kali beruntun.
            // Tanpa jeda ini satu Ctrl+S bisa memuat ulang tema tiga kali, dan
            // yang terakhir kebagian berkas yang belum utuh.
            activeWatch.timer = setTimeout(() => {
                if (sender.isDestroyed()) return stopWatching();
                sender.send('gui-theme:changed', { id: themeId });
            }, 250);
        });
    } catch (e) {
        console.warn('[GuiTheme] Folder tema tidak bisa dipantau:', e.message);
        return { watching: false };
    }

    activeWatch = { id: themeId, watcher, timer: null };
    return { watching: true };
}

// ---- Pemasangan ----

let sudahDipasang = false;

function install() {
    if (sudahDipasang) return;
    sudahDipasang = true;

    const sesiTema = installSessionFence();
    installSafeModeHotkey(sesiTema);
    installDevToolsHotkey(sesiTema);

    ipcMain.handle('gui-theme:cover-data-url', (_event, url) => fetchCoverAsDataUrl(url));

    ipcMain.handle('gui-theme:list', () => listThemes());

    ipcMain.handle('gui-theme:watch', (event, themeId) => startWatching(themeId, event.sender));

    // `which`: 'entry' untuk tema tingkat css, 'app' untuk lembar gaya tambahan
    // milik tema shell. Keduanya lewat pemeriksaan yang sama.
    ipcMain.handle('gui-theme:stylesheet', (_event, themeId, which) => {
        const tema = listThemes().themes.find((t) => t.id === themeId);
        if (!tema || !tema.dir) return { ok: false, reasons: ['Tema tidak ditemukan.'] };

        const relPath = which === 'app' ? tema.appCss : tema.entry;
        if (!relPath) return { ok: false, reasons: [] };

        return prepareStyleSheet(tema.dir, relPath);
    });

    ipcMain.handle('gui-theme:storage-read', (_event, themeId) => {
        if (typeof themeId !== 'string' || !themeId) return {};
        return readThemeStorage(themeId);
    });

    ipcMain.handle('gui-theme:storage-write', (_event, themeId, isi) => {
        if (typeof themeId !== 'string' || !themeId) return { ok: false, alasan: 'Id tema tidak sah.' };
        return writeThemeStorage(themeId, isi);
    });

    console.log('[GuiTheme] Loader tema GUI terpasang. Partition:', THEME_PARTITION);
}

module.exports = {
    THEME_PARTITION,
    install,
    listThemes,
    startWatching,
    stopWatching,
    prepareStyleSheet,
    fetchCoverAsDataUrl,
    readThemeStorage,
    writeThemeStorage,
    builtinThemeDirectory,
    userThemeDirectory
};
