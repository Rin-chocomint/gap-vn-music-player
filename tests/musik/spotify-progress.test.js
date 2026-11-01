'use strict';

// Posisi lagu Spotify yang dikirim preload harus mengikuti elemen media, bukan
// slider progres web player yang di webview ini cuma bergerak beberapa detik
// sekali. Hook main world dijalankan di realm yang sama dengan preload karena
// keduanya berbagi DOM; itu yang terjadi di Electron juga.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM, VirtualConsole } = require('jsdom');

const source = fs.readFileSync(path.join(__dirname, '../../spotify-preload.js'), 'utf8');

const PAGE = `
    <div data-testid="now-playing-widget">
        <span data-testid="context-item-info-title">Judul</span>
        <a data-testid="context-item-info-artist" href="/artist/x">Artis</a>
    </div>
    <div data-testid="playback-progressbar"><input type="range" min="0" max="200000" value="10000"></div>
`;

function mount(t) {
    const dom = new JSDOM(PAGE, {
        url: 'https://open.spotify.com/',
        runScripts: 'outside-only',
        virtualConsole: new VirtualConsole()
    });
    t.after(() => dom.window.close());
    const ctx = dom.getInternalVMContext();
    const messages = [];
    const intervals = [];
    let mainWorld = null;
    ctx.require = () => ({
        contextBridge: { executeInMainWorld(spec) { mainWorld = spec; } },
        ipcRenderer: {
            sendToHost: (channel, data) => messages.push({ channel, data: JSON.parse(JSON.stringify(data)) }),
            on() {}
        }
    });
    ctx.setInterval = (handler) => { intervals.push(handler); return intervals.length; };
    vm.runInContext(source, ctx, { filename: 'spotify-preload.js' });
    const sendState = intervals[0];
    assert.ok(mainWorld, 'hook main world tidak didaftarkan');

    // jsdom tidak mengimplementasikan play(); hook cuma butuh pemanggilannya.
    ctx.HTMLMediaElement.prototype.play = function () { return Promise.resolve(); };
    ctx.__hook = mainWorld.func;
    ctx.__args = mainWorld.args;
    vm.runInContext('__hook(...__args)', ctx);

    const media = dom.window.document.createElement('video');
    const state = { currentTime: 0, duration: 200, paused: false };
    for (const key of Object.keys(state)) {
        Object.defineProperty(media, key, { get: () => state[key], configurable: true });
    }
    media.play();

    const lastProgress = () => messages.filter(m => m.channel === 'playback-update').at(-1).data;
    return { dom, state, sendState, lastProgress, slider: dom.window.document.querySelector('input[type="range"]') };
}

test('posisi mengikuti elemen media walau slider Spotify tertinggal', t => {
    const f = mount(t);
    f.state.currentTime = 14.6;
    f.sendState();
    assert.equal(f.lastProgress().currentTime, 14.6);
    assert.equal(f.lastProgress().duration, 200);
    assert.equal(f.lastProgress().timeText, '0:14 / 3:20');
});

test('posisi dibaca segar tiap tick, tidak menunggu laporan berkala hook', t => {
    const f = mount(t);
    f.state.currentTime = 14.6;
    f.sendState();
    // Tanpa event media apa pun dan tanpa interval hook berjalan.
    f.state.currentTime = 15.1;
    f.sendState();
    assert.equal(f.lastProgress().currentTime, 15.1);
});

test('durasi media yang tidak cocok dengan slider (mis. iklan) jatuh ke slider', t => {
    const f = mount(t);
    f.state.duration = 30;
    f.state.currentTime = 4;
    f.sendState();
    assert.equal(f.lastProgress().currentTime, 10);
    assert.equal(f.lastProgress().duration, 200);
});

test('tanpa slider, posisi dan durasi dari elemen media seperti sebelumnya', t => {
    const f = mount(t);
    f.slider.remove();
    f.state.currentTime = 42;
    f.sendState();
    assert.equal(f.lastProgress().currentTime, 42);
    assert.equal(f.lastProgress().duration, 200);
});
