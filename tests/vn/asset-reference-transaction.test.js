// VN-07 C3E: transaksi replace-reference (vn-engine/asset-reference-transaction.js) di
// disk sementara, dengan koordinator dan discovery dari perakitan chapter-services yang
// sama dengan writer produk (novel-crud lewat sandbox), plus anak proses yang mati di
// tengah transaksi.
//
// Fixture milik run: novel dibuat buatWorkspaceNovel() di bawah direktori temp sistem,
// tidak pernah di folder aplikasi. Yang dijaga: cuma field rujukan yang didukung yang
// berubah, media/ID/teks/field extension utuh; Undo membalik persis field transaksi itu
// dan rujukan ke aset pengganti yang sudah ada sebelumnya tetap; rencana basi atau
// dimodifikasi tidak menulis; lock dan pending saling menahan dengan writer existing;
// kegagalan dan proses mati dipulihkan instance baru tanpa menimpa suntingan eksternal;
// artefak rusak tidak menjadi instruksi menulis; layanan cuma dirakit index.js (pintu
// editornya diuji di asset-reference-editor-ipc.test.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { buatWorkspaceNovel } = require('./helpers/novel-crud-sandbox');
const { engineDir } = require('./helpers/paths');

const transactionModule = require(path.join(engineDir, 'asset-reference-transaction.js'));
const { createAssetReferencePlanService } = require(path.join(engineDir, 'asset-reference-snapshot.js'));
const { createChapterCoordinator } = require(path.join(engineDir, 'chapter-coordinator.js'));
const { createIdentitySetupReader } = require(path.join(engineDir, 'identity-setup-preview.js'));
const { createIdentitySetupTransactions } = require(path.join(engineDir, 'identity-setup-apply.js'));

const PNG = Buffer.from('89504e470d0a1a0a0000000d', 'hex');
const PNG_ALT = Buffer.from('89504e470d0a1a0a00000042', 'hex');
const REQUEST = Object.freeze({ novelTitle: 'Novel', operation: 'replace-reference', source: 'bg.png', target: 'alt.png' });

const EXPECTED_CHANGES = [
    ['novel-meta.json', 'cover', 'bg.png', 'alt.png'],
    ['chapters.json', '[0].cover', 'bg.png', 'alt.png'],
    ['Bab 1/script.json', 'background', '../bg.png', '../alt.png'],
    ['Bab 1/script.json', 'sprite[0]', '../bg.png', '../alt.png'],
    ['Bab 1/script.en.json', 'background', '../bg.png', '../alt.png'],
    ['Bab 2/script.json', 'charSprites[0].src', '../bg.png', '../alt.png'],
    ['SideStories/Ekstra/script.json', 'background', '../../bg.png', '../../alt.png']
];
const CHANGED_DOCUMENTS = [...new Set(EXPECTED_CHANGES.map(item => item[0]))];
const MEDIA = ['bg.png', 'alt.png', 'lain.png', 'Bab 1/rin.png'];

function sha(bytes) {
    return crypto.createHash('sha256').update(bytes).digest('hex');
}

function seedNovel(root, name) {
    const dir = path.join(root, name);
    const write = (relative, value, indent = 2) => {
        const target = path.join(dir, ...relative.split('/'));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, Buffer.isBuffer(value) ? value : JSON.stringify(value, null, indent));
    };
    write('bg.png', PNG);
    write('alt.png', PNG_ALT);
    write('lain.png', PNG);
    write('Bab 1/rin.png', PNG);
    write('novel-meta.json', { id: 'id-' + name, title: name, storyDesc: 'Lama, bg.png di sini cuma teks',
        cover: 'bg.png', ekstra: { simpan: true } });
    write('chapters.json', [{ folder: 'Bab 1', order: 0, cover: 'bg.png' }, { folder: 'Bab 2', order: 1, cover: 'alt.png' }], 4);
    write('Bab 1/script.json', [
        { type: 'scene', background: '../bg.png', entryId: 'e_0000000000000001' },
        { type: 'dialogue', speaker: 'Rin', text: 'bg.png bukan rujukan', sprite: ['../bg.png', 'rin.png'],
            entryId: 'e_0000000000000002' },
        { type: 'scene', background: '../alt.png', entryId: 'e_0000000000000003' },
        { type: 'dialogue', text: 'Data extension', muatanExtension: { path: '../bg.png', versi: 3 } }
    ]);
    write('Bab 1/script.en.json', [
        { type: 'scene', background: '../bg.png', entryId: 'e_0000000000000001' },
        { type: 'dialogue', speaker: 'Rin', text: '[EN] bg.png is not a reference', sprite: ['../alt.png', 'rin.png'],
            entryId: 'e_0000000000000002' }
    ]);
    write('Bab 2/script.json', [
        { type: 'dialogue', text: 'Dua', charSprites: [{ src: '../bg.png', posisi: 'kiri' }, { src: '../alt.png' }] },
        { type: 'scene', background: '../lain.png' }
    ]);
    write('SideStories/Ekstra/script.json', [{ type: 'scene', background: '../../bg.png' }]);
    return dir;
}

// Isi pohon menurut byte (bukan mtime): sama berarti tiap berkas dan folder sama persis,
// tidak ada yang bertambah dan tidak ada yang hilang. Tautan tidak diikuti.
function contents(dir) {
    const out = {};
    const walk = (current) => {
        for (const name of fs.readdirSync(current).sort()) {
            const full = path.join(current, name);
            const key = path.relative(dir, full).split(path.sep).join('/');
            const stat = fs.lstatSync(full);
            if (stat.isSymbolicLink()) { out[key] = 'link'; continue; }
            if (stat.isDirectory()) { out[key + '/'] = 'folder'; walk(full); continue; }
            out[key] = sha(fs.readFileSync(full));
        }
    };
    walk(dir);
    return out;
}

function makeJunction(target, link) {
    try {
        fs.symlinkSync(target, link, 'junction');
    } catch (error) {
        throw new Error('Prasyarat lingkungan tidak terpenuhi: junction tidak dapat dibuat (' + error.code + ').');
    }
}

function codes(result) {
    return ((result && result.issues) || []).map(item => item.code);
}

function assetRootOf(akar) {
    return path.join(path.dirname(akar), 'transaksi-aset');
}

/**
 * Workspace produk (novel-crud, rename, overlay, identitas di satu perakitan
 * chapter-services) plus layanan C3E yang dirakit adapter komposisinya. `restart()`
 * meniru aplikasi yang dibuka lagi: perakitan dan memori baru, disk yang sama.
 */
function setup(t, options = {}) {
    const borrowed = options.borrowed || null;
    const ws = buatWorkspaceNovel(Object.assign({}, options.workspace || {}, borrowed ? { akarPakai: borrowed } : {}));
    if (!borrowed) {
        t.after(() => ws.bersihkan());
        seedNovel(ws.akar, 'Novel');
        seedNovel(ws.akar, 'Novel2');
    }
    const assetRoot = assetRootOf(ws.akar);
    const svc = transactionModule.composeAssetReferenceTransactions({
        chapterServices: { coordinator: ws.koordinator, renameExecutor: ws.renameExecutor },
        artifactsRoot: assetRoot,
        fsImpl: options.fsImpl,
        newTransactionId: options.newTransactionId
    });
    const dir = (relative) => path.join(ws.akar, ...relative.split('/'));
    const fx = {
        ws, svc, assetRoot, dir,
        k: ws.koordinator,
        novelKey: (name) => ws.koordinator.novelKey(dir(name)),
        chapterKey: (relative) => ws.koordinator.chapterKey(dir(relative)),
        call: (channel, payload) => ws.handlers[channel](null, payload),
        tree: (name = 'Novel') => contents(dir(name)),
        artifacts: () => (fs.existsSync(assetRoot) ? fs.readdirSync(assetRoot).sort() : []),
        async plan(request = REQUEST) {
            const plan = await svc.previewReplaceReference(request);
            assert.equal(plan.success, true, JSON.stringify(plan));
            assert.equal(plan.status, 'reviewable', JSON.stringify(plan.blockers));
            return plan;
        },
        async commit(request = REQUEST) {
            const result = await svc.applyReplaceReference(await fx.plan(request));
            assert.equal(result.state, 'committed', JSON.stringify(result));
            return result;
        },
        // Penyimpanan naskah seperti editor yang baru memuat chapternya: revisi dari disk saat ini.
        saveScript(novel, chapter) {
            const file = dir(novel + '/' + chapter + '/script.json');
            const bytes = fs.readFileSync(file);
            const content = JSON.parse(bytes.toString('utf8'));
            content.push({ type: 'dialogue', text: 'Tambahan editor' });
            return fx.call('save-script-content', { storyTitle: novel, chapterName: chapter, scriptContent: content,
                baseRevision: sha(bytes) });
        },
        // Simpan deskripsi seperti editor yang baru memuat Profil: baseline sesi dokumen saat ini (VN-07 C3G).
        storyDesc: (novel, text) => ws.simpanDeskripsi(novel, text),
        restart(extra = {}) {
            return setup(t, Object.assign({ borrowed: { akar: ws.akar, akarArtefak: ws.akarArtefak } }, extra));
        }
    };
    return fx;
}

/** Disk persis seperti sesudah commit: cuma field yang tercatat yang berubah. */
function expectedAfter(original) {
    const out = JSON.parse(JSON.stringify(original));
    out['novel-meta.json'].cover = 'alt.png';
    out['chapters.json'][0].cover = 'alt.png';
    out['Bab 1/script.json'][0].background = '../alt.png';
    out['Bab 1/script.json'][1].sprite[0] = '../alt.png';
    out['Bab 1/script.en.json'][0].background = '../alt.png';
    out['Bab 2/script.json'][0].charSprites[0].src = '../alt.png';
    out['SideStories/Ekstra/script.json'][0].background = '../../alt.png';
    return out;
}

function readDocuments(fx, novel = 'Novel') {
    const out = {};
    for (const document of CHANGED_DOCUMENTS) out[document] = JSON.parse(fs.readFileSync(fx.dir(novel + '/' + document), 'utf8'));
    return out;
}

function changeRows(receipt) {
    return receipt.documents.flatMap(doc => doc.changes.map(change => [doc.document, change.fieldPath, change.before, change.after]));
}

// ============================================================================
// 1. COMMIT DAN UNDO
// ============================================================================

test('commit lalu Undo: cuma field rujukan berubah, media utuh, rujukan lama ke aset pengganti tetap', async (t) => {
    const fx = setup(t);
    const before = fx.tree();
    const beforeNovel2 = fx.tree('Novel2');
    const original = readDocuments(fx);
    const media = MEDIA.map(name => sha(fs.readFileSync(fx.dir('Novel/' + name))));

    const plan = await fx.plan();
    const result = await fx.svc.applyReplaceReference(plan);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.state, 'committed');
    assert.match(result.transactionId, /^ar_/);
    assert.match(result.undoToken, /^[a-f0-9]{64}$/);
    assert.deepEqual(changeRows(result.receipt), EXPECTED_CHANGES);
    assert.equal(result.receipt.planId, plan.planId);

    // Byte = kandidat rencana, termasuk indent 4 chapters.json; isi = asli + field tercatat.
    for (const doc of plan.documents.filter(item => item.status === 'changed')) {
        assert.equal(fs.readFileSync(fx.dir('Novel/' + doc.document), 'utf8'), doc.candidate.text, doc.document);
    }
    assert.deepEqual(readDocuments(fx), expectedAfter(original));
    const bab1 = readDocuments(fx)['Bab 1/script.json'];
    assert.equal(bab1[1].text, 'bg.png bukan rujukan');
    assert.deepEqual(bab1[3].muatanExtension, { path: '../bg.png', versi: 3 });
    assert.equal(bab1[2].background, '../alt.png');
    assert.deepEqual(MEDIA.map(name => sha(fs.readFileSync(fx.dir('Novel/' + name)))), media, 'Media tidak dibaca ulang, dipindah, atau diganti.');
    const after = fx.tree();
    assert.deepEqual(Object.keys(after), Object.keys(before), 'Tidak ada berkas yang bertambah atau hilang di novel.');
    assert.deepEqual(Object.keys(after).filter(key => after[key] !== before[key]).sort(), CHANGED_DOCUMENTS.slice().sort());
    assert.deepEqual(fx.tree('Novel2'), beforeNovel2);

    // Artefak di akar sendiri, receipt tanpa path absolut, lock lepas, tidak ada yang tertunda.
    assert.deepEqual(fx.artifacts(), [result.transactionId]);
    const artifactDir = path.join(fx.assetRoot, result.transactionId);
    assert.deepEqual(fs.readdirSync(artifactDir).sort(),
        ['backup-0000.bin', 'backup-0001.bin', 'backup-0002.bin', 'backup-0003.bin', 'backup-0004.bin', 'backup-0005.bin',
            'journal.json', 'receipt.json']);
    const journal = JSON.parse(fs.readFileSync(path.join(artifactDir, 'journal.json'), 'utf8'));
    assert.equal(journal.format, 'vn-asset-reference-journal');
    assert.equal(journal.state, 'committed');
    assert.equal(fs.existsSync(fx.ws.akarArtefak) && fs.readdirSync(fx.ws.akarArtefak).length > 0, false,
        'Akar artefak rename tidak disentuh.');
    assert.equal(JSON.stringify(result).includes(fx.ws.akar), false);
    assert.equal(JSON.stringify(result).includes(fx.assetRoot), false);
    assert.deepEqual(fx.svc.findPendingTransactions(), { ok: true, failuresScoped: true, transactions: [], issues: [] });
    assert.equal(fx.svc.inspectTransaction(result.transactionId).state, 'committed');
    assert.equal(fx.k.isNovelBusy(fx.novelKey('Novel')), false);
    assert.equal((await fx.storyDesc('Novel', 'Sesudah commit')).success, true, 'Riwayat committed tidak menahan writer.');
    fs.writeFileSync(fx.dir('Novel/novel-meta.json'), JSON.stringify(expectedAfter(original)['novel-meta.json'], null, 2));

    // Token salah dan bentuk asing ditolak tanpa menulis.
    const committedTree = fx.tree();
    for (const bad of [
        { transactionId: result.transactionId, undoToken: 'a'.repeat(64) },
        { transactionId: result.transactionId, undoToken: 'bukan-token' },
        { transactionId: '../' + result.transactionId, undoToken: result.undoToken },
        { transactionId: 'rn_bukan_aset', undoToken: result.undoToken },
        null
    ]) {
        const refused = fx.svc.undoTransaction(bad);
        assert.equal(refused.ok, false);
        assert.equal(refused.state, 'rejected', JSON.stringify(refused));
    }
    assert.equal(fx.svc.undoTransaction({ transactionId: result.transactionId, undoToken: 'a'.repeat(64) }).code, 'TOKEN_TIDAK_COCOK');
    assert.deepEqual(fx.tree(), committedTree);

    const undo = fx.svc.undoTransaction({ transactionId: result.transactionId, undoToken: result.undoToken });
    assert.equal(undo.state, 'committed', JSON.stringify(undo));
    assert.equal(undo.receipt.undoOf, result.transactionId);
    assert.equal(undo.receipt.operation, 'undo-replace-reference');
    assert.equal(undo.undoToken, undefined, 'Undo tidak menerbitkan token Undo baru.');
    assert.deepEqual(changeRows(undo.receipt), EXPECTED_CHANGES.map(([d, f, b, a]) => [d, f, a, b]));
    assert.deepEqual(fx.tree(), before, 'Byte kembali persis; rujukan lama ke alt.png tidak ikut dibalik.');
    assert.equal(readDocuments(fx)['Bab 1/script.json'][2].background, '../alt.png');
    assert.equal(readDocuments(fx)['Bab 1/script.en.json'][1].sprite[0], '../alt.png');
    assert.equal(readDocuments(fx)['Bab 2/script.json'][0].charSprites[1].src, '../alt.png');
    assert.equal(readDocuments(fx)['chapters.json'][1].cover, 'alt.png');

    const again = fx.svc.undoTransaction({ transactionId: result.transactionId, undoToken: result.undoToken });
    assert.equal(again.state, 'undo-conflict', JSON.stringify(again));
    assert.equal(again.code, 'REVISI_BASI');
    const undoOfUndo = fx.svc.undoTransaction({ transactionId: undo.transactionId, undoToken: result.undoToken });
    assert.equal(undoOfUndo.code, 'UNDO_TIDAK_DIDUKUNG');
    assert.deepEqual(fx.tree(), before);
    assert.equal(fx.svc.findPendingTransactions().transactions.length, 0);
});

test('Undo menolak receipt dimodifikasi, suntingan sesudah commit, dan aset asal yang hilang tanpa menulis', async (t) => {
    const fx = setup(t);
    const before = fx.tree();
    const result = await fx.commit();
    const token = { transactionId: result.transactionId, undoToken: result.undoToken };
    const committed = fx.tree();
    const receiptPath = path.join(fx.assetRoot, result.transactionId, 'receipt.json');
    const receiptText = fs.readFileSync(receiptPath, 'utf8');
    // Instance langsung yang koordinatornya tidak membaca akar aset: gerbang pending lolos,
    // jadi yang menolak adalah validator receipt/jurnal milik Undo sendiri.
    const bare = createChapterCoordinator();
    bare.registerPendingSource('kosong', () => ({ ok: true, failuresScoped: true, transactions: [], issues: [] }));
    const direct = transactionModule.createAssetReferenceTransactions({
        coordinator: bare, planService: createAssetReferencePlanService({ visualNovelsRoot: fx.ws.akar }),
        visualNovelsRoot: fx.ws.akar, artifactsRoot: fx.assetRoot
    });

    // Receipt yang diubah satu field: bukan bukti commit. Discovery menganggapnya tidak
    // pasti dan menahan novelnya (termasuk Undo); validator Undo juga menolaknya.
    for (const tamper of [
        (r) => { r.documents[0].changes[0].before = 'lain.png'; },
        (r) => { r.documents[2].revision = 'f'.repeat(64); },
        (r) => { r.undoTokenHash = sha('token lain'); },
        (r) => { r.documents.pop(); },
        (r) => { r.tambahan = true; }
    ]) {
        const record = JSON.parse(receiptText);
        tamper(record);
        fs.writeFileSync(receiptPath, JSON.stringify(record, null, 2));
        const held = fx.svc.undoTransaction(token);
        assert.equal(held.state, 'blocked', JSON.stringify(held));
        assert.equal(held.code, 'ARTEFAK_TIDAK_DAPAT_DIPERIKSA');
        assert.ok(codes(held).includes('CATATAN_TERMINAL_TIDAK_SAH'));
        const refused = direct.undoTransaction(token);
        assert.equal(refused.state, 'rejected', JSON.stringify(refused));
        assert.equal(refused.code, 'UNDO_TIDAK_TERSEDIA');
        assert.deepEqual(fx.tree(), committed);
        const pending = fx.svc.findPendingTransactions();
        assert.equal(pending.transactions.length > 0 && pending.transactions.every(item => item.stateKnown === false), true);
        assert.equal((await fx.storyDesc('Novel', 'X')).code, 'ARTEFAK_TIDAK_DAPAT_DIPERIKSA');
        assert.equal((await fx.storyDesc('Novel2', 'Novel lain tetap jalan')).success, true);
    }
    fs.writeFileSync(receiptPath, receiptText);
    assert.equal(fx.svc.findPendingTransactions().transactions.length, 0);

    // Suntingan sesudah commit di satu dokumen: tidak satu pun dokumen dibalik.
    const bab2 = fx.dir('Novel/Bab 2/script.json');
    const bab2Bytes = fs.readFileSync(bab2);
    const edited = JSON.parse(bab2Bytes.toString('utf8'));
    edited[1].text = 'Disunting sesudah commit';
    fs.writeFileSync(bab2, JSON.stringify(edited, null, 2));
    const editedTree = fx.tree();
    const stale = fx.svc.undoTransaction(token);
    assert.equal(stale.state, 'undo-conflict', JSON.stringify(stale));
    assert.equal(stale.code, 'REVISI_BASI');
    assert.deepEqual(stale.conflicts, [{ document: 'Bab 2/script.json', state: 'other' }]);
    assert.deepEqual(fx.tree(), editedTree, 'Suntingan eksternal tidak ditimpa dan dokumen lain tidak dibalik.');
    fs.writeFileSync(bab2, bab2Bytes);

    // Aset asal hilang: rujukan tidak dikembalikan ke berkas yang sudah tidak ada.
    const bg = fx.dir('Novel/bg.png');
    fs.renameSync(bg, fx.dir('Novel/bg-dipindah.png'));
    const missing = fx.svc.undoTransaction(token);
    assert.equal(missing.state, 'undo-conflict', JSON.stringify(missing));
    assert.equal(missing.code, 'ASET_ASAL_TIDAK_ADA');
    fs.mkdirSync(bg);
    assert.equal(fx.svc.undoTransaction(token).code, 'ASET_ASAL_TIDAK_ADA', 'Folder bernama sama bukan aset asal.');
    fs.rmdirSync(bg);
    fs.renameSync(fx.dir('Novel/bg-dipindah.png'), bg);
    assert.deepEqual(fx.tree(), committed);

    // Undo dari instance baru dengan token yang sama tetap sah; jurnal yang diubah tidak.
    const journalPath = path.join(fx.assetRoot, result.transactionId, 'journal.json');
    const journalText = fs.readFileSync(journalPath, 'utf8');
    const forged = JSON.parse(journalText);
    forged.documents[0].changes[0].pointer = ['promotionalVideo'];
    fs.writeFileSync(journalPath, JSON.stringify(forged, null, 2));
    const fresh = fx.restart();
    assert.equal(fresh.svc.undoTransaction(token).code, 'ARTEFAK_TIDAK_DAPAT_DIPERIKSA');
    assert.equal(direct.undoTransaction(token).code, 'UNDO_TIDAK_TERSEDIA');
    assert.deepEqual(fx.tree(), committed);
    fs.writeFileSync(journalPath, journalText);
    const undo = fresh.svc.undoTransaction(token);
    assert.equal(undo.state, 'committed', JSON.stringify(undo));
    assert.deepEqual(fx.tree(), before);
});

// ============================================================================
// 2. RENCANA BASI, OPERASI YANG DITOLAK, DAN BATAS AKAR
// ============================================================================

test('recheck basi dan masukan dimodifikasi tidak menulis; rename, no-op, CSS, alias, dan batas akar ditolak', async (t) => {
    const fx = setup(t);
    const unchanged = async (label, run, state, code) => {
        const before = { novel: fx.tree(), novel2: fx.tree('Novel2'), artifacts: fx.artifacts() };
        const result = await run();
        assert.equal(result.ok, false, label + ': ' + JSON.stringify(result));
        assert.equal(result.state, state, label + ': ' + JSON.stringify(result));
        if (code) assert.equal(result.code, code, label + ': ' + JSON.stringify(result));
        assert.deepEqual({ novel: fx.tree(), novel2: fx.tree('Novel2'), artifacts: fx.artifacts() }, before, label);
        assert.equal(fx.k.isNovelBusy(fx.novelKey('Novel')), false, label + ': lease dilepas.');
        return result;
    };
    const reasonCodes = (result) => (result.reasons || []).map(item => item.code);

    // Suntingan teks biasa sesudah preview.
    let plan = await fx.plan();
    const bab1 = fx.dir('Novel/Bab 1/script.json');
    const bab1Bytes = fs.readFileSync(bab1);
    const edited = JSON.parse(bab1Bytes.toString('utf8'));
    edited[1].text = 'Diubah sesudah preview';
    fs.writeFileSync(bab1, JSON.stringify(edited, null, 2));
    let stale = await unchanged('edit', () => fx.svc.applyReplaceReference(plan), 'stale', 'RENCANA_BASI');
    assert.ok(reasonCodes(stale).includes('DOKUMEN_BERUBAH'), JSON.stringify(stale.reasons));
    fs.writeFileSync(bab1, bab1Bytes);

    // Dokumen baru (terjemahan legacy yang muncul sesudah preview).
    plan = await fx.plan();
    fs.writeFileSync(fx.dir('Novel/Bab 2/script.ja.json'), JSON.stringify([{ type: 'dialogue', text: '[JA]' }], null, 2));
    stale = await unchanged('dokumen baru', () => fx.svc.applyReplaceReference(plan), 'stale', 'RENCANA_BASI');
    assert.ok(reasonCodes(stale).includes('DOKUMEN_BARU'), JSON.stringify(stale.reasons));
    fs.rmSync(fx.dir('Novel/Bab 2/script.ja.json'));

    // Aset tujuan dan aset asal berubah (isi lain, ukuran lain).
    for (const asset of ['alt.png', 'bg.png']) {
        plan = await fx.plan();
        const file = fx.dir('Novel/' + asset);
        const bytes = fs.readFileSync(file);
        fs.writeFileSync(file, Buffer.concat([bytes, Buffer.from('00', 'hex')]));
        stale = await unchanged('aset ' + asset, () => fx.svc.applyReplaceReference(plan), 'stale', 'RENCANA_BASI');
        assert.ok(reasonCodes(stale).includes('ASET_BERUBAH'), JSON.stringify(stale.reasons));
        fs.writeFileSync(file, bytes);
    }

    // Rencana kiriman yang diubah: kandidat, daftar perubahan, status, atau novel lain.
    plan = await fx.plan();
    const tampered = [
        (p) => { p.documents.find(d => d.status === 'changed').candidate.text += '\n'; },
        (p) => { p.changes[0].after = 'lain.png'; },
        (p) => { p.documents[0].revision = 'f'.repeat(64); },
        (p) => { p.request.novelTitle = 'Novel2'; }
    ];
    for (const [index, tamper] of tampered.entries()) {
        const copy = JSON.parse(JSON.stringify(plan));
        tamper(copy);
        stale = await unchanged('rencana diubah ' + index, () => fx.svc.applyReplaceReference(copy), 'stale', 'RENCANA_BASI');
    }
    const forgedStatus = JSON.parse(JSON.stringify(await fx.svc.previewReplaceReference(
        Object.assign({}, REQUEST, { target: 'bg.png' }))));
    assert.equal(forgedStatus.status, 'blocked');
    forgedStatus.status = 'reviewable';
    forgedStatus.blockers = [];
    stale = await unchanged('status dipalsukan', () => fx.svc.applyReplaceReference(forgedStatus), 'stale', 'RENCANA_BASI');
    assert.ok(reasonCodes(stale).includes('RENCANA_TIDAK_UTUH'));

    // Rename/pindah media: belum didukung, tidak ada yang dipindah.
    const renameRequest = { novelTitle: 'Novel', operation: 'rename', source: 'bg.png', target: 'baru.png' };
    await unchanged('preview rename', () => fx.svc.previewReplaceReference(renameRequest), 'rejected', 'OPERASI_BELUM_DIDUKUNG');
    const renamePlan = await createAssetReferencePlanService({ visualNovelsRoot: fx.ws.akar }).preview(renameRequest);
    assert.equal(renamePlan.success, true);
    await unchanged('apply rename', () => fx.svc.applyReplaceReference(renamePlan), 'rejected', 'OPERASI_BELUM_DIDUKUNG');
    const asReplace = JSON.parse(JSON.stringify(renamePlan));
    asReplace.operation = 'replace-reference';
    await unchanged('rename menyamar', () => fx.svc.applyReplaceReference(asReplace), 'rejected', 'OPERASI_BELUM_DIDUKUNG');
    assert.equal(fs.existsSync(fx.dir('Novel/baru.png')), false);

    // No-op: aset sama, atau aset tanpa rujukan di field yang didukung.
    fs.writeFileSync(fx.dir('Novel/sisa.png'), PNG);
    for (const request of [
        Object.assign({}, REQUEST, { target: 'bg.png' }),
        Object.assign({}, REQUEST, { source: 'sisa.png', target: 'lain.png' })
    ]) {
        const noop = await fx.svc.previewReplaceReference(request);
        assert.ok(noop.blockers.some(item => item.code === 'TIDAK_ADA_PERUBAHAN'), JSON.stringify(noop.blockers));
        await unchanged('no-op ' + request.target, () => fx.svc.applyReplaceReference(noop), 'blocked', 'RENCANA_TERTAHAN');
    }

    // url() CSS menahan rencana; CSS tidak pernah jadi target tulis.
    fs.writeFileSync(fx.dir('Novel/Bab 1/theme.css'), '.latar { background: url(../bg.png); }\n');
    const cssPlan = await fx.svc.previewReplaceReference(REQUEST);
    assert.ok(cssPlan.blockers.some(item => item.code === 'REFERENSI_CSS'));
    await unchanged('CSS', () => fx.svc.applyReplaceReference(cssPlan), 'blocked', 'RENCANA_TERTAHAN');
    fs.rmSync(fx.dir('Novel/Bab 1/theme.css'));

    // Chapter junction ke novel lain menahan rencana; Novel2 tidak tersentuh.
    makeJunction(fx.dir('Novel2/Bab 1'), fx.dir('Novel/Bab 9'));
    const junctionPlan = await fx.svc.previewReplaceReference(REQUEST);
    assert.equal(junctionPlan.status, 'blocked');
    await unchanged('chapter junction', () => fx.svc.applyReplaceReference(junctionPlan), 'blocked', 'RENCANA_TERTAHAN');
    fs.unlinkSync(fx.dir('Novel/Bab 9'));

    // Novel alias di dalam akar memakai kunci pemiliknya: lock Novel menahan alias.
    makeJunction(fx.dir('Novel'), fx.dir('Alias'));
    const aliasPlan = await fx.plan(Object.assign({}, REQUEST, { novelTitle: 'Alias' }));
    const held = fx.k.acquireNovel(fx.novelKey('Novel'));
    const aliasBefore = fx.tree();
    const aliasRefused = await fx.svc.applyReplaceReference(aliasPlan);
    assert.equal(aliasRefused.code, 'NOVEL_SEDANG_DIPAKAI', JSON.stringify(aliasRefused));
    assert.deepEqual(fx.tree(), aliasBefore);
    held.release();
    assert.equal(fx.k.isNovelBusy(fx.novelKey('Novel')), false);
    fs.unlinkSync(fx.dir('Alias'));

    // Novel alias ke luar akar, judul traversal, dan judul bukan teks.
    const outside = path.join(path.dirname(fx.ws.akar), 'luar-akar');
    seedNovel(outside, 'Novel');
    makeJunction(path.join(outside, 'Novel'), fx.dir('Luar'));
    const outsideBefore = contents(outside);
    const outsideRefused = await fx.svc.previewReplaceReference(Object.assign({}, REQUEST, { novelTitle: 'Luar' }));
    assert.equal(outsideRefused.code, 'NOVEL_DI_LUAR_AKAR');
    const forgedOutside = JSON.parse(JSON.stringify(await fx.plan()));
    forgedOutside.request.novelTitle = 'Luar';
    await unchanged('novel luar akar', () => fx.svc.applyReplaceReference(forgedOutside), 'blocked', 'NOVEL_DI_LUAR_AKAR');
    for (const title of ['..', 'Novel/Bab 1', 42]) {
        const forged = JSON.parse(JSON.stringify(await fx.plan()));
        forged.request.novelTitle = title;
        await unchanged('judul ' + title, () => fx.svc.applyReplaceReference(forged), 'rejected', 'LOKASI_TIDAK_SAH');
    }
    assert.deepEqual(contents(outside), outsideBefore);
    fs.unlinkSync(fx.dir('Luar'));
    for (const bad of [null, {}, { success: true }, 'rencana']) {
        await unchanged('bentuk ' + JSON.stringify(bad), () => fx.svc.applyReplaceReference(bad), 'rejected', 'RENCANA_TIDAK_SAH');
    }
    assert.deepEqual(fx.artifacts(), []);

    // Sesudah semua penolakan, rencana segar tetap dapat diterapkan.
    await fx.commit();
});

// ============================================================================
// 3. LOCK DAN PENDING DUA ARAH
// ============================================================================

test('lock C3E menahan writer existing selama recheck, dan lock writer menahan C3E; novel lain jalan', async (t) => {
    const fx = setup(t);
    const real = createAssetReferencePlanService({ visualNovelsRoot: fx.ws.akar });
    let open;
    const gate = new Promise((resolve) => { open = resolve; });
    const gated = transactionModule.createAssetReferenceTransactions({
        coordinator: fx.k,
        planService: { preview: real.preview, recheck: async (plan) => { await gate; return real.recheck(plan); } },
        visualNovelsRoot: fx.ws.akar,
        artifactsRoot: path.join(path.dirname(fx.ws.akar), 'transaksi-aset-gerbang'),
        foreignArtifactRoots: [fx.ws.akarArtefak, fx.assetRoot]
    });

    const plan = await fx.plan();
    const before = fx.tree();
    const running = gated.applyReplaceReference(plan);
    assert.equal(fx.k.isNovelBusy(fx.novelKey('Novel')), true, 'Lease diambil sebelum recheck.');
    const script = await fx.saveScript('Novel', 'Bab 1');
    assert.ok(codes(script).includes('CHAPTER_SEDANG_DIPAKAI'), JSON.stringify(script));
    const side = await fx.saveScript('Novel', 'SideStories/Ekstra');
    assert.ok(codes(side).includes('CHAPTER_SEDANG_DIPAKAI'), JSON.stringify(side));
    assert.equal((await fx.storyDesc('Novel', 'Ditahan')).code, 'NOVEL_SEDANG_DIPAKAI');
    const second = await fx.svc.applyReplaceReference(plan);
    assert.equal(second.code, 'NOVEL_SEDANG_DIPAKAI', 'Klik kedua tidak memulai transaksi kedua.');
    assert.deepEqual(fx.tree(), before);
    assert.equal((await fx.storyDesc('Novel2', 'Bebas')).success, true);
    assert.equal((await fx.saveScript('Novel2', 'Bab 1')).success, true);
    open();
    const done = await running;
    assert.equal(done.state, 'committed', JSON.stringify(done));
    assert.equal(fx.k.isNovelBusy(fx.novelKey('Novel')), false);

    // Arah sebaliknya: lock chapter writer menahan C3E tanpa menulis.
    const undo = gated.undoTransaction({ transactionId: done.transactionId, undoToken: done.undoToken });
    assert.equal(undo.state, 'committed', JSON.stringify(undo));
    const lease = fx.k.acquire(fx.chapterKey('Novel/Bab 2'));
    const blocked = await fx.svc.applyReplaceReference(await fx.plan());
    assert.equal(blocked.state, 'blocked');
    assert.equal(blocked.code, 'NOVEL_SEDANG_DIPAKAI');
    assert.deepEqual(fx.tree(), before);
    lease.release();
    assert.equal((await fx.svc.applyReplaceReference(await fx.plan())).state, 'committed');
});

test('transaksi rename tertunda menahan C3E di novelnya; C3E tertunda menahan writer naskah, metadata, rename, dan dirinya', async (t) => {
    let failRenameReceipt = true;
    const renameFs = Object.assign({}, fs, {
        openSync(target, ...rest) {
            if (failRenameReceipt && String(target).includes('.receipt.json.')) {
                throw Object.assign(new Error('Receipt rename sengaja gagal.'), { code: 'EIO' });
            }
            return fs.openSync(target, ...rest);
        }
    });
    let failAssetReceipt = false;
    const assetFs = Object.assign({}, fs, {
        openSync(target, ...rest) {
            if (failAssetReceipt && path.basename(String(target)).startsWith('.receipt.json.')) {
                throw Object.assign(new Error('Receipt aset sengaja gagal.'), { code: 'EIO' });
            }
            return fs.openSync(target, ...rest);
        }
    });
    const fx = setup(t, { workspace: { fsImpl: renameFs }, fsImpl: assetFs });
    fs.writeFileSync(fx.dir('Novel/Bab 2/script.json'), JSON.stringify([
        { type: 'label', name: 'Lama' },
        { type: 'dialogue', text: 'Dua', charSprites: [{ src: '../bg.png', posisi: 'kiri' }, { src: '../alt.png' }] }
    ], null, 2));

    // Rename tertunda di Novel/Bab 2 menahan transaksi aset Novel, bukan Novel2.
    const executor = fx.ws.renameExecutor;
    const snapshot = executor.readChapterSnapshot({ storyTitle: 'Novel', chapter: 'Bab 2' });
    const prepared = executor.prepareRenameTransaction({
        snapshot: snapshot.snapshot, selection: { kind: 'label', index: 0, name: 'Lama' }, newName: 'Baru'
    });
    assert.equal(executor.applyRenameTransaction(prepared.transaction).state, 'perlu-recovery');
    failRenameReceipt = false;
    const renameId = prepared.transaction.transactionId;
    const before = fx.tree();
    const held = await fx.svc.applyReplaceReference(await fx.plan());
    assert.equal(held.state, 'blocked', JSON.stringify(held));
    assert.equal(held.code, 'NOVEL_MENUNGGU_RECOVERY');
    assert.deepEqual(held.pending, [renameId]);
    assert.deepEqual(fx.tree(), before);
    assert.equal((await fx.svc.applyReplaceReference(await fx.plan(Object.assign({}, REQUEST, { novelTitle: 'Novel2' })))).state,
        'committed');
    assert.equal(executor.recoverTransaction(renameId).ok, true);
    const renamedBack = fx.tree();

    // Transaksi aset yang receipt-nya gagal: tertunda, semua dokumen kandidat.
    failAssetReceipt = true;
    const pendingResult = await fx.svc.applyReplaceReference(await fx.plan());
    failAssetReceipt = false;
    assert.equal(pendingResult.state, 'needs-recovery', JSON.stringify(pendingResult));
    assert.equal(pendingResult.code, 'COMMIT_TIDAK_TERCATAT');
    const id = pendingResult.transactionId;
    const discovery = fx.svc.findPendingTransactions();
    assert.equal(discovery.ok, true);
    assert.deepEqual(discovery.transactions.map(item => item.chapterKey).sort(), [
        fx.novelKey('Novel'), fx.chapterKey('Novel/Bab 1'), fx.chapterKey('Novel/Bab 2'), fx.chapterKey('Novel/SideStories/Ekstra')
    ].sort());
    assert.ok(discovery.transactions.every(item => item.transactionId === id && item.kind === 'asset-reference'
        && item.state === 'fully-applied' && item.stateKnown === true));
    const partial = fx.tree();

    const script = await fx.saveScript('Novel', 'Bab 1');
    assert.ok(codes(script).includes('CHAPTER_MENUNGGU_RECOVERY') && script.message.includes(id), JSON.stringify(script));
    const reader = await fx.call('get-script-content', { storyTitle: 'Novel', chapterName: 'SideStories/Ekstra' });
    assert.equal(reader.success, false, 'Pembaca editor tidak menyajikan dokumen yang menunggu pemulihan.');
    const meta = await fx.storyDesc('Novel', 'Ditahan');
    assert.equal(meta.code, 'NOVEL_MENUNGGU_RECOVERY');
    assert.ok(meta.message.includes(id));
    const symbols = await fx.ws.daftarSimbol('Novel', 'Bab 2');
    assert.equal(symbols.chapter.blocked, true, 'Preview rename melihat transaksi aset tertunda.');
    assert.ok(symbols.issues.some(item => item.code === 'CHAPTER_MENUNGGU_RECOVERY' && item.pending.includes(id)));
    const otherPlan = await fx.plan(Object.assign({}, REQUEST, { source: 'alt.png', target: 'lain.png' }));
    const own = await fx.svc.applyReplaceReference(otherPlan);
    assert.equal(own.code, 'NOVEL_MENUNGGU_RECOVERY');
    assert.deepEqual(own.pending, [id]);
    assert.deepEqual(fx.tree(), partial);
    assert.equal((await fx.storyDesc('Novel2', 'Novel lain jalan')).success, true);
    assert.equal((await fx.saveScript('Novel2', 'Bab 1')).success, true);

    // Lock pemegang lain menahan recovery; sesudah lepas, recovery tidak menunggu dirinya sendiri.
    const lease = fx.k.acquire(fx.chapterKey('Novel/Bab 1'));
    assert.equal(fx.svc.recoverTransaction(id).code, 'NOVEL_SEDANG_DIPAKAI');
    lease.release();
    assert.deepEqual(fx.tree(), partial);
    const recovered = fx.svc.recoverTransaction(id);
    assert.equal(recovered.state, 'recovered', JSON.stringify(recovered));
    assert.deepEqual(recovered.restored.sort(), CHANGED_DOCUMENTS.slice().sort());
    assert.deepEqual(fx.tree(), renamedBack);
    assert.equal(fx.svc.findPendingTransactions().transactions.length, 0);
    assert.equal((await fx.storyDesc('Novel', 'Sesudah pulih')).success, true);
    assert.equal((await fx.saveScript('Novel', 'Bab 1')).success, true);
});

test('discovery yang tidak dapat dipastikan menahan semua novel; lease lepas sesudah error', async (t) => {
    const fx = setup(t);
    const refusedEverywhere = async (label) => {
        const before = { a: fx.tree(), b: fx.tree('Novel2') };
        assert.equal((await fx.storyDesc('Novel2', 'X')).code, 'ARTEFAK_TIDAK_DAPAT_DIPERIKSA', label);
        assert.ok(codes(await fx.saveScript('Novel2', 'Bab 1')).includes('ARTEFAK_TIDAK_DAPAT_DIPERIKSA'), label);
        const applied = await fx.svc.applyReplaceReference(await fx.plan(Object.assign({}, REQUEST, { novelTitle: 'Novel2' })));
        assert.equal(applied.code, 'ARTEFAK_TIDAK_DAPAT_DIPERIKSA', label);
        assert.deepEqual({ a: fx.tree(), b: fx.tree('Novel2') }, before, label);
    };
    fs.mkdirSync(fx.assetRoot, { recursive: true });

    fs.writeFileSync(path.join(fx.assetRoot, 'catatan-asing.txt'), 'bukan transaksi');
    const foreign = fx.svc.findPendingTransactions();
    assert.equal(foreign.ok, false);
    assert.equal(foreign.failuresScoped, false);
    await refusedEverywhere('entri asing');
    fs.rmSync(path.join(fx.assetRoot, 'catatan-asing.txt'));

    const orphan = path.join(fx.assetRoot, 'ar_tanpa_jurnal');
    fs.mkdirSync(orphan);
    fs.writeFileSync(path.join(orphan, 'backup-0000.bin'), 'isi lama');
    const noJournal = fx.svc.findPendingTransactions();
    assert.deepEqual(noJournal.transactions.map(item => [item.chapterKey, item.stateKnown]), [[null, false]]);
    await refusedEverywhere('folder tanpa jurnal');
    assert.equal(fx.svc.recoverTransaction('ar_tanpa_jurnal').state, 'unknown');
    assert.ok(fs.existsSync(path.join(orphan, 'backup-0000.bin')), 'Artefak tak dikenal tidak dihapus.');
    fs.rmSync(orphan, { recursive: true });

    // Folder transaksi kosong = persiapan yang gagal sebelum jurnal; tidak menahan.
    fs.mkdirSync(path.join(fx.assetRoot, 'ar_kosong'));
    assert.deepEqual(fx.svc.findPendingTransactions().transactions, []);
    fs.rmdirSync(path.join(fx.assetRoot, 'ar_kosong'));

    // Error di tengah recheck dan saat folder artefak dibuat: lease tetap lepas.
    const real = createAssetReferencePlanService({ visualNovelsRoot: fx.ws.akar });
    const throwing = transactionModule.createAssetReferenceTransactions({
        coordinator: fx.k,
        planService: { preview: real.preview, recheck: async () => { throw new Error('recheck sengaja gagal'); } },
        visualNovelsRoot: fx.ws.akar,
        artifactsRoot: path.join(path.dirname(fx.ws.akar), 'transaksi-aset-lempar')
    });
    await assert.rejects(throwing.applyReplaceReference(await fx.plan()), /recheck sengaja gagal/);
    assert.equal(fx.k.isNovelBusy(fx.novelKey('Novel')), false);
    const lockedRoot = path.join(path.dirname(fx.ws.akar), 'transaksi-aset-terkunci');
    const mkdirFails = transactionModule.createAssetReferenceTransactions({
        coordinator: fx.k, planService: real, visualNovelsRoot: fx.ws.akar, artifactsRoot: lockedRoot,
        fsImpl: Object.assign({}, fs, {
            mkdirSync(target, ...rest) {
                if (path.resolve(String(target)).startsWith(lockedRoot)) {
                    throw Object.assign(new Error('akses ditolak'), { code: 'EACCES' });
                }
                return fs.mkdirSync(target, ...rest);
            }
        })
    });
    const before = fx.tree();
    const failed = await mkdirFails.applyReplaceReference(await fx.plan());
    assert.equal(failed.state, 'blocked');
    assert.equal(failed.code, 'PERSIAPAN_GAGAL');
    assert.deepEqual(fx.tree(), before);
    assert.equal(fx.k.isNovelBusy(fx.novelKey('Novel')), false);
    assert.equal((await fx.storyDesc('Novel', 'Tetap bisa')).success, true);
});

test('R1: pending aset menahan apply rename, restore, dan identitas di chapter yang sama tanpa byte berubah; novel/chapter lain dan recovery sendiri jalan', async (t) => {
    let failAssetReceipt = false;
    const assetFs = Object.assign({}, fs, {
        openSync(target, ...rest) {
            if (failAssetReceipt && path.basename(String(target)).startsWith('.receipt.json.')) {
                throw Object.assign(new Error('Receipt aset sengaja gagal.'), { code: 'EIO' });
            }
            return fs.openSync(target, ...rest);
        }
    });
    let renameFault = null;
    let faultDir = null;
    let targetRenames = 0;
    const renameFs = Object.assign({}, fs, {
        openSync(target, ...rest) {
            if (renameFault === 'receipt' && path.basename(String(target)).startsWith('.receipt.json.')) {
                throw Object.assign(new Error('Receipt rename sengaja gagal.'), { code: 'EIO' });
            }
            return fs.openSync(target, ...rest);
        },
        renameSync(from, to) {
            if (renameFault === 'second-target' && path.dirname(path.resolve(String(to))) === faultDir && ++targetRenames === 2) {
                throw Object.assign(new Error('Ganti dokumen kedua sengaja gagal.'), { code: 'EPERM' });
            }
            return fs.renameSync(from, to);
        }
    });
    const fx = setup(t, { workspace: { fsImpl: renameFs }, fsImpl: assetFs });
    const executor = fx.ws.renameExecutor;
    const withLabel = (relative) => {
        const file = fx.dir(relative);
        const body = JSON.parse(fs.readFileSync(file, 'utf8'));
        body.unshift({ type: 'label', name: 'Lama' });
        fs.writeFileSync(file, JSON.stringify(body, null, 2));
    };
    withLabel('Novel/Bab 2/script.json');
    withLabel('Novel2/Bab 2/script.json');
    fs.mkdirSync(fx.dir('Novel/Bab 3'));
    const bab3 = [{ type: 'label', name: 'Lama' }, { type: 'dialogue', text: 'Tiga' }];
    fs.writeFileSync(fx.dir('Novel/Bab 3/script.json'), JSON.stringify(bab3, null, 2));
    fs.writeFileSync(fx.dir('Novel/Bab 3/script.en.json'), JSON.stringify(bab3, null, 2));
    const prepareRename = (novel, chapter, name, newName) => {
        const snapshot = executor.readChapterSnapshot({ storyTitle: novel, chapter });
        assert.equal(snapshot.ok, true, JSON.stringify(snapshot.issues));
        const prepared = executor.prepareRenameTransaction({
            snapshot: snapshot.snapshot, selection: { kind: 'label', index: 0, name }, newName
        });
        assert.equal(prepared.ok, true, JSON.stringify(prepared.issues));
        return prepared.transaction;
    };
    const renameArtifacts = () => (fs.existsSync(fx.ws.akarArtefak) ? contents(fx.ws.akarArtefak) : {});

    // Bahan yang disiapkan SEBELUM transaksi aset tertunda: rename yang sudah committed
    // beserta pembaliknya (restore), dan transaksi identitas chapter yang sama.
    const first = prepareRename('Novel', 'Bab 2', 'Lama', 'Baru');
    assert.equal(executor.applyRenameTransaction(first).state, 'committed');
    const restore = executor.prepareRestoreTransaction({ sourceTransactionId: first.transactionId });
    assert.equal(restore.ok, true, JSON.stringify(restore.issues));
    const identitySetup = createIdentitySetupTransactions({
        identityReader: createIdentitySetupReader({ visualNovelsRoot: fx.ws.akar, coordinator: fx.k }),
        renameExecutor: executor
    });
    const identity = identitySetup.prepareReview({ storyTitle: 'Novel', chapter: 'Bab 2', canonicalKey: fx.chapterKey('Novel/Bab 2') });
    assert.equal(identity.ok, true, JSON.stringify(identity.issues));
    assert.ok(identity.transaction, 'Prasyarat: chapter ini memang punya identitas yang perlu disiapkan.');

    failAssetReceipt = true;
    const pending = await fx.svc.applyReplaceReference(await fx.plan());
    failAssetReceipt = false;
    assert.equal(pending.state, 'needs-recovery', JSON.stringify(pending));
    const assetId = pending.transactionId;

    // Skenario probe reviewer: rename yang disiapkan sesudah transaksi aset tertunda.
    const late = prepareRename('Novel', 'Bab 2', 'Baru', 'Lagi');
    const before = fx.tree();
    const renameBefore = renameArtifacts();
    for (const [label, apply] of [
        ['rename', () => executor.applyRenameTransaction(late)],
        ['restore', () => executor.applyRenameTransaction(restore.transaction)],
        ['identitas', () => executor.applyIdentityTransaction(identity.transaction)]
    ]) {
        const refused = apply();
        assert.equal(refused.ok, false, label + ': ' + JSON.stringify(refused));
        assert.equal(refused.state, 'ditolak', label);
        const held = refused.issues.find(item => item.code === 'CHAPTER_MENUNGGU_RECOVERY');
        assert.ok(held && held.pending.includes(assetId), label + ': ' + JSON.stringify(refused.issues));
        assert.deepEqual(fx.tree(), before, label + ': tidak ada byte yang berubah.');
        assert.deepEqual(renameArtifacts(), renameBefore, label + ': tidak ada artefak rename baru.');
        assert.equal(fx.k.isBusy(fx.chapterKey('Novel/Bab 2')), false, label + ': lock tidak tertinggal.');
    }

    // Kontrol: novel lain, dan chapter novel ini yang tidak disentuh transaksi aset, jalan.
    assert.equal(executor.applyRenameTransaction(prepareRename('Novel2', 'Bab 2', 'Lama', 'Baru')).state, 'committed');
    assert.equal(JSON.parse(fs.readFileSync(fx.dir('Novel2/Bab 2/script.json'), 'utf8'))[0].name, 'Baru');
    const bab3Rename = prepareRename('Novel', 'Bab 3', 'Lama', 'Baru');
    assert.equal(executor.applyRenameTransaction(bab3Rename).state, 'committed');

    // Discovery aset yang tidak dapat dipastikan menahan apply rename di mana pun.
    const novel2Ticket = prepareRename('Novel2', 'Bab 2', 'Baru', 'Lagi');
    const novel2Before = fx.tree('Novel2');
    fs.writeFileSync(path.join(fx.assetRoot, 'catatan-asing.txt'), 'bukan transaksi');
    let unknown = executor.applyRenameTransaction(novel2Ticket);
    assert.ok(codes(unknown).includes('ARTEFAK_TIDAK_DAPAT_DIPERIKSA'), JSON.stringify(unknown.issues));
    fs.rmSync(path.join(fx.assetRoot, 'catatan-asing.txt'));
    fs.mkdirSync(path.join(fx.assetRoot, 'ar_tanpa_jurnal'));
    fs.writeFileSync(path.join(fx.assetRoot, 'ar_tanpa_jurnal', 'backup-0000.bin'), 'isi lama');
    unknown = executor.applyRenameTransaction(novel2Ticket);
    assert.ok(codes(unknown).includes('ARTEFAK_TIDAK_DAPAT_DIPERIKSA'), JSON.stringify(unknown.issues));
    assert.deepEqual(fx.tree('Novel2'), novel2Before);
    fs.rmSync(path.join(fx.assetRoot, 'ar_tanpa_jurnal'), { recursive: true });
    assert.equal(executor.applyRenameTransaction(novel2Ticket).state, 'committed', 'Tiket yang ditahan tetap dapat dipakai.');

    // Recovery transaksi aset sendiri tidak menunggu dirinya, lalu pintu yang tadi ditahan terbuka.
    const recovered = fx.svc.recoverTransaction(assetId);
    assert.equal(recovered.state, 'recovered', JSON.stringify(recovered));
    assert.equal(executor.applyRenameTransaction(restore.transaction).state, 'committed',
        'Restore yang disiapkan sebelum pending diterapkan sesudah recovery.');
    assert.equal(JSON.parse(fs.readFileSync(fx.dir('Novel/Bab 2/script.json'), 'utf8'))[0].name, 'Lama');
    assert.notEqual(executor.applyRenameTransaction(late).state, 'committed', 'Tiket dari isi kandidat sudah basi.');

    // Recovery rename eksplisit: transaksinya sendiri dikecualikan; transaksi lain di
    // chapter yang sama dan discovery aset yang tidak pasti tetap menahan.
    faultDir = path.resolve(fx.dir('Novel/Bab 3'));
    renameFault = 'receipt';
    const stuck = prepareRename('Novel', 'Bab 3', 'Baru', 'Lagi');
    assert.equal(executor.applyRenameTransaction(stuck).state, 'perlu-recovery');
    renameFault = null;
    const stuckDir = path.join(fx.ws.akarArtefak, stuck.transactionId);
    const twinId = stuck.transactionId + '_kembar';
    const twinDir = path.join(fx.ws.akarArtefak, twinId);
    fs.cpSync(stuckDir, twinDir, { recursive: true });
    const twin = JSON.parse(fs.readFileSync(path.join(twinDir, 'journal.json'), 'utf8'));
    twin.transactionId = twinId;
    twin.documents.forEach((doc) => { doc.backup = path.join(twinDir, path.basename(doc.backup)); });
    fs.writeFileSync(path.join(twinDir, 'journal.json'), JSON.stringify(twin, null, 2));
    const stuckTree = fx.tree();
    const blockedByTwin = executor.recoverTransaction(stuck.transactionId);
    assert.equal(blockedByTwin.ok, false, JSON.stringify(blockedByTwin));
    const twinIssue = blockedByTwin.issues.find(item => item.code === 'CHAPTER_MENUNGGU_RECOVERY');
    assert.deepEqual(twinIssue && twinIssue.pending, [twinId], JSON.stringify(blockedByTwin.issues));
    fs.rmSync(twinDir, { recursive: true });
    fs.mkdirSync(path.join(fx.assetRoot, 'ar_tanpa_jurnal'));
    fs.writeFileSync(path.join(fx.assetRoot, 'ar_tanpa_jurnal', 'backup-0000.bin'), 'isi lama');
    const blockedByUnknown = executor.recoverTransaction(stuck.transactionId);
    assert.ok(codes(blockedByUnknown).includes('ARTEFAK_TIDAK_DAPAT_DIPERIKSA'), JSON.stringify(blockedByUnknown.issues));
    assert.deepEqual(fx.tree(), stuckTree, 'Recovery yang ditahan tidak menulis.');
    fs.rmSync(path.join(fx.assetRoot, 'ar_tanpa_jurnal'), { recursive: true });
    const own = executor.recoverTransaction(stuck.transactionId);
    assert.equal(own.ok, true, JSON.stringify(own.issues));
    assert.equal(JSON.parse(fs.readFileSync(fx.dir('Novel/Bab 3/script.json'), 'utf8'))[0].name, 'Baru');

    // Pemulihan langsung sesudah apply gagal berjalan di bawah lock apply, tanpa menunggu dirinya.
    renameFault = 'second-target';
    targetRenames = 0;
    const bab3Before = contents(fx.dir('Novel/Bab 3'));
    const rolledBack = executor.applyRenameTransaction(prepareRename('Novel', 'Bab 3', 'Baru', 'Lagi'));
    renameFault = null;
    assert.equal(rolledBack.state, 'dipulihkan', JSON.stringify(rolledBack.issues));
    assert.deepEqual(contents(fx.dir('Novel/Bab 3')), bab3Before);
    assert.deepEqual(executor.findPendingTransactions().transactions, []);
    assert.deepEqual(fx.svc.findPendingTransactions().transactions, []);
});

// ============================================================================
// 4. KEGAGALAN DI TENGAH DAN PEMULIHAN
// ============================================================================

test('kegagalan sebelum jurnal siap, sesudah sebagian dokumen, dan sebelum receipt dipulihkan tanpa menebak sukses', async (t) => {
    let rule = null;
    let targetRenames = 0;
    const faultyFs = Object.assign({}, fs, {
        openSync(target, ...rest) {
            if (rule && rule.open && rule.open(path.basename(String(target)))) {
                throw Object.assign(new Error('tulis sengaja gagal'), { code: 'EIO' });
            }
            return fs.openSync(target, ...rest);
        },
        renameSync(from, to) {
            if (rule && rule.target && path.resolve(String(to)).startsWith(novelsPrefix)) {
                targetRenames++;
                if (rule.target(targetRenames)) throw Object.assign(new Error('ganti sengaja gagal'), { code: 'EPERM' });
            }
            return fs.renameSync(from, to);
        }
    });
    const fx = setup(t, { fsImpl: faultyFs });
    const novelsPrefix = path.resolve(fx.ws.akar) + path.sep;
    const original = fx.tree();
    const run = async (label, nextRule) => {
        rule = nextRule;
        targetRenames = 0;
        const result = await fx.svc.applyReplaceReference(await fx.plan());
        rule = null;
        assert.equal(fx.k.isNovelBusy(fx.novelKey('Novel')), false, label + ': lease dilepas.');
        return result;
    };

    // Jurnal pertama gagal: tidak ada artefak yang tertinggal, tidak ada yang tertunda.
    let result = await run('jurnal', { open: name => name.startsWith('.journal.json.') });
    assert.equal(result.state, 'rolled-back', JSON.stringify(result));
    assert.equal(result.code, 'PERSIAPAN_GAGAL');
    assert.equal(fs.existsSync(path.join(fx.assetRoot, result.transactionId)), false);
    assert.deepEqual(fx.tree(), original);

    // Backup kedua gagal (jurnal "preparing"): dokumen tidak disentuh, catatan pemulihan terminal.
    result = await run('backup', { open: name => name.startsWith('.backup-0001.bin.') });
    assert.equal(result.state, 'rolled-back', JSON.stringify(result));
    assert.equal(result.written, 0);
    assert.deepEqual(fx.tree(), original);
    assert.ok(fs.existsSync(path.join(fx.assetRoot, result.transactionId, 'recovery.json')));
    assert.equal(fx.svc.inspectTransaction(result.transactionId).state, 'recovered');

    // Dokumen kedua gagal diganti: yang pertama dikembalikan dari backup.
    result = await run('dokumen kedua', { target: count => count === 2 });
    assert.equal(result.state, 'rolled-back', JSON.stringify(result));
    assert.equal(result.written, 1);
    assert.deepEqual(fx.tree(), original);
    assert.deepEqual(fx.svc.findPendingTransactions().transactions, []);

    // Dokumen kedua gagal DAN pemulihan langsung gagal: tertunda, dipulihkan instance baru.
    result = await run('pemulihan langsung gagal', { target: count => count >= 2 });
    assert.equal(result.state, 'needs-recovery', JSON.stringify(result));
    const partialId = result.transactionId;
    assert.equal(fx.svc.inspectTransaction(partialId).state, 'partially-applied');
    assert.notDeepEqual(fx.tree(), original);
    const second = fx.restart();
    const found = second.svc.findPendingTransactions().transactions;
    assert.ok(found.length > 0 && found.every(item => item.transactionId === partialId && item.state === 'partially-applied'));
    assert.equal((await second.storyDesc('Novel', 'Ditahan')).code, 'NOVEL_MENUNGGU_RECOVERY');
    const recoveredPartial = second.svc.recoverTransaction(partialId);
    assert.equal(recoveredPartial.state, 'recovered', JSON.stringify(recoveredPartial));
    assert.deepEqual(recoveredPartial.restored, ['novel-meta.json']);
    assert.deepEqual(fx.tree(), original);

    // Receipt gagal: semua dokumen sudah kandidat, tapi itu bukan sukses.
    result = await run('receipt', { open: name => name.startsWith('.receipt.json.') });
    assert.equal(result.state, 'needs-recovery', JSON.stringify(result));
    assert.equal(fx.svc.inspectTransaction(result.transactionId).state, 'fully-applied');
    const third = fx.restart();
    const recovered = third.svc.recoverTransaction(result.transactionId);
    assert.equal(recovered.state, 'recovered', JSON.stringify(recovered));
    assert.deepEqual(fx.tree(), original);
    assert.equal(third.svc.recoverTransaction(result.transactionId).terminal, true, 'Recovery kedua tidak menulis lagi.');
    assert.deepEqual(fx.tree(), original);
    assert.deepEqual(third.svc.findPendingTransactions().transactions, []);
});

test('proses mati di empat titik lalu instance baru memulihkan dari disk; receipt yang sempat tersimpan dihormati', async (t) => {
    const child = path.join(__dirname, 'helpers', 'asset-reference-kill-child.cjs');
    for (const point of ['backup', 'target', 'receipt', 'committed']) {
        await t.test(point, async (st) => {
            const fx = setup(st);
            const original = fx.tree();
            const originalDocs = readDocuments(fx);
            const outcome = spawnSync(process.execPath, [child, fx.ws.akar, fx.ws.akarArtefak, fx.assetRoot, point],
                { encoding: 'utf8' });
            assert.ok(![0, 2, 3, 4].includes(outcome.status), 'Anak proses harus mati di titik ' + point + ': ' +
                outcome.status + ' ' + (outcome.stderr || ''));
            const id = 'ar_anak_' + point;
            const artifactDir = path.join(fx.assetRoot, id);
            assert.ok(fs.existsSync(path.join(artifactDir, 'journal.json')));

            const fresh = fx.restart();
            const pending = fresh.svc.findPendingTransactions().transactions;
            if (point === 'committed') {
                assert.deepEqual(pending, [], 'Receipt sah = selesai, walau penanda jurnal tertinggal.');
                assert.equal(JSON.parse(fs.readFileSync(path.join(artifactDir, 'journal.json'), 'utf8')).state, 'applying');
                assert.deepEqual(readDocuments(fx), expectedAfter(originalDocs));
                const again = fresh.svc.recoverTransaction(id);
                assert.equal(again.state, 'committed');
                assert.deepEqual(again.restored, []);
                assert.deepEqual(readDocuments(fx), expectedAfter(originalDocs));
                return;
            }
            const expectedState = { backup: 'not-applied', target: 'partially-applied', receipt: 'fully-applied' }[point];
            assert.ok(pending.length > 0 && pending.every(item => item.transactionId === id && item.state === expectedState),
                JSON.stringify(pending));
            if (point === 'backup') assert.deepEqual(fx.tree(), original, 'Belum ada dokumen yang disentuh.');
            if (point === 'target') {
                const docs = readDocuments(fx);
                assert.deepEqual(docs['novel-meta.json'], expectedAfter(originalDocs)['novel-meta.json']);
                assert.deepEqual(docs['chapters.json'], expectedAfter(originalDocs)['chapters.json']);
                assert.deepEqual(docs['Bab 1/script.json'], originalDocs['Bab 1/script.json']);
            }
            if (point === 'receipt') assert.deepEqual(readDocuments(fx), expectedAfter(originalDocs));
            assert.ok(codes(await fresh.saveScript('Novel', 'Bab 1')).includes('CHAPTER_MENUNGGU_RECOVERY'));

            const recovered = fresh.svc.recoverTransaction(id);
            assert.equal(recovered.state, 'recovered', JSON.stringify(recovered));
            assert.deepEqual(fx.tree(), original);
            assert.ok(fs.existsSync(path.join(artifactDir, 'recovery.json')));
            assert.ok(fs.existsSync(path.join(artifactDir, 'backup-0000.bin')), 'Artefak dipertahankan sebagai riwayat.');
            assert.deepEqual(fresh.svc.findPendingTransactions().transactions, []);
            assert.equal((await fresh.saveScript('Novel', 'Bab 1')).success, true);
        });
    }
});

test('suntingan eksternal saat recovery ditahan sebagai konflik; artefak rusak dan path berbahaya tidak jadi instruksi menulis', async (t) => {
    let failReceipt = true;
    const fx = setup(t, { fsImpl: Object.assign({}, fs, {
        openSync(target, ...rest) {
            if (failReceipt && path.basename(String(target)).startsWith('.receipt.json.')) {
                throw Object.assign(new Error('receipt sengaja gagal'), { code: 'EIO' });
            }
            return fs.openSync(target, ...rest);
        }
    }) });
    const original = fx.tree();
    const originalDocs = readDocuments(fx);
    const pending = await fx.svc.applyReplaceReference(await fx.plan());
    failReceipt = false;
    assert.equal(pending.state, 'needs-recovery');
    const id = pending.transactionId;
    const dir = path.join(fx.assetRoot, id);
    const applied = fx.tree();
    const novel2 = fx.tree('Novel2');

    // Jurnal yang dirusak: pemilik tidak terbukti, semua novel ditahan, tidak ada yang ditulis.
    const journalPath = path.join(dir, 'journal.json');
    const journalText = fs.readFileSync(journalPath, 'utf8');
    const tampers = {
        'chapter traversal': (j) => { j.documents[2].chapter = '../Novel2/Bab 1'; },
        'dokumen bukan peran': (j) => { j.documents[2].document = 'Bab 1/catatan.json'; },
        'peran CSS': (j) => { j.documents[2].role = 'theme'; },
        'bahasa tidak sah': (j) => { j.documents[3].language = 'EN'; j.documents[3].document = 'Bab 1/script.EN.json'; },
        'dokumen ganda': (j) => { j.documents[1] = JSON.parse(JSON.stringify(j.documents[0])); j.documents[1].backup = 'backup-0001.bin'; },
        'backup bukan miliknya': (j) => { j.documents[0].backup = '../ar_lain/backup-0000.bin'; },
        'pointer bebas': (j) => { j.documents[0].changes[0].pointer = ['__proto__']; },
        'owner lain': (j) => { j.documents[2].ownerKey = j.novel.canonicalKey; },
        'novel lain': (j) => { j.novel.title = 'Novel2'; },
        'field asing': (j) => { j.perintah = 'tulis'; },
        'versi baru': (j) => { j.formatVersion = 2; },
        'jenis rename': (j) => { j.kind = 'rename'; },
        'id lain': (j) => { j.transactionId = 'ar_lain'; }
    };
    for (const [label, tamper] of Object.entries(tampers)) {
        const journal = JSON.parse(journalText);
        tamper(journal);
        fs.writeFileSync(journalPath, JSON.stringify(journal, null, 2));
        const inspection = fx.svc.inspectTransaction(id);
        assert.equal(inspection.ok, false, label);
        assert.equal(inspection.ownerKeys, null, label);
        assert.deepEqual(fx.svc.findPendingTransactions().transactions.map(item => item.chapterKey), [null], label);
        const refused = fx.svc.recoverTransaction(id);
        assert.equal(refused.state, 'unknown', label + ': ' + JSON.stringify(refused));
        assert.equal((await fx.storyDesc('Novel2', 'X')).code, 'ARTEFAK_TIDAK_DAPAT_DIPERIKSA', label);
        assert.deepEqual(fx.tree(), applied, label);
        assert.deepEqual(fx.tree('Novel2'), novel2, label);
    }
    fs.writeFileSync(journalPath, 'x'.repeat(transactionModule.LIMITS.artifactBytes + 1));
    assert.equal(fx.svc.recoverTransaction(id).state, 'unknown', 'Jurnal kebesaran ditolak sebelum di-parse.');
    fs.writeFileSync(journalPath, '{ rusak');
    assert.equal(fx.svc.recoverTransaction(id).state, 'unknown');
    fs.writeFileSync(journalPath, journalText);
    assert.deepEqual(fx.tree(), applied);

    // Backup yang tidak cocok: tidak satu pun dokumen dikembalikan.
    const backup = path.join(dir, 'backup-0002.bin');
    const backupBytes = fs.readFileSync(backup);
    fs.writeFileSync(backup, Buffer.concat([backupBytes, Buffer.from(' ')]));
    const badBackup = fx.svc.recoverTransaction(id);
    assert.equal(badBackup.code, 'BACKUP_TIDAK_DAPAT_DIPAKAI', JSON.stringify(badBackup));
    assert.deepEqual(fx.tree(), applied);
    fs.writeFileSync(backup, backupBytes);

    // Catatan pemulihan palsu bukan bukti selesai; yang tertahan cuma novel pemiliknya.
    fs.writeFileSync(path.join(dir, 'recovery.json'), JSON.stringify({ format: 'vn-asset-reference-recovery', transactionId: id }));
    const forged = fx.svc.findPendingTransactions();
    assert.ok(forged.transactions.length > 0 && forged.transactions.every(item => item.stateKnown === false && item.chapterKey));
    assert.equal((await fx.storyDesc('Novel', 'X')).code, 'ARTEFAK_TIDAK_DAPAT_DIPERIKSA');
    assert.equal((await fx.storyDesc('Novel2', 'Novel lain jalan')).success, true);
    fs.rmSync(path.join(dir, 'recovery.json'));

    // Id transaksi berbahaya dan folder artefak berupa junction.
    for (const bad of ['..', '../' + id, 'ar_..', 'rn_' + id, 'ar_a/b', '', null, 42]) {
        const refused = fx.svc.recoverTransaction(bad);
        assert.equal(refused.ok, false, String(bad));
        assert.equal(refused.state, 'unknown', String(bad));
    }
    makeJunction(dir, path.join(fx.assetRoot, 'ar_junction'));
    assert.equal(fx.svc.recoverTransaction('ar_junction').state, 'unknown');
    assert.equal(fx.svc.findPendingTransactions().failuresScoped, false);
    fs.unlinkSync(path.join(fx.assetRoot, 'ar_junction'));
    assert.deepEqual(fx.tree(), applied);

    // Suntingan eksternal di satu dokumen: yang lain dipulihkan, suntingan itu ditahan sebagai konflik.
    const bab2 = fx.dir('Novel/Bab 2/script.json');
    const externallyEdited = JSON.parse(fs.readFileSync(bab2, 'utf8'));
    externallyEdited[1].text = 'Suntingan editor teks luar';
    fs.writeFileSync(bab2, JSON.stringify(externallyEdited, null, 2));
    const editedBytes = fs.readFileSync(bab2);
    const conflict = fx.svc.recoverTransaction(id);
    assert.equal(conflict.state, 'recovery-conflict', JSON.stringify(conflict));
    assert.deepEqual(conflict.conflicts, [{ document: 'Bab 2/script.json', state: 'other' }]);
    assert.deepEqual(conflict.restored.sort(), CHANGED_DOCUMENTS.filter(doc => doc !== 'Bab 2/script.json').sort());
    assert.deepEqual(fs.readFileSync(bab2), editedBytes, 'Suntingan eksternal tidak ditimpa.');
    const docs = readDocuments(fx);
    for (const document of CHANGED_DOCUMENTS.filter(doc => doc !== 'Bab 2/script.json')) {
        assert.deepEqual(docs[document], originalDocs[document], document);
    }
    assert.equal(fx.svc.inspectTransaction(id).state, 'conflict');
    assert.equal(JSON.parse(fs.readFileSync(journalPath, 'utf8')).state, 'needs-recovery');
    assert.ok(codes(await fx.saveScript('Novel', 'Bab 2')).includes('CHAPTER_MENUNGGU_RECOVERY'), 'Konflik tetap menahan.');
    assert.equal(fx.svc.recoverTransaction(id).state, 'recovery-conflict', 'Diulang pun tidak menimpa.');
    assert.deepEqual(fs.readFileSync(bab2), editedBytes);

    // Kreator memutuskan dokumennya kembali ke isi sebelum transaksi: recovery tuntas.
    fs.copyFileSync(path.join(dir, 'backup-0004.bin'), bab2);
    const done = fx.svc.recoverTransaction(id);
    assert.equal(done.state, 'recovered', JSON.stringify(done));
    assert.deepEqual(done.restored, []);
    assert.deepEqual(fx.tree(), original);
    assert.deepEqual(fx.svc.findPendingTransactions().transactions, []);
});

// ============================================================================
// 5. KOMPOSISI DAN BATAS AKTIVASI
// ============================================================================

test('adapter komposisi: akar artefak terpisah, satu sumber per koordinator, cuma dirakit index.js', async (t) => {
    const fx = setup(t);
    const services = { coordinator: fx.k, renameExecutor: fx.ws.renameExecutor };
    assert.throws(() => transactionModule.composeAssetReferenceTransactions({ chapterServices: services,
        artifactsRoot: path.join(path.dirname(fx.ws.akar), 'lain') }), /sudah punya layanan/);

    const another = buatWorkspaceNovel();
    t.after(() => another.bersihkan());
    const fresh = { coordinator: another.koordinator, renameExecutor: another.renameExecutor };
    for (const root of [
        path.join(another.akar, 'artefak'),
        another.akar,
        path.join(another.akarArtefak, 'aset'),
        another.akarArtefak,
        path.dirname(another.akar)
    ]) {
        assert.throws(() => transactionModule.composeAssetReferenceTransactions({ chapterServices: fresh, artifactsRoot: root }),
            /harus terpisah/, root);
    }
    assert.throws(() => transactionModule.composeAssetReferenceTransactions({ chapterServices: {}, artifactsRoot: fx.assetRoot }),
        TypeError);
    assert.throws(() => transactionModule.createAssetReferenceTransactions({
        coordinator: { chapterKey() {}, acquire() {} },
        planService: createAssetReferencePlanService({ visualNovelsRoot: another.akar }),
        visualNovelsRoot: another.akar, artifactsRoot: path.join(os.tmpdir(), 'tidak-dipakai')
    }), /novelKey, acquireGroup, pendingForNovel, isHeld/);
    assert.throws(() => transactionModule.createAssetReferenceTransactions({
        coordinator: createChapterCoordinator(), visualNovelsRoot: another.akar,
        artifactsRoot: path.join(os.tmpdir(), 'tidak-dipakai')
    }), /planService/);
    const composed = transactionModule.composeAssetReferenceTransactions({
        chapterServices: fresh, artifactsRoot: path.join(path.dirname(another.akar), 'transaksi-aset')
    });
    assert.deepEqual(Object.keys(composed).sort(), ['applyReplaceReference', 'artifactsRoot', 'describeTransaction',
        'findPendingTransactions', 'inspectTransaction', 'previewReplaceReference', 'recoverTransaction', 'undoTransaction']);
    assert.equal(fs.existsSync(path.join(path.dirname(another.akar), 'transaksi-aset')), false,
        'Merakit tidak membuat folder atau memindai apa pun.');

    // Batas aktivasi C3F: satu-satunya pemuat layanan ini perakitan engine. Pintu IPC
    // menerima objek layanannya dari sana, tidak merakit atau me-require sendiri.
    const loaders = fs.readdirSync(engineDir).filter(name => name.endsWith('.js'))
        .filter(name => /require\(\s*['"]\.\/asset-reference-transaction['"]\s*\)/.test(
            fs.readFileSync(path.join(engineDir, name), 'utf8')));
    assert.deepEqual(loaders, ['index.js']);
});
