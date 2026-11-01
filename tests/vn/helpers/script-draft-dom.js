// Editor naskah produk di jsdom dengan journal draft (VN-07 A) dan IPC produk.
//
// Kerangka dan modul editornya dari editor-dom.js (vnManager.html asli, kartu
// ditumbuhkan renderer produk). Di atasnya dimuat editorPanelNav.js (gerbang
// Buang & Lanjut) dan scriptDraftRecovery.js, lalu `ipcRenderer.invoke` diteruskan
// ke handler PRODUK: baca/simpan naskah dari novel-crud-sandbox dan pintu
// script-draft:* dari script-draft-fixture, keduanya di disk sementara. Bab dibuka
// lewat loadChapterScript() produk, yang memasang hook draft dan history.
//
// Payload dan jawaban IPC melewati JSON, meniru structured clone antarproses: objek
// dari realm jsdom tidak boleh sampai ke handler main apa adanya.
//
// Dua cara menahan IPC, karena keduanya berbeda di main:
//   holdRequest  permintaan belum sampai ke handler (main belum melihatnya)
//   holdResponse handler sudah jalan, jawabannya belum sampai ke renderer
const fs = require('node:fs');
const path = require('node:path');
const { productRoot, sharedModulesDir } = require('./paths');
const { buatEditorDom } = require('./editor-dom');

const EDITOR_DIR = path.join(productRoot, 'aset', 'game', 'vnModules', 'editor');

function clone(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function openDraftEditor(env, svc, options = {}) {
    // assetManager.js ikut dimuat: loader produk merender daftar aset chapter lewat
    // renderAssetExplorer() miliknya sesudah naskah terbuka.
    const editor = buatEditorDom({ novel: options.novel || 'Novel A', chapter: options.chapter || 'Bab 1',
        withAssetManager: true });
    const win = editor.win;
    const doc = win.document;
    // Jembatan VN.DOM ke window aslinya milik state.js, yang tidak dimuat di sini.
    win.scriptEditorOverlay = doc.getElementById('script-editor-overlay');
    win.editingChapterName = doc.getElementById('editing-chapter-name');
    win.workspaceControlsBar = doc.getElementById('workspace-controls-bar');
    win.editorChapterListEditable = doc.getElementById('editor-chapter-list-editable');
    win.editorNovelList = doc.getElementById('editor-novel-list');
    win.editorMainScreen = doc.getElementById('editor-main-screen');
    win.editorNovelSelectionScreen = doc.getElementById('editor-novel-selection-screen');
    win.renderNovelSelectionList = () => {};
    win.scriptEditorOverlay.style.display = 'flex';
    // Pesan main -> renderer (flush sesi dokumen VN-07 C3G) lewat `ipcRenderer.on`, seperti
    // di Electron: dikirim `event.sender.send` milik frame editor fixture, sampai sebagai
    // task berikutnya, payload lewat JSON.
    const rendererListeners = {};
    win.ipcRenderer.on = (channel, fn) => { (rendererListeners[channel] = rendererListeners[channel] || []).push(fn); };
    win.ipcRenderer.removeListener = (channel, fn) => {
        rendererListeners[channel] = (rendererListeners[channel] || []).filter(item => item !== fn);
    };
    env.ws.eventEditor.sender.send = (channel, message) => {
        const data = clone(message);
        setTimeout(() => (rendererListeners[channel] || []).slice().forEach(fn => fn({}, data)), 0);
    };
    win.eval(fs.readFileSync(path.join(sharedModulesDir, 'mediaPreview.js'), 'utf8'));
    // Urutan tag halaman: sesi dokumen dimuat sebelum modul yang mendaftarkan domainnya.
    win.eval(fs.readFileSync(path.join(EDITOR_DIR, 'editorDocumentSession.js'), 'utf8'));
    win.eval(fs.readFileSync(path.join(EDITOR_DIR, 'editorPanelNav.js'), 'utf8'));
    win.eval(fs.readFileSync(path.join(EDITOR_DIR, 'scriptDraftRecovery.js'), 'utf8'));

    const holdRequests = new Set();
    const holdResponses = new Set();
    const heldRequests = new Map();
    const heldResponses = new Map();
    const calls = [];

    function deliver(channel, payload) {
        if (channel.startsWith('script-draft:')) return svc.call(channel, payload, env.ws.eventEditor);
        if (channel === 'get-script-content' || channel === 'save-script-content') {
            return env.ws.handlers[channel](env.ws.eventEditor, payload);
        }
        // Sesi dokumen dan Struktur Chapter ke handler PRODUK sandbox dari frame editor.
        if (channel.startsWith('editor-session:') || channel.startsWith('chapter-manifest:')) {
            return env.ws.handlers[channel](env.ws.eventEditor, payload);
        }
        if (channel === 'get-chapter-assets') return { images: [], audios: [], videos: [] };
        return { success: true, data: [], missing: [] };
    }

    win.ipcRenderer.invoke = function (channel, payload) {
        const data = clone(payload);
        calls.push({ channel, payload: data });
        const run = () => Promise.resolve().then(() => deliver(channel, data)).then(clone);
        if (holdRequests.has(channel)) {
            holdRequests.delete(channel);
            return new Promise((resolve, reject) => {
                heldRequests.set(channel, () => run().then(resolve, reject));
            });
        }
        if (holdResponses.has(channel)) {
            holdResponses.delete(channel);
            return run().then(value => new Promise((resolve) => {
                heldResponses.set(channel, () => resolve(value));
            }));
        }
        return run();
    };

    const el = (id) => doc.getElementById(id);
    const tick = () => new Promise(resolve => setTimeout(resolve, 10));

    async function waitFor(predicate, label, timeoutMs = 4000) {
        const end = Date.now() + timeoutMs;
        while (Date.now() < end) {
            const value = predicate();
            if (value) return value;
            await tick();
        }
        throw new Error('Tidak pernah terjadi: ' + label + ' | keadaan draft: ' +
            JSON.stringify(win._scriptDraftState()) + ' | IPC: ' + calls.map(item => item.channel).join(', '));
    }

    return Object.assign(editor, {
        el, waitFor, calls,
        state() { return win._scriptDraftState(); },

        /** Buka chapter lewat loader produk, lalu tunggu pengikatan draft selesai. */
        async open(chapter) {
            const name = chapter || win.currentlyEditing.chapter;
            await win.loadChapterScript(name);
            await waitFor(() => win._scriptLoadedChapter === name, 'chapter ' + name + ' termuat');
            await waitFor(() => {
                const s = win._scriptDraftState();
                return s && s.chapterName === name && s.state !== 'binding';
            }, 'draft ' + name + ' terikat');
            // Baseline bersih editor dihitung timer setTimeout(0) sesudah render.
            // IPC tiruan di sini menjawab lewat microtask, jadi tanpa penantian ini
            // test bisa mengetik sebelum baseline ada, dan ketikannya ikut tercap
            // sebagai isi tersimpan. Di aplikasi jawaban IPC datang sebagai task.
            await waitFor(() => win._captureScriptDraftSnapshot() !== null, 'baseline bersih ' + name);
        },

        // Terlihat = tidak `hidden` DAN computed display bukan none. Atribut saja
        // pernah bohong: overlay ber-display inline tetap menutupi editor.
        shown(id) {
            const node = el(id);
            return !!node && !node.hidden && win.getComputedStyle(node).display !== 'none';
        },
        dialogOpen() { return this.shown('script-draft-dialog'); },
        dialogText() {
            return ['script-draft-title', 'script-draft-body', 'script-draft-detail', 'script-draft-error']
                .map(id => (el(id) || {}).textContent || '').join('\n');
        },
        buttonShown(id) { return this.shown(id); },
        click(id) {
            const button = el(id);
            if (!button) throw new Error('Tombol tidak ada: ' + id);
            if (!this.shown(id) || button.disabled) throw new Error('Tombol tidak dapat ditekan: ' + id);
            button.click();
        },
        pressEscape() {
            el('script-draft-dialog').dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        },

        async waitBackup() {
            return waitFor(() => {
                const s = win._scriptDraftState();
                return s && s.statusKind === 'ok' && !s.pending ? s : null;
            }, 'draft dicadangkan');
        },
        async idle() {
            await waitFor(() => {
                const s = win._scriptDraftState();
                return (!s || !s.pending) && heldRequests.size === 0 && heldResponses.size === 0;
            }, 'draft tenang');
            for (let i = 0; i < 3; i++) await tick();
        },

        holdRequest(channel) { holdRequests.add(channel); },
        holdResponse(channel) { holdResponses.add(channel); },
        isHeld(channel) { return heldRequests.has(channel) || heldResponses.has(channel); },
        release(channel) {
            const fn = heldRequests.get(channel) || heldResponses.get(channel);
            if (!fn) throw new Error('Tidak ada IPC tertahan untuk ' + channel);
            heldRequests.delete(channel);
            heldResponses.delete(channel);
            fn();
        },
        callsOf(channel) { return calls.filter(item => item.channel === channel); }
    });
}

module.exports = { openDraftEditor };
