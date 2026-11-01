// Rakitan boot extension VN-06 A: kabel player dan main yang ASLI, jam tiruan.
//
// Yang dirakit dari produk: engine-bus.js, registry.js, extension-state.js,
// extension-loader.js, display-controller.js, hub-bridge-commands.js, dan init.js di sandbox player yang
// sama dengan test lain; di sisi main, handler IPC runtime (ipc-handlers.js) dan
// core.js. Validasi manifest dan scan berkas extension lewat handler `security:*`
// produk terhadap berkas sungguhan di direktori temp milik test.
//
// Yang ditiru cuma yang memang di luar jangkauan Node:
//   - dialog persetujuan: jawabannya ditahan sampai test memutuskan;
//   - pemuatan <script>: berkasnya dibaca dari disk lalu dijalankan di konteks yang
//     sama dengan urutan browser (eksekusi dengan `document.currentScript` menunjuk
//     elemennya, `error` di window bila melempar, baru `load`);
//   - jam: setTimeout/setInterval/performance.now milik sandbox hanya maju bila test
//     memajukannya. "Menunggu persetujuan sebelas detik" tidak benar-benar menunggu;
//   - muat ulang dokumen: `reload()` pada webContents pengirim IPC dijawab dengan
//     dokumen BARU (sandbox, realm, dan modul player baru). Urutannya mengikuti
//     browser: `did-start-navigation` (bentuk detail Electron 33) di webContents,
//     `beforeunload` di dokumen lama, modul dokumen baru dijalankan, baru
//     `did-finish-load` di sisi main. Kiriman main yang masih di jalan saat dokumen
//     berganti dibuang, sama seperti pesan yang tiba sebelum listener IPC terpasang.
// Semantik pemuatan script dan muat ulang di Chromium sungguhan dibuktikan smoke
// Electron, bukan di sini.
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { fileURLToPath } = require('node:url');
const { buatPlayer } = require('./player-sandbox');
const { muatCoreTerisolasi, muatIpcHandlers } = require('./engine-sandbox');
const { productRoot } = require('./paths');

const OWNER_MARKER = '.vn-test-owner.json';
const NOVEL_TITLE = 'Novel Uji Extension';
const CHAPTER = 'Bab Satu';
const SENDER_ID = 41;
const PLAYER_URL = 'file:///' + path.join(productRoot, 'vn-player', 'player.html').replace(/\\/g, '/');

// --- direktori milik test -------------------------------------------------------

function createOwnedRoot() {
    const runId = crypto.randomUUID();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vn06a-ext-'));
    fs.writeFileSync(path.join(root, OWNER_MARKER), JSON.stringify({
        runId, harness: 'tests/vn/helpers/extension-boot.js'
    }));
    return { root, runId };
}

function comparable(p) {
    return process.platform === 'win32' ? p.toLowerCase() : p;
}

/**
 * Hapus akar temp, tapi hanya bila tiga hal terbukti tepat sebelum penghapusan:
 * direktori biasa (bukan symlink/junction), realpath-nya langsung di bawah temp
 * sistem, dan penandanya milik eksekusi ini.
 */
function removeOwnedRoot(owned) {
    const stat = fs.lstatSync(owned.root);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new Error('Akar test bukan direktori biasa lagi: ' + owned.root);
    }
    const real = fs.realpathSync(owned.root);
    if (comparable(path.dirname(real)) !== comparable(fs.realpathSync(os.tmpdir()))) {
        throw new Error('Menolak menghapus direktori di luar temp: ' + real);
    }
    const marker = JSON.parse(fs.readFileSync(path.join(real, OWNER_MARKER), 'utf8'));
    if (marker.runId !== owned.runId) throw new Error('Penanda bukan milik test ini: ' + real);
    fs.rmSync(real, { recursive: true, force: true });
}

function writeJson(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

// --- jam tiruan -------------------------------------------------------------------

function installClock(sandbox) {
    let now = 1000;
    let nextId = 0;
    const timers = new Map();
    sandbox.setTimeout = (fn, ms, ...args) => {
        const id = ++nextId;
        timers.set(id, { due: now + Math.max(0, Number(ms) || 0), ms: Number(ms) || 0, fn: () => fn(...args), every: 0 });
        return id;
    };
    sandbox.clearTimeout = (id) => { timers.delete(id); };
    sandbox.setInterval = (fn, ms, ...args) => {
        const every = Math.max(1, Number(ms) || 0);
        const id = ++nextId;
        timers.set(id, { due: now + every, ms: every, fn: () => fn(...args), every });
        return id;
    };
    sandbox.clearInterval = (id) => { timers.delete(id); };
    sandbox.performance = { now: () => now };
    return {
        now: () => now,
        /** Delay asli tiap timer yang masih menunggu. */
        pendingDelays: () => [...timers.values()].map((t) => t.ms),
        /**
         * Majukan jam. Timer yang jatuh tempo dijalankan berurutan menurut waktunya,
         * dan sesudah tiap timer pekerjaan async yang lahir darinya diberi kesempatan
         * selesai lebih dulu.
         */
        async advance(ms, settle) {
            const target = now + ms;
            for (;;) {
                let pickedId = null;
                let picked = null;
                for (const [id, t] of timers) {
                    if (t.due <= target && (!picked || t.due < picked.due)) { pickedId = id; picked = t; }
                }
                if (!picked) break;
                now = picked.due;
                if (picked.every) picked.due += picked.every;
                else timers.delete(pickedId);
                picked.fn();
                await settle();
            }
            now = target;
            await settle();
        }
    };
}

// --- kejadian window ----------------------------------------------------------------

function installWindowEvents(sandbox) {
    const listeners = new Map();
    sandbox.window.addEventListener = (type, fn) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
    };
    sandbox.window.removeEventListener = (type, fn) => {
        const set = listeners.get(type);
        if (set) set.delete(fn);
    };
    return {
        count: (type) => (listeners.get(type) ? listeners.get(type).size : 0),
        dispatch(type, detail) {
            const event = Object.assign({ type, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } }, detail);
            [...(listeners.get(type) || [])].forEach((fn) => fn(event));
            return event;
        }
    };
}

// --- pemuatan <script> ----------------------------------------------------------------

function scriptPathOf(src) {
    try {
        return fileURLToPath(new URL(String(src).split('?')[0]));
    } catch (e) {
        return '';
    }
}

/** Pohon elemen tiruan; dipakai menemukan layar status boot dan tombolnya. */
function walk(node, visit) {
    if (!node) return;
    visit(node);
    (node.children || []).forEach((child) => walk(child, visit));
}

/**
 * @param {object} [options]
 * @param {object[]} [options.script] naskah chapter yang dijalankan core
 * @param {Record<string, string>} [options.files] berkas relatif terhadap folder novel
 * @param {Record<string, Function>} [options.invoke] jawaban kanal invoke tertentu
 * @param {string[]} [options.modules] modul player tambahan (mis. 'effects.js',
 *   'transitions.js'), dimuat sesudah display-controller seperti urutan player.html
 * @param {function(object, object): void} [options.prepareDocument] dipanggil untuk
 *   tiap dokumen, termasuk dokumen hasil muat ulang, sebelum modul player dimuat
 * @param {object} [options.previewManager] jawaban preview-manager yang ditimpa
 * @param {boolean} [options.withoutStateFormat] dokumen tanpa js/extension-state.js,
 *   seperti player lama yang belum memuatnya
 */
function createExtensionBoot(options = {}) {
    const owned = createOwnedRoot();
    const novelDir = path.join(owned.root, NOVEL_TITLE);
    const chapterDir = path.join(novelDir, CHAPTER);
    const script = options.script || [{ type: 'dialogue', text: 'Baris pertama' }];
    writeJson(path.join(novelDir, 'novel-meta.json'), { title: NOVEL_TITLE });
    writeJson(path.join(chapterDir, 'script.json'), script);
    Object.entries(options.files || {}).forEach(([rel, content]) => writeNovelFile(rel, content));

    function writeNovelFile(rel, content) {
        const file = path.join(novelDir, rel);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
    }

    // Catatan bersama lintas dokumen: muat ulang mengganti dokumen, bukan riwayatnya.
    const timeline = [];
    const shownDialogue = [];
    const unhandled = [];
    const sentToMain = [];
    const contextSends = [];
    const reloads = [];
    const droppedOnReload = [];

    // --- sisi main: core dan handler IPC produk ---
    const { core, jendela } = muatCoreTerisolasi({ naskah: script });
    // Akar novel core diarahkan ke direktori test; dengan begitu story-vars dan
    // pemeriksaan keberadaan novel tidak pernah menyentuh folder novel aplikasi.
    core.init(() => jendela, owned.root);
    core.setState({
        currentVNScript: script,
        currentVNIndex: 0,
        currentVNState: { backgroundStack: [{ type: null, src: null }], bgmState: { src: null, volume: undefined }, lastSpeaker: null, variables: {} },
        vnDialogueHistory: [],
        currentStoryTitle: NOVEL_TITLE,
        currentChapter: CHAPTER
    });
    const mainHandlers = muatIpcHandlers({
        core, jendela, rootData: owned.root, previewManager: options.previewManager
    });
    const mainReceived = [];
    const toMain = [];
    const toRenderer = [];
    // Handler main dari modul lain (save-system) yang dipasang test sesudah rakitan.
    const extraMainHandlers = {};

    // webContents dokumen player. Objeknya satu dengan yang dipakai core untuk
    // mengirim payload, dan itu juga `event.sender` tiap IPC dari renderer, sama
    // seperti di Electron.
    const sender = jendela.webContents;
    const loadListeners = [];
    const senderListeners = new Map();
    const mainSends = [];
    let pendingReload = false;
    let holdReloadFinish = false;
    let reloadAwaitingFinish = false;
    let senderDestroyed = false;
    let senderUrl = PLAYER_URL;
    sender.id = SENDER_ID;
    sender.isDestroyed = () => senderDestroyed;
    sender.getURL = () => senderUrl;
    sender.once = (event, fn) => { if (event === 'did-finish-load') loadListeners.push(fn); };
    // Event webContents yang didengar main (potret state extension VN-06 B).
    sender.on = (event, fn) => {
        if (!senderListeners.has(event)) senderListeners.set(event, new Set());
        senderListeners.get(event).add(fn);
        return sender;
    };
    sender.removeListener = (event, fn) => {
        const set = senderListeners.get(event);
        if (set) set.delete(fn);
        return sender;
    };
    function emitSender(event, ...args) {
        [...(senderListeners.get(event) || [])].forEach((fn) => fn(...args));
    }
    sender.reload = () => {
        reloads.push({ atTimeline: timeline.length });
        pendingReload = true;
    };
    const originalMainSend = sender.send;
    sender.send = (channel, data) => {
        if (senderDestroyed) throw new Error('Object has been destroyed');
        originalMainSend(channel, data);
        mainSends.push({ channel, data });
        if (channel === 'vn-engine:set-chapter-context') contextSends.push(data);
        toRenderer.push({ channel, data });
    };

    const approvals = [];
    const invokeLog = [];
    const invokeOverrides = Object.assign({
        'get-hub-config': () => ({ success: false }),
        'vn-engine:resolve-effective-css': () => ({ cascadeMode: 'inherit', novelUrl: null, chapterUrl: null })
    }, options.invoke);

    function invoke(channel, payload) {
        invokeLog.push(channel);
        if (invokeOverrides[channel]) return Promise.resolve().then(() => invokeOverrides[channel](payload));
        if (channel === 'security:approve-extension') {
            let answer;
            const promise = new Promise((resolve) => { answer = resolve; });
            approvals.push({ payload, answer, answered: false });
            timeline.push('persetujuan-diminta:' + payload.name);
            return promise;
        }
        const handler = mainHandlers[channel];
        if (handler) return Promise.resolve().then(() => handler({ sender }, payload));
        return Promise.reject(new Error('Kanal invoke tidak tersedia di harness: ' + channel));
    }

    // --- sisi renderer: satu dokumen player ---
    let holdScripts = false;
    const documents = [];

    function runScript(doc, el) {
        const s = doc.sandbox;
        const url = String(el.src || '');
        const file = scriptPathOf(url);
        if (!file || !fs.existsSync(file)) {
            timeline.push('script-gagal-dibaca:' + path.basename(file || url));
            if (typeof el.onerror === 'function') el.onerror({ type: 'error' });
            return;
        }
        const code = fs.readFileSync(file, 'utf8');
        s.document.currentScript = el;
        try {
            vm.runInContext(code, s, { filename: url });
        } catch (error) {
            // Browser melaporkan exception top-level sebagai ErrorEvent di window
            // selagi currentScript masih menunjuk elemennya, lalu `load` tetap menyala.
            doc.windowEvents.dispatch('error', {
                message: String((error && error.message) || error), filename: url, error
            });
        } finally {
            s.document.currentScript = null;
        }
        if (typeof el.onload === 'function') el.onload({ type: 'load' });
    }

    function openDocument() {
        const player = buatPlayer({ state: options.state });
        const s = player.sandbox;
        const doc = { player, sandbox: s, alive: true, listeners: new Map(), scripts: [] };
        doc.clock = installClock(s);
        doc.windowEvents = installWindowEvents(s);
        s.__trace = (entry) => { timeline.push(entry); };

        const ipcRenderer = {
            on: (channel, fn) => { doc.listeners.set(channel, fn); },
            removeListener: (channel, fn) => { if (doc.listeners.get(channel) === fn) doc.listeners.delete(channel); },
            send: (channel, ...args) => {
                // Dokumen yang sudah diganti tidak mengirim apa pun lagi.
                if (!doc.alive) return;
                player.terkirim.push([channel, ...args]);
                sentToMain.push([channel, ...args]);
                toMain.push({ channel, args });
                if (channel === 'vn-engine:ready') timeline.push('ready');
            },
            invoke: (channel, payload) => (doc.alive ? invoke(channel, payload) : new Promise(() => {}))
        };
        s.require = (name) => {
            if (name === 'electron') return { ipcRenderer };
            if (name === 'path') return path;
            if (name === 'fs') return fs;
            throw new Error('Modul tak tersedia di sandbox boot: ' + name);
        };
        s.__dirname = path.join(productRoot, 'vn-player');

        const body = s.document.body;
        const appendToBody = body.appendChild.bind(body);
        body.appendChild = (el) => {
            appendToBody(el);
            // Elemen tiruan tidak punya tree, jadi remove()-nya no-op. Yang dipasang ke
            // body diberi remove() sungguhan supaya "layar status sudah dicabut" bisa
            // dibuktikan. <script> yang dicabut tetap berjalan, sama seperti browser.
            el.remove = () => {
                const i = body.children.indexOf(el);
                if (i >= 0) body.children.splice(i, 1);
                el.isConnected = false;
            };
            if (el && el.tagName === 'SCRIPT') doc.scripts.push(el);
            return el;
        };
        s.document.currentScript = null;
        s.document.querySelector = () => null;
        if (typeof options.prepareDocument === 'function') options.prepareDocument(s, player);

        // --- modul player produk, urut seperti player.html ---
        delete s.VNRegistry;
        doc.bus = player.muat('engine-bus.js', 'VNBus');
        doc.registry = player.muat('registry.js', 'VNRegistry');
        player.muat('hub-bridge-commands.js', 'VNRegistry');
        if (!options.withoutStateFormat) doc.stateFormat = player.muat('extension-state.js', 'VNExtensionState');
        doc.loader = player.muat('extension-loader.js', 'VNExtensionLoader');
        Object.assign(s.VNSprites, {
            updateResponsiveScaling() {}, refreshSpriteScales() {}, clearDynamicCharSprites() {},
            clearAllSprites() {}, setupSpriteSlots() {}
        });
        s.VNTypewriter = { typeWriter(text) { shownDialogue.push(text); timeline.push('dialog:' + text); } };
        s.VNPanels.setupUIListeners = () => {};
        s.VNInput.setupKeyboard = () => {};
        player.muat('display-controller.js', 'VNDisplay');
        (options.modules || []).forEach((file) => player.muat(file, 'undefined'));
        player.muat('init.js', 'VNLifecycle');
        documents.push(doc);
        return doc;
    }

    let current = openDocument();

    function runPendingScripts() {
        let ran = 0;
        while (current.scripts.length) { runScript(current, current.scripts.shift()); ran++; }
        return ran;
    }

    function finishReload() {
        reloadAwaitingFinish = false;
        loadListeners.splice(0).forEach((fn) => fn());
    }

    function performReload() {
        pendingReload = false;
        const old = current;
        emitSender('did-start-navigation', { url: senderUrl, isMainFrame: true, isSameDocument: false });
        old.windowEvents.dispatch('beforeunload');
        old.alive = false;
        old.scripts.length = 0;
        droppedOnReload.push(...toRenderer.splice(0));
        current = openDocument();
        if (holdReloadFinish) { reloadAwaitingFinish = true; return; }
        finishReload();
    }

    function deliverToMain({ channel, args }) {
        mainReceived.push(channel);
        const handler = mainHandlers[channel] || extraMainHandlers[channel];
        // Frame pengirim = frame utama dokumen, seperti IPC dari dokumen player.
        // `mainFrame` cuma diisi test yang menguji pemeriksaan frame.
        if (handler) handler({ sender, senderFrame: sender.mainFrame }, ...args);
        else unhandled.push(channel);
    }

    function deliverToRenderer({ channel, data }) {
        const fn = current.listeners.get(channel);
        if (channel === 'vn-engine:update-display' && data) {
            timeline.push('payload:' + (data.type === 'custom' ? 'custom:' + data.command : data.type + ':' + (data.text || '')));
        }
        if (fn) fn({}, data);
    }

    /** Biarkan pekerjaan async selesai, script dimuat, dan IPC tersalurkan dua arah. */
    async function settle(rounds = 40) {
        for (let i = 0; i < rounds; i++) {
            await new Promise((resolve) => setImmediate(resolve));
            if (pendingReload) performReload();
            if (!holdScripts) runPendingScripts();
            while (toMain.length) deliverToMain(toMain.shift());
            while (toRenderer.length) deliverToRenderer(toRenderer.shift());
        }
    }

    function bootOverlays() {
        const found = [];
        walk(current.sandbox.document.body, (node) => { if (node.id === 'vn-boot-status') found.push(node); });
        return found;
    }

    return {
        // Milik dokumen yang sedang tampil; berganti sesudah muat ulang.
        get sandbox() { return current.sandbox; },
        get player() { return current.player; },
        get clock() { return current.clock; },
        get registry() { return current.registry; },
        get bus() { return current.bus; },
        get loader() { return current.loader; },
        get windowEvents() { return current.windowEvents; },

        core,
        mainHandlers,
        sender,
        timeline,
        shownDialogue,
        approvals,
        invokeLog,
        mainReceived,
        sentToMain,
        contextSends,
        mainSends,
        reloads,
        droppedOnReload,
        documentCount: () => documents.length,
        /** Picu event webContents yang didengar main, mis. 'destroyed'. */
        emitSender,
        /** Jendela ditutup: webContents hancur lalu 'destroyed' dipancarkan. */
        destroySender() { senderDestroyed = true; emitSender('destroyed'); },
        /** Jendela yang sama menampilkan dokumen lain (hub, custom player). */
        setSenderUrl(url) { senderUrl = url; },
        /** Kirim dari dokumen yang sedang tampil, seperti ipcRenderer.send di sana. */
        sendFromRenderer(channel, ...args) { current.sandbox.require('electron').ipcRenderer.send(channel, ...args); },
        /** Kirim langsung ke handler main, seperti pesan yang sudah tiba di main. */
        deliverToMainNow(channel, ...args) { deliverToMain({ channel, args }); },
        /** Pasang handler main tambahan (mis. milik save-system produk). */
        addMainHandlers(handlers) { Object.assign(extraMainHandlers, handlers); },
        paths: { root: owned.root, novelDir, chapterDir, novelTitle: NOVEL_TITLE, chapter: CHAPTER },
        writeNovelFile,
        removeNovelFile(rel) { fs.rmSync(path.join(novelDir, rel), { force: true }); },
        settle,
        advance: (ms) => current.clock.advance(ms, () => settle(4)),
        holdScripts(on) { holdScripts = !!on; },
        runPendingScripts,
        pendingScripts: () => current.scripts.length,
        /** Tahan `did-finish-load` dokumen hasil muat ulang sampai finishReload(). */
        holdReload(on) { holdReloadFinish = !!on; },
        finishReload() { if (reloadAwaitingFinish) finishReload(); },

        /**
         * Kirim chapter context seperti main sesudah player.html selesai dimuat, lewat
         * pintu kirim produk yang sama (core.sendChapterContext). Catatan yang ditinggal
         * pintu itu yang dipakai Coba Lagi; context yang dikirim langsung ke sender
         * tidak akan dikenali main sebagai miliknya.
         */
        sendChapterContext(overrides = {}) {
            const chapter = overrides.chapter || CHAPTER;
            core.sendChapterContext(sender, Object.assign({
                storyTitle: NOVEL_TITLE,
                chapter,
                basePath: path.join(novelDir, chapter).replace(/\\/g, '/'),
                novelPath: novelDir.replace(/\\/g, '/'),
                enginePath: path.join(productRoot, 'vn-player')
            }, overrides));
        },
        /** Kirim payload langsung ke renderer, seperti sisa balasan sesi lama. */
        sendToRenderer(channel, data) { toRenderer.push({ channel, data }); },
        answerApproval(index, approved) {
            const item = approvals[index];
            if (!item) throw new Error('Tidak ada permintaan persetujuan ke-' + index);
            item.answered = true;
            item.answer(!!approved);
        },
        readyCount: () => mainReceived.filter((c) => c === 'vn-engine:ready').length,
        readySent: () => sentToMain.filter((x) => x[0] === 'vn-engine:ready').length,
        sentCount: (channel) => sentToMain.filter((x) => x[0] === channel).length,
        bootOverlay() {
            const list = bootOverlays();
            return list.length ? list[list.length - 1] : null;
        },
        overlayText(overlay) {
            const parts = [];
            walk(overlay, (node) => { if (node.textContent) parts.push(node.textContent); });
            return parts.join('\n');
        },
        bootButton(action) {
            let button = null;
            walk(this.bootOverlay(), (node) => { if (node.dataset && node.dataset.bootAction === action) button = node; });
            return button;
        },
        clickBootAction(action) {
            const button = this.bootButton(action);
            if (!button) throw new Error('Tombol boot tidak ada: ' + action);
            button.onclick({ type: 'click' });
        },
        dispatchWindow: (type, detail) => current.windowEvents.dispatch(type, detail),
        cleanup() { removeOwnedRoot(owned); }
    };
}

module.exports = { createExtensionBoot, NOVEL_TITLE, CHAPTER, PLAYER_URL };
