// VN-05 C4: layanan penyimpanan overlay terjemahan
// (vn-engine/translation-overlay-store.js) di atas fs dan atomic-writer SUNGGUHAN
// dalam direktori sementara milik test.
//
// Yang dibuktikan: sasaran diturunkan dari novel/chapter + bahasa (pemanggil tak
// memberi path bebas), gerbang revisi byte sumber DAN overlay, pengikatan
// identitas fisik sampai simpan, containment fisik terhadap symlink/junction,
// batas akar fisik (alias novel/chapter ke luar visualNovelsRoot), validasi kandidat lewat C3 (ready=false tanpa penulisan), penolakan menimpa
// overlay yang tak dipahami, kepemilikan operasi lewat koordinator yang sama,
// pelepasan lock di tiap jalur keluar, dan bahwa simpan lalu baca lewat reader C2
// menampilkan terjemahan sementara alur sumber tetap.
//
// Layanannya dirakit lewat createChapterServices PRODUK, bukan salinan logika,
// jadi koordinator yang dipakai store sama dengan yang dipakai writer dokumen.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { engineDir } = require('./helpers/paths');

const { createChapterServices } = require(path.join(engineDir, 'chapter-services.js'));
const { createTranslationOverlayStore } = require(path.join(engineDir, 'translation-overlay-store.js'));
const { readChapterScript } = require(path.join(engineDir, 'chapter-script-reader.js'));
const { sourceChapter, overlayFor, validOverlay } = require('./helpers/translation-overlay-fixture');
const { naskahDasar, fsYangGagal } = require('./helpers/rename-fixture');

const NOVEL = 'Novel Uji';
const CHAPTER = 'Chapter 1';

// --- Workspace: dua akar bersaudara, dirakit lewat perakitan produk ---

function createWorkspace(t, options = {}) {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vn-c4-overlay-'));
    const novelsRoot = path.join(tmpRoot, 'visual_novels');
    const artifactsRoot = path.join(tmpRoot, 'transaksi');
    fs.mkdirSync(novelsRoot, { recursive: true });
    fs.mkdirSync(artifactsRoot, { recursive: true });
    t.after(() => {
        const absolute = path.resolve(tmpRoot);
        if (!absolute.startsWith(path.resolve(os.tmpdir()))) {
            throw new Error('Fixture di luar tmpdir: ' + absolute);
        }
        fs.rmSync(absolute, { recursive: true, force: true });
    });
    const services = createChapterServices(Object.assign(
        { visualNovelsRoot: novelsRoot, artifactsRoot }, options.services));
    return {
        tmpRoot, novelsRoot, artifactsRoot, services,
        store: services.overlayStore,
        coordinator: services.coordinator,
        renameExecutor: services.renameExecutor,
        chapterDir(chapter = CHAPTER) { return path.join(novelsRoot, NOVEL, chapter); },
        overlayPath(chapter = CHAPTER, lang = 'en') {
            return path.join(novelsRoot, NOVEL, chapter, 'locales', lang + '.overlay.json');
        }
    };
}

function seedSource(ws, source, chapter = CHAPTER) {
    const dir = ws.chapterDir(chapter);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'script.json'), JSON.stringify(source, null, 2), 'utf8');
    return dir;
}

function issueCodes(result) {
    return (result.issues || []).map(i => i.code);
}

function inventory(dir) {
    const out = {};
    const walk = (d, prefix) => {
        for (const name of fs.readdirSync(d).sort()) {
            const full = path.join(d, name);
            const rel = prefix ? prefix + '/' + name : name;
            if (fs.lstatSync(full).isDirectory()) walk(full, rel);
            else out[rel] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
        }
    };
    if (fs.existsSync(dir)) walk(dir, '');
    return out;
}

function entryText(script, entryId) {
    const e = script.find(x => x && x.entryId === entryId);
    return e ? e.text : undefined;
}

// Baca material lalu simpan sekali jalan dengan revisi dan handle yang baru dibaca.
function readThenSave(ws, candidate, chapter = CHAPTER, lang = 'en') {
    const read = ws.store.readOverlayMaterial({ storyTitle: NOVEL, chapter, lang });
    assert.equal(read.ok, true, 'baca material: ' + JSON.stringify(read.issues));
    return ws.store.saveOverlay({
        storyTitle: NOVEL, chapter, lang, overlay: candidate,
        sourceRevision: read.source.revision, overlayRevision: read.overlay.revision,
        handle: read.handle
    });
}

function makeJunction(target, link) {
    try {
        fs.symlinkSync(target, link, 'junction');
    } catch (error) {
        throw new Error('Prasyarat lingkungan tidak terpenuhi: junction tidak dapat dibuat (' +
            error.code + ').');
    }
}

function writeSource(dir, source) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'script.json'), JSON.stringify(source, null, 2), 'utf8');
    return crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, 'script.json'))).digest('hex');
}

// ============================================================================
// Perakitan
// ============================================================================

test('koordinator dan akar wajib saat merakit store', () => {
    assert.throws(() => createTranslationOverlayStore({ visualNovelsRoot: 'x' }), /coordinator/);
    assert.throws(() => createTranslationOverlayStore({ coordinator: {} }), /visualNovelsRoot/);
});

// ============================================================================
// Pembacaan bahan
// ============================================================================

test('membaca bahan mengembalikan revisi byte sumber dan keadaan overlay absent', (t) => {
    const ws = createWorkspace(t);
    seedSource(ws, sourceChapter());

    const read = ws.store.readOverlayMaterial({ storyTitle: NOVEL, chapter: CHAPTER, lang: 'en' });
    assert.equal(read.ok, true, JSON.stringify(read.issues));
    assert.equal(typeof read.source.revision, 'string');
    assert.ok(Array.isArray(read.source.script));
    // "belum ada" punya bentuk eksplisit: revisi null, bukan sidik jari.
    assert.equal(read.overlay.state, 'absent');
    assert.equal(read.overlay.revision, null);
    assert.equal(typeof read.chapterKey, 'string');
});

// ============================================================================
// Pembuatan dan pembaruan yang sah
// ============================================================================

test('pembuatan overlay baru yang sah lalu pembaruannya', (t) => {
    const ws = createWorkspace(t);
    seedSource(ws, sourceChapter());

    const buat = readThenSave(ws, validOverlay());
    assert.equal(buat.ok, true, JSON.stringify(buat.issues));
    assert.equal(typeof buat.revision, 'string');
    assert.equal(buat.summary.stats.valid, 3);
    assert.equal(fs.existsSync(ws.overlayPath()), true, 'berkas overlay harus muncul');

    // Pembacaan kedua melihat overlay present dengan revisi byte yang cocok.
    const read2 = ws.store.readOverlayMaterial({ storyTitle: NOVEL, chapter: CHAPTER, lang: 'en' });
    assert.equal(read2.overlay.state, 'present');
    assert.equal(read2.overlay.revision, buat.revision);

    const diperbarui = ws.store.saveOverlay({
        storyTitle: NOVEL, chapter: CHAPTER, lang: 'en',
        overlay: overlayFor(sourceChapter(), [
            null, { text: 'Hello again.', speaker: 'Rin' }, { text: 'Hi.' },
            { text: 'Where?', choicesText: ['L', 'R'] }, null
        ]),
        sourceRevision: read2.source.revision, overlayRevision: read2.overlay.revision,
        handle: read2.handle
    });
    assert.equal(diperbarui.ok, true, JSON.stringify(diperbarui.issues));
    assert.notEqual(diperbarui.revision, buat.revision, 'pembaruan harus menghasilkan revisi byte baru');
});

test('nilai terjemahan kosong tetap utuh di berkas tersimpan', (t) => {
    const ws = createWorkspace(t);
    seedSource(ws, sourceChapter());

    const candidate = overlayFor(sourceChapter(), [
        null, { text: '', speaker: 'Rin' }, { text: 'Hi.' }, null, null
    ]);
    const hasil = readThenSave(ws, candidate);
    assert.equal(hasil.ok, true, JSON.stringify(hasil.issues));

    const tersimpan = JSON.parse(fs.readFileSync(ws.overlayPath(), 'utf8'));
    const rec = tersimpan.records.find(r => r.entryId === 'e_dlg1');
    assert.ok(Object.prototype.hasOwnProperty.call(rec, 'text'), 'field text yang "" tidak boleh hilang');
    assert.equal(rec.text, '');
});

// ============================================================================
// Gerbang revisi
// ============================================================================

test('konflik revisi overlay: berkas berubah di disk sejak dibaca', (t) => {
    const ws = createWorkspace(t);
    seedSource(ws, sourceChapter());
    assert.equal(readThenSave(ws, validOverlay()).ok, true);

    const read = ws.store.readOverlayMaterial({ storyTitle: NOVEL, chapter: CHAPTER, lang: 'en' });
    // Penulis lain menimpa overlay sesudah pembacaan ini.
    fs.writeFileSync(ws.overlayPath(), JSON.stringify(validOverlay(), null, 2) + '\n', 'utf8');
    const sesudah = inventory(ws.chapterDir());

    const hasil = ws.store.saveOverlay({
        storyTitle: NOVEL, chapter: CHAPTER, lang: 'en', overlay: validOverlay(),
        sourceRevision: read.source.revision, overlayRevision: read.overlay.revision,
        handle: read.handle
    });
    assert.equal(hasil.ok, false);
    assert.ok(issueCodes(hasil).includes('REVISI_OVERLAY_BERUBAH'), JSON.stringify(issueCodes(hasil)));
    assert.deepEqual(inventory(ws.chapterDir()), sesudah, 'berkas tidak boleh ikut tertimpa');
});

test('konflik revisi sumber: sumber berubah walau struktur masih sejajar', (t) => {
    const ws = createWorkspace(t);
    seedSource(ws, sourceChapter());
    const read = ws.store.readOverlayMaterial({ storyTitle: NOVEL, chapter: CHAPTER, lang: 'en' });

    // Hanya teks sumber yang berubah: strukturnya tetap sejajar, tetapi byte-nya beda.
    const sumberBaru = sourceChapter();
    sumberBaru[1].text = 'Halo dunia (disunting).';
    fs.writeFileSync(path.join(ws.chapterDir(), 'script.json'), JSON.stringify(sumberBaru, null, 2), 'utf8');

    const hasil = ws.store.saveOverlay({
        storyTitle: NOVEL, chapter: CHAPTER, lang: 'en', overlay: validOverlay(),
        sourceRevision: read.source.revision, overlayRevision: read.overlay.revision,
        handle: read.handle
    });
    assert.equal(hasil.ok, false);
    assert.ok(issueCodes(hasil).includes('REVISI_SUMBER_BERUBAH'), JSON.stringify(issueCodes(hasil)));
    assert.equal(fs.existsSync(ws.overlayPath()), false, 'overlay tidak boleh dibuat saat sumber konflik');
});

test('target baru muncul sejak pembacaan ditolak, bukan ditimpa', (t) => {
    const ws = createWorkspace(t);
    seedSource(ws, sourceChapter());

    const read = ws.store.readOverlayMaterial({ storyTitle: NOVEL, chapter: CHAPTER, lang: 'en' });
    assert.equal(read.overlay.revision, null);
    // Pihak lain membuat overlay-nya lebih dulu.
    const lebihDulu = JSON.stringify(validOverlay(), null, 2) + '\n';
    fs.mkdirSync(path.dirname(ws.overlayPath()), { recursive: true });
    fs.writeFileSync(ws.overlayPath(), lebihDulu, 'utf8');

    const hasil = ws.store.saveOverlay({
        storyTitle: NOVEL, chapter: CHAPTER, lang: 'en', overlay: validOverlay(),
        sourceRevision: read.source.revision, overlayRevision: read.overlay.revision,
        handle: read.handle
    });
    assert.equal(hasil.ok, false);
    assert.ok(issueCodes(hasil).includes('DOKUMEN_SUDAH_ADA'), JSON.stringify(issueCodes(hasil)));
    assert.equal(fs.readFileSync(ws.overlayPath(), 'utf8'), lebihDulu, 'isi pihak lain tidak boleh tertimpa');
});

test('revisi sumber yang hilang atau rusak ditolak', (t) => {
    const ws = createWorkspace(t);
    seedSource(ws, sourceChapter());
    const read = ws.store.readOverlayMaterial({ storyTitle: NOVEL, chapter: CHAPTER, lang: 'en' });
    const dasar = {
        storyTitle: NOVEL, chapter: CHAPTER, lang: 'en', overlay: validOverlay(),
        overlayRevision: read.overlay.revision, handle: read.handle
    };

    const hilang = ws.store.saveOverlay(Object.assign({}, dasar, { sourceRevision: undefined }));
    assert.equal(hilang.ok, false);
    assert.ok(issueCodes(hilang).includes('REVISI_TIDAK_DISERTAKAN'), JSON.stringify(issueCodes(hilang)));

    const rusak = ws.store.saveOverlay(Object.assign({}, dasar, { sourceRevision: 123 }));
    assert.equal(rusak.ok, false);
    assert.ok(issueCodes(rusak).includes('REVISI_TIDAK_SAH'), JSON.stringify(issueCodes(rusak)));
    assert.equal(fs.existsSync(ws.overlayPath()), false);
});

// ============================================================================
// Validasi kandidat C3
// ============================================================================

test('kandidat C3 tidak sah (field asing) tidak ditulis', (t) => {
    const ws = createWorkspace(t);
    seedSource(ws, sourceChapter());

    const candidate = validOverlay();
    candidate.records[0].jump = 'kiri'; // field di luar allowlist terjemahan
    const hasil = readThenSave(ws, candidate);
    assert.equal(hasil.ok, false);
    assert.ok(issueCodes(hasil).includes('KANDIDAT_TIDAK_SIAP'), JSON.stringify(issueCodes(hasil)));
    assert.ok(issueCodes(hasil).includes('RECORD_FIELD_ASING'), 'diagnosis C3 harus ikut terbawa');
    assert.equal(fs.existsSync(ws.overlayPath()), false);
});

test('kandidat berversi asing tidak ditulis', (t) => {
    const ws = createWorkspace(t);
    seedSource(ws, sourceChapter());

    const candidate = validOverlay();
    candidate.overlayFormatVersion = 2;
    const hasil = readThenSave(ws, candidate);
    assert.equal(hasil.ok, false);
    assert.ok(issueCodes(hasil).includes('KANDIDAT_TIDAK_SIAP'), JSON.stringify(issueCodes(hasil)));
    assert.equal(fs.existsSync(ws.overlayPath()), false);
});

test('kandidat dengan bahasa envelope tidak cocok ditolak', (t) => {
    const ws = createWorkspace(t);
    seedSource(ws, sourceChapter());

    const candidate = validOverlay();
    candidate.lang = 'fr'; // envelope 'fr', target 'en'
    const hasil = readThenSave(ws, candidate);
    assert.equal(hasil.ok, false);
    assert.ok(issueCodes(hasil).includes('KANDIDAT_TIDAK_SIAP'), JSON.stringify(issueCodes(hasil)));
    assert.equal(fs.existsSync(ws.overlayPath()), false);
});

test('stale/missing bukan kerusakan format: tetap tersimpan dengan ringkasan', (t) => {
    const ws = createWorkspace(t);
    const src = sourceChapter();
    seedSource(ws, src);

    // Record e_dlg1 dibuat untuk bahan sumber yang beda (hash basi), tetapi bentuknya sah.
    const candidate = validOverlay();
    candidate.records[0].sourceHash = 'sha256-' + '0'.repeat(64);
    const hasil = readThenSave(ws, candidate);
    assert.equal(hasil.ok, true, JSON.stringify(hasil.issues));
    assert.ok(hasil.summary.stats.stale >= 1, 'stale harus dilaporkan di ringkasan');

    // Hash stale tidak disegarkan agar tampak baru: disimpan apa adanya.
    const tersimpan = JSON.parse(fs.readFileSync(ws.overlayPath(), 'utf8'));
    assert.equal(tersimpan.records[0].sourceHash, 'sha256-' + '0'.repeat(64));
});

// ============================================================================
// Overlay tujuan yang tidak dipahami tidak boleh ditimpa
// ============================================================================

test('overlay tujuan berversi asing tidak ditimpa lewat layanan ini', (t) => {
    const ws = createWorkspace(t);
    seedSource(ws, sourceChapter());
    fs.mkdirSync(path.dirname(ws.overlayPath()), { recursive: true });
    const asing = JSON.stringify({ overlayFormatVersion: 99, lang: 'en', records: [] }, null, 2);
    fs.writeFileSync(ws.overlayPath(), asing, 'utf8');

    const read = ws.store.readOverlayMaterial({ storyTitle: NOVEL, chapter: CHAPTER, lang: 'en' });
    assert.equal(read.overlay.state, 'foreign-version');
    assert.equal(typeof read.overlay.revision, 'string');

    const hasil = ws.store.saveOverlay({
        storyTitle: NOVEL, chapter: CHAPTER, lang: 'en', overlay: validOverlay(),
        sourceRevision: read.source.revision, overlayRevision: read.overlay.revision,
        handle: read.handle
    });
    assert.equal(hasil.ok, false);
    assert.ok(issueCodes(hasil).includes('OVERLAY_TUJUAN_VERSI_ASING'), JSON.stringify(issueCodes(hasil)));
    assert.equal(fs.readFileSync(ws.overlayPath(), 'utf8'), asing, 'overlay versi asing tidak boleh tertimpa');
});

test('overlay tujuan rusak (JSON) tidak ditimpa lewat layanan ini', (t) => {
    const ws = createWorkspace(t);
    seedSource(ws, sourceChapter());
    fs.mkdirSync(path.dirname(ws.overlayPath()), { recursive: true });
    const rusak = '{ ini bukan json }';
    fs.writeFileSync(ws.overlayPath(), rusak, 'utf8');

    const read = ws.store.readOverlayMaterial({ storyTitle: NOVEL, chapter: CHAPTER, lang: 'en' });
    assert.equal(read.overlay.state, 'unreadable');

    const hasil = ws.store.saveOverlay({
        storyTitle: NOVEL, chapter: CHAPTER, lang: 'en', overlay: validOverlay(),
        sourceRevision: read.source.revision, overlayRevision: read.overlay.revision,
        handle: read.handle
    });
    assert.equal(hasil.ok, false);
    assert.ok(issueCodes(hasil).includes('OVERLAY_TUJUAN_RUSAK'), JSON.stringify(issueCodes(hasil)));
    assert.equal(fs.readFileSync(ws.overlayPath(), 'utf8'), rusak);
});

// ============================================================================
// Bahasa dan path tidak sah
// ============================================================================

test('bahasa default ditolak sebagai overlay yang reader akan abaikan', (t) => {
    const ws = createWorkspace(t);
    seedSource(ws, sourceChapter());
    const hasil = ws.store.saveOverlay({
        storyTitle: NOVEL, chapter: CHAPTER, lang: 'default', overlay: validOverlay(),
        sourceRevision: 'x', overlayRevision: null, handle: 'x'
    });
    assert.equal(hasil.ok, false);
    assert.ok(issueCodes(hasil).includes('BAHASA_DEFAULT_BUKAN_OVERLAY'), JSON.stringify(issueCodes(hasil)));
});

test('bahasa dan path chapter tidak sah ditolak sebelum menyentuh disk', (t) => {
    const ws = createWorkspace(t);
    seedSource(ws, sourceChapter());

    const bahasa = ws.store.saveOverlay({
        storyTitle: NOVEL, chapter: CHAPTER, lang: 'ENGLISH', overlay: validOverlay(),
        sourceRevision: 'x', overlayRevision: null, handle: 'x'
    });
    assert.equal(bahasa.ok, false);
    assert.ok(issueCodes(bahasa).includes('BAHASA_TIDAK_SAH'), JSON.stringify(issueCodes(bahasa)));

    const lokasi = ws.store.saveOverlay({
        storyTitle: NOVEL, chapter: '../keluar', lang: 'en', overlay: validOverlay(),
        sourceRevision: 'x', overlayRevision: null, handle: 'x'
    });
    assert.equal(lokasi.ok, false);
    assert.ok(issueCodes(lokasi).some(c => c === 'INVALID_PATH_COMPONENT' || c === 'LOKASI_CHAPTER_TIDAK_SAH'),
        JSON.stringify(issueCodes(lokasi)));
});

// ============================================================================
// Identitas chapter yang diikat saat baca
// ============================================================================

test('identitas chapter tidak disertakan ditolak', (t) => {
    const ws = createWorkspace(t);
    seedSource(ws, sourceChapter());
    const read = ws.store.readOverlayMaterial({ storyTitle: NOVEL, chapter: CHAPTER, lang: 'en' });

    const hasil = ws.store.saveOverlay({
        storyTitle: NOVEL, chapter: CHAPTER, lang: 'en', overlay: validOverlay(),
        sourceRevision: read.source.revision, overlayRevision: read.overlay.revision
        // handle sengaja tidak disertakan
    });
    assert.equal(hasil.ok, false);
    assert.ok(issueCodes(hasil).includes('IDENTITAS_CHAPTER_TIDAK_DISERTAKAN'), JSON.stringify(issueCodes(hasil)));
    assert.equal(fs.existsSync(ws.overlayPath()), false);
});

test('identitas chapter yang berpindah sejak pembacaan ditolak (alias berpindah)', (t) => {
    const ws = createWorkspace(t);
    seedSource(ws, sourceChapter());
    const read = ws.store.readOverlayMaterial({ storyTitle: NOVEL, chapter: CHAPTER, lang: 'en' });

    // Folder chapter asli disingkirkan, lalu nama "Chapter 1" dialihkan junction ke
    // direktori fisik yang lain. Identitas yang diikat saat baca tidak lagi cocok.
    const asli = ws.chapterDir();
    const stash = path.join(ws.novelsRoot, NOVEL, 'Chapter 1 asli');
    fs.renameSync(asli, stash);
    const lain = path.join(ws.novelsRoot, NOVEL, 'Chapter Lain');
    fs.mkdirSync(lain, { recursive: true });
    fs.writeFileSync(path.join(lain, 'script.json'), JSON.stringify(sourceChapter(), null, 2), 'utf8');
    try {
        fs.symlinkSync(lain, asli, 'junction');
    } catch (error) {
        throw new Error('Prasyarat lingkungan tidak terpenuhi: junction tidak dapat dibuat (' +
            error.code + ').');
    }
    try {
        const hasil = ws.store.saveOverlay({
            storyTitle: NOVEL, chapter: CHAPTER, lang: 'en', overlay: validOverlay(),
            sourceRevision: read.source.revision, overlayRevision: read.overlay.revision,
            handle: read.handle
        });
        assert.equal(hasil.ok, false);
        assert.ok(issueCodes(hasil).includes('IDENTITAS_CHAPTER_BERUBAH'), JSON.stringify(issueCodes(hasil)));
        assert.equal(fs.existsSync(path.join(lain, 'locales')), false,
            'tidak boleh menulis ke chapter fisik yang lain');
    } finally {
        fs.rmSync(asli, { recursive: true, force: true });
    }
});

test('locales yang menunjuk ke luar chapter ditolak (containment fisik)', (t) => {
    const ws = createWorkspace(t);
    seedSource(ws, sourceChapter());
    // Baca dulu sebelum junction dipasang: handle terikat ke chapter fisik yang sah,
    // jadi yang diuji saat simpan benar-benar containment, bukan identitas yang basi.
    const read = ws.store.readOverlayMaterial({ storyTitle: NOVEL, chapter: CHAPTER, lang: 'en' });
    assert.equal(read.ok, true, JSON.stringify(read.issues));

    const luar = path.join(ws.tmpRoot, 'locales-di-luar');
    fs.mkdirSync(luar, { recursive: true });
    const localesPath = path.join(ws.chapterDir(), 'locales');
    try {
        fs.symlinkSync(luar, localesPath, 'junction');
    } catch (error) {
        throw new Error('Prasyarat lingkungan tidak terpenuhi: junction tidak dapat dibuat (' +
            error.code + ').');
    }
    try {
        const hasil = ws.store.saveOverlay({
            storyTitle: NOVEL, chapter: CHAPTER, lang: 'en', overlay: validOverlay(),
            sourceRevision: read.source.revision, overlayRevision: read.overlay.revision,
            handle: read.handle
        });
        assert.equal(hasil.ok, false);
        assert.ok(issueCodes(hasil).includes('LOKASI_OVERLAY_DI_LUAR_CHAPTER'), JSON.stringify(issueCodes(hasil)));
        assert.equal(fs.existsSync(path.join(luar, 'en.overlay.json')), false,
            'tidak boleh menulis keluar chapter lewat junction locales');
    } finally {
        fs.rmSync(localesPath, { recursive: true, force: true });
    }
});

// ============================================================================
// Kepemilikan operasi lewat koordinator yang sama
// ============================================================================

test('chapter yang dipegang operasi lain menahan simpan, lalu jalan lagi sesudah dilepas', (t) => {
    const ws = createWorkspace(t);
    seedSource(ws, sourceChapter());

    const lock = ws.coordinator.acquire(ws.coordinator.chapterKey(ws.chapterDir()));
    const ditahan = ws.store.saveOverlay({
        storyTitle: NOVEL, chapter: CHAPTER, lang: 'en', overlay: validOverlay(),
        sourceRevision: 'x', overlayRevision: null, handle: 'x'
    });
    assert.equal(ditahan.ok, false);
    assert.ok(issueCodes(ditahan).includes('CHAPTER_SEDANG_DIPAKAI'), JSON.stringify(issueCodes(ditahan)));
    assert.equal(fs.existsSync(ws.overlayPath()), false);

    lock.release();
    assert.equal(readThenSave(ws, validOverlay()).ok, true, 'sesudah dilepas harus bisa disimpan');
});

test('lock dilepas sesudah simpan gagal', (t) => {
    const ws = createWorkspace(t);
    seedSource(ws, sourceChapter());

    // Gagal karena kandidat tak siap (bukan karena lock/pending), lalu buktikan
    // lock-nya sudah lepas: acquire eksternal berhasil, dan simpan sah sesudahnya jalan.
    const candidate = validOverlay();
    candidate.records[0].background = 'x';
    const gagal = readThenSave(ws, candidate);
    assert.equal(gagal.ok, false);
    assert.ok(issueCodes(gagal).includes('KANDIDAT_TIDAK_SIAP'), JSON.stringify(issueCodes(gagal)));

    const lock = ws.coordinator.acquire(ws.coordinator.chapterKey(ws.chapterDir()));
    assert.notEqual(lock, null, 'lock harus sudah dilepas sesudah kegagalan');
    lock.release();

    assert.equal(readThenSave(ws, validOverlay()).ok, true);
});

test('transaksi tertunda menahan simpan dan baca overlay', (t) => {
    const ws = createWorkspace(t, {
        services: { fsImpl: fsYangGagal('openSync', ([target]) => String(target).includes('.receipt.json.')) }
    });
    // Sumber yang bisa di-rename: naskahDasar punya label "Lama".
    seedSource(ws, naskahDasar());

    const snapshot = ws.renameExecutor.readChapterSnapshot({ storyTitle: NOVEL, chapter: CHAPTER });
    assert.equal(snapshot.ok, true, JSON.stringify(snapshot.issues));
    const persiapan = ws.renameExecutor.prepareRenameTransaction({
        snapshot: snapshot.snapshot,
        selection: { kind: 'label', index: 0, name: 'Lama' }, newName: 'Baru'
    });
    const terapkan = ws.renameExecutor.applyRenameTransaction(persiapan.transaction);
    assert.equal(terapkan.state, 'perlu-recovery', JSON.stringify(terapkan.issues));

    const sebelum = inventory(ws.chapterDir());
    const hasil = ws.store.saveOverlay({
        storyTitle: NOVEL, chapter: CHAPTER, lang: 'en', overlay: validOverlay(),
        sourceRevision: 'x', overlayRevision: null, handle: 'x'
    });
    assert.equal(hasil.ok, false);
    assert.ok(issueCodes(hasil).includes('CHAPTER_MENUNGGU_RECOVERY'), JSON.stringify(issueCodes(hasil)));

    // Reader ikut gerbang yang sama: dokumen yang mungkin berhenti di tengah rename
    // tidak disajikan sebagai material, dan penolakannya tidak menyisakan lock.
    const read = ws.store.readOverlayMaterial({ storyTitle: NOVEL, chapter: CHAPTER, lang: 'en' });
    assert.equal(read.ok, false);
    assert.ok(issueCodes(read).includes('CHAPTER_MENUNGGU_RECOVERY'), JSON.stringify(issueCodes(read)));
    assert.equal(read.handle, undefined, 'pembacaan yang ditahan tidak menerbitkan handle');
    const lock = ws.coordinator.acquire(ws.coordinator.chapterKey(ws.chapterDir()));
    assert.notEqual(lock, null, 'reader harus melepas lock di jalur penolakan transaksi tertunda');
    lock.release();

    assert.deepEqual(inventory(ws.chapterDir()), sebelum, 'chapter tidak boleh disentuh selama tertunda');
});

// ============================================================================
// Inventaris disk dan roundtrip reader C2
// ============================================================================

test('penolakan tidak menyentuh sumber, terjemahan legacy, maupun save pemain', (t) => {
    const ws = createWorkspace(t);
    const dir = seedSource(ws, sourceChapter());
    // Tetangga yang tidak boleh disentuh operasi overlay.
    fs.writeFileSync(path.join(dir, 'script.en.json'), JSON.stringify(sourceChapter(), null, 2), 'utf8');
    fs.mkdirSync(path.join(dir, 'saves'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'saves', 'slot1.json'), '{"progress":42}', 'utf8');
    fs.writeFileSync(path.join(dir, 'catatan.txt'), 'jangan disentuh', 'utf8');

    const sebelum = inventory(dir);
    const candidate = validOverlay();
    candidate.records[1].condition = { bukan: 'teks' }; // field asing -> ditolak C3
    const gagal = readThenSave(ws, candidate);
    assert.equal(gagal.ok, false);
    assert.deepEqual(inventory(dir), sebelum, 'penolakan tidak boleh mengubah satu berkas pun');

    // Simpan yang sah hanya menambah locales/en.overlay.json, sisanya utuh.
    assert.equal(readThenSave(ws, validOverlay()).ok, true);
    const sesudah = inventory(dir);
    for (const file of Object.keys(sebelum)) {
        assert.equal(sesudah[file], sebelum[file], 'berkas lama berubah: ' + file);
    }
    assert.ok(Object.prototype.hasOwnProperty.call(sesudah, 'locales/en.overlay.json'),
        'overlay baru harus muncul di locales');
});

test('simpan lalu baca lewat reader C2 menampilkan terjemahan, alur sumber tetap', (t) => {
    const ws = createWorkspace(t);
    const dir = seedSource(ws, sourceChapter());
    assert.equal(readThenSave(ws, validOverlay()).ok, true);

    const baca = readChapterScript({ chapterDir: dir, language: 'en' });
    assert.equal(baca.ok, true, JSON.stringify(baca.issues));
    assert.equal(baca.provenance, 'overlay');
    assert.equal(baca.overlay.used, true);
    assert.equal(entryText(baca.script, 'e_dlg1'), 'Hello world.', 'teks terjemahan harus tampil');

    // Alur sumber tetap: jump dan target choice tidak boleh ikut berubah.
    const jump = baca.script.find(e => e.entryId === 'e_jump1');
    assert.equal(jump.target, 'kiri');
    const choice = baca.script.find(e => e.entryId === 'e_choice1');
    assert.deepEqual(choice.choices.map(c => c.jump), ['kiri', 'kanan']);

    // Bahasa default tetap memakai sumber, tidak tersentuh overlay.
    const asali = readChapterScript({ chapterDir: dir, language: 'default' });
    assert.equal(entryText(asali.script, 'e_dlg1'), 'Halo dunia.');
});

// ============================================================================
// Regresi temuan review: field revisi wajib di target absent, reader menghormati
// lock aktif dan containment, dan handle mengikat sasaran yang dibaca di layanan.
// ============================================================================

test('revisi overlay yang tidak disertakan ditolak walau target belum ada', (t) => {
    const ws = createWorkspace(t);
    seedSource(ws, sourceChapter());
    const read = ws.store.readOverlayMaterial({ storyTitle: NOVEL, chapter: CHAPTER, lang: 'en' });
    assert.equal(read.overlay.revision, null, 'target memang belum ada');

    // overlayRevision sengaja tidak disertakan. "Belum ada" hanya dinyatakan null,
    // bukan field yang hilang: field yang hilang berarti pemanggil tidak ikut kontrak
    // revisi, dan itu tidak boleh berubah jadi izin membuat berkas.
    const hilang = ws.store.saveOverlay({
        storyTitle: NOVEL, chapter: CHAPTER, lang: 'en', overlay: validOverlay(),
        sourceRevision: read.source.revision, handle: read.handle
    });
    assert.equal(hilang.ok, false);
    assert.ok(issueCodes(hilang).includes('REVISI_TIDAK_DISERTAKAN'), JSON.stringify(issueCodes(hilang)));
    assert.equal(fs.existsSync(ws.overlayPath()), false);

    // Kontrol: null eksplisit untuk target yang sama tetap sah (pembuatan). Save yang
    // gagal di atas tidak menghanguskan handle, jadi masih bisa dipakai di sini.
    const sah = ws.store.saveOverlay({
        storyTitle: NOVEL, chapter: CHAPTER, lang: 'en', overlay: validOverlay(),
        sourceRevision: read.source.revision, overlayRevision: null, handle: read.handle
    });
    assert.equal(sah.ok, true, JSON.stringify(sah.issues));
});

test('reader menahan pembacaan saat chapter dipegang operasi lain, lalu melepas lock-nya', (t) => {
    const ws = createWorkspace(t);
    seedSource(ws, sourceChapter());

    // Operasi lain memegang chapter lewat koordinator yang SAMA.
    const lock = ws.coordinator.acquire(ws.coordinator.chapterKey(ws.chapterDir()));
    const ditahan = ws.store.readOverlayMaterial({ storyTitle: NOVEL, chapter: CHAPTER, lang: 'en' });
    assert.equal(ditahan.ok, false, 'reader tidak boleh menyajikan chapter yang sedang dipegang');
    assert.ok(issueCodes(ditahan).includes('CHAPTER_SEDANG_DIPAKAI'), JSON.stringify(issueCodes(ditahan)));
    lock.release();

    // Reader yang sukses tidak menyisakan lock: readThenSave (baca lalu simpan)
    // jalan, dan acquire eksternal sesudahnya berhasil.
    assert.equal(readThenSave(ws, validOverlay()).ok, true);
    const lagi = ws.coordinator.acquire(ws.coordinator.chapterKey(ws.chapterDir()));
    assert.notEqual(lagi, null, 'reader harus melepas lock di jalur sukses');
    lagi.release();
});

test('reader menolak locales yang menunjuk ke luar chapter (containment pada pembacaan)', (t) => {
    const ws = createWorkspace(t);
    seedSource(ws, sourceChapter());
    const luar = path.join(ws.tmpRoot, 'reader-locales-di-luar');
    fs.mkdirSync(luar, { recursive: true });
    fs.writeFileSync(path.join(luar, 'en.overlay.json'), JSON.stringify(validOverlay(), null, 2), 'utf8');
    const localesPath = path.join(ws.chapterDir(), 'locales');
    try {
        fs.symlinkSync(luar, localesPath, 'junction');
    } catch (error) {
        throw new Error('Prasyarat lingkungan tidak terpenuhi: junction tidak dapat dibuat (' +
            error.code + ').');
    }
    try {
        const read = ws.store.readOverlayMaterial({ storyTitle: NOVEL, chapter: CHAPTER, lang: 'en' });
        assert.equal(read.ok, false, 'reader tidak boleh menyajikan overlay di luar chapter');
        assert.ok(issueCodes(read).includes('LOKASI_OVERLAY_DI_LUAR_CHAPTER'), JSON.stringify(issueCodes(read)));
        assert.equal(read.handle, undefined, 'pembacaan yang ditolak tidak menerbitkan handle');
        const lock = ws.coordinator.acquire(ws.coordinator.chapterKey(ws.chapterDir()));
        assert.notEqual(lock, null, 'reader harus melepas lock di jalur penolakan containment');
        lock.release();
    } finally {
        fs.rmSync(localesPath, { recursive: true, force: true });
    }
});

test('alias chapter yang sah tetap diterima: dibaca lewat alias, disimpan lewat nama fisik', (t) => {
    const ws = createWorkspace(t);
    const physical = seedSource(ws, sourceChapter(), 'Chapter 1 fisik');
    const alias = ws.chapterDir();
    try {
        fs.symlinkSync(physical, alias, 'junction');
    } catch (error) {
        throw new Error('Prasyarat lingkungan tidak terpenuhi: junction tidak dapat dibuat (' +
            error.code + ').');
    }
    try {
        // Dua ejaan, satu chapter fisik. Handle mengikat identitas fisik, bukan ejaan
        // path, jadi penolakan sasaran yang dialihkan tidak boleh ikut menolak alias
        // yang memang sah.
        const read = ws.store.readOverlayMaterial({ storyTitle: NOVEL, chapter: CHAPTER, lang: 'en' });
        assert.equal(read.ok, true, JSON.stringify(read.issues));
        const result = ws.store.saveOverlay({
            storyTitle: NOVEL, chapter: 'Chapter 1 fisik', lang: 'en', overlay: validOverlay(),
            sourceRevision: read.source.revision, overlayRevision: read.overlay.revision,
            handle: read.handle
        });
        assert.equal(result.ok, true, JSON.stringify(result.issues));
        assert.equal(fs.existsSync(ws.overlayPath('Chapter 1 fisik')), true,
            'overlay harus mendarat di chapter fisik');

        // Pembacaan berikutnya lewat alias melihat berkas yang sama persis.
        const again = ws.store.readOverlayMaterial({ storyTitle: NOVEL, chapter: CHAPTER, lang: 'en' });
        assert.equal(again.ok, true, JSON.stringify(again.issues));
        assert.equal(again.overlay.state, 'present');
        assert.equal(again.overlay.revision, result.revision);
    } finally {
        fs.rmSync(alias, { recursive: true, force: true });
    }
});

test('handle pembacaan A tidak dapat dialihkan menulis B yang byte sumbernya identik', (t) => {
    const ws = createWorkspace(t);
    seedSource(ws, sourceChapter(), 'Chapter 1');
    seedSource(ws, sourceChapter(), 'Chapter 2'); // byte sumber identik dengan Chapter 1

    const readA = ws.store.readOverlayMaterial({ storyTitle: NOVEL, chapter: 'Chapter 1', lang: 'en' });
    assert.equal(readA.ok, true, JSON.stringify(readA.issues));

    // Pemanggil menyetir sasaran ke Chapter 2 sambil membawa handle milik Chapter 1.
    // Owner yang terikat handle (Chapter 1) tidak cocok dengan identitas Chapter 2.
    const hasil = ws.store.saveOverlay({
        storyTitle: NOVEL, chapter: 'Chapter 2', lang: 'en', overlay: validOverlay(),
        sourceRevision: readA.source.revision, overlayRevision: readA.overlay.revision,
        handle: readA.handle
    });
    assert.equal(hasil.ok, false);
    assert.ok(issueCodes(hasil).includes('IDENTITAS_CHAPTER_BERUBAH'), JSON.stringify(issueCodes(hasil)));
    assert.equal(fs.existsSync(ws.overlayPath('Chapter 2')), false, 'B tidak boleh tertulis');
    assert.equal(fs.existsSync(ws.overlayPath('Chapter 1')), false, 'A juga tidak boleh tertulis diam-diam');
});

test('bahasa pembacaan terikat handle: mengganti lang di payload ditolak', (t) => {
    const ws = createWorkspace(t);
    seedSource(ws, sourceChapter());
    const read = ws.store.readOverlayMaterial({ storyTitle: NOVEL, chapter: CHAPTER, lang: 'en' });

    // Handle dibaca untuk 'en'; payload mencoba menulis 'fr' dengan handle itu.
    const hasil = ws.store.saveOverlay({
        storyTitle: NOVEL, chapter: CHAPTER, lang: 'fr', overlay: validOverlay(),
        sourceRevision: read.source.revision, overlayRevision: read.overlay.revision,
        handle: read.handle
    });
    assert.equal(hasil.ok, false);
    assert.ok(issueCodes(hasil).includes('IDENTITAS_CHAPTER_BERUBAH'), JSON.stringify(issueCodes(hasil)));
    assert.equal(fs.existsSync(ws.overlayPath(CHAPTER, 'fr')), false);
});

test('handle habis sesudah simpan sukses: tidak dapat dipakai ulang', (t) => {
    const ws = createWorkspace(t);
    seedSource(ws, sourceChapter());
    const read = ws.store.readOverlayMaterial({ storyTitle: NOVEL, chapter: CHAPTER, lang: 'en' });

    const pertama = ws.store.saveOverlay({
        storyTitle: NOVEL, chapter: CHAPTER, lang: 'en', overlay: validOverlay(),
        sourceRevision: read.source.revision, overlayRevision: read.overlay.revision, handle: read.handle
    });
    assert.equal(pertama.ok, true, JSON.stringify(pertama.issues));

    // Handle yang sama dipakai lagi: ditolak sebagai handle tak dikenal. Baca ulang
    // memang perlu, karena overlay di disk sudah berganti revisi dan payload lama basi.
    const ulang = ws.store.saveOverlay({
        storyTitle: NOVEL, chapter: CHAPTER, lang: 'en', overlay: validOverlay(),
        sourceRevision: read.source.revision, overlayRevision: read.overlay.revision, handle: read.handle
    });
    assert.equal(ulang.ok, false);
    assert.ok(issueCodes(ulang).includes('IDENTITAS_CHAPTER_TIDAK_DISERTAKAN'), JSON.stringify(issueCodes(ulang)));
});

// ============================================================================
// Batas akar fisik: chapter atau novel yang realpath-nya di luar visualNovelsRoot
// ditolak sebelum material dibaca, sebelum handle terbit, dan sebelum simpan.
// Containment locales/sumber terhadap chapter tidak menangkap ini: semua
// perbandingannya relatif ke chapter eksternal itu sendiri, jadi tetap cocok.
// ============================================================================

test('alias chapter ke luar akar ditolak sebelum material dibaca, tanpa handle', (t) => {
    const ws = createWorkspace(t);
    seedSource(ws, sourceChapter());
    const outside = path.join(ws.tmpRoot, 'chapter-di-luar-akar');
    const sourceRevision = writeSource(outside, sourceChapter());
    fs.mkdirSync(path.join(outside, 'locales'));
    fs.writeFileSync(path.join(outside, 'locales', 'en.overlay.json'),
        JSON.stringify(validOverlay(), null, 2), 'utf8');
    const before = inventory(outside);
    const link = ws.chapterDir('Chapter Luar');
    makeJunction(outside, link);
    try {
        const read = ws.store.readOverlayMaterial({ storyTitle: NOVEL, chapter: 'Chapter Luar', lang: 'en' });
        assert.equal(read.ok, false);
        assert.deepEqual(issueCodes(read), ['CHAPTER_DI_LUAR_ROOT']);
        assert.equal(read.handle, undefined, 'chapter di luar akar tidak boleh menerbitkan handle');
        assert.equal(read.source, undefined, 'sumber eksternal tidak boleh tersaji');
        assert.equal(read.overlay, undefined, 'overlay eksternal tidak boleh tersaji');
        assert.equal(read.chapterKey, undefined, 'realpath eksternal tidak dibocorkan sebagai identitas');
        const lock = ws.coordinator.acquire(ws.coordinator.chapterKey(link));
        assert.notEqual(lock, null, 'reader harus melepas lock di jalur penolakan akar');
        lock.release();

        // Gerbang akar di simpan berdiri sendiri, mendahului binding: payload yang
        // lengkap kecuali handle tetap berhenti di sini, bukan di pemeriksaan handle.
        const result = ws.store.saveOverlay({
            storyTitle: NOVEL, chapter: 'Chapter Luar', lang: 'en', overlay: validOverlay(),
            sourceRevision, overlayRevision: null, handle: 'bukan-handle'
        });
        assert.equal(result.ok, false);
        assert.deepEqual(issueCodes(result), ['CHAPTER_DI_LUAR_ROOT']);
        assert.deepEqual(inventory(outside), before, 'chapter eksternal tidak boleh tersentuh');
    } finally {
        fs.rmSync(link, { recursive: true, force: true });
    }
});

test('chapter yang dialihkan ke luar akar sesudah pembacaan ditolak saat simpan', (t) => {
    const ws = createWorkspace(t);
    seedSource(ws, sourceChapter());
    const read = ws.store.readOverlayMaterial({ storyTitle: NOVEL, chapter: CHAPTER, lang: 'en' });
    assert.equal(read.ok, true, JSON.stringify(read.issues));

    // Nama chapter yang sama kini junction ke salinan eksternal yang byte sumbernya
    // identik, jadi gerbang revisi sumber sendirian tidak akan curiga.
    const stash = ws.chapterDir('Chapter 1 asli');
    fs.renameSync(ws.chapterDir(), stash);
    const outside = path.join(ws.tmpRoot, 'chapter-di-luar-akar');
    assert.equal(writeSource(outside, sourceChapter()), read.source.revision);
    makeJunction(outside, ws.chapterDir());
    try {
        const result = ws.store.saveOverlay({
            storyTitle: NOVEL, chapter: CHAPTER, lang: 'en', overlay: validOverlay(),
            sourceRevision: read.source.revision, overlayRevision: read.overlay.revision,
            handle: read.handle
        });
        assert.equal(result.ok, false);
        assert.deepEqual(issueCodes(result), ['CHAPTER_DI_LUAR_ROOT']);
        assert.equal(fs.existsSync(path.join(outside, 'locales')), false, 'tidak boleh menulis ke luar akar');
        assert.equal(fs.existsSync(path.join(stash, 'locales')), false);
    } finally {
        fs.rmSync(ws.chapterDir(), { recursive: true, force: true });
    }
});

test('alias novel ke luar akar ditolak saat baca dan simpan walau folder chapter biasa', (t) => {
    const ws = createWorkspace(t);
    const outsideNovel = path.join(ws.tmpRoot, 'novel-di-luar-akar');
    const outsideChapter = path.join(outsideNovel, CHAPTER);
    const sourceRevision = writeSource(outsideChapter, sourceChapter());
    const before = inventory(outsideNovel);
    const link = path.join(ws.novelsRoot, 'Novel Luar');
    makeJunction(outsideNovel, link);
    try {
        const read = ws.store.readOverlayMaterial({ storyTitle: 'Novel Luar', chapter: CHAPTER, lang: 'en' });
        assert.equal(read.ok, false);
        assert.deepEqual(issueCodes(read), ['CHAPTER_DI_LUAR_ROOT']);
        assert.equal(read.handle, undefined);
        assert.equal(read.source, undefined);

        const result = ws.store.saveOverlay({
            storyTitle: 'Novel Luar', chapter: CHAPTER, lang: 'en', overlay: validOverlay(),
            sourceRevision, overlayRevision: null, handle: 'bukan-handle'
        });
        assert.equal(result.ok, false);
        assert.deepEqual(issueCodes(result), ['CHAPTER_DI_LUAR_ROOT']);
        assert.deepEqual(inventory(outsideNovel), before, 'novel eksternal tidak boleh tersentuh');
    } finally {
        fs.rmSync(link, { recursive: true, force: true });
    }
});

test('novel yang dialihkan ke luar akar sesudah pembacaan ditolak saat simpan', (t) => {
    const ws = createWorkspace(t);
    seedSource(ws, sourceChapter());
    const read = ws.store.readOverlayMaterial({ storyTitle: NOVEL, chapter: CHAPTER, lang: 'en' });
    assert.equal(read.ok, true, JSON.stringify(read.issues));

    const novelDir = path.join(ws.novelsRoot, NOVEL);
    const stash = path.join(ws.novelsRoot, NOVEL + ' asli');
    fs.renameSync(novelDir, stash);
    const outsideNovel = path.join(ws.tmpRoot, 'novel-di-luar-akar');
    assert.equal(writeSource(path.join(outsideNovel, CHAPTER), sourceChapter()), read.source.revision);
    makeJunction(outsideNovel, novelDir);
    try {
        const result = ws.store.saveOverlay({
            storyTitle: NOVEL, chapter: CHAPTER, lang: 'en', overlay: validOverlay(),
            sourceRevision: read.source.revision, overlayRevision: read.overlay.revision,
            handle: read.handle
        });
        assert.equal(result.ok, false);
        assert.deepEqual(issueCodes(result), ['CHAPTER_DI_LUAR_ROOT']);
        assert.equal(fs.existsSync(path.join(outsideNovel, CHAPTER, 'locales')), false,
            'tidak boleh menulis ke novel di luar akar');
        assert.equal(fs.existsSync(path.join(stash, CHAPTER, 'locales')), false);
    } finally {
        fs.rmSync(novelDir, { recursive: true, force: true });
    }
});

test('alias novel di dalam akar tetap sah: dibaca dan disimpan lewat alias, mendarat di novel fisik', (t) => {
    const ws = createWorkspace(t);
    seedSource(ws, sourceChapter());
    const link = path.join(ws.novelsRoot, 'Novel Alias');
    makeJunction(path.join(ws.novelsRoot, NOVEL), link);
    try {
        const read = ws.store.readOverlayMaterial({ storyTitle: 'Novel Alias', chapter: CHAPTER, lang: 'en' });
        assert.equal(read.ok, true, JSON.stringify(read.issues));
        const result = ws.store.saveOverlay({
            storyTitle: 'Novel Alias', chapter: CHAPTER, lang: 'en', overlay: validOverlay(),
            sourceRevision: read.source.revision, overlayRevision: read.overlay.revision,
            handle: read.handle
        });
        assert.equal(result.ok, true, JSON.stringify(result.issues));
        assert.equal(fs.existsSync(ws.overlayPath()), true, 'overlay harus mendarat di novel fisik');

        const again = ws.store.readOverlayMaterial({ storyTitle: NOVEL, chapter: CHAPTER, lang: 'en' });
        assert.equal(again.ok, true, JSON.stringify(again.issues));
        assert.equal(again.overlay.revision, result.revision);
    } finally {
        fs.rmSync(link, { recursive: true, force: true });
    }
});

test('akar novel yang dirinya alias tetap sah: realpath chapter diukur terhadap realpath akar', (t) => {
    const ws = createWorkspace(t);
    seedSource(ws, sourceChapter());
    const rootAlias = path.join(ws.tmpRoot, 'akar-alias');
    makeJunction(ws.novelsRoot, rootAlias);
    try {
        const store = createTranslationOverlayStore({ visualNovelsRoot: rootAlias, coordinator: ws.coordinator });
        const read = store.readOverlayMaterial({ storyTitle: NOVEL, chapter: CHAPTER, lang: 'en' });
        assert.equal(read.ok, true, JSON.stringify(read.issues));
        const result = store.saveOverlay({
            storyTitle: NOVEL, chapter: CHAPTER, lang: 'en', overlay: validOverlay(),
            sourceRevision: read.source.revision, overlayRevision: read.overlay.revision,
            handle: read.handle
        });
        assert.equal(result.ok, true, JSON.stringify(result.issues));
        assert.equal(fs.existsSync(ws.overlayPath()), true);
    } finally {
        fs.rmSync(rootAlias, { recursive: true, force: true });
    }
});
