// VN-01 (F13): satu resolver target untuk lint jump maupun lint pilihan.
//
// Dropdown fase menuliskan nilainya sebagai `fase:Nama`, dan engine juga menerima
// `phase:Nama`. Jalur lint jump sudah mengupas prefix itu, jalur lint pilihan tidak,
// jadi setiap pilihan yang menuju sebuah fase dilaporkan "tidak ditemukan".
//
// Error palsu bukan gangguan kecil. Kreator yang tiap kali menyimpan melihat error
// yang ternyata bohong akan berhenti membaca panel lint sama sekali, dan error yang
// sungguhan ikut tenggelam bersamanya.
const test = require('node:test');
const assert = require('node:assert/strict');
const { buatEditorDom } = require('./helpers/editor-dom');

// Toast hanya membawa ringkasan hitungannya; teks masalahnya baru ada di panel
// detail. Jadi aksinya ditekan dulu, persis seperti yang dilakukan kreator.
function errorLint(editor) {
    if (editor.toast.length === 0) return [];
    editor.tekanAksiToast('Lihat Detail');
    const panel = editor.win.document.getElementById('lint-results-panel');
    if (!panel) return [];
    return [...panel.querySelectorAll('.lint-error')]
        .map(baris => baris.textContent.replace(/\s+/g, ' ').trim());
}

async function lint(editor, naskah) {
    await editor.win._lintScriptData(naskah);
}

test('pilihan yang menuju fase lewat prefix tidak dilaporkan hilang', async () => {
    const editor = buatEditorDom();
    try {
        await lint(editor, [
            { type: 'phase', name: 'Berikutnya' },
            { type: 'choice', text: 'Lanjut?', choices: [{ text: 'Ya', jump: 'fase:Berikutnya' }] }
        ]);

        assert.deepEqual(errorLint(editor), []);
    } finally {
        editor.tutup();
    }
});

test('bentuk phase: dalam bahasa Inggris juga dikenali', async () => {
    const editor = buatEditorDom();
    try {
        await lint(editor, [
            { type: 'phase', name: 'Berikutnya' },
            { type: 'jump', target: 'phase:Berikutnya' },
            { type: 'choice', text: 'Lanjut?', choices: [{ text: 'Ya', jump: 'phase:Berikutnya' }] }
        ]);

        assert.deepEqual(errorLint(editor), []);
    } finally {
        editor.tutup();
    }
});

test('target yang benar-benar hilang tetap dilaporkan', async () => {
    const editor = buatEditorDom();
    try {
        await lint(editor, [
            { type: 'phase', name: 'Berikutnya' },
            { type: 'jump', target: 'fase:Tidak Ada' },
            { type: 'choice', text: 'Lanjut?', choices: [{ text: 'Ya', jump: 'Entah' }] }
        ]);

        const pesan = errorLint(editor);
        assert.equal(pesan.length, 2, pesan.join(' | '));
        assert.ok(pesan.some(p => p.includes('fase:Tidak Ada')));
        assert.ok(pesan.some(p => p.includes('Entah')));
    } finally {
        editor.tutup();
    }
});

test('prefix fase yang menunjuk label, bukan fase, dilaporkan', async () => {
    const editor = buatEditorDom();
    try {
        // `fase:X` di engine memang hanya mencari FASE bernama X, jadi menunjuk label
        // dengan prefix itu tidak akan sampai ke mana-mana saat dimainkan.
        await lint(editor, [
            { type: 'label', name: 'Sisipan' },
            { type: 'dialogue', text: 'Isi label.' },
            { type: 'jump', target: 'fase:Sisipan' }
        ]);

        assert.equal(errorLint(editor).length, 1);
    } finally {
        editor.tutup();
    }
});

test('label biasa dan perintah khusus tetap lolos tanpa keluhan', async () => {
    const editor = buatEditorDom();
    try {
        await lint(editor, [
            { type: 'label', name: 'Sisipan' },
            { type: 'dialogue', text: 'Isi label.' },
            { type: 'jump', target: '##EXIT_LABEL##' },
            { type: 'phase', name: 'Penutup' },
            { type: 'dialogue', text: 'Selesai.' },
            { type: 'choice', text: 'Ke mana?', choices: [{ text: 'Sisipan', jump: 'Sisipan' }] }
        ]);

        assert.deepEqual(errorLint(editor), []);
    } finally {
        editor.tutup();
    }
});
