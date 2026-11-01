// VN-07 A: journal draft naskah di main, lewat store dan pintu IPC produk di atas
// disk sungguhan (direktori sementara milik test).
//
// Yang dijaga di sini kontrak journal-nya sendiri: identitas fisik per chapter,
// format yang bertahan "restart", penulisan atomik, berkas rusak/versi asing yang
// tidak dihapus, pemilik dan generasi, konflik revisi, penyelesaian sesudah save,
// pembuangan melawan tulisan yang masih antre, dan retensi. Alur editornya (tombol,
// dirty, Undo) dijaga script-draft-editor.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
    createDraftWorkspace, registerDraftService, draftFiles, readDraftFile, cleanup
} = require('./helpers/script-draft-fixture');

const SOURCE = [
    { type: 'phase', name: 'Pembuka', entryId: 'e_0000000000000001' },
    {
        type: 'dialogue', speaker: 'Rin', text: 'Halo dunia.', entryId: 'e_0000000000000002',
        spriteSticky: true,
        audioChannels: [{ channel: 'music2', queue: ['satu.ogg', 'dua.ogg'] }],
        bgmLoopStart: 12.5,
        muatanExtension: { versi: 2, data: [1, 2, 3] }
    },
    { type: 'dialogue', speaker: 'Rin', text: 'Apa kabar?', entryId: 'e_0000000000000003' },
    { type: 'label', name: 'akhir', entryId: 'e_0000000000000004' }
];

function edited(text) {
    const copy = JSON.parse(JSON.stringify(SOURCE));
    copy[2].text = text;
    return copy;
}

function sha256(value) {
    return crypto.createHash('sha256').update(value).digest('hex');
}

// Berkas DAN folder: folder yang lahir diam-diam juga perubahan.
function inventory(root) {
    const out = {};
    const walk = (dir) => {
        for (const name of fs.readdirSync(dir)) {
            const full = path.join(dir, name);
            const key = path.relative(root, full).split(path.sep).join('/');
            if (fs.lstatSync(full).isDirectory()) { out[key + '/'] = 'folder'; walk(full); }
            else out[key] = sha256(fs.readFileSync(full));
        }
    };
    walk(root);
    return out;
}

async function bind(svc, env, novel, chapter) {
    const sourceRevision = await env.ws.revisiDisk(novel, chapter);
    const res = svc.call('script-draft:bind', { storyTitle: novel, chapterName: chapter, sourceRevision });
    return Object.assign({ sourceRevision }, res);
}

function draftPath(env, svc, novel, chapter) {
    const key = env.ws.koordinator.chapterKey(path.join(env.ws.akar, novel, chapter));
    return path.join(env.draftRoot, svc.store.fileNameFor(key));
}

test('journal: dua chapter bernama sama di novel berbeda punya draft sendiri, format lengkap, bertahan restart', async (t) => {
    const env = createDraftWorkspace();
    t.after(() => cleanup(env));
    env.ws.siapkanChapter('Novel A', 'Bab 1', SOURCE);
    env.ws.siapkanChapter('Novel B', 'Bab 1', SOURCE);
    const novelBefore = inventory(env.ws.akar);
    const svc = registerDraftService(env);

    const a = await bind(svc, env, 'Novel A', 'Bab 1');
    assert.equal(a.success, true);
    assert.equal(a.draft, null);
    const draftA = edited('Draft dari novel A.');
    assert.equal(svc.call('script-draft:write', { generation: a.document.generation, sequence: 1,
        sourceRevision: a.sourceRevision, content: draftA }).success, true);

    const b = await bind(svc, env, 'Novel B', 'Bab 1');
    assert.equal(b.draft, null, 'Draft novel A tidak boleh ditawarkan ke chapter bernama sama di novel B.');
    const draftB = edited('Draft dari novel B.');
    assert.equal(svc.call('script-draft:write', { generation: b.document.generation, sequence: 1,
        sourceRevision: b.sourceRevision, content: draftB }).success, true);

    const keyA = env.ws.koordinator.chapterKey(path.join(env.ws.akar, 'Novel A', 'Bab 1'));
    const keyB = env.ws.koordinator.chapterKey(path.join(env.ws.akar, 'Novel B', 'Bab 1'));
    assert.deepEqual(draftFiles(env), [svc.store.fileNameFor(keyA), svc.store.fileNameFor(keyB)].sort());

    const record = readDraftFile(env, svc.store.fileNameFor(keyA));
    assert.equal(record.format, 'gap-vn-script-draft');
    assert.equal(record.formatVersion, 1);
    assert.deepEqual(record.document, {
        kind: 'script', storyTitle: 'Novel A', chapterName: 'Bab 1',
        novelKey: env.ws.koordinator.chapterKey(path.join(env.ws.akar, 'Novel A')), chapterKey: keyA
    });
    assert.deepEqual(record.owner, { instanceId: svc.service.instanceId, generation: a.document.generation, sequence: 1 });
    assert.equal(record.sourceRevision, a.sourceRevision);
    assert.ok(!Number.isNaN(Date.parse(record.createdAt)) && !Number.isNaN(Date.parse(record.updatedAt)));
    assert.equal(record.entryCount, SOURCE.length);
    assert.deepEqual(record.content, draftA, 'Isi draft utuh: entryId dan field extension ikut.');

    assert.deepEqual(inventory(env.ws.akar), novelBefore, 'Pohon novel tidak boleh tersentuh journal draft.');
    assert.ok(!path.relative(env.ws.akar, env.draftRoot).startsWith('Novel'), 'Akar draft di luar pohon novel.');

    // Restart: layanan dan seluruh memorinya baru, disknya sama.
    const env2 = createDraftWorkspace(env);
    const svc2 = registerDraftService(env2);
    assert.notEqual(svc2.service.instanceId, svc.service.instanceId);
    const a2 = await bind(svc2, env2, 'Novel A', 'Bab 1');
    assert.deepEqual(a2.draft.content, draftA);
    assert.equal(a2.draft.storyTitle, 'Novel A');
    assert.equal(a2.draft.updatedAt, record.updatedAt);
    const b2 = await bind(svc2, env2, 'Novel B', 'Bab 1');
    assert.deepEqual(b2.draft.content, draftB, 'Draft novel B tidak tertukar dengan novel A.');
});

test('journal: penulisan atomik; rename yang gagal menyisakan draft lama utuh tanpa berkas sementara', async (t) => {
    const env = createDraftWorkspace();
    t.after(() => cleanup(env));
    env.ws.siapkanChapter('Novel A', 'Bab 1', SOURCE);
    let failRename = false;
    const fsImpl = Object.assign({}, fs, {
        renameSync(from, to) {
            if (failRename) throw Object.assign(new Error('EPERM simulasi'), { code: 'EPERM' });
            return fs.renameSync(from, to);
        }
    });
    const svc = registerDraftService(env, { store: { fsImpl } });
    const a = await bind(svc, env, 'Novel A', 'Bab 1');
    const write = (sequence, text) => svc.call('script-draft:write', { generation: a.document.generation,
        sequence, sourceRevision: a.sourceRevision, content: edited(text) });

    assert.equal(write(1, 'Versi pertama.').success, true);
    const file = draftPath(env, svc, 'Novel A', 'Bab 1');
    const before = fs.readFileSync(file);

    failRename = true;
    const failed = write(2, 'Versi kedua.');
    assert.equal(failed.success, false);
    assert.equal(failed.code, 'DRAFT_GAGAL_DITULIS');
    assert.deepEqual(fs.readFileSync(file), before, 'Draft lama tetap utuh byte per byte.');
    assert.deepEqual(draftFiles(env), [path.basename(file)], 'Tidak ada berkas sementara yang tertinggal.');

    failRename = false;
    assert.equal(write(3, 'Versi ketiga.').success, true);
    assert.equal(readDraftFile(env, path.basename(file)).content[2].text, 'Versi ketiga.');
});

test('journal: draft rusak dan versi asing tidak menghalangi naskah, tidak dihapus, menahan tulisan; sisihkan tidak menghapus', async (t) => {
    const env = createDraftWorkspace();
    t.after(() => cleanup(env));
    env.ws.siapkanChapter('Novel A', 'Bab 1', SOURCE);
    const svc = registerDraftService(env);
    const a = await bind(svc, env, 'Novel A', 'Bab 1');
    svc.call('script-draft:write', { generation: a.document.generation, sequence: 1,
        sourceRevision: a.sourceRevision, content: edited('Sebelum rusak.') });
    const file = draftPath(env, svc, 'Novel A', 'Bab 1');

    fs.writeFileSync(file, '{"format":"gap-vn-script-draft", rusak', 'utf8');
    const corrupt = fs.readFileSync(file);
    const svc2 = registerDraftService(createDraftWorkspace(env));
    const b = await bind(svc2, env, 'Novel A', 'Bab 1');
    assert.equal(b.success, true, 'Pengikatan tetap berhasil.');
    assert.equal(b.draft.unreadable.code, 'DRAFT_RUSAK');
    const source = await env.ws.baca('Novel A', 'Bab 1');
    assert.equal(source.success, true, 'Naskah sumber tetap bisa dibuka.');
    const held = svc2.call('script-draft:write', { generation: b.document.generation, sequence: 1,
        sourceRevision: b.sourceRevision, content: edited('Baru.') });
    assert.equal(held.code, 'DRAFT_DITAHAN');
    assert.equal(svc2.call('script-draft:decide', { generation: b.document.generation, token: b.draft.token,
        decision: 'discard' }).code, 'KEPUTUSAN_DRAFT_TIDAK_SAH', 'Draft tak terbaca tidak dibuang lewat tombol buang.');
    assert.deepEqual(fs.readFileSync(file), corrupt, 'Berkas rusak tidak disentuh.');

    // Versi format yang lebih baru: sah sebagai JSON, bukan milik versi ini.
    const foreign = {
        format: 'gap-vn-script-draft', formatVersion: 2,
        document: { kind: 'script', chapterKey: env.ws.koordinator.chapterKey(path.join(env.ws.akar, 'Novel A', 'Bab 1')) },
        bagianBaru: { apa: 'saja' }
    };
    fs.writeFileSync(file, JSON.stringify(foreign), 'utf8');
    const foreignBytes = fs.readFileSync(file);
    const svc3 = registerDraftService(createDraftWorkspace(env));
    const c = await bind(svc3, env, 'Novel A', 'Bab 1');
    assert.equal(c.draft.unreadable.code, 'DRAFT_VERSI_LEBIH_BARU');
    assert.equal(svc3.call('script-draft:write', { generation: c.document.generation, sequence: 1,
        sourceRevision: c.sourceRevision, content: edited('Baru.') }).code, 'DRAFT_DITAHAN');

    const moved = svc3.call('script-draft:decide', { generation: c.document.generation, token: c.draft.token,
        decision: 'set-aside' });
    assert.equal(moved.success, true);
    assert.match(moved.movedTo, /^[0-9a-f]{64}\.set-aside-[0-9]+-[0-9a-f]+\.json$/);
    assert.equal(fs.existsSync(file), false);
    assert.deepEqual(fs.readFileSync(path.join(env.draftRoot, moved.movedTo)), foreignBytes,
        'Berkas yang disisihkan utuh, cuma pindah nama di folder draft.');
    assert.equal(svc3.call('script-draft:write', { generation: c.document.generation, sequence: 1,
        sourceRevision: c.sourceRevision, content: edited('Baru.') }).success, true, 'Cadangan berjalan lagi.');
});

test('journal: pemanggil asing, subframe, sasaran tidak sah, isi tidak sah, dan ukuran berlebih ditolak terlihat', async (t) => {
    const env = createDraftWorkspace();
    t.after(() => cleanup(env));
    env.ws.siapkanChapter('Novel A', 'Bab 1', SOURCE);
    const svc = registerDraftService(env, { store: { maxBytes: 4096 } });
    const base = env.ws.eventEditor;
    const foreign = { sender: Object.assign({}, base.sender, { id: 77 }), senderFrame: base.senderFrame };
    const subframe = { sender: base.sender, senderFrame: { parent: {}, routingId: 9 } };
    const otherPage = { sender: Object.assign({}, base.sender, { getURL: () => 'file:///lain/halaman.html' }),
        senderFrame: base.senderFrame };
    const request = { storyTitle: 'Novel A', chapterName: 'Bab 1', sourceRevision: null };
    [foreign, subframe, otherPage].forEach((event) => {
        assert.equal(svc.call('script-draft:bind', request, event).code, 'PEMANGGIL_BUKAN_EDITOR');
    });
    ['..', '../Novel A', 'C:\\Windows', 'SideStories/../..', 'Tidak Ada'].forEach((chapterName) => {
        const res = svc.call('script-draft:bind', { storyTitle: 'Novel A', chapterName, sourceRevision: null });
        assert.equal(res.code, 'LOKASI_CHAPTER_TIDAK_SAH', 'Sasaran ditolak: ' + chapterName);
    });
    assert.equal(svc.call('script-draft:bind', { storyTitle: '..', chapterName: 'Bab 1' }).code,
        'LOKASI_CHAPTER_TIDAK_SAH');

    const a = await bind(svc, env, 'Novel A', 'Bab 1');
    const gen = a.document.generation;
    assert.equal(svc.call('script-draft:write', { generation: gen, sequence: 1, content: 'bukan daftar' }).code,
        'ISI_DRAFT_TIDAK_SAH');
    assert.equal(svc.call('script-draft:write', { generation: gen, sequence: 1, content: [1, 2] }).code,
        'ISI_DRAFT_TIDAK_SAH');
    assert.equal(svc.call('script-draft:write', { generation: gen, sequence: 1, sourceRevision: 'abc',
        content: SOURCE }).code, 'ISI_DRAFT_TIDAK_SAH');
    assert.equal(svc.call('script-draft:write', { generation: gen, sequence: 1, sourceRevision: a.sourceRevision,
        content: SOURCE }, foreign).code, 'PEMANGGIL_BUKAN_EDITOR');

    const big = edited('x'.repeat(6000));
    const tooBig = svc.call('script-draft:write', { generation: gen, sequence: 1, sourceRevision: a.sourceRevision,
        content: big });
    assert.equal(tooBig.success, false);
    assert.equal(tooBig.code, 'DRAFT_TERLALU_BESAR');
    assert.match(tooBig.message, /ukurannya [0-9,]+ KB, melebihi batas cadangan 4,0 KB\. Simpan naskah secara manual\./);
    assert.deepEqual(draftFiles(env), [], 'Draft yang ditolak karena ukuran tidak tertulis sama sekali.');
});

test('journal: navigasi dan generasi lama tidak memindahkan kepemilikan draft ke dokumen baru', async (t) => {
    const env = createDraftWorkspace();
    t.after(() => cleanup(env));
    env.ws.siapkanChapter('Novel A', 'Bab 1', SOURCE);
    const svc = registerDraftService(env);
    const first = await bind(svc, env, 'Novel A', 'Bab 1');
    const gen1 = first.document.generation;
    assert.equal(svc.call('script-draft:write', { generation: gen1, sequence: 2,
        sourceRevision: first.sourceRevision, content: edited('Sesi pertama.') }).success, true);
    assert.equal(svc.call('script-draft:write', { generation: gen1, sequence: 1,
        sourceRevision: first.sourceRevision, content: edited('Tulisan lama menyusul.') }).code, 'URUTAN_DRAFT_BASI');
    const file = draftPath(env, svc, 'Novel A', 'Bab 1');
    const bytes = fs.readFileSync(file);

    // Navigasi di tempat (hash) bukan dokumen baru.
    svc.contents.emit('did-start-navigation', 'file:///x#a', true, true);
    assert.equal(svc.service.contextCount(), 1);
    // Reload/navigasi frame utama melepas konteks.
    svc.contents.emit('did-start-navigation', 'file:///x', false, true);
    assert.equal(svc.service.contextCount(), 0);
    assert.equal(svc.call('script-draft:write', { generation: gen1, sequence: 3,
        sourceRevision: first.sourceRevision, content: edited('Timer lama.') }).code, 'KONTEKS_EDITOR_BELUM_TERIKAT');

    const second = await bind(svc, env, 'Novel A', 'Bab 1');
    const gen2 = second.document.generation;
    assert.notEqual(gen2, gen1);
    assert.ok(second.draft && second.draft.token, 'Draft sesi lama ditawarkan, tidak diambil alih diam-diam.');
    assert.equal(svc.call('script-draft:write', { generation: gen2, sequence: 1,
        sourceRevision: second.sourceRevision, content: edited('Sesi kedua.') }).code, 'DRAFT_MENUNGGU_KEPUTUSAN');
    assert.equal(svc.call('script-draft:decide', { generation: gen1, token: second.draft.token,
        decision: 'discard' }).code, 'KONTEKS_EDITOR_BERGANTI', 'Jawaban generasi lama tidak berlaku.');
    assert.equal(svc.call('script-draft:decide', { generation: gen2, token: 'f'.repeat(64),
        decision: 'discard' }).code, 'DRAFT_BERUBAH');
    svc.call('script-draft:release', { generation: gen1 });
    assert.equal(svc.service.contextCount(), 1, 'Pelepasan dari generasi lama tidak melepas dokumen baru.');
    assert.deepEqual(fs.readFileSync(file), bytes, 'Semua penolakan di atas tidak menyentuh draft.');

    // Fase pertama cuma memeriksa: jawaban yang tidak jadi dipasang renderer tidak
    // boleh membuat sesi ini pemilik draft yang belum pernah dipulihkan.
    const checked = svc.call('script-draft:decide', { generation: gen2, token: second.draft.token,
        decision: 'restore', currentRevision: second.sourceRevision });
    assert.deepEqual([checked.success, checked.pending], [true, true]);
    assert.equal(svc.call('script-draft:write', { generation: gen2, sequence: 1,
        sourceRevision: second.sourceRevision, content: edited('Sesi kedua.') }).code, 'DRAFT_MENUNGGU_KEPUTUSAN',
    'Pemeriksaan pemulihan belum menyerahkan berkas draft.');
    assert.deepEqual(fs.readFileSync(file), bytes);
    assert.equal(svc.call('script-draft:decide', { generation: gen1, token: second.draft.token,
        decision: 'restore-applied', currentRevision: second.sourceRevision }).code, 'KONTEKS_EDITOR_BERGANTI');
    assert.equal(svc.call('script-draft:decide', { generation: gen2, token: second.draft.token,
        decision: 'restore-applied', currentRevision: second.sourceRevision }).success, true);
    assert.equal(svc.call('script-draft:write', { generation: gen2, sequence: 1,
        sourceRevision: second.sourceRevision, content: edited('Sesi kedua.') }).success, true,
    'Sesudah draft terpasang, sesi ini pemilik draft-nya.');
});

test('journal: revisi sumber berubah sejak cadangan menolak pemulihan, draft dan sumber utuh', async (t) => {
    const env = createDraftWorkspace();
    t.after(() => cleanup(env));
    env.ws.siapkanChapter('Novel A', 'Bab 1', SOURCE);
    const svc = registerDraftService(env);
    const a = await bind(svc, env, 'Novel A', 'Bab 1');
    svc.call('script-draft:write', { generation: a.document.generation, sequence: 1,
        sourceRevision: a.sourceRevision, content: edited('Draft sebelum sumber berubah.') });
    const file = draftPath(env, svc, 'Novel A', 'Bab 1');
    const draftBytes = fs.readFileSync(file);

    const saved = await env.ws.simpan('Novel A', 'Bab 1', edited('Diubah dari jendela lain.'));
    assert.equal(saved.success, true);
    const sourceBytes = env.ws.bacaMentah('Novel A', 'Bab 1');

    const svc2 = registerDraftService(createDraftWorkspace(env));
    const b = await bind(svc2, env, 'Novel A', 'Bab 1');
    assert.notEqual(b.draft.sourceRevision, b.sourceRevision, 'Tawaran membawa revisi yang berbeda.');
    const refused = svc2.call('script-draft:decide', { generation: b.document.generation, token: b.draft.token,
        decision: 'restore', currentRevision: b.sourceRevision });
    assert.equal(refused.code, 'KONFLIK_REVISI_SUMBER');
    assert.equal(svc2.call('script-draft:decide', { generation: b.document.generation, token: b.draft.token,
        decision: 'restore-applied', currentRevision: b.sourceRevision }).code, 'KONFLIK_REVISI_SUMBER',
    'Fase penyerahan memeriksa revisi yang sama.');
    assert.deepEqual(fs.readFileSync(file), draftBytes, 'Journal tetap utuh.');
    assert.equal(env.ws.bacaMentah('Novel A', 'Bab 1'), sourceBytes, 'Sumber tetap utuh.');
    assert.equal(svc2.call('script-draft:write', { generation: b.document.generation, sequence: 1,
        sourceRevision: b.sourceRevision, content: edited('Ketikan baru.') }).code, 'DRAFT_MENUNGGU_KEPUTUSAN',
    'Konflik yang ditunda tidak ditimpa cadangan baru.');
    assert.equal(svc2.call('script-draft:decide', { generation: b.document.generation, token: b.draft.token,
        decision: 'discard' }).success, true, 'Membuang draft konflik tetap pilihan eksplisit.');
    assert.equal(fs.existsSync(file), false);
});

test('journal: save sukses menyelesaikan snapshot yang tersimpan saja; tulisan selama save bertahan di revisi baru', async (t) => {
    const env = createDraftWorkspace();
    t.after(() => cleanup(env));
    env.ws.siapkanChapter('Novel A', 'Bab 1', SOURCE);
    const svc = registerDraftService(env);
    const a = await bind(svc, env, 'Novel A', 'Bab 1');
    const gen = a.document.generation;
    const rev1 = a.sourceRevision;
    const file = draftPath(env, svc, 'Novel A', 'Bab 1');

    svc.call('script-draft:write', { generation: gen, sequence: 1, sourceRevision: rev1, content: edited('Payload save.') });
    // Save dimulai dengan batas urutan 1, lalu kreator mengetik selagi save berjalan.
    svc.call('script-draft:write', { generation: gen, sequence: 2, sourceRevision: rev1,
        content: edited('Ketikan selama save.') });
    const saved = await env.ws.simpan('Novel A', 'Bab 1', edited('Payload save.'), { baseRevision: rev1 });
    assert.equal(saved.success, true);
    const settle = svc.call('script-draft:settle', { generation: gen, upToSequence: 1,
        baseRevision: rev1, savedRevision: saved.revision });
    assert.deepEqual([settle.success, settle.removed, settle.rebased], [true, false, true]);
    const kept = readDraftFile(env, path.basename(file));
    assert.equal(kept.content[2].text, 'Ketikan selama save.', 'Ketikan selama save tetap punya cadangan.');
    assert.equal(kept.sourceRevision, saved.revision, 'Dasarnya digeser ke versi yang barusan ditulis.');
    assert.equal(kept.owner.sequence, 2);

    // Save berikutnya mencakup ketikan itu: draft-nya selesai.
    const saved2 = await env.ws.simpan('Novel A', 'Bab 1', edited('Ketikan selama save.'), { baseRevision: saved.revision });
    const settle2 = svc.call('script-draft:settle', { generation: gen, upToSequence: 2,
        baseRevision: saved.revision, savedRevision: saved2.revision });
    assert.deepEqual([settle2.success, settle2.removed], [true, true]);
    assert.equal(fs.existsSync(file), false);

    // Save gagal tidak pernah memanggil settle; draft hidup sampai ada yang menyelesaikannya.
    svc.call('script-draft:write', { generation: gen, sequence: 3, sourceRevision: saved2.revision,
        content: edited('Belum tersimpan.') });
    const failed = await env.ws.simpan('Novel A', 'Bab 1', edited('Belum tersimpan.'), { baseRevision: rev1 });
    assert.equal(failed.success, false);
    assert.equal(readDraftFile(env, path.basename(file)).content[2].text, 'Belum tersimpan.');
});

test('journal: buang menolak tulisan yang lahir sebelumnya, dialog tutup jendela menutup konteks, draft tertunda tidak ikut', async (t) => {
    const env = createDraftWorkspace();
    t.after(() => cleanup(env));
    env.ws.siapkanChapter('Novel A', 'Bab 1', SOURCE);
    const svc = registerDraftService(env);
    const a = await bind(svc, env, 'Novel A', 'Bab 1');
    const gen = a.document.generation;
    const file = draftPath(env, svc, 'Novel A', 'Bab 1');
    const write = (sequence, text) => svc.call('script-draft:write', { generation: gen, sequence,
        sourceRevision: a.sourceRevision, content: edited(text) });

    assert.equal(write(1, 'Akan dibuang.').success, true);
    // Renderer sudah memberi nomor 2 pada tulisan yang masih antre saat kreator membuang.
    assert.deepEqual(svc.call('script-draft:clear', { generation: gen, reason: 'discard', upToSequence: 2 }),
        { success: true, removed: true });
    assert.equal(write(2, 'Tulisan tertahan.').code, 'URUTAN_DRAFT_BASI');
    assert.equal(fs.existsSync(file), false, 'Tulisan tertahan tidak menerbitkan ulang draft yang dibuang.');
    assert.equal(write(3, 'Ketikan sesudah membuang.').success, true, 'Ketikan sesudahnya tetap dicadangkan.');
    assert.deepEqual(svc.call('script-draft:clear', { generation: gen, reason: 'clean' }), { success: true, removed: true });

    assert.equal(write(4, 'Sebelum jendela ditutup.').success, true);
    assert.deepEqual(svc.service.discardForContents(env.ws.eventEditor.sender.id), { discarded: 1, failures: [] });
    assert.equal(fs.existsSync(file), false);
    assert.equal(write(5, 'Antre sesudah keputusan keluar.').code, 'KONTEKS_EDITOR_BELUM_TERIKAT');
    assert.equal(fs.existsSync(file), false);

    // Draft sesi lain yang ditunda bukan bagian dari perubahan yang dibuang.
    const svcOld = registerDraftService(createDraftWorkspace(env));
    const old = await bind(svcOld, env, 'Novel A', 'Bab 1');
    svcOld.call('script-draft:write', { generation: old.document.generation, sequence: 1,
        sourceRevision: old.sourceRevision, content: edited('Draft sesi lama.') });
    const svcNew = registerDraftService(createDraftWorkspace(env));
    const fresh = await bind(svcNew, env, 'Novel A', 'Bab 1');
    assert.ok(fresh.draft);
    assert.deepEqual(svcNew.call('script-draft:clear', { generation: fresh.document.generation, reason: 'discard',
        upToSequence: 0 }), { success: true, removed: false });
    svcNew.service.discardForContents(env.ws.eventEditor.sender.id);
    assert.equal(readDraftFile(env, path.basename(file)).content[2].text, 'Draft sesi lama.');
});

test('journal: retensi 30 hari dan 100 dokumen, draft aktif dan berkas tak terbaca dipertahankan, dilaporkan', async (t) => {
    const env = createDraftWorkspace();
    t.after(() => cleanup(env));
    env.ws.siapkanChapter('Novel A', 'Bab 1', SOURCE);
    const DAY = 24 * 60 * 60 * 1000;
    const clock = Date.parse('2026-10-18T00:00:00Z');
    const setAge = (file, ms) => {
        const when = new Date(clock - ms);
        fs.utimesSync(file, when, when);
    };

    // Draft chapter yang nanti sedang terbuka, sengaja tua.
    const first = registerDraftService(env, { now: () => clock, store: { now: () => clock } });
    const a = await bind(first, env, 'Novel A', 'Bab 1');
    first.call('script-draft:write', { generation: a.document.generation, sequence: 1,
        sourceRevision: a.sourceRevision, content: edited('Draft aktif.') });
    const activeFile = draftPath(env, first, 'Novel A', 'Bab 1');
    setAge(activeFile, 45 * DAY);

    // 105 draft sintetis: empat pertama kedaluwarsa, sisanya urut dari yang paling lama.
    // Bersama draft aktif dan dua berkas tak terbaca jadi 108 berkas; sesudah empat
    // kedaluwarsa dibuang masih 104, jadi empat tertua yang terbaca ikut dipangkas.
    const store = first.store;
    const synthetic = [];
    for (let i = 0; i < 105; i++) {
        const key = 'kunci-sintetis-' + i;
        const record = store.buildRecord({
            document: { storyTitle: 'Novel Sintetis', chapterName: 'Bab ' + i, novelKey: 'n', chapterKey: key },
            owner: { instanceId: 'proses-lama', generation: 1, sequence: 1 },
            sourceRevision: null,
            content: [{ type: 'dialogue', text: 'isi ' + i }]
        });
        assert.equal(store.write(key, record, null).ok, true);
        const file = path.join(env.draftRoot, store.fileNameFor(key));
        setAge(file, i < 4 ? (40 * DAY + i) : (200 - i) * 60 * 1000);
        synthetic.push(file);
    }
    const unreadable = path.join(env.draftRoot, store.fileNameFor('rusak'));
    fs.writeFileSync(unreadable, 'bukan json', 'utf8');
    setAge(unreadable, 90 * DAY);
    const setAside = path.join(env.draftRoot, store.fileNameFor('lama').slice(0, 64) + '.set-aside-20260101000000-abcdef.json');
    fs.writeFileSync(setAside, 'disisihkan', 'utf8');
    setAge(setAside, 90 * DAY);
    // Journal yang menyebut path lain sebagai identitasnya: tidak pernah diikuti.
    const outside = path.join(path.dirname(env.draftRoot), store.fileNameFor('kunci-sintetis-0'));
    fs.writeFileSync(outside, 'di luar folder draft', 'utf8');
    const lying = path.join(env.draftRoot, store.fileNameFor('pembohong'));
    fs.writeFileSync(lying, JSON.stringify(Object.assign(JSON.parse(fs.readFileSync(synthetic[10], 'utf8')),
        { document: { kind: 'script', storyTitle: 'x', chapterName: 'y', chapterKey: outside } })), 'utf8');
    setAge(lying, 90 * DAY);

    // Aplikasi dibuka lagi; sapuan pertama terjadi saat dokumen diikat.
    const svc = registerDraftService(createDraftWorkspace(env), { now: () => clock, store: { now: () => clock } });
    const opened = await bind(svc, env, 'Novel A', 'Bab 1');
    assert.equal(opened.success, true);
    const report = opened.retention;
    assert.ok(report, 'Sapuan yang membuang draft dilaporkan ke editor.');
    assert.equal(report.retentionDays, 30);
    assert.equal(report.maxDocuments, 100);
    assert.deepEqual(report.expired.map(item => item.chapterName).sort(), ['Bab 0', 'Bab 1', 'Bab 2', 'Bab 3']);
    assert.deepEqual(report.pruned.map(item => item.chapterName), ['Bab 4', 'Bab 5', 'Bab 6', 'Bab 7']);
    assert.equal(report.overLimit, false);

    assert.equal(fs.existsSync(activeFile), true, 'Draft dokumen yang sedang terbuka tidak dipangkas walau tua.');
    assert.equal(fs.existsSync(unreadable), true, 'Berkas tak terbaca tidak dihapus diam-diam.');
    assert.equal(fs.existsSync(lying), true, 'Journal dengan identitas tidak cocok tidak dihapus.');
    assert.equal(fs.existsSync(setAside), true);
    assert.equal(fs.readFileSync(outside, 'utf8'), 'di luar folder draft');
    synthetic.forEach((file, i) => assert.equal(fs.existsSync(file), i >= 8, 'Draft sintetis ' + i));

    const again = await bind(svc, env, 'Novel A', 'Bab 1');
    assert.equal(again.retention, null, 'Sapuan saat pengikatan dibatasi, tidak tiap kali chapter dibuka.');
});

test('journal: chapter legacy tanpa ID memakai identitas fisik; ejaan path lain berbagi draft tanpa ID baru', { skip: process.platform !== 'win32' }, async (t) => {
    const env = createDraftWorkspace();
    t.after(() => cleanup(env));
    env.ws.siapkanChapter('Novel A', 'Bab 1', SOURCE);
    const before = inventory(env.ws.akar);
    const svc = registerDraftService(env);
    const a = await bind(svc, env, 'Novel A', 'Bab 1');
    svc.call('script-draft:write', { generation: a.document.generation, sequence: 1,
        sourceRevision: a.sourceRevision, content: edited('Draft legacy.') });

    const svc2 = registerDraftService(createDraftWorkspace(env));
    const lower = svc2.call('script-draft:bind', { storyTitle: 'novel a', chapterName: 'BAB 1', sourceRevision: a.sourceRevision });
    assert.equal(lower.draft && lower.draft.content[2].text, 'Draft legacy.', 'Ejaan huruf lain menunjuk chapter yang sama.');

    const alias = path.join(env.ws.akar, 'Novel Alias');
    let junction = false;
    try { fs.symlinkSync(path.join(env.ws.akar, 'Novel A'), alias, 'junction'); junction = true; } catch (error) {
        t.diagnostic('junction tidak dapat dibuat di mesin ini: ' + error.code);
    }
    if (junction) {
        try {
            const viaAlias = svc2.call('script-draft:bind', { storyTitle: 'Novel Alias', chapterName: 'Bab 1',
                sourceRevision: a.sourceRevision });
            assert.equal(viaAlias.draft && viaAlias.draft.content[2].text, 'Draft legacy.',
                'Junction ke folder yang sama berbagi satu draft.');
        } finally {
            fs.unlinkSync(alias);
        }
    }
    assert.deepEqual(inventory(env.ws.akar), before, 'Tidak ada chapter-meta.json atau ID yang diterbitkan.');
});
