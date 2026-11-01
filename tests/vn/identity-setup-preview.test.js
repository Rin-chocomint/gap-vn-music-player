// VN-05 C6: pratinjau penyiapan identitas chapter lama lewat IPC produk.
//
// Yang dibuktikan: bahan dibaca lewat resolver chapter, koordinator, dan penjaga
// editor dari perakitan yang sama dengan C4/C5; rencana memakai planner paket A
// apa adanya; id lama dipertahankan; berkas yang rusak, versi asing, terjemahan
// yang tidak sejajar, dan novel salinan ber-id sama menahan rencana tanpa id baru;
// pemindaian novel saudara tidak membuka metadata di luar batas fisik;
// pemanggil asing, transaksi tertunda, chapter sibuk, dan chapter di luar akar
// ditolak. Inventaris pohon novel (berkas DAN folder) identik sebelum/sesudah.
// Semua fixture di direktori sementara milik test.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { buatWorkspaceNovel } = require('./helpers/novel-crud-sandbox');
const { sourceChapter } = require('./helpers/translation-overlay-fixture');
const { engineDir } = require('./helpers/paths');
const renamePreview = require(path.join(engineDir, 'rename-preview.js'));

const NOVEL = 'Novel Lama';
const CHAPTER = 'Bab 1';
const PROJECT_ID = 'aa217256-8da4-4da7-a6fd-34b525ff1653';
const KEPT_ID = 'e_lama01';

// Naskah lama: satu entri sudah ber-id, sisanya belum.
function legacySource() {
    return [
        { type: 'phase', name: 'Pembuka' },
        { type: 'dialogue', speaker: 'Rin', text: 'Halo dunia.' },
        { type: 'dialogue', speaker: 'Rin', text: 'Halo dunia.', entryId: KEPT_ID },
        { type: 'choice', text: 'Ke mana?', choices: [
            { text: 'Kiri', jump: 'kiri' },
            { text: 'Kanan', jump: 'kanan' }
        ] },
        { type: 'label', name: 'kiri' },
        { type: 'label', name: 'kanan' }
    ];
}

function translated(source, tag) {
    return source.map((entry) => {
        const copy = JSON.parse(JSON.stringify(entry));
        if (typeof copy.text === 'string') copy.text = '[' + tag + '] ' + copy.text;
        return copy;
    });
}

// Inventaris pohon termasuk FOLDER dan tautan, bukan cuma isi berkas: pratinjau yang
// diam-diam membuat folder kosong (mis. locales/ atau backup) juga harus terlihat.
function treeInventory(root) {
    const out = {};
    const walk = (dir) => {
        for (const name of fs.readdirSync(dir)) {
            const full = path.join(dir, name);
            const key = path.relative(root, full).split(path.sep).join('/');
            const stat = fs.lstatSync(full);
            if (stat.isSymbolicLink()) out[key] = 'tautan:' + fs.readlinkSync(full);
            else if (stat.isDirectory()) { out[key + '/'] = 'folder'; walk(full); }
            else out[key] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
        }
    };
    walk(root);
    return out;
}

function treeChanges(before, after) {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    return [...keys].filter(key => before[key] !== after[key]).sort();
}

function makeJunction(target, link) {
    try {
        fs.symlinkSync(target, link, 'junction');
    } catch (error) {
        throw new Error('Prasyarat lingkungan tidak terpenuhi: junction tidak dapat dibuat (' + error.code + ').');
    }
}

function setup(t) {
    const workspace = buatWorkspaceNovel();
    t.after(() => workspace.bersihkan());
    const call = (channel, payload, event) => workspace.handlers[channel](event || workspace.eventEditor, payload);
    const novelDir = (novel) => path.join(workspace.akar, novel || NOVEL);
    const writeRaw = (relative, content) => {
        const target = path.join(workspace.akar, relative);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, typeof content === 'string' ? content : JSON.stringify(content, null, 2), 'utf8');
    };
    return { workspace, call, novelDir, writeRaw };
}

function preview(ctx, novel, chapter, event) {
    return ctx.call('identity-setup:preview', { storyTitle: novel, chapterName: chapter }, event);
}

function codes(list) {
    return (list || []).map(item => item.code);
}

function fileRow(result, name) {
    return result.preview.files.find(file => file.file === name);
}

test('chapter tanpa ID menghasilkan pratinjau lengkap; ID lama tetap dan tidak ada yang tertulis', async (t) => {
    const ctx = setup(t);
    const source = legacySource();
    ctx.writeRaw(NOVEL + '/novel-meta.json', { title: NOVEL, id: PROJECT_ID });
    ctx.workspace.siapkanChapter(NOVEL, CHAPTER, source);
    ctx.workspace.siapkanTerjemahan(NOVEL, CHAPTER, 'en', translated(source, 'EN'));
    ctx.workspace.siapkanTerjemahan(NOVEL, CHAPTER, 'ja', translated(source, 'JA'));
    const before = treeInventory(ctx.workspace.akar);

    const result = await preview(ctx, NOVEL, CHAPTER);
    assert.equal(result.success, true, JSON.stringify(result));
    const p = result.preview;
    assert.equal(p.applied, false);
    assert.equal(p.status, 'siap', JSON.stringify(p.issues));
    assert.equal(p.errorCount, 0);
    assert.equal(p.candidate, undefined, 'Kandidat naskah utuh tidak dikirim ke renderer.');
    assert.equal(p.plan, undefined);

    assert.deepEqual(p.files.map(file => [file.file, file.state, file.action]), [
        ['script.json', 'present', 'diubah'],
        ['script.en.json', 'present', 'diubah'],
        ['script.ja.json', 'present', 'diubah'],
        ['chapter-meta.json', 'absent', 'dibuat'],
        ['novel-meta.json', 'present', 'tetap']
    ]);
    assert.equal(p.entries.total, source.length);
    assert.equal(p.entries.retained, 1);
    assert.equal(p.entries.created, source.length - 1);
    const kept = p.entries.rows[2];
    assert.equal(kept.entryId, KEPT_ID, 'ID lama tetap, tidak diganti.');
    assert.equal(kept.origin, 'dipertahankan');
    p.entries.rows.filter(row => row.index !== 2).forEach((row) => {
        assert.equal(row.origin, 'calon-baru');
        assert.match(row.entryId, /^e_[0-9a-f]{16}$/);
    });
    assert.equal(new Set(p.entries.rows.map(row => row.entryId)).size, source.length);
    assert.equal(p.entries.rows[1].summary, 'Rin: Halo dunia.');

    assert.equal(p.chapter.origin, 'calon-baru');
    assert.match(p.chapter.chapterId, /^c_[0-9a-f]{16}$/);
    assert.equal(p.project.projectId, PROJECT_ID);
    assert.equal(p.project.origin, 'dipertahankan');
    assert.deepEqual(p.translations.map(item => [item.lang, item.action, item.copied, item.retained]), [
        ['en', 'diubah', source.length - 1, 1],
        ['ja', 'diubah', source.length - 1, 1]
    ]);

    assert.deepEqual(treeChanges(before, treeInventory(ctx.workspace.akar)), [],
        'Pratinjau tidak menulis, membuat, atau menghapus apa pun.');
    assert.equal(fs.existsSync(path.join(ctx.novelDir(), CHAPTER, 'chapter-meta.json')), false);
});

test('baca ulang menyusun rencana baru dan menggugurkan rencana lama di main', async (t) => {
    const ctx = setup(t);
    ctx.workspace.siapkanChapter(NOVEL, CHAPTER, legacySource());
    const before = treeInventory(ctx.workspace.akar);

    const first = await preview(ctx, NOVEL, CHAPTER);
    const second = await preview(ctx, NOVEL, CHAPTER);
    assert.equal(first.success && second.success, true);
    assert.notEqual(first.preview.previewId, second.preview.previewId);
    assert.notEqual(first.preview.entries.rows[0].entryId, second.preview.entries.rows[0].entryId,
        'ID calon belum resmi, dan berganti setiap kali dibaca ulang.');
    assert.equal(second.preview.entries.rows[2].entryId, KEPT_ID);

    const staleDiscard = await ctx.call('identity-setup:discard', { previewId: first.preview.previewId });
    assert.deepEqual(staleDiscard, { success: true, released: false }, 'Rencana pertama sudah gugur.');
    const discard = await ctx.call('identity-setup:discard', { previewId: second.preview.previewId });
    assert.deepEqual(discard, { success: true, released: true });
    assert.deepEqual(await ctx.call('identity-setup:discard', {}), { success: true, released: false });
    assert.deepEqual(treeChanges(before, treeInventory(ctx.workspace.akar)), []);
});

test('metadata versi baru, metadata null, terjemahan rusak, dan parity meleset menahan rencana', async (t) => {
    const ctx = setup(t);
    const source = legacySource();
    ctx.writeRaw(NOVEL + '/novel-meta.json', { title: NOVEL, id: PROJECT_ID });

    ctx.workspace.siapkanChapter(NOVEL, 'Bab Versi', source);
    ctx.writeRaw(NOVEL + '/Bab Versi/chapter-meta.json', { identityFormatVersion: 2, chapterId: 'c_future01' });
    ctx.workspace.siapkanChapter(NOVEL, 'Bab Null', source);
    ctx.writeRaw(NOVEL + '/Bab Null/chapter-meta.json', 'null');
    ctx.workspace.siapkanChapter(NOVEL, 'Bab Rusak', source);
    ctx.workspace.siapkanTerjemahan(NOVEL, 'Bab Rusak', 'ja', translated(source, 'JA'));
    ctx.writeRaw(NOVEL + '/Bab Rusak/script.en.json', '[ { "type": "dialogue", ');
    ctx.workspace.siapkanChapter(NOVEL, 'Bab Meleset', source);
    ctx.workspace.siapkanTerjemahan(NOVEL, 'Bab Meleset', 'en',
        translated(source, 'EN').concat([{ type: 'dialogue', text: 'Tambahan' }]));
    ctx.workspace.siapkanChapter(NOVEL, 'Bab Nama', source);
    ctx.writeRaw(NOVEL + '/Bab Nama/script.FR.json', translated(source, 'FR'));
    ctx.writeRaw(NOVEL + '/Bab Nama/script.cadangan.json', translated(source, 'X'));
    ctx.workspace.siapkanChapter('Novel Meta Rusak', CHAPTER, source);
    ctx.writeRaw('Novel Meta Rusak/novel-meta.json', '{ "title": ');
    const before = treeInventory(ctx.workspace.akar);

    const versi = await preview(ctx, NOVEL, 'Bab Versi');
    assert.equal(versi.preview.status, 'tidak-aman');
    assert.ok(codes(versi.preview.issues).includes('CHAPTER_META_TAK_BOLEH_DITULIS'), JSON.stringify(versi.preview.issues));
    assert.equal(versi.preview.chapter.chapterId, 'c_future01');
    assert.equal(versi.preview.chapter.origin, 'dipertahankan');
    assert.equal(versi.preview.chapter.writable, false);
    assert.equal(fileRow(versi, 'chapter-meta.json').action, 'ditolak');

    const nihil = await preview(ctx, NOVEL, 'Bab Null');
    assert.equal(nihil.preview.status, 'tidak-aman');
    assert.equal(nihil.preview.planned, false);
    assert.ok(codes(nihil.preview.issues).includes('CHAPTER_META_BUKAN_OBJEK'));
    assert.equal(fileRow(nihil, 'chapter-meta.json').state, 'present',
        'Berkas berisi null tetap berkas yang ada, bukan "belum ada".');
    assert.notEqual(fileRow(nihil, 'chapter-meta.json').action, 'dibuat');

    const rusak = await preview(ctx, NOVEL, 'Bab Rusak');
    assert.equal(rusak.preview.status, 'tidak-aman');
    assert.equal(rusak.preview.planned, false, 'Terjemahan rusak menahan seluruh rencana, bukan dibuang dari himpunan.');
    assert.ok(codes(rusak.preview.issues).includes('TERJEMAHAN_RUSAK'));
    assert.deepEqual(rusak.preview.translations.map(item => [item.lang, item.state, item.action]), [
        ['en', 'corrupt', 'tidak-dapat-dipakai'],
        ['ja', 'present', 'belum-diperiksa']
    ]);
    assert.ok(rusak.preview.entries.rows.every(row => row.origin !== 'calon-baru'), 'Tanpa rencana, tanpa ID calon.');

    const meleset = await preview(ctx, NOVEL, 'Bab Meleset');
    assert.equal(meleset.preview.status, 'tidak-aman');
    assert.ok(codes(meleset.preview.issues).includes('TERJEMAHAN_TIDAK_SEJAJAR'));
    assert.equal(fileRow(meleset, 'script.en.json').action, 'ditolak');

    const nama = await preview(ctx, NOVEL, 'Bab Nama');
    assert.equal(nama.preview.status, 'tidak-aman');
    assert.ok(codes(nama.preview.issues).includes('TERJEMAHAN_NAMA_TIDAK_KANONIK'));
    assert.deepEqual(nama.preview.ignoredFiles, ['script.cadangan.json']);

    const metaRusak = await preview(ctx, 'Novel Meta Rusak', CHAPTER);
    assert.equal(metaRusak.preview.status, 'tidak-aman');
    assert.ok(codes(metaRusak.preview.issues).includes('NOVEL_META_RUSAK'));
    assert.equal(fileRow(metaRusak, 'novel-meta.json').state, 'corrupt');

    assert.deepEqual(treeChanges(before, treeInventory(ctx.workspace.akar)), []);
});

test('novel salinan ber-id sama didiagnosis, tidak diberi id baru; alias novel yang sama bukan salinan', async (t) => {
    const ctx = setup(t);
    ctx.writeRaw(NOVEL + '/novel-meta.json', { title: NOVEL, id: PROJECT_ID });
    ctx.workspace.siapkanChapter(NOVEL, CHAPTER, legacySource());
    ctx.writeRaw(NOVEL + ' - salinan/novel-meta.json', { title: NOVEL, id: PROJECT_ID });
    makeJunction(ctx.novelDir(), path.join(ctx.workspace.akar, NOVEL + ' alias'));
    const before = treeInventory(ctx.workspace.akar);

    const result = await preview(ctx, NOVEL, CHAPTER);
    const p = result.preview;
    assert.equal(p.status, 'tidak-aman');
    const clashes = p.issues.filter(item => item.code === 'PROYEK_ID_BENTROK');
    assert.equal(clashes.length, 1, JSON.stringify(p.issues));
    assert.match(clashes[0].message, /salinan/);
    assert.equal(p.project.projectId, PROJECT_ID, 'Id lama dipertahankan walau bentrok.');
    assert.equal(p.project.origin, 'dipertahankan');
    assert.equal(fileRow(result, 'novel-meta.json').action, 'tetap');
    assert.deepEqual(treeChanges(before, treeInventory(ctx.workspace.akar)), []);
});

test('pemindaian novel saudara berhenti di batas fisik; salinan dan alias internal yang sah tetap dihitung', async (t) => {
    const ctx = setup(t);
    const akar = ctx.workspace.akar;
    const meta = { title: NOVEL, id: PROJECT_ID };
    ctx.writeRaw(NOVEL + '/novel-meta.json', meta);
    ctx.workspace.siapkanChapter(NOVEL, CHAPTER, legacySource());
    // Kontrol: salinan biasa di akar, dan alias di akar yang menunjuk salinan lain
    // yang masih di dalam akar. Keduanya bukti bentrok yang sah.
    ctx.writeRaw(NOVEL + ' - salinan/novel-meta.json', meta);
    ctx.writeRaw('Gudang/Salinan Lama/novel-meta.json', meta);
    makeJunction(path.join(akar, 'Gudang', 'Salinan Lama'), path.join(akar, 'Salinan Tautan'));
    // Folder saudara yang keluar akar membawa id yang sama: kalau terbaca, ia jadi
    // bentrok ketiga. novel-meta.json saudara yang keluar foldernya cukup dibuktikan
    // tidak pernah dibuka.
    const outside = path.join(ctx.workspace.workDir, 'di-luar');
    fs.mkdirSync(path.join(outside, 'Novel Asing'), { recursive: true });
    fs.mkdirSync(path.join(outside, 'meta-asing'));
    fs.writeFileSync(path.join(outside, 'Novel Asing', 'novel-meta.json'), JSON.stringify(meta), 'utf8');
    makeJunction(path.join(outside, 'Novel Asing'), path.join(akar, 'Alias Luar'));
    fs.mkdirSync(path.join(akar, 'Meta Luar'));
    makeJunction(path.join(outside, 'meta-asing'), path.join(akar, 'Meta Luar', 'novel-meta.json'));
    ctx.writeRaw('Novel Buram/novel-meta.json', meta);
    const before = treeInventory(akar);
    const outsideBefore = treeInventory(outside);

    const comparable = file => process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file);
    const forbidden = new Set(['Alias Luar', 'Meta Luar', 'Novel Buram']
        .map(name => comparable(path.join(akar, name, 'novel-meta.json'))));
    const blurred = comparable(path.join(akar, 'Novel Buram'));
    const forbiddenReads = [];
    const originalRead = fs.readFileSync;
    const originalRealpath = fs.realpathSync.native;
    fs.readFileSync = function (file, ...args) {
        if (typeof file === 'string' && forbidden.has(comparable(file))) forbiddenReads.push(file);
        return originalRead.call(fs, file, ...args);
    };
    // Realpath "Novel Buram" gagal bukan karena tidak ada. Itu tidak boleh dibaca
    // sebagai izin membuka metadatanya.
    fs.realpathSync.native = function (file, ...args) {
        if (typeof file === 'string' && comparable(file) === blurred) {
            throw Object.assign(new Error('EACCES: akses ditolak oleh uji'), { code: 'EACCES' });
        }
        return originalRealpath(file, ...args);
    };
    let result;
    try {
        result = await preview(ctx, NOVEL, CHAPTER);
    } finally {
        fs.readFileSync = originalRead;
        fs.realpathSync.native = originalRealpath;
    }

    assert.deepEqual(forbiddenReads, [], 'Metadata di luar batas fisik atau yang lokasinya tak terpastikan tidak dibuka.');
    assert.equal(result.success, true, JSON.stringify(result));
    const p = result.preview;
    assert.equal(p.status, 'tidak-aman');
    const clashes = p.issues.filter(item => item.code === 'PROYEK_ID_BENTROK').map(item => item.message);
    assert.equal(clashes.length, 2, JSON.stringify(p.issues));
    assert.ok(clashes.some(message => message.includes('"' + NOVEL + ' - salinan"')), 'Salinan biasa tetap bentrok.');
    assert.ok(clashes.some(message => message.includes('"Salinan Tautan"')), 'Alias internal yang sah tetap dibaca.');

    const limited = p.issues.filter(item => item.code === 'KEUNIKAN_ID_NOVEL_TIDAK_TERPASTIKAN');
    assert.equal(limited.length, 3, JSON.stringify(p.issues));
    assert.ok(limited.every(item => item.severity === 'warning' && item.scope === 'project'));
    const limitedFor = name => limited.filter(item => item.message.includes('"' + name + '"'));
    assert.deepEqual(['Alias Luar', 'Meta Luar', 'Novel Buram'].map(name => limitedFor(name).length), [1, 1, 1]);
    assert.match(limitedFor('Alias Luar')[0].message, /ke luar akar novel/);
    assert.match(limitedFor('Meta Luar')[0].message, /ke luar foldernya/);
    assert.match(limitedFor('Novel Buram')[0].message, /tidak dapat dipastikan/);

    assert.equal(p.project.projectId, PROJECT_ID);
    assert.equal(p.project.origin, 'dipertahankan');
    assert.equal(fileRow(result, 'novel-meta.json').action, 'tetap');
    assert.deepEqual(treeChanges(before, treeInventory(akar)), []);
    assert.deepEqual(treeChanges(outsideBefore, treeInventory(outside)), []);
});

test('pemanggil asing, chapter sibuk, transaksi tertunda, dan lokasi di luar akar ditolak tanpa rencana', async (t) => {
    const ctx = setup(t);
    ctx.workspace.siapkanChapter(NOVEL, CHAPTER, legacySource());
    const chapterDir = path.join(ctx.novelDir(), CHAPTER);
    const outside = path.join(ctx.workspace.workDir, 'di-luar');
    fs.mkdirSync(path.join(outside, 'Bab Luar'), { recursive: true });
    fs.writeFileSync(path.join(outside, 'Bab Luar', 'script.json'), JSON.stringify(legacySource()), 'utf8');
    makeJunction(path.join(outside, 'Bab Luar'), path.join(ctx.novelDir(), 'Bab Luar'));
    ctx.workspace.siapkanChapter(NOVEL, 'Bab Tautan', legacySource());
    makeJunction(outside, path.join(ctx.novelDir(), 'Bab Tautan', 'script.en.json'));
    const before = treeInventory(ctx.workspace.akar);

    const editorUrl = pathToFileURL(renamePreview.EDITOR_PAGE_PATH).href;
    const foreignEvents = [
        Object.assign({}, ctx.workspace.eventEditor, { senderFrame: { parent: {}, routingId: 2 } }),
        { sender: { id: ctx.workspace.eventEditor.sender.id, isDestroyed: () => false,
            getURL: () => 'https://contoh.invalid/' }, senderFrame: { parent: null, routingId: 1 } },
        { sender: { id: 7, isDestroyed: () => false, getURL: () => editorUrl },
            senderFrame: { parent: null, routingId: 1 } }
    ];
    for (const event of foreignEvents) {
        const rejected = await preview(ctx, NOVEL, CHAPTER, event);
        assert.equal(rejected.success, false);
        assert.deepEqual(codes(rejected.issues), ['PEMANGGIL_BUKAN_EDITOR']);
        assert.equal(rejected.preview, undefined);
        const discard = await ctx.call('identity-setup:discard', {}, event);
        assert.deepEqual(codes(discard.issues), ['PEMANGGIL_BUKAN_EDITOR']);
    }

    const accepted = await preview(ctx, NOVEL, CHAPTER);
    assert.equal(accepted.success, true);

    // Operasi lain memegang chapter lewat koordinator yang SAMA.
    const key = ctx.workspace.koordinator.chapterKey(chapterDir);
    const lock = ctx.workspace.koordinator.acquire(key);
    const busy = await preview(ctx, NOVEL, CHAPTER);
    lock.release();
    assert.equal(busy.success, false);
    assert.deepEqual(codes(busy.issues), ['CHAPTER_SEDANG_DIPAKAI']);
    assert.deepEqual(await ctx.call('identity-setup:discard', { previewId: accepted.preview.previewId }),
        { success: true, released: false }, 'Pembacaan ulang yang ditolak tetap menggugurkan rencana lama.');

    const outsideRoot = await preview(ctx, NOVEL, 'Bab Luar');
    assert.equal(outsideRoot.success, false);
    assert.deepEqual(codes(outsideRoot.issues), ['CHAPTER_DI_LUAR_ROOT']);
    const linkedTranslation = await preview(ctx, NOVEL, 'Bab Tautan');
    assert.equal(linkedTranslation.success, false);
    assert.deepEqual(codes(linkedTranslation.issues), ['LOKASI_BERKAS_DI_LUAR_FOLDER']);
    const traversal = await preview(ctx, NOVEL, '../' + NOVEL);
    assert.equal(traversal.success, false);

    ctx.workspace.koordinator.registerPendingSource('uji-c6', () => ({
        ok: true, transactions: [{ chapterKey: key, transactionId: 'tx-uji-c6' }]
    }));
    const pending = await preview(ctx, NOVEL, CHAPTER);
    assert.equal(pending.success, false);
    assert.deepEqual(codes(pending.issues), ['CHAPTER_MENUNGGU_RECOVERY']);

    const again = ctx.workspace.koordinator.acquire(key);
    assert.notEqual(again, null, 'Setiap jalur penolakan melepas lock chapter.');
    again.release();
    assert.deepEqual(treeChanges(before, treeInventory(ctx.workspace.akar)), []);
});

test('SideStories dan chapter ber-ID memakai resolver yang sama; kontrol ber-ID tidak perlu disiapkan', async (t) => {
    const ctx = setup(t);
    ctx.writeRaw('Novel Legacy/novel-meta.json', { storyDesc: 'Novel lama tanpa id.' });
    ctx.workspace.siapkanChapter('Novel Legacy', 'SideStories/Cerita Sampingan', legacySource());
    ctx.writeRaw(NOVEL + '/novel-meta.json', { title: NOVEL, id: PROJECT_ID });
    ctx.workspace.siapkanChapter(NOVEL, 'Bab Kontrol', sourceChapter());
    ctx.workspace.siapkanTerjemahan(NOVEL, 'Bab Kontrol', 'en', translated(sourceChapter(), 'EN'));
    ctx.writeRaw(NOVEL + '/Bab Kontrol/chapter-meta.json', { identityFormatVersion: 1, chapterId: 'c_kontrol1' });
    const before = treeInventory(ctx.workspace.akar);

    const side = await preview(ctx, 'Novel Legacy', 'SideStories/Cerita Sampingan');
    assert.equal(side.success, true, JSON.stringify(side));
    assert.equal(side.preview.status, 'siap', JSON.stringify(side.preview.issues));
    assert.equal(fileRow(side, 'novel-meta.json').action, 'diubah', 'novel-meta.json dibaca dari akar novel.');
    assert.equal(side.preview.project.origin, 'calon-baru');
    assert.match(side.preview.project.projectId, /^[0-9a-f-]{36}$/);
    assert.equal(fileRow(side, 'chapter-meta.json').action, 'dibuat');

    const control = await preview(ctx, NOVEL, 'Bab Kontrol');
    assert.equal(control.success, true);
    assert.equal(control.preview.status, 'tidak-perlu', JSON.stringify(control.preview.issues));
    assert.equal(control.preview.entries.created, 0);
    assert.equal(control.preview.entries.retained, sourceChapter().length);
    assert.deepEqual(control.preview.entries.rows.map(row => row.entryId), sourceChapter().map(entry => entry.entryId));
    assert.ok(control.preview.files.every(file => file.action === 'tetap'), JSON.stringify(control.preview.files));
    assert.equal(control.preview.chapter.chapterId, 'c_kontrol1');

    assert.deepEqual(treeChanges(before, treeInventory(ctx.workspace.akar)), []);
});
