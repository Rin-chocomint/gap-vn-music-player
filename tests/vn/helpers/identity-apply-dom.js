// Editor penerapan identitas (VN-05 C8) di jsdom, dengan IPC dan disk produk.
//
// Kerangka `vnManager.html` ASLI ditumbuhkan tanpa tag <script>, lalu modul produk
// dimuat dengan urutan halaman: state.js (VN.Events, VN.Documents, VN.Workspace,
// currentlyEditing reaktif), utils.js, translationEditor.js, translationOverlayPanel.js,
// dan renamePreview.js (pengikat konteks dokumen ke main). Hold dokumen, perpindahan
// view, dan gerbang keputusan draft karena itu milik produk, bukan tiruan test.
// `ipcRenderer.invoke` diteruskan ke handler PRODUK dari novel-crud-sandbox dengan
// event frame editor yang sah, persis helper overlay C5.
//
// Satu-satunya tiruan: loader naskah. scriptEditor.js menarik seluruh kanvas editor,
// jadi `loadChapterScript` diganti loader kecil yang mengikuti kontrak loader produk
// yang dipakai panel: pindah ke view script, memanggil hook pengikatan dokumen,
// membaca lewat IPC produk, lalu mengisi `_scriptLoadedChapter`/`_scriptDiskRevision`.
// Draft naskah dikendalikan test lewat `_scriptIsDirty`. Simpan naskah memakai
// handler produk dengan isi dan revisi yang dipegang loader itu, seperti editor.
// Loader naskah produk yang sebenarnya dijalankan smoke Electron, bukan di sini.
const fs = require('node:fs');
const path = require('node:path');
const { productRoot } = require('./paths');

const { JSDOM, VirtualConsole } = require(path.join(productRoot, 'node_modules', 'jsdom'));

const MODULES = [
    'aset/game/vnModules/shared/state.js',
    'aset/game/vnModules/shared/utils.js',
    'aset/game/vnModules/editor/translationEditor.js',
    'aset/game/vnModules/editor/translationOverlayPanel.js',
    'aset/game/vnModules/editor/renamePreview.js'
];

function createIdentityEditor({ workspace, novel }) {
    const html = fs.readFileSync(path.join(productRoot, 'aset', 'game', 'vnManager.html'), 'utf8')
        .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
    const dom = new JSDOM(html, {
        url: 'file:///novel/vnManager.html',
        runScripts: 'outside-only',
        pretendToBeVisual: true,
        virtualConsole: new VirtualConsole()
    });
    const win = dom.window;
    const notifications = [];
    const invocations = [];
    const holdChannels = new Set();
    const heldResponses = new Map();
    let inFlight = 0;

    // Keadaan editor naskah tiruan: isi dan revisi yang terakhir dimuat loader.
    const script = { data: null, revision: null, dirty: false, loads: [], failNext: null };

    win.ipcRenderer = {
        invoke(channel, payload) {
            invocations.push({ channel, payload });
            const handler = workspace.handlers[channel];
            if (typeof handler !== 'function') {
                return Promise.reject(new Error('Channel tidak terdaftar di perakitan uji: ' + channel));
            }
            inFlight++;
            const result = Promise.resolve().then(() => handler(workspace.eventEditor, payload));
            const settle = value => { inFlight--; return value; };
            const fail = (error) => { inFlight--; throw error; };
            if (!holdChannels.has(channel)) return result.then(settle, fail);
            holdChannels.delete(channel);
            return new Promise((resolve, reject) => {
                heldResponses.set(channel, () => result.then(settle, fail).then(resolve, reject));
            });
        },
        on() {}, send() {}, removeListener() {}
    };
    win.require = (name) => {
        if (name === 'electron') return { ipcRenderer: win.ipcRenderer };
        throw new Error('Modul tak tersedia di editor identitas uji: ' + name);
    };
    win.confirm = () => true;

    win.eval(fs.readFileSync(path.join(productRoot, MODULES[0]), 'utf8'));
    win.eval(fs.readFileSync(path.join(productRoot, MODULES[1]), 'utf8'));
    win.showNotification = (message, kind) => { notifications.push({ message, kind }); };
    win.showConfirmation = async () => true;
    win._scriptIsDirty = () => script.dirty;
    win.collectScriptDataFromEditor = () => JSON.parse(JSON.stringify(script.data || []));
    MODULES.slice(2).forEach((file) => {
        win.eval(fs.readFileSync(path.join(productRoot, file), 'utf8'));
    });

    win.loadChapterScript = async (chapterName) => {
        script.loads.push(chapterName);
        win.currentlyEditing.chapter = chapterName;
        win._scriptLoadedChapter = null;
        win._scriptDiskRevision = null;
        if (typeof win._renameEditorDocumentOpening === 'function') {
            win._renameEditorDocumentOpening({ storyTitle: win.currentlyEditing.novel, chapterName });
        }
        win.switchWorkspaceView('script');
        const result = await win.ipcRenderer.invoke('get-script-content', {
            storyTitle: win.currentlyEditing.novel, chapterName
        });
        if (win.currentlyEditing.chapter !== chapterName) return;
        if (script.failNext) {
            // Loader produk menelan kegagalan render-nya sendiri: janji selesai, tetapi
            // penandanya kosong dan isi lama sudah dibuang dari kanvas.
            script.failNext = null;
            script.data = null;
            return;
        }
        if (!result || !result.success) return;
        script.data = result.data;
        script.revision = result.revision;
        script.dirty = false;
        win._scriptLoadedChapter = chapterName;
        win._scriptDiskRevision = result.revision;
        if (typeof win._renameEditorDocumentLoaded === 'function') {
            win._renameEditorDocumentLoaded({ storyTitle: win.currentlyEditing.novel, chapterName });
        }
    };

    win.currentlyEditing.novel = novel;

    const el = (id) => win.document.getElementById(id);
    const tick = () => new Promise(resolve => setTimeout(resolve, 0));

    async function waitFor(predicate, label) {
        for (let i = 0; i < 600; i++) {
            const value = predicate();
            if (value) return value;
            await tick();
        }
        throw new Error('Tidak pernah terjadi: ' + label);
    }

    async function idle(label) {
        await waitFor(() => inFlight === 0 && heldResponses.size === 0, label || 'IPC tenang');
        for (let i = 0; i < 5; i++) await tick();
    }

    return {
        win, el, notifications, invocations, script, waitFor, idle,

        state() { return win._translationOverlayState(); },
        stateText() { return el('trans-overlay-state').textContent; },
        statusText() { return el('trans-overlay-status').textContent; },

        /** Buka chapter lewat loader, lalu view Terjemahan lewat tombol header produk. */
        async openChapter(chapter) {
            await win.loadChapterScript(chapter);
            await idle('pengikatan dokumen ' + chapter);
            this.click('open-translation-editor-btn');
            await waitFor(() => win.VN.Workspace.current === 'translation', 'view Terjemahan aktif');
            await idle('tabel legacy ' + chapter);
        },

        async openLanguage(code) {
            el('trans-overlay-lang').value = code;
            this.click('trans-overlay-open');
            await waitFor(() => {
                const doc = this.state().doc;
                return doc && doc.lang === code;
            }, 'dokumen overlay "' + code + '" terpasang');
        },

        click(id) {
            const button = el(id);
            if (!button) throw new Error('Tombol tidak ada: ' + id);
            if (button.disabled) throw new Error('Tombol nonaktif: ' + id);
            button.click();
        },

        async preview() {
            this.click('trans-setup-preview');
            return waitFor(() => {
                const setup = this.state().setup;
                return setup && !setup.busy && (setup.previewId || setup.failed) ? setup : null;
            }, 'pratinjau tampil');
        },

        async prepare() {
            this.click('trans-setup-begin');
            return waitFor(() => {
                const setup = this.state().setup;
                return setup && !setup.reviewing && (setup.review || setup.failed) ? setup : null;
            }, 'rencana penerapan tampil');
        },

        approve(checked = true) {
            const box = el('trans-setup-approve');
            box.checked = checked;
            box.dispatchEvent(new win.Event('change', { bubbles: true }));
        },

        async waitNotice(predicate, label) {
            return waitFor(() => {
                const notice = this.state().notice;
                return notice && predicate(notice) ? notice : null;
            }, label);
        },

        /** Ketik di kolom pertama tabel legacy seperti penerjemah. */
        typeLegacy(text) {
            const input = el('trans-tbody').querySelector('textarea, input');
            input.value = text;
            input.dispatchEvent(new win.Event('input', { bubbles: true }));
            return input;
        },

        setScriptDirty(dirty) { script.dirty = !!dirty; },
        failNextLoad() { script.failNext = true; },

        /** Simpan naskah seperti editor: isi dan revisi yang terakhir dimuat. */
        saveScript(edit) {
            const data = JSON.parse(JSON.stringify(script.data || []));
            if (typeof edit === 'function') edit(data);
            return workspace.handlers['save-script-content'](workspace.eventEditor, {
                storyTitle: win.currentlyEditing.novel,
                chapterName: win.currentlyEditing.chapter,
                scriptContent: data,
                baseRevision: win._scriptDiskRevision
            });
        },

        holdNextResponse(channel) { holdChannels.add(channel); },
        responseHeld(channel) { return heldResponses.has(channel); },
        releaseResponse(channel) {
            const release = heldResponses.get(channel);
            if (!release) throw new Error('Tidak ada jawaban tertahan untuk ' + channel);
            heldResponses.delete(channel);
            release();
        },

        channels() { return invocations.map(item => item.channel); },
        lastPayload(channel) {
            const found = invocations.filter(item => item.channel === channel);
            return found.length ? found[found.length - 1].payload : null;
        },

        close() { win.close(); }
    };
}

module.exports = { createIdentityEditor };
