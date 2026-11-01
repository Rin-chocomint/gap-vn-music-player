// Panel overlay terjemahan (VN-05 C5) di atas DOM sungguhan, dengan IPC produk.
//
// Kerangka `vnManager.html` ASLI ditumbuhkan di jsdom, tag <script> dibuang, lalu
// translationEditor.js (tabel legacy) dan translationOverlayPanel.js dimuat
// manual. Bedanya dengan translation-dom.js: `ipcRenderer.invoke` di sini tidak
// dijawab tiruan, melainkan diteruskan ke handler PRODUK dari novel-crud-sandbox
// dengan event frame editor yang sah. Jadi yang diuji callback tombol sampai byte
// di disk, lewat satu jalur.
//
// Jawaban satu channel boleh ditahan (`holdNextResponse`): handler main sudah
// selesai bekerja, tetapi renderer belum menerima jawabannya. Itu jendela tempat
// dokumen yang terbuka bisa berganti atau kandidat lain diimpor.
const fs = require('node:fs');
const path = require('node:path');
const { productRoot } = require('./paths');

const { JSDOM, VirtualConsole } = require(path.join(productRoot, 'node_modules', 'jsdom'));

function createOverlayEditor({ workspace, novel, chapter }) {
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
    const listeners = {};

    const currentlyEditing = { novel, chapter };
    Object.assign(win, {
        currentlyEditing,
        ipcRenderer: {
            invoke(channel, payload) {
                invocations.push({ channel, payload });
                const handler = workspace.handlers[channel];
                if (typeof handler !== 'function') {
                    return Promise.reject(new Error('Channel tidak terdaftar di perakitan uji: ' + channel));
                }
                const result = Promise.resolve().then(() => handler(workspace.eventEditor, payload));
                if (!holdChannels.has(channel)) return result;
                holdChannels.delete(channel);
                return new Promise((resolve, reject) => {
                    heldResponses.set(channel, () => result.then(resolve, reject));
                });
            },
            on() {}, send() {}, removeListener() {}
        },
        switchWorkspaceView() {}
    });
    win.require = (name) => {
        if (name === 'electron') return { ipcRenderer: win.ipcRenderer };
        throw new Error('Modul tak tersedia di editor overlay uji: ' + name);
    };

    win.eval(fs.readFileSync(path.join(productRoot, 'aset/game/vnModules/shared/utils.js'), 'utf8'));
    win.showNotification = (message, kind) => { notifications.push({ message, kind }); };
    win.showConfirmation = async () => true;
    // Bus event kecil dengan perilaku on/emit yang sama seperti VN.Events di state.js.
    // state.js sendiri menarik separuh workspace editor; yang dipakai kedua modul ini
    // cuma event chapter/novel dan pergantian view.
    win.VN.Workspace = { current: 'translation' };
    win.VN.Events = {
        on(event, callback) { (listeners[event] = listeners[event] || []).push(callback); },
        off() {},
        emit(event, data) { (listeners[event] || []).slice().forEach(callback => callback(data)); }
    };
    win.eval(fs.readFileSync(path.join(productRoot, 'aset/game/vnModules/editor/translationEditor.js'), 'utf8'));
    win.eval(fs.readFileSync(path.join(productRoot, 'aset/game/vnModules/editor/translationOverlayPanel.js'), 'utf8'));

    const el = (id) => win.document.getElementById(id);
    const tick = () => new Promise(resolve => setTimeout(resolve, 0));

    async function waitFor(predicate, label) {
        for (let i = 0; i < 400; i++) {
            const value = predicate();
            if (value) return value;
            await tick();
        }
        throw new Error('Tidak pernah terjadi: ' + label);
    }

    return {
        win, el, notifications, invocations, waitFor,

        state() { return win._translationOverlayState(); },

        /** Ketik kode bahasa lalu tekan Buka overlay, tunggu dokumennya terpasang. */
        async openLanguage(code) {
            el('trans-overlay-lang').value = code;
            el('trans-overlay-open').click();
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

        statusText() { return el('trans-overlay-status').textContent; },
        stateText() { return el('trans-overlay-state').textContent; },
        reviewText() { return el('trans-overlay-review').textContent; },

        /** Jawaban IPC berikutnya untuk channel ini ditahan sampai `releaseResponse`. */
        holdNextResponse(channel) { holdChannels.add(channel); },
        responseHeld(channel) { return heldResponses.has(channel); },
        releaseResponse(channel) {
            const release = heldResponses.get(channel);
            if (!release) throw new Error('Tidak ada jawaban tertahan untuk ' + channel);
            heldResponses.delete(channel);
            release();
        },

        /** Ganti chapter seperti loader editor: properti berubah, event dipancarkan. */
        changeChapter(name) {
            const oldValue = currentlyEditing.chapter;
            currentlyEditing.chapter = name;
            win.VN.Events.emit('editing:chapter', { oldValue, newValue: name });
        },

        /** Tinggalkan view Terjemahan seperti VN.Workspace._doSwitch. */
        leaveTranslationView() {
            win.VN.Workspace.current = 'script';
            win.VN.Events.emit('workspace:viewChanged', { from: 'translation', to: 'script' });
        },

        async settle(rounds = 10) { for (let i = 0; i < rounds; i++) await tick(); },

        close() { win.close(); }
    };
}

module.exports = { createOverlayEditor };
