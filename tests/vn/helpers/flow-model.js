// Model alur murni dari editorCanvas.js.
//
// Berkas itu diawali satu IIFE yang tidak menyentuh DOM sama sekali: ia cuma
// mengubah array naskah menjadi model grouping dan mengembalikannya lagi. Sisanya,
// sesudah penanda penutup, adalah kode kanvas yang butuh halaman editor sungguhan.
// Yang dimuat di sini hanya bagian pertama, jadi round-trip bisa diuji tanpa DOM.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { editorModulesDir } = require('./paths');

const PENUTUP_IIFE = '})(window);';

function muatFlowModel() {
    const berkas = path.join(editorModulesDir, 'editorCanvas.js');
    const sumber = fs.readFileSync(berkas, 'utf8');
    const batas = sumber.indexOf(PENUTUP_IIFE);
    if (batas < 0) {
        throw new Error('Penanda penutup IIFE model alur tidak ditemukan di editorCanvas.js.');
    }
    const sandbox = { window: {} };
    vm.createContext(sandbox);
    vm.runInContext(sumber.slice(0, batas + PENUTUP_IIFE.length), sandbox, {
        filename: 'editorCanvas.js (model alur)'
    });
    if (!sandbox.window.VNEditorFlowModel) {
        throw new Error('editorCanvas.js tidak lagi mengekspor window.VNEditorFlowModel.');
    }
    return sandbox.window.VNEditorFlowModel;
}

module.exports = { muatFlowModel };
