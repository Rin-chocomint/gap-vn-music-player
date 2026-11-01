// ============================================================================
// Seen Identity: catatan sudah-dibaca per identitas entri (VN-05 D2). Kontraknya
// di KONTRAK-IDENTITAS-VN.md bagian 14 (modul) dan 15 (pemakaian runtime).
//
// Pasangan seen-tracker.js, bukan penggantinya. Chapter yang novel, chapter, dan
// entrinya punya identitas sah dicatat di sini, di `saves/seen-identity.json`;
// chapter legacy tetap dicatat tracker lama di `saves/seen.json`. Berkasnya
// terpisah supaya binary lama yang menulis ulang seen.json tidak pernah menimpa
// catatan ini, dan sebaliknya.
//
// seen.json TIDAK diimpor ke sini. Catatan lama cuma tahu sidik teks per nama
// folder, bukan entri mana yang dibaca, jadi chapter yang baru ber-ID mulai dari
// catatan kosong: baris yang dulu sudah dibaca mungkin harus dibaca ulang sekali.
// planSeenMigration() di progress-identity.js sengaja belum dipakai.
//
// Satu aturan yang membedakannya dari tracker lama: catatan yang ADA tapi tidak
// terbaca (rusak, versi lebih baru, milik novel lain) tidak pernah ditimpa
// sebagai kosong dan tidak memberi kredit apa pun. Tracker lama mulai dari kosong
// lalu menulis ulang berkasnya; di sini itu berarti riwayat baca pemain hilang
// diam-diam begitu ada satu berkas yang gagal dibaca.
// ============================================================================

const fs = require('fs');
const path = require('path');
const { atomicWriteFileSync } = require('./atomic-writer');
const { resolvePathWithinRoot } = require('./path-utils');
const { validateProjectIdentity, validateChapterIdentity, validateScriptIdentity } = require('./story-identity');
const { markEntrySeen } = require('./progress-identity');

const SEEN_IDENTITY_FILE = 'seen-identity.json';

// Kode dari markEntrySeen yang berarti CATATANNYA yang tidak dapat dipakai, bukan
// konteks sesinya. Hanya ini yang membuat cache menahan penulisan untuk novel itu.
const RECORD_PROBLEMS = ['SEEN_IDENTITAS_RUSAK', 'SEEN_IDENTITAS_VERSI_BARU', 'SEEN_PROYEK_BERBEDA'];

function _isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Tracker mana yang berlaku untuk satu sesi chapter.
 *
 * `identity` konteks sesi milik core (lihat readChapterSession): undefined/null
 * berarti sesi dipasang tanpa konteks, `available: false` berarti pembacaannya
 * gagal. Metadata undefined berarti berkasnya tidak ada; null atau bentuk lain
 * yang tidak sah berarti berkasnya ada tetapi rusak.
 *
 * @returns {{mode:'identity'|'legacy'|'blocked', reason:string,
 *   context?:{projectMeta:object, chapterMeta:object, script:Array}}}
 *   `blocked`: tidak ada kredit dan tidak ada tulisan, juga tidak lewat tracker lama.
 */
function classifySeenSession(identity, script) {
    // Validitas dulu, baru hitungan ID. `identified` cuma menghitung entryId yang
    // sah, jadi naskah yang entryId-nya angka atau rusak semua juga bernilai 0.
    // Membacanya sebagai legacy berarti tracker lama memberi kredit sidik teks ke
    // naskah yang identitasnya ada tapi tidak bisa dipercaya. Aturannya sama dengan
    // penangkapan save: entri yang bukan objek ikut membuat naskah tidak sah.
    const scriptIdentity = validateScriptIdentity(script);
    if (!scriptIdentity.valid) return { mode: 'blocked', reason: 'id-naskah-tidak-sah' };
    // Naskah sah tanpa satu pun entryId adalah naskah legacy apa pun isi
    // metadatanya; catatan identitas memang tidak punya kunci untuk mencatatnya.
    if (scriptIdentity.identified === 0) return { mode: 'legacy', reason: 'naskah-tanpa-id' };

    if (identity === undefined || identity === null) return { mode: 'legacy', reason: 'tanpa-konteks' };
    if (!identity.available) return { mode: 'blocked', reason: 'metadata-tidak-terbaca' };

    const projectMeta = identity.projectMeta;
    const chapterMeta = identity.chapterMeta;
    const project = projectMeta === undefined ? null : validateProjectIdentity(projectMeta);
    // validateChapterIdentity membaca null sebagai "belum ada" untuk pemanggil
    // lamanya. Di sini null datang dari berkas yang ada, jadi bentuknya diperiksa dulu.
    const chapter = chapterMeta === undefined ? null
        : (_isPlainObject(chapterMeta) ? validateChapterIdentity(chapterMeta) : { valid: false, chapterId: null });

    if (project && !project.valid) return { mode: 'blocked', reason: 'novel-meta-rusak' };
    if (chapter && !chapter.valid) return { mode: 'blocked', reason: 'chapter-meta-rusak' };
    if (!project || !project.projectId) return { mode: 'legacy', reason: 'novel-tanpa-id' };
    if (!chapter || !chapter.chapterId) return { mode: 'legacy', reason: 'chapter-tanpa-id' };
    return { mode: 'identity', reason: 'identitas-sah', context: { projectMeta, chapterMeta, script } };
}

/**
 * Tandai satu entri di sebuah dokumen catatan, TANPA menyentuh disk.
 *
 * Dipakai cache gameplay dan overlay preview dengan aturan yang sama persis.
 * Dokumen: `{state:'absent'}`, `{state:'present', record}`, atau `{state:'broken'}`.
 *
 * @returns {{doc:object, seen:boolean, changed:boolean, recordProblem:boolean, issues:Array}}
 *   `seen` mengikuti kontrak tandaiBaris(): sudah dibaca SEBELUM ini.
 */
function markInDocument(doc, context, index) {
    if (!doc || (doc.state !== 'absent' && doc.state !== 'present')) {
        return { doc, seen: false, changed: false, recordProblem: true, issues: [] };
    }
    const result = markEntrySeen(doc.state === 'present' ? doc.record : undefined, context, index);
    if (!result.record) {
        const recordProblem = result.issues.some(issue => RECORD_PROBLEMS.includes(issue.code));
        return {
            doc: recordProblem ? { state: 'broken', reason: result.issues.map(i => i.code).join(',') } : doc,
            seen: false, changed: false, recordProblem, issues: result.issues
        };
    }
    const changed = result.marked && !result.alreadySeen;
    return {
        doc: changed ? { state: 'present', record: result.record } : doc,
        seen: result.alreadySeen === true,
        changed,
        recordProblem: false,
        issues: result.issues
    };
}

/**
 * @param {string} visualNovelsDir akar data novel dari perakitan
 */
function createIdentitySeenTracker(visualNovelsDir) {
    let novel = '';
    let file = '';
    let doc = null;
    let dirty = false;
    let timer = null;
    let reported = '';

    function location(storyTitle) {
        // Folder `saves/` yang sama dengan seen.json: data kemajuan pemain, di luar
        // manifest updater.
        return path.join(resolvePathWithinRoot(visualNovelsDir, storyTitle, 'saves'), SEEN_IDENTITY_FILE);
    }

    /**
     * Catatan pemain apa adanya dari disk, tanpa menyentuh cache. Dipakai preview
     * sebagai nilai awal overlay-nya, dengan alasan yang sama seperti
     * readSeenRecord() di tracker lama.
     */
    function readDocument(storyTitle) {
        let target;
        try {
            target = location(storyTitle);
        } catch (error) {
            return { state: 'broken', reason: 'lokasi tidak sah' };
        }
        let raw;
        try {
            raw = fs.readFileSync(target, 'utf-8');
        } catch (error) {
            if (error && error.code === 'ENOENT') return { state: 'absent' };
            return { state: 'broken', reason: 'tidak terbaca: ' + error.message };
        }
        try {
            return { state: 'present', record: JSON.parse(raw) };
        } catch (error) {
            return { state: 'broken', reason: 'bukan JSON yang sah' };
        }
    }

    /** @returns {{ok: boolean, written: boolean, error?: string}} */
    function flush() {
        if (timer) { clearTimeout(timer); timer = null; }
        if (!dirty || !doc || doc.state !== 'present' || !file) return { ok: true, written: false };
        try {
            fs.mkdirSync(path.dirname(file), { recursive: true });
            atomicWriteFileSync(file, JSON.stringify(doc.record, null, 2));
            dirty = false;
            return { ok: true, written: true };
        } catch (error) {
            // dirty dibiarkan: penulisan berikutnya mencoba lagi dengan isi terbaru.
            console.error('[Seen Identity] Gagal menyimpan ' + SEEN_IDENTITY_FILE + ':', error.message);
            return { ok: false, written: false, error: error.message };
        }
    }

    // Ditunda dengan jeda yang sama dengan tracker lama, dan alasannya sama: skip
    // memuntahkan puluhan baris per detik.
    function schedule() {
        if (timer) return;
        timer = setTimeout(() => { timer = null; flush(); }, 1500);
    }

    function load(storyTitle) {
        flush();
        novel = storyTitle;
        dirty = false;
        try {
            file = location(storyTitle);
        } catch (error) {
            file = '';
        }
        doc = readDocument(storyTitle);
    }

    function report(storyTitle, reason) {
        const key = storyTitle + '|' + reason;
        if (reported === key) return;
        reported = key;
        console.warn('[Seen Identity] Catatan sudah-dibaca "' + storyTitle + '" tidak dipakai dan tidak ditimpa (' +
            reason + '). Baris di chapter ber-ID dianggap belum dibaca sampai berkasnya diperiksa.');
    }

    /**
     * Catat satu entri sebagai terbaca di catatan pemain.
     * @returns {boolean} true bila entri ini SUDAH dibaca sebelumnya.
     */
    function markEntry(storyTitle, context, index) {
        if (!storyTitle) return false;
        if (storyTitle !== novel) load(storyTitle);
        const result = markInDocument(doc, context, index);
        doc = result.doc;
        if (result.recordProblem) {
            report(storyTitle, (doc && doc.reason) || 'catatan tidak sah');
            return false;
        }
        if (result.changed) {
            dirty = true;
            schedule();
        }
        return result.seen;
    }

    return { markEntry, readDocument, markInDocument, flush, classifySeenSession };
}

module.exports = { SEEN_IDENTITY_FILE, classifySeenSession, markInDocument, createIdentitySeenTracker };
