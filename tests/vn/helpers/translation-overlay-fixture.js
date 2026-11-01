// Fixture contoh untuk VN-05 C1: naskah sumber ber-entryId dan overlay terjemahan
// berversi yang cocok dengannya. Sekaligus menjadi contoh bentuk format overlay.
//
// Hash sumber tiap record dihitung dari bahan sumber lewat modul produk, jadi
// contoh ini selalu konsisten dengan algoritma hash-nya, bukan nilai yang
// dipaku tangan yang diam-diam basi saat materialnya berubah.
const path = require('node:path');
const { engineDir } = require('./paths');
const overlay = require(path.join(engineDir, 'translation-overlay.js'));

// Dua dialog serupa (teks sumber sama persis) sengaja dibedakan HANYA oleh
// entryId: itu yang membuktikan pencocokan lewat id, bukan teks atau posisi.
function sourceChapter() {
    return [
        { type: 'phase', name: 'Pembuka', entryId: 'e_phase1' },
        { type: 'dialogue', speaker: 'Rin', text: 'Halo dunia.', entryId: 'e_dlg1' },
        { type: 'dialogue', speaker: 'Rin', text: 'Halo dunia.', entryId: 'e_dlg2' },
        { type: 'choice', text: 'Ke mana?', choices: [
            { text: 'Kiri', jump: 'kiri' },
            { text: 'Kanan', jump: 'kanan' }
        ], entryId: 'e_choice1' },
        { type: 'jump', target: 'kiri', entryId: 'e_jump1' }
    ];
}

/**
 * Bangun satu record overlay dari entri sumber dan terjemahannya.
 * @param {object} sourceEntry entri sumber (dipakai menghitung sourceHash)
 * @param {{text?:string, speaker?:string, choicesText?:string[]}} [trans]
 */
function buildRecord(sourceEntry, trans) {
    const rec = { entryId: sourceEntry.entryId, sourceHash: overlay.sourceEntryHash(sourceEntry) };
    const t = trans || {};
    if (Object.prototype.hasOwnProperty.call(t, 'text')) rec.text = t.text;
    if (Object.prototype.hasOwnProperty.call(t, 'speaker')) rec.speaker = t.speaker;
    if (Object.prototype.hasOwnProperty.call(t, 'choicesText')) {
        rec.choices = t.choicesText.map(text => ({ text }));
    }
    return rec;
}

/**
 * Rakit envelope overlay untuk sebuah naskah sumber. `perEntry[i]` adalah
 * terjemahan untuk entri sumber ke-i, atau null bila entri itu tidak diterjemahkan.
 */
function overlayFor(sourceArray, perEntry, extra) {
    const records = [];
    sourceArray.forEach((entry, i) => {
        if (perEntry[i]) records.push(buildRecord(entry, perEntry[i]));
    });
    return Object.assign(
        { overlayFormatVersion: overlay.OVERLAY_FORMAT_VERSION, lang: 'en', records },
        extra || {});
}

/** Overlay valid lengkap untuk sourceChapter(). */
function validOverlay() {
    const src = sourceChapter();
    return overlayFor(src, [
        null,
        { text: 'Hello world.', speaker: 'Rin' },
        { text: 'Hi there.', speaker: 'Rin' },
        { text: 'Where to?', choicesText: ['Left', 'Right'] },
        null
    ]);
}

module.exports = { sourceChapter, buildRecord, overlayFor, validOverlay };
