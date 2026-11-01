// Akar aplikasi dilihat dari tests/vn/helpers/. Semua helper lain memakai ini
// supaya tidak ada satu pun test yang menebak kedalaman foldernya sendiri.
const path = require('node:path');

const productRoot = path.resolve(__dirname, '..', '..', '..');
const editorModulesDir = path.join(productRoot, 'aset', 'game', 'vnModules', 'editor');
const sharedModulesDir = path.join(productRoot, 'aset', 'game', 'vnModules', 'shared');
const playerJsDir = path.join(productRoot, 'vn-player', 'js');
const engineDir = path.join(productRoot, 'vn-engine');
const novelsDir = path.join(productRoot, 'aset', 'game', 'visual_novels');
const fixturesDir = path.join(__dirname, '..', 'fixtures');

module.exports = {
    productRoot,
    editorModulesDir,
    sharedModulesDir,
    playerJsDir,
    engineDir,
    novelsDir,
    fixturesDir
};
