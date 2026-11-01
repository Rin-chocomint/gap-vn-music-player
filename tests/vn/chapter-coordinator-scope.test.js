// VN-07 C3A: cakupan novel dan kelompok chapter di koordinator chapter yang SAMA.
//
// Yang dibuktikan: lock novel dan lock chapter saling menahan dari kedua arah, juga
// lewat API lama yang dipakai writer produk; batasnya separator pada path fisik,
// bukan awalan teks; kelompok diambil semua atau tidak sama sekali; lease lama
// tidak membebaskan pemilik baru; dan pendingForNovel() menahan menurut alamat
// kegagalan discovery. Ini primitif: belum ada writer produk yang mengambil lock
// novel. Semua fixture di direktori sementara milik test.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buatWorkspaceNovel } = require('./helpers/novel-crud-sandbox');
const { naskahDasar, terjemahanDari, inventaris } = require('./helpers/rename-fixture');
const { engineDir } = require('./helpers/paths');

const { createChapterCoordinator, isScopeKey } = require(path.join(engineDir, 'chapter-coordinator.js'));
const { createChapterServices } = require(path.join(engineDir, 'chapter-services.js'));

function workspace(t) {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'vn-uji-cakupan-'));
    const root = path.join(parent, 'visual_novels');
    for (const dir of ['Novel/Bab 1', 'Novel/Bab 2', 'Novel/SideStories/Bonus', 'Novel2/Bab 1', 'Lain/Bab 1']) {
        fs.mkdirSync(path.join(root, ...dir.split('/')), { recursive: true });
    }
    t.after(() => {
        const real = fs.realpathSync(parent);
        if (path.dirname(real) !== fs.realpathSync(os.tmpdir()) || !path.basename(real).startsWith('vn-uji-cakupan-')) {
            throw new Error('Lokasi workspace berubah; menolak penghapusan: ' + real);
        }
        fs.rmSync(real, { recursive: true, force: true });
    });
    const coordinator = createChapterCoordinator({});
    const dir = (relative) => path.join(root, ...relative.split('/'));
    return {
        parent, root, dir, coordinator,
        novel: (name) => coordinator.novelKey(dir(name)),
        chapter: (relative) => coordinator.chapterKey(dir(relative))
    };
}

function makeJunction(target, link) {
    try {
        fs.symlinkSync(target, link, 'junction');
    } catch (error) {
        throw new Error('Prasyarat lingkungan tidak terpenuhi: junction tidak dapat dibuat (' + error.code + ').');
    }
}

function codes(list) {
    return (list || []).map(item => item.code);
}

// ============================================================================
// Kepemilikan
// ============================================================================

test('lock novel menahan chapter turunannya dari kedua arah, termasuk lewat acquire dan isBusy lama', (t) => {
    const ws = workspace(t);
    const c = ws.coordinator;
    const novelKey = ws.novel('Novel');

    const novel = c.acquireNovel(novelKey);
    assert.ok(novel);
    assert.equal(novel.key, novelKey);
    for (const chapter of ['Novel/Bab 1', 'Novel/SideStories/Bonus', 'Novel/Bab Baru Belum Ada']) {
        assert.equal(c.isBusy(ws.chapter(chapter)), true, chapter);
        assert.equal(c.acquire(ws.chapter(chapter)), null, chapter);
    }
    assert.equal(c.acquireGroup({ chapters: [ws.chapter('Novel/Bab 2')] }), null);
    novel.release();

    const chapter = c.acquire(ws.chapter('Novel/Bab 1'));
    assert.ok(chapter);
    assert.equal(c.isNovelBusy(novelKey), true);
    assert.equal(c.acquireNovel(novelKey), null);
    assert.equal(c.acquireGroup({ novels: [novelKey] }), null);
    chapter.release();

    const again = c.acquireNovel(novelKey);
    assert.ok(again, 'Setelah chapter dilepas, novelnya bebas lagi.');
    again.release();
});

test('novel berbeda dan nama berawalan sama berjalan sendiri; chapter berbeda tanpa lock novel tetap kompatibel', (t) => {
    const ws = workspace(t);
    const c = ws.coordinator;
    // Prasyarat yang membuat kasus ini bermakna: kunci Novel2 memang diawali teks
    // kunci Novel. Penjaga awalan teks akan menahannya.
    assert.ok(ws.novel('Novel2').startsWith(ws.novel('Novel')));

    const novel = c.acquireNovel(ws.novel('Novel'));
    const novel2 = c.acquireNovel(ws.novel('Novel2'));
    assert.ok(novel && novel2, 'Novel dan Novel2 tidak saling menahan.');
    novel2.release();
    const inNovel2 = c.acquire(ws.chapter('Novel2/Bab 1'));
    const inOther = c.acquire(ws.chapter('Lain/Bab 1'));
    assert.ok(inNovel2 && inOther, 'Chapter novel lain tetap bebas selama Novel dipegang.');
    assert.equal(c.isNovelBusy(ws.novel('Novel2')), true);
    assert.equal(c.isNovelBusy(ws.novel('Lain')), true);
    [novel, inNovel2, inOther].forEach(lease => lease.release());

    const first = c.acquire(ws.chapter('Novel/Bab 1'));
    const second = c.acquire(ws.chapter('Novel/Bab 2'));
    const side = c.acquire(ws.chapter('Novel/SideStories/Bonus'));
    assert.ok(first && second && side, 'Chapter berbeda di novel yang sama tetap jalan bersamaan.');
    assert.equal(c.acquire(ws.chapter('Novel/Bab 1')), null, 'Chapter yang sama tetap bentrok persis seperti sebelumnya.');
    [first, second, side].forEach(lease => lease.release());
});

test('alias fisik: junction dan huruf berbeda menunjuk cakupan yang sama, dan kelompok mendeduplikasinya', (t) => {
    const ws = workspace(t);
    const c = ws.coordinator;
    makeJunction(ws.dir('Novel'), ws.dir('Novel Alias'));

    assert.equal(c.novelKey(ws.dir('Novel Alias')), ws.novel('Novel'));
    assert.equal(c.chapterKey(ws.dir('Novel Alias/Bab 1')), ws.chapter('Novel/Bab 1'));
    if (process.platform === 'win32') {
        assert.equal(c.novelKey(ws.dir('NOVEL')), ws.novel('Novel'), 'Huruf besar/kecil di Windows menunjuk folder yang sama.');
    }

    const viaAlias = c.acquireNovel(c.novelKey(ws.dir('Novel Alias')));
    assert.ok(viaAlias);
    assert.equal(c.acquire(ws.chapter('Novel/Bab 1')), null, 'Lock lewat ejaan alias menahan ejaan asli.');
    viaAlias.release();

    const group = c.acquireGroup({ chapters: [
        c.chapterKey(ws.dir('Novel Alias/Bab 1')), ws.chapter('Novel/Bab 2'), ws.chapter('Novel/Bab 1')
    ] });
    assert.ok(group, 'Dua ejaan folder yang sama tidak bentrok dengan dirinya sendiri.');
    assert.deepEqual(group.chapters, [ws.chapter('Novel/Bab 1'), ws.chapter('Novel/Bab 2')]);
    group.release();
    assert.equal(c.isBusy(ws.chapter('Novel/Bab 1')), false);
});

test('chapter yang berupa junction ke luar novel tidak tercakup lock novel; kelompok harus menyebutnya sendiri', (t) => {
    // Batas yang dinyatakan, bukan ditutupi: cakupan novel adalah pohon FISIK
    // novel. Rencana C2 menahan chapter seperti ini (CHAPTER_DI_LUAR_NOVEL), dan
    // transaksi yang memang menyentuhnya wajib memasukkan kuncinya ke kelompok.
    const ws = workspace(t);
    const c = ws.coordinator;
    const outside = path.join(ws.parent, 'luar', 'Bab Luar');
    fs.mkdirSync(outside, { recursive: true });
    makeJunction(outside, ws.dir('Novel/Bab Luar'));
    const outsideKey = ws.chapter('Novel/Bab Luar');
    assert.equal(outsideKey.startsWith(ws.novel('Novel') + path.sep), false);

    const novel = c.acquireNovel(ws.novel('Novel'));
    const lease = c.acquire(outsideKey);
    assert.ok(lease);
    lease.release();
    novel.release();

    const group = c.acquireGroup({ novels: [ws.novel('Novel')], chapters: [outsideKey] });
    assert.deepEqual(group.chapters, [outsideKey]);
    assert.equal(c.acquire(outsideKey), null);
    group.release();
});

test('kelompok yang bentrok tidak meninggalkan lock sebagian, dan isinya terurut tetap', (t) => {
    const ws = workspace(t);
    const c = ws.coordinator;
    const request = {
        novels: [ws.novel('Lain')],
        chapters: [ws.chapter('Novel2/Bab 1'), ws.chapter('Novel/Bab 2'), ws.chapter('Novel/Bab 1')]
    };
    const untouched = () => {
        assert.equal(c.isNovelBusy(ws.novel('Lain')), false);
        request.chapters.forEach(key => assert.equal(c.isBusy(key), false, key));
    };

    const blocker = c.acquire(ws.chapter('Novel/Bab 2'));
    assert.equal(c.acquireGroup(request), null);
    blocker.release();
    untouched();

    // Bentrok lewat cakupan: chapter yang dipegang ada di bawah novel milik kelompok.
    const below = c.acquire(ws.chapter('Lain/Bab 1'));
    assert.equal(c.acquireGroup(request), null);
    below.release();
    untouched();

    // Bentrok lewat lock novel milik operasi lain atas chapter kelompok.
    const novel = c.acquireNovel(ws.novel('Novel2'));
    assert.equal(c.acquireGroup(request), null);
    novel.release();
    untouched();

    const group = c.acquireGroup(request);
    assert.ok(group);
    assert.deepEqual(group.novels, [ws.novel('Lain')]);
    // Urutan code unit, bukan locale. Separator ikut dibandingkan, jadi "novel2"
    // mendahului "novel\" di Windows dan menyusul "novel/" di POSIX.
    assert.deepEqual(group.chapters, request.chapters.slice().sort());
    assert.notDeepEqual(group.chapters, request.chapters, 'Prasyarat: permintaannya memang tidak terurut.');
    assert.ok(Object.isFrozen(group.chapters));
    assert.equal(c.isBusy(ws.chapter('Lain/Bab 1')), true, 'Novel kelompok ikut menahan chapternya.');
    group.release();
    untouched();

    const reversed = c.acquireGroup({ chapters: request.chapters.slice().reverse(), novels: request.novels });
    assert.deepEqual(reversed.chapters, group.chapters, 'Urutan permintaan tidak mengubah isi lease.');
    reversed.release();

    // Kunci yang disebut sebagai novel DAN chapter dihitung sekali, sebagai novel.
    const nested = c.acquireGroup({ novels: [ws.novel('Novel')], chapters: [ws.novel('Novel'), ws.chapter('Novel/Bab 1')] });
    assert.deepEqual([nested.novels, nested.chapters], [[ws.novel('Novel')], [ws.chapter('Novel/Bab 1')]]);
    nested.release();
    assert.equal(c.isNovelBusy(ws.novel('Novel')), false);
});

test('release idempoten, lease lama tidak melepas pemilik baru, dan exception pemanggil dilepas di finally', (t) => {
    const ws = workspace(t);
    const c = ws.coordinator;
    const novelKey = ws.novel('Novel');
    const chapterKey = ws.chapter('Novel/Bab 1');

    const first = c.acquireNovel(novelKey);
    first.release();
    first.release();
    const second = c.acquireNovel(novelKey);
    assert.ok(second);
    first.release();
    assert.equal(c.isNovelBusy(novelKey), true, 'Lease lama yang dilepas lagi tidak membebaskan pemilik baru.');
    assert.equal(c.acquire(chapterKey), null);
    assert.deepEqual([c.isHeld(first), c.isHeld(second)], [false, true]);
    second.release();

    // Lease chapter API lama terhadap pemilik baru lewat kelompok.
    const oldChapter = c.acquire(chapterKey);
    oldChapter.release();
    const newGroup = c.acquireGroup({ chapters: [chapterKey] });
    oldChapter.release();
    assert.equal(c.isBusy(chapterKey), true);
    newGroup.release();
    newGroup.release();
    assert.equal(c.isBusy(chapterKey), false);

    assert.throws(() => {
        const lease = c.acquireGroup({ novels: [novelKey], chapters: [ws.chapter('Lain/Bab 1')] });
        try {
            throw new Error('pemanggil gagal di tengah');
        } finally {
            lease.release();
        }
    }, /pemanggil gagal di tengah/);
    assert.equal(c.isNovelBusy(novelKey), false);
    assert.equal(c.isBusy(ws.chapter('Lain/Bab 1')), false);

    assert.equal(c.isHeld({ key: chapterKey, release() {} }), false, 'Objek tiruan bukan lease.');
    assert.equal(c.isHeld(null), false);
    const foreign = createChapterCoordinator({}).acquire(chapterKey);
    assert.equal(c.isHeld(foreign), false, 'Lease instance lain bukan lease instance ini.');
    foreign.release();
});

test('permintaan cakupan yang bentuknya salah ditolak TypeError tanpa mengambil apa pun', (t) => {
    const ws = workspace(t);
    const c = ws.coordinator;
    const novelKey = ws.novel('Novel');
    const chapterKey = ws.chapter('Novel/Bab 1');
    assert.equal(isScopeKey(novelKey), true);

    const bad = [
        undefined, null, [], 'kunci', {},
        { novels: [] }, { chapters: [] }, { novels: [], chapters: [] },
        { novels: [''] }, { chapters: [''] },
        { novels: ['Novel'] }, { chapters: ['Novel' + path.sep + 'Bab 1'] },
        { chapters: [novelKey + path.sep + '..' + path.sep + 'Novel2'] },
        { chapters: [novelKey + path.sep] },
        { novels: [path.parse(novelKey).root] },
        { novels: novelKey }, { novels: [42] }, { novels: [null] },
        { chapter: [chapterKey] }, { novels: [novelKey], extra: true }
    ];
    if (process.platform === 'win32') bad.push({ novels: [novelKey.toUpperCase()] }, { chapters: [chapterKey.replace(/\\/g, '/')] });
    for (const request of bad) {
        assert.throws(() => c.acquireGroup(request), TypeError, JSON.stringify(request));
    }
    for (const key of ['', 'Novel', null, path.parse(novelKey).root]) {
        assert.throws(() => c.acquireNovel(key), TypeError);
        assert.throws(() => c.isNovelBusy(key), TypeError);
        assert.throws(() => c.pendingForNovel(key), TypeError);
    }

    const all = c.acquireGroup({ novels: [novelKey, ws.novel('Novel2'), ws.novel('Lain')] });
    assert.ok(all, 'Penolakan bentuk tidak meninggalkan kunci apa pun.');
    all.release();
});

test('array berlubang ditolak walau bercampur kunci sah, tanpa kunci tertinggal; jalur normal tetap', (t) => {
    const ws = workspace(t);
    const c = ws.coordinator;
    const novelKey = ws.novel('Novel');
    const a = ws.chapter('Novel/Bab 1');
    const b = ws.chapter('Novel/Bab 2');
    const other = ws.chapter('Lain/Bab 1');
    const held = c.acquire(other);

    const trailing = [a];
    trailing.length = 3;
    const deleted = [a, b];
    delete deleted[0];
    const sparse = [
        { chapters: new Array(1) },
        { novels: new Array(2) },
        { chapters: [a, , b] },
        { chapters: trailing },
        { chapters: deleted },
        { novels: [novelKey], chapters: new Array(1) },
        { novels: [, novelKey] },
        { novels: [novelKey], chapters: [a, , a] }
    ];
    for (const request of sparse) {
        assert.throws(() => c.acquireGroup(request),
            error => error instanceof TypeError && /berlubang/.test(error.message), JSON.stringify(request));
    }
    assert.equal(c.isNovelBusy(novelKey), false, 'Penolakan tidak meninggalkan lock novel.');
    [a, b].forEach(key => assert.equal(c.isBusy(key), false, key));
    assert.equal(c.isBusy(other), true, 'Pemilik lain tidak tersentuh penolakan.');

    const group = c.acquireGroup({ novels: [novelKey], chapters: [b, a, a] });
    assert.ok(group);
    assert.deepEqual([group.novels, group.chapters], [[novelKey], [a, b].sort()]);
    assert.ok(group.novels.concat(group.chapters).every(isScopeKey));
    assert.equal(c.acquireGroup({ chapters: [b] }), null);
    assert.equal(c.acquireGroup({ chapters: [ws.chapter('Novel2/Bab 1'), a] }), null);
    assert.equal(c.isBusy(ws.chapter('Novel2/Bab 1')), false, 'Konflik tetap tanpa lock sebagian.');
    group.release();
    held.release();
    const all = c.acquireGroup({ novels: [novelKey, ws.novel('Lain')], chapters: [ws.chapter('Novel2/Bab 1')] });
    assert.ok(all, 'Sesudah release semua kunci bebas.');
    all.release();
});

test('anggota kelompok dibaca sekali: iterator dan getter pemanggil tidak menukar kunci sesudah validasi', (t) => {
    const ws = workspace(t);
    const c = ws.coordinator;
    const a = ws.chapter('Novel/Bab 1');
    const b = ws.chapter('Novel/Bab 2');

    const swapped = [a];
    swapped[Symbol.iterator] = function* () { yield b; yield undefined; };
    const viaIndex = c.acquireGroup({ chapters: swapped });
    assert.deepEqual(viaIndex.chapters, [a], 'Yang diambil isi indeks yang divalidasi, bukan jawaban iterator.');
    assert.equal(c.isBusy(b), false);
    viaIndex.release();

    let indexReads = 0;
    const flaky = [];
    Object.defineProperty(flaky, 0, { enumerable: true, configurable: true,
        get() { indexReads++; return indexReads === 1 ? a : undefined; } });
    const once = c.acquireGroup({ chapters: flaky });
    assert.deepEqual([indexReads, once.chapters], [1, [a]]);
    once.release();

    let fieldReads = 0;
    const request = { get chapters() { fieldReads++; return fieldReads === 1 ? [a] : new Array(1); } };
    const lease = c.acquireGroup(request);
    assert.deepEqual([fieldReads, lease.chapters], [1, [a]]);
    lease.release();

    let badReads = 0;
    const bad = [];
    Object.defineProperty(bad, 0, { enumerable: true, configurable: true,
        get() { badReads++; return badReads === 1 ? undefined : a; } });
    assert.throws(() => c.acquireGroup({ chapters: bad }), TypeError);
    assert.equal(badReads, 1);
    assert.equal(c.isBusy(a), false);
});

// ============================================================================
// Transaksi tertunda tingkat novel
// ============================================================================

function withSources(ws, ...reads) {
    const c = createChapterCoordinator({});
    reads.forEach((read, index) => c.registerPendingSource('uji-' + index, read));
    return c;
}

test('pendingForNovel menahan transaksi chapter turunannya dan owner tak dikenal; error beralamat di novel lain tidak membekukan', (t) => {
    const ws = workspace(t);
    const novel = ws.novel('Novel');
    const novel2 = ws.novel('Novel2');
    const other = ws.novel('Lain');
    const tx = (id, owner, extra) => Object.assign({ transactionId: id, chapterKey: owner }, extra);
    const ids = (result) => result.blocking.map(item => item.transactionId);

    const none = createChapterCoordinator({}).pendingForNovel(novel);
    assert.equal(none.ok, false);
    assert.deepEqual(codes(none.issues), ['LAYANAN_TRANSAKSI_TIDAK_TERPASANG']);
    assert.match(none.issues[0].message, /novel ini/);

    const owned = withSources(ws, () => ({ ok: true, failuresScoped: true, issues: [], transactions: [
        tx('tx-bab', ws.chapter('Novel/Bab 2')), tx('tx-side', ws.chapter('Novel/SideStories/Bonus')),
        tx('tx-novel2', ws.chapter('Novel2/Bab 1'))
    ] }));
    assert.deepEqual([owned.pendingForNovel(novel).ok, ids(owned.pendingForNovel(novel))], [true, ['tx-bab', 'tx-side']]);
    assert.deepEqual(ids(owned.pendingForNovel(novel2)), ['tx-novel2'], 'Novel2 tidak ikut tertahan transaksi Novel.');
    assert.deepEqual([owned.pendingForNovel(other).ok, ids(owned.pendingForNovel(other))], [true, []]);
    assert.deepEqual(ids(owned.pendingFor(ws.chapter('Novel/Bab 1'))), [], 'pendingFor chapter tetap per chapter.');

    const unknownOwner = withSources(ws, () => ({ ok: true, failuresScoped: true, issues: [], transactions: [
        tx('tx-null', null), tx('tx-tanpa-field', undefined), tx('tx-bentuk-asing', 'bab 1')
    ] }));
    for (const key of [novel, novel2, other]) {
        assert.deepEqual(ids(unknownOwner.pendingForNovel(key)), ['tx-null', 'tx-tanpa-field', 'tx-bentuk-asing']);
    }
    assert.deepEqual(ids(unknownOwner.pendingFor(ws.chapter('Lain/Bab 1'))), ['tx-null', 'tx-tanpa-field'],
        'Semantik chapter tidak berubah: owner bukan null cuma dibandingkan persis.');

    const unreadable = { severity: 'error', code: 'TARGET_TIDAK_TERBACA', message: 'Target tidak dapat dibaca.' };
    const scoped = withSources(ws, () => ({ ok: false, failuresScoped: true, issues: [], transactions: [
        tx('tx-rusak', ws.chapter('Novel2/Bab 1'), { stateKnown: false, issues: [unreadable] })
    ] }));
    assert.deepEqual([scoped.pendingForNovel(novel).ok, ids(scoped.pendingForNovel(novel))], [true, []]);
    const held = scoped.pendingForNovel(novel2);
    assert.deepEqual([held.ok, ids(held), codes(held.issues)], [false, ['tx-rusak'], ['TARGET_TIDAK_TERBACA']]);

    const enumeration = { severity: 'error', code: 'ARTEFAK_TIDAK_TERBACA', message: 'Akar artefak tidak terbaca.' };
    const unscoped = withSources(ws, () => ({ ok: false, failuresScoped: false, issues: [enumeration], transactions: [] }));
    const unlabelled = withSources(ws, () => ({ ok: false, issues: [enumeration], transactions: [] }));
    const throwing = withSources(ws, () => { throw new Error('disk lepas'); });
    for (const c of [unscoped, unlabelled]) {
        for (const key of [novel, novel2, other]) {
            const result = c.pendingForNovel(key);
            assert.deepEqual([result.ok, result.blocking, codes(result.issues)], [false, [], ['ARTEFAK_TIDAK_TERBACA']],
                'Discovery yang gagal tanpa alamat bukan izin, walau daftarnya kosong.');
        }
    }
    assert.deepEqual([throwing.pendingForNovel(novel).ok, codes(throwing.pendingForNovel(novel).issues)],
        [false, ['ARTEFAK_TIDAK_DAPAT_DIPERIKSA']]);
});

// ============================================================================
// Lewat perakitan produk
// ============================================================================

const NOVEL = 'Novel Uji';
const NOVEL_PREFIX = 'Novel Uji2';
const BAB = 'Chapter 1';

test('lock novel menahan writer naskah produk dan apply rename lewat API lama; novel berawalan sama tetap jalan', async (t) => {
    const ws = buatWorkspaceNovel();
    t.after(() => ws.bersihkan());
    [NOVEL, NOVEL_PREFIX].forEach((novel) => {
        ws.siapkanChapter(novel, BAB, naskahDasar());
        ws.siapkanTerjemahan(novel, BAB, 'en', terjemahanDari(naskahDasar(), '[EN]'));
    });
    const snapshot = ws.renameExecutor.readChapterSnapshot({ storyTitle: NOVEL, chapter: BAB });
    const prepared = ws.renameExecutor.prepareRenameTransaction({
        snapshot: snapshot.snapshot, selection: { kind: 'label', index: 0, name: 'Lama' }, newName: 'Baru'
    });
    assert.equal(prepared.ok, true, JSON.stringify(prepared.issues));

    const k = ws.koordinator;
    const novelLease = k.acquireNovel(k.novelKey(path.join(ws.akar, NOVEL)));
    assert.ok(novelLease);
    const before = inventaris(path.join(ws.akar, NOVEL, BAB));

    const saved = await ws.simpan(NOVEL, BAB, naskahDasar());
    assert.equal(saved.success, false, JSON.stringify(saved));
    assert.ok(codes(saved.issues).includes('CHAPTER_SEDANG_DIPAKAI'), JSON.stringify(codes(saved.issues)));
    const deleted = await ws.handlers['i18n:delete-translation'](null, {
        storyTitle: NOVEL, chapterName: BAB, lang: 'en', baseRevision: (await ws.bacaTerjemahan(NOVEL, BAB, 'en')).revision
    });
    assert.ok(codes(deleted.issues).includes('CHAPTER_SEDANG_DIPAKAI'), JSON.stringify(deleted));
    const applied = ws.renameExecutor.applyRenameTransaction(prepared.transaction);
    assert.equal(applied.ok, false, JSON.stringify(applied.issues));
    assert.ok(codes(applied.issues).includes('CHAPTER_SEDANG_DIPAKAI'), JSON.stringify(codes(applied.issues)));
    assert.deepEqual(inventaris(path.join(ws.akar, NOVEL, BAB)), before, 'Tidak ada yang tertulis selama novel dipegang.');

    const neighbour = await ws.simpan(NOVEL_PREFIX, BAB, naskahDasar());
    assert.equal(neighbour.success, true, JSON.stringify(neighbour));

    novelLease.release();
    const afterRelease = ws.renameExecutor.applyRenameTransaction(prepared.transaction);
    assert.equal(afterRelease.ok, true, JSON.stringify(afterRelease.issues));
});

test('lease titipan yang sudah dilepas tidak lolos penjaga pembaca identitas walau novelnya dipegang operasi lain', (t) => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'vn-uji-cakupan-'));
    t.after(() => {
        const real = fs.realpathSync(parent);
        if (path.dirname(real) !== fs.realpathSync(os.tmpdir()) || !path.basename(real).startsWith('vn-uji-cakupan-')) {
            throw new Error('Lokasi workspace berubah; menolak penghapusan: ' + real);
        }
        fs.rmSync(real, { recursive: true, force: true });
    });
    const root = path.join(parent, 'visual_novels');
    const novelDir = path.join(root, NOVEL);
    const chapterDir = path.join(novelDir, BAB);
    fs.mkdirSync(chapterDir, { recursive: true });
    fs.writeFileSync(path.join(novelDir, 'novel-meta.json'), JSON.stringify({ title: NOVEL }, null, 2));
    fs.writeFileSync(path.join(chapterDir, 'script.json'), JSON.stringify(naskahDasar(), null, 2));
    const services = createChapterServices({ visualNovelsRoot: root, artifactsRoot: path.join(parent, 'transaksi') });
    const k = services.coordinator;
    const read = (options) => services.identityReader.readChapterMaterial({ storyTitle: NOVEL, chapter: BAB }, options);

    const lease = k.acquire(k.chapterKey(chapterDir));
    const live = read({ heldLock: lease });
    assert.equal(live.ok, true, JSON.stringify(live.issues));
    lease.release();

    const novelLease = k.acquireNovel(k.novelKey(novelDir));
    assert.equal(k.isBusy(lease.key), true, 'Prasyarat: chapter tetap sibuk lewat lock novel.');
    assert.deepEqual(codes(read({ heldLock: lease }).issues), ['LOCK_BUKAN_MILIK_CHAPTER_INI']);
    assert.deepEqual(codes(read({ heldLock: { key: lease.key } }).issues), ['LOCK_BUKAN_MILIK_CHAPTER_INI']);
    assert.deepEqual(codes(read().issues), ['CHAPTER_SEDANG_DIPAKAI']);
    novelLease.release();
    assert.equal(read().ok, true);
});

/**
 * Workspace dengan transaksi rename yang benar-benar tertunda di dua novel, dan
 * kegagalan baca yang dapat dinyalakan sesudah artefaknya terbentuk utuh.
 */
function pendingWorkspace(t) {
    const unreadable = new Set();
    const unlisted = new Set();
    const fail = (message) => Object.assign(new Error(message), { code: 'EACCES' });
    const fsImpl = Object.assign({}, fs, {
        openSync(target, ...rest) {
            if (String(target).includes('.receipt.json.')) throw Object.assign(new Error('Receipt sengaja gagal.'), { code: 'EIO' });
            return fs.openSync(target, ...rest);
        },
        readFileSync(target, ...rest) {
            if (unreadable.has(path.resolve(String(target)))) throw fail('Berkas sengaja tidak dapat dibaca.');
            return fs.readFileSync(target, ...rest);
        },
        readdirSync(target, ...rest) {
            if (unlisted.has(path.resolve(String(target)))) throw fail('Folder sengaja tidak dapat dibaca.');
            return fs.readdirSync(target, ...rest);
        }
    });
    const ws = buatWorkspaceNovel({ fsImpl });
    t.after(() => ws.bersihkan());
    const pending = {};
    for (const novel of [NOVEL, NOVEL_PREFIX]) {
        ws.siapkanChapter(novel, BAB, naskahDasar());
        const snapshot = ws.renameExecutor.readChapterSnapshot({ storyTitle: novel, chapter: BAB });
        const prepared = ws.renameExecutor.prepareRenameTransaction({
            snapshot: snapshot.snapshot, selection: { kind: 'label', index: 0, name: 'Lama' }, newName: 'Baru'
        });
        const applied = ws.renameExecutor.applyRenameTransaction(prepared.transaction);
        assert.equal(applied.state, 'perlu-recovery', JSON.stringify(applied.issues));
        pending[novel] = prepared.transaction.transactionId;
    }
    const k = ws.koordinator;
    return {
        ws, k, pending,
        novelKey: (novel) => k.novelKey(path.join(ws.akar, novel)),
        cutRead: (target) => unreadable.add(path.resolve(target)),
        cutList: (target) => unlisted.add(path.resolve(target))
    };
}

test('pendingForNovel atas discovery executor nyata: tertunda per novel, kegagalan beralamat tetap di alamatnya', (t) => {
    const fx = pendingWorkspace(t);
    const ids = (result) => result.blocking.map(item => item.transactionId);

    const own = fx.k.pendingForNovel(fx.novelKey(NOVEL));
    assert.deepEqual([own.ok, ids(own)], [true, [fx.pending[NOVEL]]]);
    const prefixed = fx.k.pendingForNovel(fx.novelKey(NOVEL_PREFIX));
    assert.deepEqual([prefixed.ok, ids(prefixed)], [true, [fx.pending[NOVEL_PREFIX]]],
        'Novel berawalan sama cuma menahan transaksinya sendiri.');

    // Target transaksi Novel Uji2 tidak terbaca: jurnalnya tetap menyebut pemilik.
    fx.cutRead(path.join(fx.ws.akar, NOVEL_PREFIX, BAB, 'script.json'));
    const stillOwn = fx.k.pendingForNovel(fx.novelKey(NOVEL));
    assert.deepEqual([stillOwn.ok, ids(stillOwn)], [true, [fx.pending[NOVEL]]], 'Novel lain tidak ikut membeku.');
    const broken = fx.k.pendingForNovel(fx.novelKey(NOVEL_PREFIX));
    assert.equal(broken.ok, false);
    assert.ok(codes(broken.issues).includes('TARGET_TIDAK_TERBACA'), JSON.stringify(codes(broken.issues)));

    // Enumerasi akar artefak gagal: tidak ada alamat, semua novel tertahan.
    fx.cutList(fx.ws.akarArtefak);
    for (const novel of [NOVEL, NOVEL_PREFIX]) {
        const result = fx.k.pendingForNovel(fx.novelKey(novel));
        assert.equal(result.ok, false, novel);
        assert.ok(codes(result.issues).includes('ARTEFAK_TIDAK_TERBACA'), JSON.stringify(codes(result.issues)));
    }
});

test('pendingForNovel: jurnal tanpa owner menahan semua novel, dan pemulihan melepas novelnya', (t) => {
    const fx = pendingWorkspace(t);
    const journal = path.join(fx.ws.akarArtefak, fx.pending[NOVEL_PREFIX], 'journal.json');
    const original = fs.readFileSync(journal, 'utf8');
    const stripped = JSON.parse(original);
    delete stripped.chapter.canonicalKey;
    fs.writeFileSync(journal, JSON.stringify(stripped));

    for (const novel of [NOVEL, NOVEL_PREFIX]) {
        const result = fx.k.pendingForNovel(fx.novelKey(novel));
        assert.equal(result.ok, false, novel);
        assert.ok(result.blocking.some(item => item.transactionId === fx.pending[NOVEL_PREFIX] && item.chapterKey === null),
            novel + ': ' + JSON.stringify(result.blocking));
    }

    fs.writeFileSync(journal, original);
    const recovered = fx.ws.renameExecutor.recoverTransaction(fx.pending[NOVEL]);
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    const own = fx.k.pendingForNovel(fx.novelKey(NOVEL));
    assert.deepEqual([own.ok, own.blocking], [true, []]);
    assert.equal(fx.k.pendingForNovel(fx.novelKey(NOVEL_PREFIX)).blocking.length, 1);
});
