// Layanan journal draft naskah (VN-07 A) di atas disk sungguhan, di direktori
// sementara milik test.
//
// Store, adapter IPC, resolver identitas chapter, dan penjaga pemanggil semuanya
// produk; yang dirakit di sini cuma sambungannya, sama dengan vn-engine/index.js.
// Akar draft berada di bawah `workDir` workspace novel (saudara pohon novel, bukan
// di dalamnya), jadi test tidak pernah menyentuh userData atau novel pengguna.
const fs = require('node:fs');
const path = require('node:path');
const { engineDir } = require('./paths');
const { buatWorkspaceNovel } = require('./novel-crud-sandbox');

const { createScriptDraftStore } = require(path.join(engineDir, 'script-draft-store.js'));
const scriptDraftIpc = require(path.join(engineDir, 'script-draft-ipc.js'));
const renamePreview = require(path.join(engineDir, 'rename-preview.js'));

/**
 * Workspace novel + akar draft. `reuse` meniru aplikasi yang dibuka ulang: disk
 * yang sama, seluruh layanan dan catatan memorinya lahir dari nol.
 */
function createDraftWorkspace(reuse) {
    const ws = reuse
        ? buatWorkspaceNovel({ akarPakai: { akar: reuse.ws.akar, akarArtefak: reuse.ws.akarArtefak } })
        : buatWorkspaceNovel();
    const draftRoot = reuse ? reuse.draftRoot : path.join(ws.workDir, 'userData', 'vn-script-drafts');
    return { ws, draftRoot, owner: reuse ? reuse.owner : ws };
}

/**
 * Rakit store dan pintu IPC produk. `contents` meniru webContents jendela editor:
 * lifecycle yang dipasang adapter bisa dinyalakan test lewat `emit`.
 */
function registerDraftService(env, options = {}) {
    const listeners = {};
    const contents = {
        id: env.ws.eventEditor.sender.id,
        on(name, fn) { (listeners[name] = listeners[name] || []).push(fn); },
        emit(name, ...args) { (listeners[name] || []).forEach(fn => fn({}, ...args)); }
    };
    const editorWindow = { isDestroyed: () => false, webContents: contents };
    const store = createScriptDraftStore(Object.assign({
        root: env.draftRoot,
        forbiddenRoots: [env.ws.akar]
    }, options.store || {}));
    const handlers = {};
    const service = scriptDraftIpc.registerHandlers({
        ipcMain: { handle: (channel, fn) => { handlers[channel] = fn; } },
        store,
        isEditorSender: renamePreview.createEditorSenderGuard({ getMainWindow: () => editorWindow }),
        getMainWindow: () => editorWindow,
        resolveChapter: scriptDraftIpc.createChapterIdentityResolver({
            visualNovelsRoot: env.ws.akar,
            chapterKey: (dir) => env.ws.koordinator.chapterKey(dir)
        }),
        now: options.now
    });
    return {
        store, handlers, service, contents,
        call(channel, payload, event) {
            return handlers[channel](event === undefined ? env.ws.eventEditor : event,
                JSON.parse(JSON.stringify(payload === undefined ? {} : payload)));
        }
    };
}

function draftFiles(env) {
    try { return fs.readdirSync(env.draftRoot).sort(); } catch (_) { return []; }
}

function readDraftFile(env, name) {
    return JSON.parse(fs.readFileSync(path.join(env.draftRoot, name), 'utf8'));
}

function cleanup(env) {
    // Yang membuat workspace yang menghapusnya; draft root ada di dalam workDir-nya.
    if (env && env.owner === env.ws) env.ws.bersihkan();
}

module.exports = { createDraftWorkspace, registerDraftService, draftFiles, readDraftFile, cleanup };
