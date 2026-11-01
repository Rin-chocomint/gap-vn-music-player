// =============================================
// Rin.js — Achievement Manager
//
// Achievement first-class per-novel:
//   <novel>/achievements.json        — definisi milik author (di-CRUD editor):
//       [{ id, title, desc?, icon?, hidden?, unlockFlag? }, ...]
//   <novel>/achievements-state.json  — progres pemain (otomatis, JANGAN diedit):
//       { unlocked: { <id>: "<ISO timestamp>" } }
//
// Dua jalur unlock:
//   1. Manual  — custom command bawaan `unlock_achievement` (player global,
//      hub-bridge-commands.js) atau `VNHub.achievements.unlock(id)` dari hub.
//   2. Otomatis — def ber-`unlockFlag`: saat `achievements:list` dipanggil
//      (hub ready / chapter return), flag hub-flags.json + story-vars.json
//      dicek; yang truthy di-unlock saat itu juga (lazy sweep) dan dilaporkan
//      sebagai `newlyUnlocked` supaya pemanggil bisa menampilkan toast.
//      Reuse jembatan cerita→hub yang sudah ada — tanpa mekanisme baru.
//
// State di berkas, bukan localStorage (Prinsip P3: bisa di-diff/backup,
// konsisten dengan hub-flags.json/story-vars.json).
// =============================================

const path = require('path');
const fs = require('fs');
const { validatePathComponent, resolvePathWithinRoot } = require('./path-utils');
const { atomicWriteFileSync } = require('./atomic-writer');
const progressGate = require('./progress-gate');
const { createNovelWriteScope } = require('./novel-write-scope');

/**
 * Hitung pencapaian yang sudah terbuka. PEMBACAAN MURNI — tidak menyapu
 * unlockFlag dan tidak menulis apa pun, karena pemanggilnya adalah status
 * Discord: sesuatu yang ikut berjalan di latar tidak boleh mengubah progres
 * pemain sebagai efek samping.
 *
 * Novel tanpa achievements.json mengembalikan total 0 — pemanggil memakai itu
 * sebagai tanda "jangan tampilkan hitungannya sama sekali", bukan "0 dari 0".
 *
 * @returns {{terbuka: number, total: number}}
 */
function hitungPencapaian(novelPath) {
    const kosong = { terbuka: 0, total: 0 };
    if (!novelPath) return kosong;
    try {
        const defs = JSON.parse(fs.readFileSync(path.join(novelPath, 'achievements.json'), 'utf-8'));
        if (!Array.isArray(defs) || defs.length === 0) return kosong;
        const sah = defs.filter((d) => d && typeof d.id === 'string' && d.id);
        let terbuka = 0;
        try {
            const state = JSON.parse(fs.readFileSync(path.join(novelPath, 'achievements-state.json'), 'utf-8'));
            const dibuka = (state && typeof state.unlocked === 'object' && state.unlocked) || {};
            terbuka = sah.filter((d) => dibuka[d.id]).length;
        } catch (e) { /* belum ada progres = nol terbuka */ }
        return { terbuka, total: sah.length };
    } catch (e) {
        return kosong;
    }
}

function registerHandlers({ ipcMain, visualNovelsDirectory, chapterCoordinator }) {
    // Definisi achievement milik kreator ikut koordinator perakitan yang SAMA dengan
    // writer novel lain (VN-07 C3D). Dirakit sebelum handler mana pun: tanpa
    // koordinator yang lengkap tidak ada yang terpasang, termasuk handler state pemain
    // di bawah yang sendiri tidak mengambil lock.
    const defsScope = createNovelWriteScope({
        coordinator: chapterCoordinator,
        visualNovelsRoot: visualNovelsDirectory,
        owner: 'achievement-manager.registerHandlers'
    });

    function _novelPath(novelTitle) {
        if (!novelTitle) return null;
        const safeNovelTitle = validatePathComponent(novelTitle, 'Nama novel');
        return resolvePathWithinRoot(visualNovelsDirectory, safeNovelTitle);
    }

    function _readDefs(novelPath) {
        try {
            const p = path.join(novelPath, 'achievements.json');
            if (!fs.existsSync(p)) return [];
            const data = JSON.parse(fs.readFileSync(p, 'utf-8'));
            if (!Array.isArray(data)) return [];
            return data.filter((d) => d && typeof d.id === 'string' && d.id);
        } catch (e) {
            console.error('[Achievements] achievements.json tidak valid, diabaikan:', e.message);
            return [];
        }
    }

    // Pembacaan state yang sadar overlay preview. Tanpa ini unlock sementara
    // tidak pernah terlihat oleh daftar yang dirender preview itu sendiri.
    // Sentuhan pertama membekukan dokumennya (lihat preview-overlay.js): daftar
    // yang dibuka dua kali dalam satu preview tidak boleh berubah isinya cuma
    // karena pemain di window sebelah membuka achievement.
    function _readStateFor(overlay, novelTitle, novelPath) {
        if (!overlay) return _readState(novelPath);
        const doc = overlay.readOrCapture(novelTitle, 'achievements-state', () => _readState(novelPath));
        return { unlocked: (doc && doc.unlocked) || {} };
    }

    function _readState(novelPath) {
        try {
            const p = path.join(novelPath, 'achievements-state.json');
            if (!fs.existsSync(p)) return { unlocked: {} };
            const data = JSON.parse(fs.readFileSync(p, 'utf-8'));
            if (!data || typeof data.unlocked !== 'object' || !data.unlocked) return { unlocked: {} };
            return data;
        } catch (e) {
            console.error('[Achievements] achievements-state.json korup, mulai kosong:', e.message);
            return { unlocked: {} };
        }
    }

    function _writeState(novelPath, state) {
        atomicWriteFileSync(
            resolvePathWithinRoot(novelPath, 'achievements-state.json'),
            JSON.stringify(state, null, 2),
            { encoding: 'utf8' }
        );
    }

    function _diskHubFlags(novelPath) {
        try {
            const p = path.join(novelPath, 'hub-flags.json');
            if (!fs.existsSync(p)) return { flags: {} };
            const d = JSON.parse(fs.readFileSync(p, 'utf-8'));
            return { flags: (d && typeof d.flags === 'object' && d.flags) || {} };
        } catch (e) { return { flags: {} }; }   // korup, dianggap kosong
    }

    function _diskStoryVars(novelPath) {
        try {
            const p = path.join(novelPath, 'story-vars.json');
            if (!fs.existsSync(p)) return { vars: {} };
            const d = JSON.parse(fs.readFileSync(p, 'utf-8'));
            return { vars: (d && typeof d.vars === 'object' && d.vars) || {} };
        } catch (e) { return { vars: {} }; }
    }

    // Gabungan flag persisten yang bisa dijadikan syarat unlockFlag:
    // hub-flags.json (eksplisit via set_hub_flag) + story-vars.json (snapshot
    // variabel sesi terakhir; menang bila key sama, nilai paling segar).
    //
    // Lewat overlay yang sama dengan pembacanya yang lain saat preview. Syarat
    // yang dibaca langsung dari disk membuat sweep preview menilai flag milik
    // pemain, bukan flag yang barusan diset di preview itu: kreator men-set flag
    // pemicunya, membuka Extras, dan achievement-nya tetap terkunci tanpa alasan
    // yang kelihatan.
    function _readFlagsAndVars(overlay, novelTitle, novelPath) {
        const out = {};
        const hubDoc = overlay
            ? overlay.readOrCapture(novelTitle, 'hub-flags', () => _diskHubFlags(novelPath))
            : _diskHubFlags(novelPath);
        Object.assign(out, (hubDoc && hubDoc.flags) || {});
        const varsDoc = overlay
            ? overlay.readOrCapture(novelTitle, 'story-vars', () => _diskStoryVars(novelPath))
            : _diskStoryVars(novelPath);
        Object.assign(out, (varsDoc && varsDoc.vars) || {});
        return out;
    }

    // Lazy sweep: unlock semua def ber-unlockFlag yang flag-nya truthy.
    // Return array def yang BARU ter-unlock pada panggilan ini.
    //
    // Preview ikut menyapu, tapi hasilnya mendarat di overlay. Dulu sweep preview
    // dimatikan sepenuhnya dengan alasan "melihat bukan memainkan", dan itu benar
    // untuk panel Extras milik editor (sweep:false). Untuk preview yang sedang
    // MEMAINKAN novelnya, mematikannya berarti satu-satunya jalur unlock otomatis
    // tidak pernah bisa dicoba sebelum dirilis: kreator harus menebak apakah
    // unlockFlag-nya benar.
    function _sweepAutoUnlocks(overlay, novelTitle, novelPath, defs, state) {
        const flagged = defs.filter((d) => d.unlockFlag && !state.unlocked[d.id]);
        if (flagged.length === 0) return [];
        const flags = _readFlagsAndVars(overlay, novelTitle, novelPath);
        const newly = [];
        flagged.forEach((d) => {
            if (flags[d.unlockFlag]) {
                state.unlocked[d.id] = new Date().toISOString();
                newly.push(d);
            }
        });
        if (newly.length > 0) {
            if (overlay) overlay.writeDoc(novelTitle, 'achievements-state', state);
            else _writeState(novelPath, state);
            console.log(`[Achievements] Auto-unlock ${newly.length} achievement${overlay ? ' (preview)' : ''}:`,
                newly.map((d) => d.id).join(', '));
        }
        return newly;
    }

    // `sweep: false` — pembacaan MURNI, tanpa efek samping. Dipakai editor:
    // membuka panel Extras untuk melihat definisi tidak boleh ikut meng-unlock
    // achievement ber-unlockFlag di progres pemain (melihat ≠ memainkan).
    ipcMain.handle('achievements:list', async (event, { novelTitle, sweep = true } = {}) => {
        try {
            const novelPath = _novelPath(novelTitle);
            if (!novelPath || !fs.existsSync(novelPath)) return { success: false, message: 'Novel tidak ditemukan.' };
            const overlay = progressGate.overlayFromSender(event);
            const defs = _readDefs(novelPath);
            const state = _readStateFor(overlay, novelTitle, novelPath);
            // Sweep itu penulis, bukan pembaca: ia meng-unlock apa pun yang
            // flag-nya sudah truthy lalu menyimpannya. Gerbangnya menentukan KE
            // MANA hasilnya ditulis, bukan apakah sweep-nya boleh berjalan:
            // preview menyimpannya di overlay, gameplay di berkas progres. Preview
            // tanpa overlay (belum terpasang) tidak menyapu sama sekali; menyapu ke
            // disk dari sana persis kebocoran yang sedang dijaga.
            const canWriteToDisk = progressGate.allowWriteFrom(event, 'achievements-state.json (sweep)');
            const canSweep = sweep && (canWriteToDisk || !!overlay);
            const newlyUnlocked = canSweep
                ? _sweepAutoUnlocks(overlay, novelTitle, novelPath, defs, state)
                : [];
            return {
                success: true,
                achievements: defs.map((d) => ({
                    ...d,
                    unlocked: !!state.unlocked[d.id],
                    unlockedAt: state.unlocked[d.id] || null,
                })),
                newlyUnlocked,
            };
        } catch (error) {
            return { success: false, message: error.message };
        }
    });

    // Fungsi bernama: player terisolasi (VN-06 C2) memanggilnya dengan judul dari
    // pendaftaran main dan pengirim dokumen terikat.
    async function unlockAchievement(event, { novelTitle, id } = {}) {
        try {
            const novelPath = _novelPath(novelTitle);
            if (!novelPath || !fs.existsSync(novelPath)) return { success: false, message: 'Novel tidak ditemukan.' };
            if (typeof id !== 'string' || !id) return { success: false, message: 'id achievement wajib diisi.' };
            // Dijawab seperti "sudah pernah terbuka", bukan gagal: preview yang
            // melewati command unlock memang tidak boleh meninggalkan bekas, dan
            // kreator tidak sedang melihat kerusakan apa pun.
            const overlay = progressGate.overlayFromSender(event);
            if (!progressGate.allowWriteFrom(event, 'achievements-state.json (unlock)')) {
                // Ditahan dari disk, tapi dicatat di overlay: preview yang membuka
                // achievement harus melihatnya terbuka saat daftarnya dirender ulang.
                const shadow = _readStateFor(overlay, novelTitle, novelPath);
                const already = !!shadow.unlocked[id];
                if (!already && overlay) {
                    shadow.unlocked[id] = new Date().toISOString();
                    overlay.writeDoc(novelTitle, 'achievements-state', shadow);
                }
                return { success: true, newlyUnlocked: !already, skipped: 'preview',
                    def: _readDefs(novelPath).find((d) => d.id === id) || null };
            }
            const defs = _readDefs(novelPath);
            const def = defs.find((d) => d.id === id) || null;
            if (!def) {
                // Unlock id tak terdefinisi tetap dicatat (author mungkin menulis
                // command lebih dulu, definisinya menyusul) — tapi diberi tanda.
                console.warn(`[Achievements] unlock id '${id}' belum ada di achievements.json.`);
            }
            const state = _readState(novelPath);
            if (state.unlocked[id]) {
                return { success: true, newlyUnlocked: false, def };
            }
            state.unlocked[id] = new Date().toISOString();
            _writeState(novelPath, state);
            console.log(`[Achievements] Unlocked: '${id}' (${novelTitle}).`);
            return { success: true, newlyUnlocked: true, def };
        } catch (error) {
            return { success: false, message: error.message };
        }
    }
    ipcMain.handle('achievements:unlock', unlockAchievement);

    ipcMain.handle('achievements:reset', async (event, { novelTitle } = {}) => {
        try {
            const novelPath = _novelPath(novelTitle);
            if (!novelPath) return { success: false, message: 'Novel tidak ditemukan.' };
            const overlay = progressGate.overlayFromSender(event);
            if (!progressGate.allowWriteFrom(event, 'achievements-state.json (reset)')) {
                // Nisan, bukan sekadar dikosongkan: pembacaan berikutnya tidak boleh
                // jatuh ke disk dan menghidupkan lagi apa yang barusan direset.
                if (overlay) overlay.removeDoc(novelTitle, 'achievements-state');
                return { success: true, skipped: 'preview', message: 'Reset dilewati: preview aktif.' };
            }
            const p = path.join(novelPath, 'achievements-state.json');
            if (fs.existsSync(p)) fs.unlinkSync(p);
            return { success: true, message: 'Progres achievement direset.' };
        } catch (error) {
            return { success: false, message: error.message };
        }
    });

    // Editor CRUD: tulis achievements.json. Merge baseline per-id agar field
    // yang tak dimodel UI editor (dari versi mendatang) tidak hilang.
    //
    // Lock diambil sebelum baseline dibaca: merge yang membaca berkas lama di luar
    // lease bisa menimpa balik isi yang barusan ditulis writer lain. Penghapusan
    // saat daftar kosong juga mutasi, jadi ikut ditahan.
    ipcMain.handle('achievements:save-defs', async (event, { novelTitle, defs } = {}) => {
        try {
            const novelPath = _novelPath(novelTitle);
            if (!novelPath || !fs.existsSync(novelPath)) return { success: false, message: 'Novel tidak ditemukan.' };
            if (!Array.isArray(defs)) return { success: false, message: 'Format defs tidak valid (harus array).' };

            const p = resolvePathWithinRoot(novelPath, 'achievements.json');
            const held = defsScope.hold('Daftar achievement tidak disimpan', { novels: [novelPath], files: [p] });
            if (held.refusal) return held.refusal;
            try {
                const oldById = {};
                _readDefs(novelPath).forEach((d) => { oldById[d.id] = d; });

                const seen = new Set();
                const finalDefs = [];
                for (const d of defs) {
                    if (!d || typeof d.id !== 'string' || !d.id.trim()) continue;
                    const id = d.id.trim();
                    if (seen.has(id)) return { success: false, message: `id duplikat: "${id}".` };
                    seen.add(id);
                    const merged = Object.assign({}, oldById[id] || {});
                    merged.id = id;
                    ['title', 'desc', 'icon', 'unlockFlag'].forEach((k) => {
                        const v = typeof d[k] === 'string' ? d[k].trim() : '';
                        if (v) merged[k] = v; else delete merged[k];
                    });
                    if (d.hidden) merged.hidden = true; else delete merged.hidden;
                    if (!merged.title) merged.title = id; // judul minimal = id
                    finalDefs.push(merged);
                }

                if (finalDefs.length === 0) {
                    // Daftar dikosongkan = fitur dimatikan → hapus file (back-compat NFR-1:
                    // novel tanpa achievements.json tidak berubah perilaku sama sekali).
                    if (fs.existsSync(p)) fs.unlinkSync(p);
                    return { success: true, message: 'achievements.json dihapus (daftar kosong).', count: 0 };
                }
                atomicWriteFileSync(p, JSON.stringify(finalDefs, null, 2), { encoding: 'utf8' });
                console.log(`[Achievements] achievements.json disimpan untuk '${novelTitle}' (${finalDefs.length} definisi).`);
                return { success: true, message: `${finalDefs.length} achievement tersimpan.`, count: finalDefs.length };
            } finally {
                held.lease.release();
            }
        } catch (error) {
            return { success: false, message: error.message };
        }
    });

    return Object.freeze({ unlockAchievement });
}

module.exports = { registerHandlers, hitungPencapaian };
