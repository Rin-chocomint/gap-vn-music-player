// VN-05 C6: aksi "Tinjau penyiapan ID" di panel overlay, lewat callback tombol
// produk sampai handler main produk. DOM dari vnManager.html asli (jsdom), IPC
// diteruskan ke handler produk di direktori sementara milik test.
//
// Yang dibuktikan: proyeksi rencana tampil sebagai teks tanpa tombol Terapkan,
// draft naskah dan draft legacy tidak disentuh, jawaban yang terlambat atau kalah
// tidak dipasang, penolakan main tidak meninggalkan rencana lama, dan pohon novel
// identik sebelum/sesudah. Tombol Terapkan C8 baru muncul sesudah rencana transaksi
// disiapkan; alurnya diuji di identity-apply-editor-ui.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { buatWorkspaceNovel } = require('./helpers/novel-crud-sandbox');
const { byteInventory, inventoryChanges } = require('./helpers/translation-exchange-fixture');
const { createOverlayEditor } = require('./helpers/translation-overlay-dom');

const NOVEL = 'Novel Panel Lama';
const CHAPTER = 'Bab 1';
const CHAPTER_TWO = 'Bab 2';
const PROJECT_ID = 'aa217256-8da4-4da7-a6fd-34b525ff1653';
const HOSTILE = '<img src=x onerror="window.__setupXss = 1">Halo.';

function legacySource() {
    return [
        { type: 'phase', name: 'Pembuka' },
        { type: 'dialogue', speaker: 'Rin', text: HOSTILE },
        { type: 'dialogue', speaker: 'Rin', text: 'Apa kabar?', entryId: 'e_lama01' },
        { type: 'label', name: 'akhir' }
    ];
}

function legacyEnglish(source) {
    return source.map((entry) => {
        const copy = JSON.parse(JSON.stringify(entry));
        if (typeof copy.text === 'string') copy.text = '[LEGACY] ' + copy.text;
        return copy;
    });
}

function setup(t) {
    const workspace = buatWorkspaceNovel();
    t.after(() => workspace.bersihkan());
    const novelDir = path.join(workspace.akar, NOVEL);
    fs.mkdirSync(novelDir, { recursive: true });
    fs.writeFileSync(path.join(novelDir, 'novel-meta.json'), JSON.stringify({ title: NOVEL, id: PROJECT_ID }), 'utf8');
    [CHAPTER, CHAPTER_TWO].forEach((chapter) => {
        workspace.siapkanChapter(NOVEL, chapter, legacySource());
        workspace.siapkanTerjemahan(NOVEL, chapter, 'en', legacyEnglish(legacySource()));
    });
    const editor = createOverlayEditor({ workspace, novel: NOVEL, chapter: CHAPTER });
    t.after(() => editor.close());
    return { workspace, editor };
}

async function previewReady(editor, label) {
    return editor.waitFor(() => {
        const setup = editor.state().setup;
        return setup && !setup.busy && (setup.previewId || setup.failed) ? setup : null;
    }, label || 'pratinjau tampil');
}

test('Tinjau penyiapan ID menampilkan rencana sebagai teks tanpa Terapkan; draft dan disk utuh', async (t) => {
    const { workspace, editor } = setup(t);
    await editor.win.renderTranslationView();
    const legacyInput = editor.el('trans-tbody').querySelector('textarea, input');
    legacyInput.value = 'Draft legacy belum disimpan';
    legacyInput.dispatchEvent(new editor.win.Event('input', { bubbles: true }));
    assert.equal(editor.win._translationIsDirty(), true);
    // Draft naskah milik editor naskah yang tidak dimuat di sini; panel cuma bertanya
    // lewat hook yang sama dengan yang dipakai C5.
    editor.win._scriptIsDirty = () => true;
    const before = byteInventory(workspace.akar);

    await editor.openLanguage('en');
    // Kalimat ini diganti kontrak C8: penerapan kini ada, sebagai langkah dengan
    // persetujuan terpisah dan hanya untuk novel ber-ID proyek. Yang tetap dijaga
    // sama: pratinjau dibedakan dari penerapan.
    assert.match(editor.stateText(), /dapat ditinjau lewat Tinjau penyiapan ID, lalu diterapkan dengan persetujuan terpisah/);
    assert.equal(editor.el('trans-setup-preview').textContent, 'Tinjau penyiapan ID');

    editor.click('trans-setup-preview');
    const shown = await previewReady(editor);
    assert.equal(shown.status, 'siap');
    const box = editor.el('trans-overlay-state');
    const text = box.textContent;
    assert.match(text, /Belum diterapkan\. Pratinjau ini tidak menulis apa pun/);
    assert.match(text, /ID calon di bawah belum resmi/);
    assert.match(text, /Perubahan naskah atau terjemahan yang belum disimpan tidak ikut/);
    assert.match(text, /Identitas novel: aa217256-8da4-4da7-a6fd-34b525ff1653 \(dipertahankan\)/);
    assert.match(text, /ID lama dipertahankan/);
    assert.match(text, /Calon ID baru/);
    assert.match(text, /bukan bukti riwayat penerjemahan/);
    assert.match(text, /chapter-meta\.jsonBelum adaDibuat baru/);
    assert.ok(text.includes(HOSTILE), 'Ringkasan entri tampil sebagai teks.');
    assert.equal(box.querySelector('img'), null);
    assert.equal(editor.win.__setupXss, undefined);
    const buttons = [...editor.win.document.querySelectorAll('#trans-overlay-panel button')].map(b => b.textContent);
    assert.ok(buttons.every(label => !/Terapkan/i.test(label)), JSON.stringify(buttons));

    editor.click('trans-setup-preview');
    const reread = await editor.waitFor(() => {
        const s = editor.state().setup;
        return s && !s.busy && s.previewId && s.previewId !== shown.previewId ? s : null;
    }, 'baca ulang menyusun rencana baru');
    assert.notEqual(reread.previewId, shown.previewId);

    editor.click('trans-setup-close');
    assert.equal(editor.state().setup, null);
    await editor.settle();
    assert.ok(editor.invocations.some(item => item.channel === 'identity-setup:discard'));

    assert.equal(editor.win._translationIsDirty(), true, 'Draft legacy tetap kotor.');
    assert.equal(legacyInput.value, 'Draft legacy belum disimpan');
    const channels = editor.invocations.map(item => item.channel);
    assert.ok(channels.every(channel => !/save|delete|export|import|apply/.test(channel)), JSON.stringify(channels));
    assert.deepEqual(inventoryChanges(before, byteInventory(workspace.akar)), []);
});

test('jawaban pratinjau yang terlambat atau kalah tidak dipasang', async (t) => {
    const { workspace, editor } = setup(t);
    const before = byteInventory(workspace.akar);

    // Jawaban tertahan, chapter berganti, lalu jawabannya tiba.
    await editor.openLanguage('en');
    editor.holdNextResponse('identity-setup:preview');
    editor.click('trans-setup-preview');
    await editor.waitFor(() => editor.responseHeld('identity-setup:preview'), 'jawaban pratinjau tertahan');
    editor.changeChapter(CHAPTER_TWO);
    editor.releaseResponse('identity-setup:preview');
    await editor.settle();
    assert.equal(editor.state().doc, null);
    assert.equal(editor.state().setup, null);
    assert.doesNotMatch(editor.stateText(), /Pratinjau penyiapan ID untuk chapter/);

    // Dua permintaan pada dua dokumen: yang lama kalah walau jawabannya tiba belakangan.
    await editor.openLanguage('en');
    editor.holdNextResponse('identity-setup:preview');
    editor.click('trans-setup-preview');
    await editor.waitFor(() => editor.responseHeld('identity-setup:preview'), 'jawaban lama tertahan');
    await editor.openLanguage('ja');
    editor.click('trans-setup-preview');
    const winner = await previewReady(editor, 'pratinjau dokumen baru');
    editor.releaseResponse('identity-setup:preview');
    await editor.settle();
    assert.equal(editor.state().setup.previewId, winner.previewId, 'Jawaban yang kalah tidak menimpa.');
    assert.equal(editor.state().doc.lang, 'ja');
    assert.match(editor.stateText(), new RegExp('Pratinjau penyiapan ID untuk chapter "' + CHAPTER_TWO + '"'));

    // Meninggalkan view Terjemahan ikut menggugurkan pratinjau.
    editor.leaveTranslationView();
    assert.equal(editor.state().setup, null);
    assert.deepEqual(inventoryChanges(before, byteInventory(workspace.akar)), []);
});

test('penolakan main saat baca ulang tidak meninggalkan rencana lama di panel', async (t) => {
    const { workspace, editor } = setup(t);
    await editor.openLanguage('en');
    editor.click('trans-setup-preview');
    const first = await previewReady(editor);
    assert.ok(first.previewId);

    const chapterDir = path.join(workspace.akar, NOVEL, CHAPTER);
    const lock = workspace.koordinator.acquire(workspace.koordinator.chapterKey(chapterDir));
    try {
        editor.click('trans-setup-preview');
        const failed = await editor.waitFor(() => {
            const s = editor.state().setup;
            return s && !s.busy && s.failed ? s : null;
        }, 'penolakan tampil');
        assert.equal(failed.previewId, null);
    } finally {
        lock.release();
    }
    const text = editor.stateText();
    assert.match(text, /Pratinjau penyiapan ID tidak dapat disusun: Chapter sedang dipegang operasi lain/);
    assert.match(text, /CHAPTER_SEDANG_DIPAKAI/);
    assert.doesNotMatch(text, /Calon ID baru/, 'Rencana lama tidak tampil sesudah pembacaan ulang gagal.');
});
