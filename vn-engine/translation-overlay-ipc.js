// ============================================================================
// Pintu IPC editor untuk pertukaran overlay terjemahan (VN-05 C5).
//
// Adapter tipis di atas layanan yang sudah ada: pembacaan dan simpan lewat
// overlayStore C4, ekspor/validasi lewat modul murni C3, pemeriksaan sesudah simpan
// lewat reader C2. Tidak ada format baru, writer overlay kedua, atau transaksi.
//
// Yang dipegang DI SINI, bukan di renderer:
//   - handle pembacaan C4 beserta kedua revisinya, diikat ke frame editor dan
//     generasi dokumen yang diterbitkan main,
//   - kandidat impor (envelope yang ditinjau), supaya yang disimpan persis yang
//     diagnosisnya dilihat kreator, bukan payload yang dikirim ulang renderer,
//   - pemilihan berkas lewat dialog main. Renderer tidak pernah mengirim path.
//
// Renderer cuma menyebut generasi dokumen dan id kandidat. Kontraknya ada di
// KONTRAK-LOCALIZATION-VN.md bagian 14.
// ============================================================================

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { exportTranslationMaterial, importTranslation } = require('./translation-exchange');
const { readChapterScript } = require('./chapter-script-reader');
const { resolveNovelChapterPath, isPathSafe } = require('./path-utils');
const { realPathSoFar } = require('./chapter-coordinator');
const { atomicWriteFileSync } = require('./atomic-writer');

// Bahan terjemahan satu chapter cuma beberapa ratus KB sekalipun naskahnya panjang.
// Batas ini menahan berkas salah pilih (video, arsip) supaya tidak dibaca utuh ke
// memori main lalu di-parse.
const MAX_IMPORT_BYTES = 8 * 1024 * 1024;
const MAX_DIAGNOSIS_ROWS = 400;
const MAX_LISTED_ISSUES = 60;
// Kandidat yang tak pernah disimpan dibuang yang terlama dulu. Panel cuma
// menampilkan satu, sisanya hanya bertahan supaya simpan kandidat lama yang masih
// di jalan tetap bisa dijawab dengan benar.
const MAX_CANDIDATES = 8;

const IDENTITY_ERROR_CODES = new Set(['ENTRY_ID_MILIK_LAIN', 'ENTRY_ID_RUSAK', 'ENTRY_ID_BENTROK']);

// Penolakan simpan yang obatnya membaca ulang, bukan memperbaiki kandidat.
const REREAD_CODES = new Set([
    'REVISI_SUMBER_BERUBAH', 'REVISI_OVERLAY_BERUBAH', 'DOKUMEN_SUDAH_ADA',
    'IDENTITAS_CHAPTER_BERUBAH', 'IDENTITAS_CHAPTER_TIDAK_DISERTAKAN'
]);

function issue(code, message, extra) {
    return Object.assign({ severity: 'error', code, message }, extra || {});
}

function failure(message, issues, extra) {
    return Object.assign({ success: false, message, issues: issues || [] }, extra || {});
}

function firstErrorMessage(issues, fallback) {
    const first = (issues || []).find(item => item && item.severity === 'error');
    return first && first.message ? first.message : fallback;
}

// ============================================================================
// 1. TAMPILAN DIAGNOSIS
// Yang dikirim ke renderer adalah salinan berisi string dan angka saja. Teks dari
// berkas impor bisa memuat apa pun, jadi hanya nilai string yang diteruskan dan
// renderer menaruhnya lewat textContent.
// ============================================================================

function stringOrNull(value) {
    return typeof value === 'string' ? value : null;
}

function textsOf(entry) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
    const texts = { speaker: stringOrNull(entry.speaker), text: stringOrNull(entry.text), choices: [] };
    if (Array.isArray(entry.choices)) {
        texts.choices = entry.choices.map(option =>
            (option && typeof option === 'object') ? stringOrNull(option.text) : null);
    }
    return texts;
}

function hasTranslatableText(entry) {
    const texts = textsOf(entry);
    if (!texts) return false;
    return texts.speaker !== null || texts.text !== null || texts.choices.some(text => text !== null);
}

function listedIssues(issues) {
    return (issues || [])
        .filter(item => item && item.severity === 'error')
        .slice(0, MAX_LISTED_ISSUES)
        .map(item => ({
            code: String(item.code || ''),
            message: String(item.message || ''),
            index: Number.isInteger(item.index) ? item.index : null,
            entryId: stringOrNull(item.entryId)
        }));
}

function diagnosisView(source, envelope, verdict) {
    const candidateById = new Map();
    if (envelope && Array.isArray(envelope.records)) {
        envelope.records.forEach((record) => {
            if (record && typeof record === 'object' && typeof record.entryId === 'string'
                && !candidateById.has(record.entryId)) {
                candidateById.set(record.entryId, record);
            }
        });
    }

    // Baris tabel hanya untuk entri yang memang membawa teks. Jump/phase ber-id juga
    // dihitung `missing` oleh C1, dan menampilkannya sebagai "belum diterjemahkan"
    // akan menyuruh kreator mencari terjemahan untuk entri yang tak punya teks.
    const rows = [];
    let missingTranslatable = 0;
    let truncated = false;
    (verdict.records || []).forEach((record) => {
        const entry = Array.isArray(source) ? source[record.index] : null;
        if (!hasTranslatableText(entry)) return;
        if (record.status === 'missing') missingTranslatable++;
        if (rows.length >= MAX_DIAGNOSIS_ROWS) { truncated = true; return; }
        rows.push({
            index: record.index,
            entryId: stringOrNull(record.entryId),
            status: String(record.status),
            source: textsOf(entry),
            candidate: record.entryId ? textsOf(candidateById.get(record.entryId)) : null
        });
    });

    const errors = (verdict.issues || []).filter(item => item && item.severity === 'error');
    return {
        ready: verdict.ready === true,
        formatValid: verdict.formatValid === true,
        langMatch: verdict.langMatch === true,
        lang: stringOrNull(verdict.lang),
        requestedLang: stringOrNull(verdict.requestedLang),
        stats: Object.assign({ valid: 0, stale: 0, missing: 0, invalid: 0, orphan: 0, sourceWithoutId: 0 },
            verdict.stats || {}),
        missingTranslatable,
        orphans: (verdict.orphans || []).slice(0, MAX_LISTED_ISSUES)
            .map(item => stringOrNull(item && item.entryId)).filter(Boolean),
        errors: listedIssues(errors),
        errorCount: errors.length,
        rows,
        truncated
    };
}

// Kesiapan pertukaran untuk sumber yang dibaca. Sumber tanpa identitas sah DITAHAN
// di sini, sebelum dialog apa pun dibuka: tidak ada id yang diterbitkan, tidak ada
// script.json yang ditulis, dan tidak ada overlay kosong yang dibuat. Pesannya
// sengaja tidak menyuruh kreator mengisi entryId satu per satu; penyiapan identitas
// novel lama adalah pekerjaan tersendiri dengan backup dan persetujuannya sendiri.
// Pratinjau (identity-setup-preview.js, C6) dan penerapannya (rename-editor-ipc.js,
// C8) dua langkah dengan persetujuan terpisah. Kalimatnya wajib membedakan keduanya
// supaya kreator tidak mengira tombol pratinjau akan memasang apa pun, dan wajib
// menyebut batas novel tanpa ID proyek yang memang belum bisa diterapkan.
function exchangeCheck(source, lang) {
    const material = exportTranslationMaterial(source, { lang });
    const stats = material.stats || {};
    const identityRequired = (stats.blockedNoId || 0) > 0 || (stats.blockedAmbiguous || 0) > 0
        || material.issues.some(item => item && item.severity === 'error' && IDENTITY_ERROR_CODES.has(item.code));
    let message = null;
    if (identityRequired) {
        const parts = [];
        if (stats.blockedNoId) parts.push(stats.blockedNoId + ' entri berteks belum punya identitas entri (entryId) yang sah');
        if (stats.blockedAmbiguous) parts.push(stats.blockedAmbiguous + ' entri memakai identitas yang sama dengan entri lain');
        if (parts.length === 0) parts.push('identitas entri di naskah ini tidak sah');
        message = 'Ekspor dan impor overlay ditahan: ' + parts.join(', dan ') + '. Pertukaran terjemahan ' +
            'berbasis ID membutuhkan penyiapan identitas chapter lebih dulu. Rencananya dapat ditinjau ' +
            'lewat Tinjau penyiapan ID, lalu diterapkan dengan persetujuan terpisah bila novelnya sudah ' +
            'menyimpan ID proyek. Sampai itu terjadi, tidak ada berkas yang dibuat atau diubah.';
    } else if (!material.ready) {
        message = 'Ekspor dan impor overlay ditahan karena naskah sumber belum dapat diproses: ' +
            firstErrorMessage(material.issues, 'naskah sumber tidak sah.');
    }
    return {
        ready: material.ready === true,
        identityRequired,
        message,
        stats: Object.assign({}, stats),
        issues: listedIssues(material.issues),
        material
    };
}

function materialView(reading) {
    const check = exchangeCheck(reading.source, reading.lang);
    let current = null;
    if (reading.overlayState === 'present') {
        current = diagnosisView(reading.source, reading.envelope,
            importTranslation(reading.source, reading.envelope, { lang: reading.lang }));
    }
    return {
        readingId: reading.id,
        overlayState: reading.overlayState,
        current,
        exchange: {
            ready: check.ready,
            identityRequired: check.identityRequired,
            message: check.message,
            stats: check.stats,
            issues: check.issues
        }
    };
}

// ============================================================================
// 2. HANDLER
// ============================================================================

/**
 * @param {object} deps
 * @param {object} deps.ipcMain
 * @param {object|null} deps.overlayStore layanan C4 dari `createChapterServices()`,
 *   atau null kalau perakitannya gagal (handler tetap terpasang dan menjawab sebabnya)
 * @param {function(object):boolean} deps.isEditorSender penjaga pemanggil produk
 * @param {function():object} [deps.getMainWindow]
 * @param {object} [deps.dialog] `dialog` Electron; disuntik supaya test/smoke bisa
 *   mengganti pemilihan path saja, penulisan tetap milik handler ini
 * @param {string} deps.visualNovelsRoot akar novel dari perakit
 */
function registerHandlers(deps) {
    const options = deps || {};
    const { ipcMain, overlayStore, isEditorSender, getMainWindow, dialog, visualNovelsRoot } = options;
    if (!ipcMain || typeof ipcMain.handle !== 'function') {
        throw new Error('translation-overlay-ipc.registerHandlers: ipcMain wajib dioper perakitan engine.');
    }

    const senderGuard = typeof isEditorSender === 'function' ? isEditorSender : () => false;
    const contexts = new Map();
    let nextGeneration = 0;
    let nextReading = 0;
    let lifecycleAttached = false;

    const senderRejected = () => failure(
        'Permintaan ini tidak datang dari frame editor naskah utama, jadi overlay tidak disentuh.',
        [issue('PEMANGGIL_BUKAN_EDITOR', 'Pengirim bukan frame utama halaman editor pada jendela utama.')]);
    const serviceUnavailable = () => failure(
        'Layanan overlay terjemahan belum siap pada perakitan aplikasi ini.',
        [issue('LAYANAN_OVERLAY_TIDAK_TERPASANG', 'Layanan overlay terjemahan tidak tersedia.')]);
    const staleDocument = () => failure(
        'Dokumen overlay yang meminta ini sudah ditutup atau berganti. Tidak ada yang ditulis.',
        [issue('DOKUMEN_OVERLAY_BERGANTI', 'Generasi dokumen overlay tidak lagi berlaku untuk frame ini.')],
        { stale: true });

    function frameKey(event) {
        const sender = event && event.sender;
        const frame = event && event.senderFrame;
        if (!sender || !frame || frame.parent) return null;
        if (!Number.isInteger(sender.id)) return null;
        const routingId = Number.isInteger(frame.routingId) ? frame.routingId : 'main';
        return String(sender.id) + ':' + String(routingId);
    }

    function attachLifecycle() {
        if (lifecycleAttached || typeof getMainWindow !== 'function') return;
        let win;
        try { win = getMainWindow(); } catch (_) { return; }
        const contents = win && win.webContents;
        if (!contents || typeof contents.on !== 'function') return;
        lifecycleAttached = true;
        const releaseMainFrame = () => {
            const prefix = String(contents.id) + ':';
            [...contexts.keys()].filter(key => key.indexOf(prefix) === 0).forEach(key => contexts.delete(key));
        };
        contents.on('did-start-navigation', (_event, _url, _isInPlace, isMainFrame) => {
            if (isMainFrame !== false) releaseMainFrame();
        });
        contents.on('destroyed', releaseMainFrame);
    }
    attachLifecycle();

    function parentWindow() {
        if (typeof getMainWindow !== 'function') return null;
        try {
            const win = getMainWindow();
            return win && !(typeof win.isDestroyed === 'function' && win.isDestroyed()) ? win : null;
        } catch (_) {
            return null;
        }
    }

    // Generasi dokumen dibandingkan persis. Permintaan yang lahir dari dokumen yang
    // sudah ditutup (chapter/bahasa berganti, panel ditutup, reload) tidak boleh
    // menumpang konteks yang sekarang dipegang frame yang sama.
    function contextFor(event, payload) {
        if (!senderGuard(event)) return { error: senderRejected() };
        if (!overlayStore) return { error: serviceUnavailable() };
        const key = frameKey(event);
        const context = key ? contexts.get(key) : null;
        if (!context) {
            return { error: failure('Buka overlay sebuah bahasa dulu sebelum mengekspor, mengimpor, atau menyimpan.',
                [issue('KONTEKS_OVERLAY_BELUM_TERIKAT', 'Main belum memegang dokumen overlay untuk frame ini.')]) };
        }
        if (!payload || payload.generation !== context.generation) return { error: staleDocument() };
        return { key, context };
    }

    function stillCurrent(key, context) {
        return contexts.get(key) === context;
    }

    function readMaterial(storyTitle, chapter, lang) {
        const result = overlayStore.readOverlayMaterial({ storyTitle, chapter, lang });
        if (!result || !result.ok) return { ok: false, issues: (result && result.issues) || [] };
        return {
            ok: true,
            reading: {
                id: ++nextReading,
                lang: result.lang,
                handle: result.handle,
                sourceRevision: result.source.revision,
                overlayRevision: result.overlay.revision,
                overlayState: result.overlay.state,
                envelope: result.overlay.envelope,
                source: result.source.script
            }
        };
    }

    function documentView(context) {
        return {
            storyTitle: context.storyTitle,
            chapterName: context.chapter,
            lang: context.lang,
            generation: context.generation
        };
    }

    // Satu dialog berkas per dokumen. Dialog yang menggantung lalu disusul dialog
    // kedua membuat dua jawaban berebut satu dokumen.
    async function pickWithDialog(context, method, dialogOptions) {
        if (!dialog || typeof dialog[method] !== 'function') {
            return { error: failure('Dialog berkas tidak tersedia pada perakitan aplikasi ini.',
                [issue('DIALOG_BERKAS_TIDAK_TERSEDIA', 'Perakitan tidak menyuntikkan dialog berkas.')]) };
        }
        if (context.dialogOpen) {
            return { error: failure('Dialog berkas lain untuk dokumen ini masih terbuka.',
                [issue('DIALOG_BERKAS_SEDANG_TERBUKA', 'Selesaikan dialog berkas yang sedang terbuka dulu.')]) };
        }
        context.dialogOpen = true;
        try {
            const win = parentWindow();
            return { picked: win ? await dialog[method](win, dialogOptions) : await dialog[method](dialogOptions) };
        } finally {
            context.dialogOpen = false;
        }
    }

    // Bahan ekspor tidak boleh mendarat di dalam pohon novel. Di sana ia bisa menimpa
    // script.json, berkas legacy, atau locales/<kode>.overlay.json lewat jalan yang
    // melewati seluruh gerbang revisi dan validasi C4, dan "ekspor" diam-diam
    // berubah menjadi "pasang overlay". Akar diukur lewat real path, sama seperti
    // batas akar layanan C4.
    function insideNovelTree(target) {
        if (isPathSafe(target, visualNovelsRoot)) return true;
        try {
            return isPathSafe(realPathSoFar(fs, target), realPathSoFar(fs, visualNovelsRoot));
        } catch (_) {
            return true;
        }
    }

    function exportFileName(context) {
        const clean = (value) => String(value).replace(/[<>:"/\\|?*\u0000-\u001f]+/g, '_').trim() || 'chapter';
        return clean(context.storyTitle) + ' - ' + clean(context.chapter) + '.' + context.lang + '.terjemahan.json';
    }

    function verifyWithReader(context) {
        try {
            const { chapterDir } = resolveNovelChapterPath(visualNovelsRoot, context.storyTitle, context.chapter);
            if (!chapterDir) return null;
            const read = readChapterScript({ chapterDir, language: context.lang });
            return {
                ok: read.ok === true,
                provenance: String(read.provenance || ''),
                overlayUsed: !!(read.overlay && read.overlay.used),
                stats: read.overlay && read.overlay.stats ? Object.assign({}, read.overlay.stats) : null
            };
        } catch (error) {
            return { ok: false, provenance: 'error', overlayUsed: false, stats: null, error: error.message };
        }
    }

    function rememberCandidate(context, candidate) {
        context.candidates.set(candidate.id, candidate);
        while (context.candidates.size > MAX_CANDIDATES) {
            context.candidates.delete(context.candidates.keys().next().value);
        }
    }

    ipcMain.handle('translation-overlay:open', (event, payload = {}) => {
        if (!senderGuard(event)) return senderRejected();
        const key = frameKey(event);
        if (!key) return senderRejected();
        attachLifecycle();
        // Dokumen lama gugur LEBIH DULU, apa pun hasil pembacaan baru. Pembacaan yang
        // gagal tidak boleh meninggalkan konteks lama yang masih bisa disimpan.
        contexts.delete(key);
        if (!overlayStore) return serviceUnavailable();

        const storyTitle = typeof payload.storyTitle === 'string' ? payload.storyTitle : '';
        const chapter = typeof payload.chapterName === 'string' ? payload.chapterName : '';
        const read = readMaterial(storyTitle, chapter, payload.lang);
        if (!read.ok) {
            return failure(firstErrorMessage(read.issues, 'Overlay chapter ini tidak dapat dibaca.'), read.issues);
        }
        const context = {
            generation: ++nextGeneration,
            storyTitle,
            chapter,
            lang: read.reading.lang,
            reading: read.reading,
            candidates: new Map(),
            dialogOpen: false
        };
        contexts.set(key, context);
        return { success: true, document: documentView(context), material: materialView(context.reading) };
    });

    ipcMain.handle('translation-overlay:close', (event) => {
        if (!senderGuard(event)) return senderRejected();
        const key = frameKey(event);
        if (key) contexts.delete(key);
        return { success: true };
    });

    ipcMain.handle('translation-overlay:export', async (event, payload = {}) => {
        const found = contextFor(event, payload);
        if (found.error) return found.error;
        const { key, context } = found;
        const reading = context.reading;
        if (!reading) {
            return failure('Baca ulang overlay dulu sebelum mengekspor.',
                [issue('PEMBACAAN_OVERLAY_TIDAK_ADA', 'Dokumen ini belum memegang pembacaan yang berlaku.')]);
        }
        const check = exchangeCheck(reading.source, context.lang);
        if (!check.ready) {
            return failure(check.message, check.issues, { held: true, identityRequired: check.identityRequired });
        }

        const pick = await pickWithDialog(context, 'showSaveDialog', {
            title: 'Ekspor bahan terjemahan',
            defaultPath: exportFileName(context),
            filters: [{ name: 'Bahan terjemahan (JSON)', extensions: ['json'] }]
        });
        if (pick.error) return pick.error;
        const picked = pick.picked;
        if (!picked || picked.canceled || typeof picked.filePath !== 'string' || picked.filePath === '') {
            return { success: false, canceled: true, message: 'Ekspor dibatalkan. Tidak ada berkas yang ditulis.', issues: [] };
        }
        // Dialog menggantung selama kreator memilih. Dokumen yang sudah berganti di
        // antaranya tidak lagi menyetujui penulisan apa pun atas namanya.
        if (!stillCurrent(key, context)) return staleDocument();
        // Pembacaan boleh sudah diganti selama dialog terbuka (Baca ulang, atau simpan
        // yang membaca ulang). Bahan diambil dari pembacaan yang berlaku SEKARANG,
        // bukan dari sumber yang sudah digantikan.
        const current = context.reading ? exchangeCheck(context.reading.source, context.lang) : null;
        if (!current || !current.ready) {
            return failure(current ? current.message : 'Baca ulang overlay dulu sebelum mengekspor.',
                current ? current.issues : [issue('PEMBACAAN_OVERLAY_TIDAK_ADA',
                    'Dokumen ini belum memegang pembacaan yang berlaku.')],
                { held: !!current, identityRequired: !!(current && current.identityRequired) });
        }

        const target = path.resolve(picked.filePath);
        if (insideNovelTree(target)) {
            return failure('Bahan terjemahan tidak disimpan di dalam folder novel, supaya tidak terbaca ' +
                'sebagai naskah atau overlay. Pilih folder lain.',
                [issue('EKSPOR_DI_DALAM_FOLDER_NOVEL', 'Lokasi ekspor berada di dalam akar novel.')]);
        }
        try {
            atomicWriteFileSync(target, JSON.stringify(current.material.overlay, null, 2), { encoding: 'utf8' });
        } catch (error) {
            return failure('Bahan terjemahan gagal ditulis: ' + error.message,
                [issue('EKSPOR_GAGAL_DITULIS', error.message)]);
        }
        return {
            success: true,
            fileName: path.basename(target),
            records: current.material.overlay.records.length,
            message: 'Bahan terjemahan diekspor ke ' + path.basename(target) + '.'
        };
    });

    ipcMain.handle('translation-overlay:import', async (event, payload = {}) => {
        const found = contextFor(event, payload);
        if (found.error) return found.error;
        const { key, context } = found;
        if (!context.reading) {
            return failure('Baca ulang overlay dulu sebelum mengimpor.',
                [issue('PEMBACAAN_OVERLAY_TIDAK_ADA', 'Dokumen ini belum memegang pembacaan yang berlaku.')]);
        }
        const check = exchangeCheck(context.reading.source, context.lang);
        if (!check.ready) {
            return failure(check.message, check.issues, { held: true, identityRequired: check.identityRequired });
        }

        const pick = await pickWithDialog(context, 'showOpenDialog', {
            title: 'Impor hasil terjemahan',
            properties: ['openFile'],
            filters: [{ name: 'Hasil terjemahan (JSON)', extensions: ['json'] }]
        });
        if (pick.error) return pick.error;
        const picked = pick.picked;
        const filePath = picked && !picked.canceled && Array.isArray(picked.filePaths) ? picked.filePaths[0] : null;
        if (typeof filePath !== 'string' || filePath === '') {
            return { success: false, canceled: true, message: 'Impor dibatalkan. Overlay tidak berubah.', issues: [] };
        }
        if (!stillCurrent(key, context)) return staleDocument();

        const fileName = path.basename(filePath);
        let bytes;
        try {
            const stat = fs.statSync(filePath);
            if (!stat.isFile()) {
                return failure('"' + fileName + '" bukan berkas yang dapat diimpor.',
                    [issue('IMPOR_BUKAN_BERKAS', 'Pilihan dialog bukan berkas biasa.')]);
            }
            if (stat.size > MAX_IMPORT_BYTES) {
                return failure('"' + fileName + '" terlalu besar untuk bahan terjemahan satu chapter.',
                    [issue('IMPOR_TERLALU_BESAR', 'Ukuran berkas melewati batas impor.')]);
            }
            bytes = fs.readFileSync(filePath);
        } catch (error) {
            return failure('"' + fileName + '" tidak dapat dibaca: ' + error.message,
                [issue('IMPOR_TIDAK_TERBACA', error.message)]);
        }
        let parsed;
        try {
            // BOM dari editor teks Windows bukan bagian JSON-nya. Isinya tidak diubah.
            parsed = JSON.parse(bytes.toString('utf8').replace(/^﻿/, ''));
        } catch (error) {
            return failure('"' + fileName + '" bukan JSON yang sah: ' + error.message + '. Overlay tidak berubah.',
                [issue('IMPOR_JSON_RUSAK', error.message)]);
        }

        // Sesudah dialog, pembacaan yang berlaku boleh sudah berganti (simpan kandidat
        // lain selesai lalu membaca ulang). Diagnosis memakai pembacaan yang SEKARANG,
        // dan kandidatnya diikat ke pembacaan itu juga: yang ditinjau kreator dan
        // yang kelak dipakai simpan harus lahir dari sumber/revisi yang sama.
        const reading = context.reading;
        if (!reading) {
            return failure('Baca ulang overlay dulu sebelum mengimpor.',
                [issue('PEMBACAAN_OVERLAY_TIDAK_ADA', 'Dokumen ini belum memegang pembacaan yang berlaku.')]);
        }
        const verdict = importTranslation(reading.source, parsed, { lang: context.lang });
        const diagnosis = diagnosisView(reading.source, parsed, verdict);
        let candidate = null;
        if (verdict.ready) {
            candidate = { id: crypto.randomBytes(12).toString('hex'), envelope: parsed, readingId: reading.id, fileName };
            rememberCandidate(context, candidate);
        }
        return {
            success: true,
            fileName,
            candidate: candidate ? { id: candidate.id, readingId: candidate.readingId, fileName } : null,
            diagnosis
        };
    });

    ipcMain.handle('translation-overlay:save', (event, payload = {}) => {
        const found = contextFor(event, payload);
        if (found.error) return found.error;
        const { context } = found;
        const candidate = typeof payload.candidateId === 'string' ? context.candidates.get(payload.candidateId) : null;
        if (!candidate) {
            return failure('Kandidat ini tidak lagi dipegang dokumen overlay yang terbuka. Impor ulang berkasnya.',
                [issue('KANDIDAT_TIDAK_DIKENAL', 'Id kandidat tidak dikenal untuk dokumen ini.')]);
        }
        // Revisi dan handle diambil dari pembacaan yang MELANDASI diagnosis kandidat
        // ini. Pembacaan yang lebih baru tidak dipinjamkan diam-diam: itu sama saja
        // menyetujui kandidat untuk sumber/overlay yang tidak pernah ditinjau.
        const reading = context.reading;
        if (!reading || candidate.readingId !== reading.id) {
            return failure('Kandidat ini ditinjau terhadap pembacaan overlay yang sudah tidak berlaku. ' +
                'Baca ulang lalu tinjau diagnosisnya lagi sebelum menyimpan.',
                [issue('KANDIDAT_PEMBACAAN_LAMA', 'Kandidat terikat pada pembacaan yang sudah diganti.')],
                { candidateId: candidate.id, needsReread: true });
        }

        const result = overlayStore.saveOverlay({
            storyTitle: context.storyTitle,
            chapter: context.chapter,
            lang: context.lang,
            overlay: candidate.envelope,
            sourceRevision: reading.sourceRevision,
            overlayRevision: reading.overlayRevision,
            handle: reading.handle
        });
        if (!result || !result.ok) {
            const issues = (result && result.issues) || [];
            const needsReread = issues.some(item => item && REREAD_CODES.has(item.code));
            return failure(firstErrorMessage(issues, 'Overlay tidak disimpan.'), issues,
                { candidateId: candidate.id, needsReread, conflict: needsReread });
        }

        context.candidates.delete(candidate.id);
        // Handle pembacaan tadi sudah habis dipakai layanan. Pembacaan baru diambil
        // supaya panel menampilkan berkas yang barusan ditulis. Kandidat lain yang
        // masih terikat pembacaan lama TIDAK ikut dipindahkan: ia wajib dibaca ulang
        // dan ditinjau lagi.
        const fresh = readMaterial(context.storyTitle, context.chapter, context.lang);
        context.reading = fresh.ok ? fresh.reading : null;
        return {
            success: true,
            candidateId: candidate.id,
            revision: result.revision,
            summary: result.summary || null,
            reader: verifyWithReader(context),
            material: context.reading ? materialView(context.reading) : null,
            message: 'Overlay "' + context.lang + '" tersimpan.'
        };
    });

    ipcMain.handle('translation-overlay:reread', (event, payload = {}) => {
        const found = contextFor(event, payload);
        if (found.error) return found.error;
        const { context } = found;
        const wanted = typeof payload.candidateId === 'string' ? payload.candidateId : null;
        const candidate = wanted ? context.candidates.get(wanted) : null;
        if (wanted && !candidate) {
            return failure('Kandidat ini tidak lagi dipegang dokumen overlay yang terbuka. Impor ulang berkasnya.',
                [issue('KANDIDAT_TIDAK_DIKENAL', 'Id kandidat tidak dikenal untuk dokumen ini.')]);
        }

        const fresh = readMaterial(context.storyTitle, context.chapter, context.lang);
        if (!fresh.ok) {
            return failure(firstErrorMessage(fresh.issues, 'Overlay chapter ini tidak dapat dibaca ulang.'),
                fresh.issues, { candidateId: wanted });
        }
        context.reading = fresh.reading;

        // Baca ulang cuma meninjau ulang. Kandidat dinilai lagi terhadap sumber yang
        // baru dibaca dan diikat ke pembacaan itu, tetapi tidak disimpan: kreator
        // melihat diagnosis barunya dulu lalu menekan Simpan sendiri.
        let diagnosis = null;
        let candidateView = null;
        if (candidate) {
            const verdict = importTranslation(fresh.reading.source, candidate.envelope, { lang: context.lang });
            diagnosis = diagnosisView(fresh.reading.source, candidate.envelope, verdict);
            if (verdict.ready) {
                candidate.readingId = fresh.reading.id;
                candidateView = { id: candidate.id, readingId: candidate.readingId, fileName: candidate.fileName };
            } else {
                context.candidates.delete(candidate.id);
            }
        }
        return {
            success: true,
            material: materialView(context.reading),
            candidate: candidateView,
            diagnosis
        };
    });
}

module.exports = { registerHandlers, MAX_IMPORT_BYTES };
