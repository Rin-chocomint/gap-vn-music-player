'use strict';

// HUD beban kerja: penghitung CPU di main.js dan siklus hidup HUD di renderer.
// Yang paling dijaga di sini adalah HUD yang mati benar-benar tidak memasang
// timer, rAF, atau listener apa pun.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM, VirtualConsole } = require('jsdom');

const root = path.join(__dirname, '../..');
const mainSource = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
const hudSource = fs.readFileSync(path.join(root, 'renderer/components/debug-hud.js'), 'utf8');

const plain = value => JSON.parse(JSON.stringify(value));

function section(source, start, end) {
    const a = source.indexOf(start);
    const b = source.indexOf(end, a);
    assert.ok(a >= 0 && b > a, `bagian ${start} tidak ditemukan`);
    return source.slice(a, b);
}

// ---- main.js ----

function mainFixture() {
    const metrics = { list: [] };
    const contents = [];
    const ctx = vm.createContext({
        Map, Set, Math, Date,
        app: { getAppMetrics: () => metrics.list },
        BrowserWindow: { getAllWindows: () => [{}, {}] },
        require: (name) => (name === 'electron'
            ? { webContents: { getAllWebContents: () => contents } }
            : require(name))
    });
    vm.runInContext(section(mainSource, 'const DEBUG_HUD_MAX_SAMPLE_GAP_MS', "ipcMain.handle('debug-hud:get-metrics'")
        + '\nglobalThis.collect = collectDebugHudMetrics;', ctx);
    const wc = (pid, url) => ({ isDestroyed: () => false, getOSProcessId: () => pid, getURL: () => url });
    return { ctx, metrics, contents, wc };
}

const proc = (pid, type, cumulative, workingSetSize = 1024) => ({
    pid, type, cpu: { cumulativeCPUUsage: cumulative }, memory: { workingSetSize, privateBytes: workingSetSize / 2 }
});

test('CPU dihitung dari selisih cumulativeCPUUsage, 100 berarti satu inti penuh', () => {
    const f = mainFixture();
    f.metrics.list = [proc(1, 'Browser', 10), proc(2, 'Tab', 4)];
    const first = plain(f.ctx.collect(1000));
    assert.deepEqual(first.processes.map(p => p.cpu), [null, null]);

    f.metrics.list = [proc(1, 'Browser', 10.25), proc(2, 'Tab', 5)];
    const second = plain(f.ctx.collect(2000));
    assert.deepEqual(second.processes.map(p => p.cpu), [25, 100]);
    assert.equal(second.windows, 2);
    assert.ok(second.logicalCores >= 1);
});

test('sampel yang lebih tua dari 5 detik tidak dipakai, dan pid yang mati dibuang', () => {
    const f = mainFixture();
    f.metrics.list = [proc(1, 'Browser', 10), proc(2, 'Tab', 4)];
    f.ctx.collect(1000);
    f.metrics.list = [proc(1, 'Browser', 70)];
    const late = plain(f.ctx.collect(60000));
    assert.equal(late.processes[0].cpu, null);
    // pid 2 sudah tidak ada; kalau pid itu dipakai ulang, tidak boleh mewarisi sampel lama.
    f.metrics.list = [proc(1, 'Browser', 70.5), proc(2, 'Tab', 900)];
    const next = plain(f.ctx.collect(61000));
    assert.deepEqual(next.processes.map(p => p.cpu), [50, null]);
});

test('proses renderer diberi label sesuai isi webContents-nya', () => {
    const f = mainFixture();
    f.contents.push(
        f.wc(2, 'file:///E:/app/index.html'),
        f.wc(3, 'file:///E:/app/renderer/screens/themes/card-home/shell.html'),
        f.wc(4, 'https://music.youtube.com/watch?v=x'),
        f.wc(5, 'https://open.spotify.com/'),
        f.wc(6, 'file:///E:/app/mini-player.html')
    );
    f.metrics.list = [2, 3, 4, 5, 6].map(pid => proc(pid, 'Tab', 1));
    const labels = plain(f.ctx.collect(1000)).processes.map(p => p.label);
    assert.deepEqual(labels, ['Jendela utama', 'Tema GUI', 'YouTube Music', 'Spotify', 'mini-player.html']);
});

// Potongan kode di atas lulus walau handlernya terselip di dalam fungsi lain, dan
// itu pernah terjadi: blok HUD masuk ke dalam handler open-main-devtools sehingga
// baru terdaftar setelah DevTools dibuka. Pendaftarannya harus di tingkat atas.
test('handler debug-hud:get-metrics didaftarkan di tingkat atas main.js', t => {
    let acorn;
    try {
        acorn = require('acorn');
    } catch (e) {
        t.skip('acorn tidak tersedia di node_modules');
        return;
    }
    const program = acorn.parse(mainSource, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true, allowReturnOutsideFunction: true });
    const topLevel = program.body.some(node => node.type === 'ExpressionStatement'
        && node.expression.type === 'CallExpression'
        && node.expression.callee.type === 'MemberExpression'
        && node.expression.callee.object.name === 'ipcMain'
        && node.expression.callee.property.name === 'handle'
        && node.expression.arguments[0]
        && node.expression.arguments[0].value === 'debug-hud:get-metrics');
    assert.ok(topLevel, 'ipcMain.handle(\'debug-hud:get-metrics\') tidak ada di tingkat atas');
});

// ---- renderer ----

function hudFixture(t, { saved = false } = {}) {
    const dom = new JSDOM(`
        <input type="checkbox" id="toggle-debug-hud-checkbox">
        <audio id="background-audio"></audio>
        <video id="character-background"></video>
        <webview id="external-webview" src="https://music.youtube.com/"></webview>
    `, { url: 'http://localhost/', runScripts: 'outside-only', virtualConsole: new VirtualConsole() });
    t.after(() => dom.window.close());
    const ctx = dom.getInternalVMContext();
    const timers = { intervals: new Map(), rafs: new Map(), nextId: 0, cleared: [], cancelled: [] };
    const invokes = [];
    Object.assign(ctx, {
        setInterval(fn) { const id = ++timers.nextId; timers.intervals.set(id, fn); return id; },
        clearInterval(id) { timers.cleared.push(id); timers.intervals.delete(id); },
        requestAnimationFrame(fn) { const id = ++timers.nextId; timers.rafs.set(id, fn); return id; },
        cancelAnimationFrame(id) { timers.cancelled.push(id); timers.rafs.delete(id); },
        ipcRenderer: {
            invoke: async (channel) => {
                invokes.push(channel);
                return { logicalCores: 4, windows: 1, webContents: 3, processes: [
                    { pid: 1, type: 'Browser', name: '', label: '', cpu: 12, workingSetKb: 204800, privateKb: 102400 },
                    { pid: 2, type: 'Tab', name: '', label: 'Jendela utama', cpu: 30, workingSetKb: 307200, privateKb: 204800 }
                ] };
            }
        },
        controlMode: 'local'
    });
    if (saved) dom.window.sessionStorage.setItem('savedDebugHud', 'true');
    vm.runInContext(`${hudSource}\nglobalThis.debugHud = debugHud;`, ctx);
    dom.window.document.dispatchEvent(new dom.window.Event('DOMContentLoaded'));
    const doc = dom.window.document;
    return { dom, ctx, doc, timers, invokes, hud: () => doc.getElementById('debug-hud') };
}

const flush = () => new Promise(r => setImmediate(r));

test('HUD yang mati tidak memasang timer, rAF, maupun elemen', t => {
    const f = hudFixture(t);
    assert.equal(f.hud(), null);
    assert.equal(f.timers.intervals.size, 0);
    assert.equal(f.timers.rafs.size, 0);
    assert.deepEqual(f.invokes, []);
});

test('checkbox menyalakan HUD, menulis metrik, lalu mematikannya bersih', async t => {
    const f = hudFixture(t);
    const box = f.doc.getElementById('toggle-debug-hud-checkbox');
    box.checked = true;
    box.dispatchEvent(new f.dom.window.Event('change'));
    await flush();

    assert.ok(f.hud(), 'elemen HUD harus ada');
    assert.equal(f.timers.intervals.size, 1);
    assert.equal(f.timers.rafs.size, 1);
    assert.deepEqual(f.invokes, ['debug-hud:get-metrics']);
    const text = f.hud().textContent;
    assert.match(text, /CPU total 42\.0% inti \(10\.5% dari 4 inti\)/);
    assert.match(text, /Jendela utama\s+30\.0%\s+300 MB/);
    assert.match(text, /Main process\s+12\.0%/);
    assert.match(text, /Musik: lokal, tidak ada lagu/);
    assert.match(text, /Video wallpaper: tidak dimuat/);
    assert.match(text, /Webview YouTube Music: dimuat, 0 pesan\/dtk/);
    assert.equal(f.dom.window.sessionStorage.getItem('savedDebugHud'), 'true');

    box.checked = false;
    box.dispatchEvent(new f.dom.window.Event('change'));
    assert.equal(f.hud(), null);
    assert.equal(f.timers.intervals.size, 0);
    assert.equal(f.timers.rafs.size, 0);
    assert.equal(f.dom.window.sessionStorage.getItem('savedDebugHud'), 'false');
});

test('pesan webview dihitung selama HUD hidup dan listener dilepas saat mati', async t => {
    const f = hudFixture(t);
    const webview = f.doc.getElementById('external-webview');
    f.ctx.debugHud.setEnabled(true);
    await flush();
    for (let i = 0; i < 5; i++) webview.dispatchEvent(new f.dom.window.Event('ipc-message'));
    // Tick berikutnya membaca hitungannya.
    [...f.timers.intervals.values()][0]();
    await flush();
    assert.match(f.hud().textContent, /Webview YouTube Music: dimuat, [1-9]\d* pesan\/dtk/);

    f.ctx.debugHud.setEnabled(false);
    let counted = false;
    webview.addEventListener('ipc-message', () => { counted = true; });
    webview.dispatchEvent(new f.dom.window.Event('ipc-message'));
    assert.equal(counted, true);
    f.ctx.debugHud.setEnabled(true);
    await flush();
    assert.match(f.hud().textContent, /0 pesan\/dtk/, 'hitungan lama tidak boleh terbawa ke sesi HUD baru');
});

test('pilihan sesi dipulihkan saat jendela dimuat ulang', async t => {
    const f = hudFixture(t, { saved: true });
    await flush();
    assert.ok(f.hud());
    assert.equal(f.doc.getElementById('toggle-debug-hud-checkbox').checked, true);
});

test('main process yang gagal menjawab tidak menjatuhkan HUD', async t => {
    const f = hudFixture(t);
    f.ctx.ipcRenderer.invoke = async () => { throw new Error('tidak ada handler'); };
    f.ctx.debugHud.setEnabled(true);
    await flush();
    assert.match(f.hud().textContent, /Metrik proses tidak terbaca dari main process/);
    assert.match(f.hud().textContent, /Musik: lokal/);
});
