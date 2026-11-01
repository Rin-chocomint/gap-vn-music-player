// Bahan bersama test pertukaran overlay VN-05 C5: dialog yang cuma memilih path,
// inventaris byte pohon novel, dan penyuntingan bahan seperti penerjemah.
//
// Dialognya sengaja tidak menulis atau membaca apa pun. Yang diganti test hanya
// jawaban "berkas mana yang dipilih"; menulis ekspor dan membaca impor tetap
// pekerjaan handler produk. Dialog yang ikut menulis akan membuat test lulus
// walau handler-nya tidak pernah menyentuh disk.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { sourceChapter } = require('./translation-overlay-fixture');

function scriptedDialog() {
    const answers = [];
    const calls = [];
    function take(kind, dialogOptions) {
        calls.push({ kind, options: dialogOptions });
        if (answers.length === 0) {
            throw new Error('Dialog ' + kind + ' dibuka tanpa jawaban yang disiapkan test.');
        }
        const next = answers.shift();
        return typeof next === 'function' ? next(dialogOptions) : next;
    }
    return {
        answers,
        calls,
        /** Jawaban berikutnya: pilih path ini untuk dialog simpan. */
        saveTo(filePath) { answers.push({ canceled: false, filePath }); },
        /** Jawaban berikutnya: pilih berkas ini untuk dialog buka. */
        openFrom(filePath) { answers.push({ canceled: false, filePaths: [filePath] }); },
        cancel() { answers.push({ canceled: true, filePath: undefined, filePaths: [] }); },
        /**
         * Dialog berikutnya menggantung sampai `resolve(jawaban)` dipanggil. Jendela
         * itu tempat dokumen editor bisa berganti di belakang punggung.
         */
        hold() {
            let release;
            const opened = new Promise((resolve) => {
                answers.push(() => {
                    resolve();
                    return new Promise((done) => { release = done; });
                });
            });
            return { opened, resolve: (answer) => release(answer) };
        },
        dialog: {
            showSaveDialog: async (_win, dialogOptions) => take('save', dialogOptions),
            showOpenDialog: async (_win, dialogOptions) => take('open', dialogOptions)
        }
    };
}

/** Sidik jari byte setiap berkas di bawah `root`, kunci path relatif bergaya POSIX. */
function byteInventory(root) {
    const out = {};
    const walk = (dir) => {
        for (const name of fs.readdirSync(dir)) {
            const full = path.join(dir, name);
            const stat = fs.lstatSync(full);
            if (stat.isDirectory()) walk(full);
            else out[path.relative(root, full).split(path.sep).join('/')] =
                crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
        }
    };
    walk(root);
    return out;
}

/** Berkas yang beda, baru, atau hilang antara dua inventaris. */
function inventoryChanges(before, after) {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    return [...keys].filter(key => before[key] !== after[key]).sort();
}

/** Naskah fixture C1 tanpa satu pun entryId: novel lama yang belum disiapkan. */
function sourceWithoutIds() {
    return sourceChapter().map((entry) => {
        const copy = Object.assign({}, entry);
        delete copy.entryId;
        return copy;
    });
}

/**
 * Sunting bahan ekspor seperti penerjemah: `edits[entryId]` berisi text/speaker/
 * choicesText. Record yang tidak disebut dibiarkan apa adanya.
 */
function translateMaterial(material, edits) {
    const copy = JSON.parse(JSON.stringify(material));
    copy.records.forEach((record) => {
        const edit = edits[record.entryId];
        if (!edit) return;
        if (Object.prototype.hasOwnProperty.call(edit, 'text')) record.text = edit.text;
        if (Object.prototype.hasOwnProperty.call(edit, 'speaker')) record.speaker = edit.speaker;
        if (edit.choicesText) record.choices = edit.choicesText.map(text => ({ text }));
    });
    return copy;
}

module.exports = { scriptedDialog, byteInventory, inventoryChanges, sourceWithoutIds, translateMaterial };
