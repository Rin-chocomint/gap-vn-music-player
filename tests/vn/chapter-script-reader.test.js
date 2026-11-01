// VN-05 C2: pembaca naskah chapter bersama (chapter-script-reader.js) di atas
// disk sungguhan yang terisolasi. Yang dijaga: pemilihan jalur (default/legacy/
// overlay), komposisi overlay yang hanya menyentuh teks, kejatuhan ke sumber saat
// overlay bermasalah, error pemuatan saat naskah terpilih rusak, dan bahwa membaca
// TIDAK pernah menyentuh berkas di disk (inventory hash sebelum/sesudah).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const Module = require('node:module');
const { engineDir } = require('./helpers/paths');

const { readChapterScript, summarizeReaderDiagnostics } = require(path.join(engineDir, 'chapter-script-reader.js'));
const overlay = require(path.join(engineDir, 'translation-overlay.js'));
const { muatCoreTerisolasi, muatSaveSystem } = require('./helpers/engine-sandbox');

// --- Fixture disk terisolasi ---

function buatChapter(t, files) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vn-c2-reader-'));
    t.after(() => {
        if (!path.resolve(dir).startsWith(path.resolve(os.tmpdir()))) {
            throw new Error('Fixture di luar tmpdir: ' + dir);
        }
        fs.rmSync(dir, { recursive: true, force: true });
    });
    for (const [rel, content] of Object.entries(files)) {
        const target = path.join(dir, rel);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, typeof content === 'string' ? content : JSON.stringify(content, null, 2), 'utf8');
    }
    return dir;
}

function sumberDasar() {
    return [
        { type: 'label', name: 'Start', entryId: 'e_start1' },
        { type: 'dialogue', speaker: 'Rin', text: 'Halo.', entryId: 'e_dlg1' },
        { type: 'choice', text: 'Ke mana?', choices: [
            { text: 'Kiri', jump: 'Start' }, { text: 'Kanan', jump: 'Start' }
        ], entryId: 'e_choice1' },
        { type: 'jump', target: 'Start', entryId: 'e_jump1' }
    ];
}

function rekam(entry, trans) {
    const rec = { entryId: entry.entryId, sourceHash: overlay.sourceEntryHash(entry) };
    const t = trans || {};
    if ('text' in t) rec.text = t.text;
    if ('speaker' in t) rec.speaker = t.speaker;
    if ('choicesText' in t) rec.choices = t.choicesText.map(text => ({ text }));
    return rec;
}

function overlayEn(source, perEntry, extra) {
    const records = [];
    source.forEach((e, i) => { if (perEntry[i]) records.push(rekam(e, perEntry[i])); });
    return Object.assign({ overlayFormatVersion: 1, lang: 'en', records }, extra || {});
}

function teksEntri(script, entryId) {
    const e = script.find(x => x && x.entryId === entryId);
    return e ? e.text : undefined;
}

// Proyeksi struktur tanpa teks: untuk membuktikan alur (urutan, jump, choices
// target) hasil terjemahan sama dengan sumber, hanya teksnya yang berbeda.
function strukturTanpaTeks(script) {
    return JSON.parse(JSON.stringify(script)).map(entry => {
        if (entry && typeof entry === 'object') {
            delete entry.text; delete entry.speaker;
            if (Array.isArray(entry.choices)) entry.choices.forEach(c => { if (c) delete c.text; });
        }
        return entry;
    });
}

function inventaris(dir) {
    const hasil = {};
    const walk = (d, prefix) => {
        for (const name of fs.readdirSync(d)) {
            const full = path.join(d, name);
            const rel = prefix ? prefix + '/' + name : name;
            if (fs.statSync(full).isDirectory()) walk(full, rel);
            else hasil[rel] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
        }
    };
    walk(dir, '');
    return hasil;
}

// --- Pemilihan jalur ---

test('default: pakai sumber, overlay/legacy tidak disentuh', (t) => {
    const src = sumberDasar();
    const dir = buatChapter(t, {
        'script.json': src,
        'script.en.json': [{ type: 'dialogue', text: 'LEGACY', entryId: 'e_dlg1' }],
        'locales/en.overlay.json': overlayEn(src, [null, { text: 'Hello.' }])
    });
    const r = readChapterScript({ chapterDir: dir, language: 'default' });
    assert.equal(r.ok, true);
    assert.equal(r.provenance, 'source');
    assert.equal(teksEntri(r.script, 'e_dlg1'), 'Halo.');
});

test('non-default tanpa overlay: perilaku legacy script.<lang>.json', (t) => {
    const src = sumberDasar();
    // Legacy adalah naskah PENUH terjemahan (struktur identik, teks berbeda).
    const legacy = JSON.parse(JSON.stringify(src));
    legacy[1].text = 'Hello legacy.';
    const dir = buatChapter(t, { 'script.json': src, 'script.id.json': legacy });
    const r = readChapterScript({ chapterDir: dir, language: 'id' });
    assert.equal(r.provenance, 'legacy');
    assert.equal(teksEntri(r.script, 'e_dlg1'), 'Hello legacy.');
});

test('prioritas overlay di atas legacy untuk bahasa yang sama', (t) => {
    const src = sumberDasar();
    const legacy = JSON.parse(JSON.stringify(src));
    legacy[1].text = 'Hello legacy.';
    const dir = buatChapter(t, {
        'script.json': src,
        'script.en.json': legacy,
        'locales/en.overlay.json': overlayEn(src, [null, { text: 'Hello overlay.' }, { text: 'Where to?', choicesText: ['Left', 'Right'] }])
    });
    const r = readChapterScript({ chapterDir: dir, language: 'en' });
    assert.equal(r.provenance, 'overlay');
    assert.equal(r.overlay.used, true);
    assert.equal(teksEntri(r.script, 'e_dlg1'), 'Hello overlay.');
});

test('overlay valid: alur sama dengan sumber, hanya teks yang berbeda', (t) => {
    const src = sumberDasar();
    const dir = buatChapter(t, {
        'script.json': src,
        'locales/en.overlay.json': overlayEn(src, [null, { text: 'Hello.', speaker: 'Rin' }, { text: 'Where?', choicesText: ['Left', 'Right'] }])
    });
    const srcRead = readChapterScript({ chapterDir: dir, language: 'default' });
    const enRead = readChapterScript({ chapterDir: dir, language: 'en' });
    assert.deepEqual(strukturTanpaTeks(enRead.script), strukturTanpaTeks(srcRead.script),
        'Alur (urutan/jump/choices) hasil terjemahan harus sama persis dengan sumber.');
    const choice = enRead.script.find(e => e.entryId === 'e_choice1');
    assert.deepEqual(choice.choices.map(c => c.text), ['Left', 'Right']);
    assert.deepEqual(choice.choices.map(c => c.jump), ['Start', 'Start'], 'Target pilihan tetap dari sumber.');
});

// --- Missing / stale ---

test('record missing: entri itu pakai teks sumber, sisanya terjemahan', (t) => {
    const src = sumberDasar();
    const dir = buatChapter(t, {
        'script.json': src,
        'locales/en.overlay.json': overlayEn(src, [null, { text: 'Hello.' }])  // e_choice1 tanpa record
    });
    const r = readChapterScript({ chapterDir: dir, language: 'en' });
    assert.equal(r.provenance, 'overlay');
    assert.equal(teksEntri(r.script, 'e_dlg1'), 'Hello.');
    assert.equal(teksEntri(r.script, 'e_choice1'), 'Ke mana?', 'Yang tak punya record jatuh ke sumber.');
    assert.equal(r.overlay.stats.missing >= 1, true);
});

test('record stale: teks sumber berubah sesudah hash, jatuh ke sumber', (t) => {
    const src = sumberDasar();
    const ov = overlayEn(src, [null, { text: 'Hello.' }]);
    const srcDiedit = JSON.parse(JSON.stringify(src));
    srcDiedit[1].text = 'Halo, versi baru.';   // bahan berubah; hash record jadi basi
    const dir = buatChapter(t, { 'script.json': srcDiedit, 'locales/en.overlay.json': ov });
    const r = readChapterScript({ chapterDir: dir, language: 'en' });
    assert.equal(teksEntri(r.script, 'e_dlg1'), 'Halo, versi baru.', 'Stale harus pakai teks sumber terbaru.');
    assert.equal(r.overlay.stats.stale, 1);
});

// --- Overlay bermasalah: pakai SUMBER, bukan legacy ---

test('versi format overlay asing: pakai sumber, bukan legacy', (t) => {
    const src = sumberDasar();
    const legacy = JSON.parse(JSON.stringify(src));
    legacy[1].text = 'JANGAN DIPAKAI';
    const dir = buatChapter(t, {
        'script.json': src,
        'script.en.json': legacy,
        'locales/en.overlay.json': overlayEn(src, [null, { text: 'Hello.' }], { overlayFormatVersion: 999 })
    });
    const r = readChapterScript({ chapterDir: dir, language: 'en' });
    assert.equal(r.provenance, 'source-overlay-invalid');
    assert.equal(teksEntri(r.script, 'e_dlg1'), 'Halo.', 'Pakai sumber, bukan legacy yang alurnya bisa beda.');
});

test('overlay tidak terbaca: pakai sumber dengan diagnosis', (t) => {
    const src = sumberDasar();
    const dir = buatChapter(t, { 'script.json': src, 'locales/en.overlay.json': '{ ini bukan json' });
    const r = readChapterScript({ chapterDir: dir, language: 'en' });
    assert.equal(r.provenance, 'source-overlay-unreadable');
    assert.equal(teksEntri(r.script, 'e_dlg1'), 'Halo.');
    assert.equal(r.issues.some(i => i.code === 'OVERLAY_TIDAK_TERBACA'), true);
});

test('bahasa envelope tidak cocok dengan yang diminta: pakai sumber', (t) => {
    const src = sumberDasar();
    const ov = overlayEn(src, [null, { text: 'Hello.' }], { lang: 'fr' });
    const dir = buatChapter(t, { 'script.json': src, 'locales/en.overlay.json': ov });
    const r = readChapterScript({ chapterDir: dir, language: 'en' });
    assert.equal(r.provenance, 'source-overlay-lang-mismatch');
    assert.equal(teksEntri(r.script, 'e_dlg1'), 'Halo.');
});

test('kode bahasa tidak sah: pakai sumber tanpa menyentuh path', (t) => {
    const src = sumberDasar();
    const dir = buatChapter(t, { 'script.json': src });
    const r = readChapterScript({ chapterDir: dir, language: 'EN-US' });
    assert.equal(r.provenance, 'source');
    assert.equal(r.issues.some(i => i.code === 'LANG_CODE_TIDAK_SAH'), true);
});

// --- ID rusak / duplikat di sumber ---

test('entryId sumber duplikat: kemunculannya jatuh ke sumber, id unik tetap diterjemahkan', (t) => {
    const src = [
        { type: 'dialogue', text: 'A', entryId: 'e_dupe1' },
        { type: 'dialogue', text: 'B', entryId: 'e_dupe1' },
        { type: 'dialogue', text: 'C', entryId: 'e_uniq1' }
    ];
    const ov = { overlayFormatVersion: 1, lang: 'en', records: [
        { entryId: 'e_dupe1', sourceHash: overlay.sourceEntryHash(src[0]), text: 'DUP' },
        { entryId: 'e_uniq1', sourceHash: overlay.sourceEntryHash(src[2]), text: 'UNI' }
    ] };
    const dir = buatChapter(t, { 'script.json': src, 'locales/en.overlay.json': ov });
    const r = readChapterScript({ chapterDir: dir, language: 'en' });
    assert.equal(r.ok, true);
    assert.deepEqual(r.script.map(e => e.text), ['A', 'B', 'UNI']);
});

// --- Error pemuatan (bukan naskah kosong) ---

test('sumber rusak: error pemuatan, bukan naskah kosong', (t) => {
    const dir = buatChapter(t, { 'script.json': '{ rusak' });
    const r = readChapterScript({ chapterDir: dir, language: 'default' });
    assert.equal(r.ok, false);
    assert.equal(r.script, null);
    assert.match(r.error, /script\.json tidak dapat dibaca/);
});

test('legacy ada tetapi rusak: error pemuatan (perilaku lama dipertahankan)', (t) => {
    const dir = buatChapter(t, { 'script.json': sumberDasar(), 'script.id.json': '[ {rusak' });
    const r = readChapterScript({ chapterDir: dir, language: 'id' });
    assert.equal(r.ok, false, 'Legacy rusak tidak dianggap tidak ada lalu diam-diam pakai sumber.');
    assert.match(r.error, /script\.id\.json tidak dapat dibaca/);
});

// --- Membaca tidak menulis apa pun ---

// --- Caller produk: restore save memakai pembaca yang sama ---

test('caller produk save: restore memakai naskah terkomposisi overlay, sama dengan gameplay', (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vn-c2-save-'));
    t.after(() => {
        if (!path.resolve(root).startsWith(path.resolve(os.tmpdir()))) {
            throw new Error('Fixture di luar tmpdir: ' + root);
        }
        fs.rmSync(root, { recursive: true, force: true });
    });
    const vnRoot = path.join(root, 'aset', 'game', 'visual_novels');
    const chapterDir = path.join(vnRoot, 'Novel Uji', 'Bab 1');
    fs.mkdirSync(path.join(chapterDir, 'locales'), { recursive: true });
    const src = sumberDasar();
    fs.writeFileSync(path.join(chapterDir, 'script.json'), JSON.stringify(src, null, 2));
    fs.writeFileSync(path.join(chapterDir, 'locales', 'en.overlay.json'),
        JSON.stringify(overlayEn(src, [null, { text: 'Hello.' },
            { text: 'Where?', choicesText: ['Left', 'Right'] }]), null, 2));

    const { core } = muatCoreTerisolasi();
    const { save } = muatSaveSystem({ core, naskahJson: null, rootData: vnRoot });

    const saveData = { storyTitle: 'Novel Uji', chapter: 'Bab 1', index: 1,
        state: { variables: {}, callStack: [] } };
    save.restoreEngineStateFromSave(saveData, { root, language: 'en' });

    const restored = core.getState().currentVNScript;
    assert.equal(teksEntri(restored, 'e_dlg1'), 'Hello.', 'Restore harus memakai teks overlay.');
    // Persis sama dengan pembaca gameplay untuk bahasa yang sama: satu kontrak.
    const gameplay = readChapterScript({ chapterDir, language: 'en' });
    assert.deepEqual(restored, gameplay.script,
        'Save/load dan gameplay harus menghasilkan naskah terkomposisi yang sama.');
});

test('caller produk save: naskah yang tidak terbaca ditolak sebelum sesi berubah', (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vn-c2-save-'));
    t.after(() => { fs.rmSync(root, { recursive: true, force: true }); });
    const vnRoot = path.join(root, 'aset', 'game', 'visual_novels');
    const chapterDir = path.join(vnRoot, 'Novel Uji', 'Bab 1');
    fs.mkdirSync(chapterDir, { recursive: true });
    fs.writeFileSync(path.join(chapterDir, 'script.json'), '{ rusak');   // sumber rusak

    const { core } = muatCoreTerisolasi();
    const { save } = muatSaveSystem({ core, naskahJson: null, rootData: vnRoot });
    const sebelum = core.getState().currentVNScript;

    const saveData = { storyTitle: 'Novel Uji', chapter: 'Bab 1', index: 0,
        state: { variables: {}, callStack: [] } };
    assert.throws(() => save.restoreEngineStateFromSave(saveData, { root, language: 'default' }),
        /tidak dapat dibaca/);
    assert.equal(core.getState().currentVNScript, sebelum, 'Sesi aktif tidak boleh berubah saat ditolak.');
});

test('membaca overlay tidak mengubah satu byte pun sumber/legacy/overlay', (t) => {
    const src = sumberDasar();
    const dir = buatChapter(t, {
        'script.json': src,
        'script.en.json': JSON.parse(JSON.stringify(src)),
        'locales/en.overlay.json': overlayEn(src, [null, { text: 'Hello.' }, { text: 'Where?', choicesText: ['Left', 'Right'] }])
    });
    const sebelum = inventaris(dir);
    readChapterScript({ chapterDir: dir, language: 'en' });
    readChapterScript({ chapterDir: dir, language: 'default' });
    readChapterScript({ chapterDir: dir, language: 'id' });
    assert.deepEqual(inventaris(dir), sebelum, 'Reader tidak boleh menulis saat membaca.');
});

// --- Caller produk gameplay: core.proceedToPlayChapter ---

// Core dimuat lepas dari cache dengan fs yang bisa dikendalikan per-path, supaya
// jalur gameplay yang asli (resolveLocalizedScriptPath + readChapterScript + pilih
// player) bisa diuji tanpa Electron dan tanpa menyentuh disk. Player global/shim
// memakai fs modulnya sendiri (real require), jadi tanpa player.html custom di
// chapterPath yang tidak ada ini, jalur yang terpilih selalu engine global.
function muatCoreDenganFs(fsImpl) {
    const filename = path.join(engineDir, 'core.js');
    const instance = new Module(filename, module);
    instance.filename = filename;
    instance.paths = Module._nodeModulePaths(engineDir);
    const errors = [];
    instance.require = (id) => {
        if (id === 'fs') return fsImpl;
        if (id === 'electron') return { dialog: { showErrorBox: (...a) => errors.push(a) } };
        return require(id.startsWith('.') ? path.resolve(engineDir, id) : id);
    };
    instance._compile(fs.readFileSync(filename, 'utf8'), filename);
    const core = instance.exports;
    const dimuat = [];
    core.init(() => ({ loadFile: (p) => dimuat.push(String(p)), webContents: { once() {}, send() {} } }), '');
    return { core, dimuat, errors };
}

function tangkapKonsol(t) {
    const baris = [];
    const asli = {};
    for (const k of ['log', 'warn', 'error']) {
        asli[k] = console[k];
        console[k] = (...a) => baris.push(a.map(String).join(' '));
    }
    t.after(() => { for (const k of Object.keys(asli)) console[k] = asli[k]; });
    return baris;
}

// Peta disk per-path: cocok dari ujung nama berkas, jadi lepas dari path lengkap
// yang dirakit core dari __dirname-nya sendiri.
function fsPeta(spec) {
    return Object.assign({}, fs, {
        existsSync(p) {
            const n = String(p).replace(/\\/g, '/');
            for (const [akhiran, ada] of spec.ada) if (n.endsWith(akhiran)) return ada;
            return false;
        },
        readFileSync(p, ...sisa) {
            const n = String(p).replace(/\\/g, '/');
            for (const [akhiran, isi] of spec.baca) {
                if (n.endsWith(akhiran)) {
                    if (isi instanceof Error) throw isi;
                    return isi;
                }
            }
            return fs.readFileSync(p, ...sisa);
        },
        writeFileSync() { /* setLanguage boleh mencoba menyimpan; ditelan di test */ }
    });
}

test('caller produk gameplay: overlay sah tetap boot walau legacy yang tidak dipilih gagal dibaca', (t) => {
    const src = [{ type: 'dialogue', text: 'SUMBER', entryId: 'e_r1' }];
    const envelope = { overlayFormatVersion: 1, lang: 'en',
        records: [{ entryId: 'e_r1', sourceHash: overlay.sourceEntryHash(src[0]), text: 'OVERLAY' }] };
    const eacces = Object.assign(new Error('legacy EACCES'), { code: 'EACCES' });
    const fsImpl = fsPeta({
        ada: [['/locales/en.overlay.json', true], ['/script.en.json', true], ['/script.json', true]],
        baca: [['/script.en.json', eacces], ['/locales/en.overlay.json', JSON.stringify(envelope)],
            ['/script.json', JSON.stringify(src)]]
    });
    const { core, dimuat, errors } = muatCoreDenganFs(fsImpl);
    core.setLanguage('en');
    core.proceedToPlayChapter('Novel Regresi R1', 'Bab', false, {});
    assert.equal(errors.length, 0, 'Legacy yang tidak dipilih tidak boleh mematikan gameplay: ' + JSON.stringify(errors));
    assert.equal(dimuat.length, 1, 'Player engine harus dimuat sekali.');
    assert.equal(core.getState().currentVNScript[0].text, 'OVERLAY', 'Gameplay memakai teks overlay yang sah.');
});

test('caller produk gameplay: legacy tanpa overlay tetap dimainkan (kontrol)', (t) => {
    const src = [{ type: 'dialogue', text: 'SUMBER', entryId: 'e_ctl' }];
    const legacy = [{ type: 'dialogue', text: 'LEGACY', entryId: 'e_ctl' }];
    const fsImpl = fsPeta({
        ada: [['/locales/en.overlay.json', false], ['/script.en.json', true], ['/script.json', true]],
        baca: [['/script.en.json', JSON.stringify(legacy)], ['/script.json', JSON.stringify(src)]]
    });
    const { core, dimuat, errors } = muatCoreDenganFs(fsImpl);
    core.setLanguage('en');
    core.proceedToPlayChapter('Novel Kontrol', 'Bab', false, {});
    assert.equal(errors.length, 0);
    assert.equal(dimuat.length, 1);
    assert.equal(core.getState().currentVNScript[0].text, 'LEGACY',
        'Tanpa overlay, perilaku legacy script.<lang>.json dipertahankan.');
});

test('caller produk gameplay: overlay versi asing jatuh ke sumber dan diagnosisnya sampai ke log', (t) => {
    const src = [{ type: 'dialogue', text: 'SUMBER', entryId: 'e_r2' }];
    const envelope = { overlayFormatVersion: 99, lang: 'en',
        records: [{ entryId: 'e_r2', sourceHash: overlay.sourceEntryHash(src[0]), text: 'JANGAN TAMPIL' }] };
    const fsImpl = fsPeta({
        ada: [['/locales/en.overlay.json', true], ['/script.en.json', false], ['/script.json', true]],
        baca: [['/locales/en.overlay.json', JSON.stringify(envelope)], ['/script.json', JSON.stringify(src)]]
    });
    const { core } = muatCoreDenganFs(fsImpl);
    core.setLanguage('en');
    const baris = tangkapKonsol(t);
    core.proceedToPlayChapter('Novel Regresi R2', 'Bab', false, {});
    assert.equal(core.getState().currentVNScript[0].text, 'SUMBER', 'Versi asing harus jatuh ke teks sumber.');
    assert.ok(baris.some((line) => /overlay|terjemahan/i.test(line) && /versi|tidak|sumber|invalid|fallback/i.test(line)),
        'Diagnosis fallback harus sampai ke log caller, bukan dibuang: ' + baris.join('\n'));
});

test('caller produk save: overlay versi asing jatuh ke sumber dengan diagnosis di log', (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vn-c2-save-r2-'));
    t.after(() => { fs.rmSync(root, { recursive: true, force: true }); });
    const vnRoot = path.join(root, 'aset', 'game', 'visual_novels');
    const chapterDir = path.join(vnRoot, 'Novel Uji', 'Bab 1');
    fs.mkdirSync(path.join(chapterDir, 'locales'), { recursive: true });
    const src = sumberDasar();
    fs.writeFileSync(path.join(chapterDir, 'script.json'), JSON.stringify(src, null, 2));
    fs.writeFileSync(path.join(chapterDir, 'locales', 'en.overlay.json'),
        JSON.stringify(overlayEn(src, [null, { text: 'JANGAN TAMPIL' }], { overlayFormatVersion: 999 }), null, 2));

    const { core } = muatCoreTerisolasi();
    const { save } = muatSaveSystem({ core, naskahJson: null, rootData: vnRoot });
    const baris = tangkapKonsol(t);
    const saveData = { storyTitle: 'Novel Uji', chapter: 'Bab 1', index: 1,
        state: { variables: {}, callStack: [] } };
    save.restoreEngineStateFromSave(saveData, { root, language: 'en' });

    assert.equal(teksEntri(core.getState().currentVNScript, 'e_dlg1'), 'Halo.',
        'Restore dengan overlay versi asing harus memakai teks sumber.');
    assert.ok(baris.some((line) => /overlay|terjemahan/i.test(line) && /versi|tidak|sumber|invalid|fallback/i.test(line)),
        'Restore juga harus menyuarakan diagnosis fallback: ' + baris.join('\n'));
});

// --- Helper diagnosis: ringkas sekali per pemuatan, bukan per baris ---

test('summarizeReaderDiagnostics: default dan legacy bersih tidak membanjiri log', () => {
    assert.deepEqual(summarizeReaderDiagnostics({ lang: 'default', overlay: {}, issues: [] }), []);
    assert.deepEqual(summarizeReaderDiagnostics({ lang: 'id', overlay: { used: false }, issues: [] }), [],
        'Legacy/sumber tanpa masalah tidak menghasilkan baris.');
});

test('summarizeReaderDiagnostics: overlay dipakai memberi satu ringkasan statistik', () => {
    const out = summarizeReaderDiagnostics({ lang: 'en',
        overlay: { used: true, stats: { valid: 2, stale: 1, missing: 0, invalid: 0 } }, issues: [] });
    assert.equal(out.length, 1);
    assert.match(out[0].message, /Overlay terjemahan "en" dipakai/);
});

test('summarizeReaderDiagnostics: fallback karena error memberi satu peringatan', () => {
    const out = summarizeReaderDiagnostics({ lang: 'en', overlay: { used: false },
        issues: [{ severity: 'error', code: 'OVERLAY_VERSI_ASING', message: 'Overlay terjemahan versi asing.' }] });
    assert.equal(out.length, 1);
    assert.equal(out[0].level, 'warn');
    assert.match(out[0].message, /tidak dipakai, naskah sumber ditampilkan/);
});
