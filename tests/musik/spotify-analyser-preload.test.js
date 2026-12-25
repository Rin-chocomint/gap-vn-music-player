'use strict';

// Analyser visualizer di pemutar Spotify. Yang dijaga di sini bukan angka
// spektrumnya, tapi aturan yang membuat suara Spotify tetap aman: mati sampai
// diminta, context dipastikan berjalan sebelum elemen disambung, hanya sumber
// MSE/EME yang disentuh, dan batang visualizer tidak macet saat lagu dijeda.
// Web Audio sungguhan tidak ada di jsdom, jadi AudioContext di sini tiruan.
// Apakah audio Spotify memang terbaca hanya bisa dibuktikan di aplikasi dengan
// akun yang login.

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
    <div id="video-player-parking-surface"></div>
`;

const flush = () => new Promise(resolve => setImmediate(resolve));

function fakeAudio({ stuck = false, failTap = null, hangResume = false } = {}) {
    const record = { contexts: [], sources: [], log: [], spectrum: [] };
    class FakeAnalyser {
        constructor() {
            this.fftSize = 2048;
            this.smoothingTimeConstant = 0.8;
            this.outputs = [];
        }
        get frequencyBinCount() { return this.fftSize / 2; }
        connect(node) {
            this.outputs.push(node);
            return node;
        }
        getByteFrequencyData(array) {
            for (let i = 0; i < array.length; i++) array[i] = record.spectrum[i] || 0;
        }
    }
    class FakeAudioContext {
        constructor(options) {
            this.options = options;
            this.state = 'suspended';
            this.destination = { name: 'destination' };
            record.contexts.push(this);
        }
        createAnalyser() {
            this.analyser = new FakeAnalyser();
            return this.analyser;
        }
        createMediaElementSource(element) {
            if (failTap) throw Object.assign(new Error('elemen sudah tersambung'), { name: failTap });
            record.log.push('tap');
            const node = {
                element, outputs: [], disconnected: false,
                connect(target) { this.outputs.push(target); return target; },
                disconnect() { this.disconnected = true; }
            };
            record.sources.push(node);
            return node;
        }
        resume() {
            record.log.push('resume');
            if (hangResume) return new Promise(() => {});
            if (!stuck) this.state = 'running';
            return Promise.resolve();
        }
    }
    return { AudioContext: FakeAudioContext, record };
}

function mount(t, audioOptions = {}, configOverride = {}) {
    const consoleLogs = [];
    const virtualConsole = new VirtualConsole();
    virtualConsole.on('log', (...args) => consoleLogs.push(args));
    const dom = new JSDOM(PAGE, {
        url: 'https://open.spotify.com/',
        runScripts: 'outside-only',
        virtualConsole
    });
    t.after(() => dom.window.close());
    const ctx = dom.getInternalVMContext();
    const messages = [];
    const handlers = {};
    const timers = new Map();
    let nextTimer = 1;
    let mainWorld = null;
    ctx.require = () => ({
        contextBridge: { executeInMainWorld(spec) { mainWorld = spec; } },
        ipcRenderer: {
            sendToHost: (channel, data) => messages.push({ channel, data: JSON.parse(JSON.stringify(data)) }),
            on(channel, handler) { handlers[channel] = handler; }
        }
    });
    ctx.setInterval = (handler, ms) => {
        const id = nextTimer++;
        timers.set(id, { handler, ms });
        return id;
    };
    ctx.clearInterval = (id) => { timers.delete(id); };
    const audio = fakeAudio(audioOptions);
    dom.window.AudioContext = audio.AudioContext;
    vm.runInContext(source, ctx, { filename: 'spotify-preload.js' });
    assert.ok(mainWorld, 'hook main world tidak didaftarkan');
    Object.assign(mainWorld.args[4], configOverride);

    // jsdom tidak mengimplementasikan play(); hook cuma butuh pemanggilannya.
    ctx.HTMLMediaElement.prototype.play = function () { return Promise.resolve(); };
    ctx.__hook = mainWorld.func;
    ctx.__args = mainWorld.args;
    vm.runInContext('__hook(...__args)', ctx);
    const config = mainWorld.args[4];

    // Elemen pemutar Spotify: MSE/EME, tidak ditempel ke DOM. `src` mengganti
    // keadaan itu untuk elemen yang bukan pemutar lagu.
    // `parked` menaruhnya di permukaan parkir pemutar Spotify, `connected` di body
    // (seperti video Canvas); keduanya terpasang di DOM, tidak lepas seperti bawaan.
    function createMedia({ src = null, parked = false, connected = false } = {}) {
        const element = dom.window.document.createElement('video');
        const state = { paused: true, currentTime: 0, duration: 200 };
        for (const key of Object.keys(state)) {
            Object.defineProperty(element, key, { get: () => state[key], configurable: true });
        }
        if (src === null) Object.defineProperty(element, 'mediaKeys', { value: {}, configurable: true });
        else Object.defineProperty(element, 'currentSrc', { value: src, configurable: true });
        if (parked) dom.window.document.getElementById('video-player-parking-surface').appendChild(element);
        else if (connected) dom.window.document.body.appendChild(element);
        return { element, state };
    }

    const primary = createMedia();
    const samplers = () => [...timers.values()].filter(timer => timer.ms === config.sampleMs);
    const api = {
        dom, audio, config, primary,
        media: primary,
        createMedia,
        samplers,
        tick: () => samplers().forEach(timer => timer.handler()),
        fire: (ms) => [...timers.values()].filter(timer => timer.ms === ms).forEach(timer => timer.handler()),
        frames: () => messages.filter(m => m.channel === 'analyser-data').map(m => m.data),
        statuses: () => messages.filter(m => m.channel === 'analyser-status').map(m => ({ state: m.data.state, reason: m.data.reason })),
        states: () => messages.filter(m => m.channel === 'analyser-status').map(m => m.data.state),
        infos: () => messages.filter(m => m.channel === 'analyser-status').map(m => m.data.info),
        diags: () => messages.filter(m => m.channel === 'analyser-diag').map(m => m.data.info),
        consoleLogs,
        messages,
        flush,
        command: (arg) => handlers['spotify-command'](null, { command: 'setAnalyser', arg }),
        enable: () => api.command({ enabled: true }),
        disable: () => api.command({ enabled: false }),
        async start(item = primary) {
            item.state.paused = false;
            item.element.play();
            item.element.dispatchEvent(new dom.window.Event('playing'));
            await flush();
        },
        pause(item = primary) {
            item.state.paused = true;
            item.element.dispatchEvent(new dom.window.Event('pause'));
        }
    };
    return api;
}

test('mati secara bawaan: tidak ada AudioContext dan elemen tidak dialihkan', async t => {
    const f = mount(t);
    await f.start();
    assert.equal(f.audio.record.contexts.length, 0);
    assert.equal(f.audio.record.sources.length, 0);
    assert.equal(f.frames().length, 0);
    assert.equal(f.samplers().length, 0);
    assert.deepEqual(f.statuses(), []);
});

test('dinyalakan: context berjalan dulu, baru elemen disambung ke analyser, lalu satu frame per tick', async t => {
    const f = mount(t);
    f.enable();
    await f.start();
    const [ctx] = f.audio.record.contexts;
    assert.equal(f.audio.record.contexts.length, 1);
    assert.equal(ctx.state, 'running');
    assert.deepEqual(f.audio.record.log, ['resume', 'tap']);
    assert.equal(ctx.options.latencyHint, 'playback');
    assert.equal(ctx.analyser.fftSize, f.config.fftSize);
    assert.equal(ctx.analyser.smoothingTimeConstant, f.config.smoothing);
    assert.equal(f.audio.record.sources.length, 1);
    assert.equal(f.audio.record.sources[0].element, f.media.element);
    assert.deepEqual(f.audio.record.sources[0].outputs, [ctx.analyser]);
    // Suara tetap sampai ke speaker lewat analyser.
    assert.deepEqual(ctx.analyser.outputs, [ctx.destination]);

    f.audio.record.spectrum = [10, 20, 30];
    f.tick();
    const frames = f.frames();
    assert.equal(frames.length, 1);
    assert.equal(frames[0].data.length, 32);
    assert.deepEqual(frames[0].data.slice(0, 4), [10, 20, 30, 0]);
    assert.equal(frames[0].isPlaying, true);
    assert.deepEqual(f.states(), ['waiting', 'running']);
});

test('context yang tidak mau berjalan: elemen tidak disambung, jadi suara asli tidak tersentuh', async t => {
    const f = mount(t, { stuck: true });
    f.enable();
    await f.start();
    assert.equal(f.audio.record.sources.length, 0);
    assert.deepEqual(f.audio.record.log, ['resume']);
    assert.deepEqual(f.statuses().at(-1), { state: 'failed', reason: 'context-not-running' });
    f.tick();
    assert.equal(f.samplers().length, 0);
    assert.equal(f.frames().length, 0);
});

test('elemen yang sudah dipegang pihak lain gagal disambung tanpa mengganggu laporan status lagu', async t => {
    const f = mount(t, { failTap: 'InvalidStateError' });
    f.enable();
    await f.start();
    assert.equal(f.audio.record.sources.length, 0);
    assert.deepEqual(f.statuses().at(-1), { state: 'failed', reason: 'tap-failed:InvalidStateError' });
    assert.equal(f.frames().length, 0);
    f.fire(500);
    assert.ok(f.messages.some(m => m.channel === 'playback-update' && m.data.isPlaying === true));
});

test('jeda mengirim satu frame nol dan menghentikan sampling; lanjut memutar tidak menyambung ulang', async t => {
    const f = mount(t);
    f.enable();
    await f.start();
    f.audio.record.spectrum = [200, 150];
    f.tick();
    assert.equal(f.frames().length, 1);

    f.pause();
    const last = f.frames().at(-1);
    assert.deepEqual(last.data, new Array(32).fill(0));
    assert.equal(last.isPlaying, false);
    assert.equal(f.samplers().length, 0);
    f.tick();
    assert.equal(f.frames().length, 2);

    f.media.state.paused = false;
    f.media.element.dispatchEvent(new f.dom.window.Event('playing'));
    await f.flush();
    assert.equal(f.audio.record.sources.length, 1);
    assert.equal(f.samplers().length, 1);
});

test('elemen kedua (mis. iklan lalu lagu) disambung sekali ke analyser dan context yang sama', async t => {
    const f = mount(t);
    f.enable();
    await f.start();
    const second = f.createMedia();
    await f.start(second);
    assert.equal(f.audio.record.contexts.length, 1);
    assert.equal(f.audio.record.sources.length, 2);
    assert.equal(f.audio.record.sources[1].element, second.element);
    assert.deepEqual(f.audio.record.sources[1].outputs, [f.audio.record.contexts[0].analyser]);
    // Memutar elemen yang sama lagi tidak menyambung ulang.
    second.element.dispatchEvent(new f.dom.window.Event('playing'));
    await f.flush();
    assert.equal(f.audio.record.sources.length, 2);
    assert.equal(f.samplers().length, 1);
});

test('jeda dari elemen lama tidak menghentikan sampling elemen yang sedang main', async t => {
    const f = mount(t);
    f.enable();
    await f.start();
    const second = f.createMedia();
    await f.start(second);
    f.pause(f.media);
    assert.equal(f.samplers().length, 1);
});

test('sumber yang bukan MSE/EME dibiarkan: tidak ada context, tidak ada pengalihan suara', async t => {
    const f = mount(t);
    f.enable();
    const stray = f.createMedia({ src: 'https://cdn.example/efek.mp3' });
    await f.start(stray);
    assert.equal(f.audio.record.contexts.length, 0);
    assert.equal(f.audio.record.sources.length, 0);
    assert.deepEqual(f.statuses(), [
        { state: 'waiting', reason: 'no-media' },
        { state: 'waiting', reason: 'not-tappable' }
    ]);
});

test('sumber blob (MSE) tanpa kunci EME tetap boleh disambung', async t => {
    const f = mount(t);
    f.enable();
    const stream = f.createMedia({ src: 'blob:https://open.spotify.com/6b1f' });
    await f.start(stream);
    assert.equal(f.audio.record.sources.length, 1);
    assert.equal(f.samplers().length, 1);
});

test('tanpa sinyal selama ambang senyap: status silent sekali saja, running begitu ada suara', async t => {
    const f = mount(t);
    f.enable();
    await f.start();
    for (let i = 0; i < f.config.silentFrames; i++) f.tick();
    assert.deepEqual(f.states(), ['waiting', 'silent']);
    for (let i = 0; i < 5; i++) f.tick();
    assert.deepEqual(f.states(), ['waiting', 'silent']);
    f.audio.record.spectrum = [90];
    f.tick();
    assert.deepEqual(f.states(), ['waiting', 'silent', 'running']);
});

test('dimatikan: sampling berhenti dengan frame nol, tetapi sambungan audio tidak dibongkar', async t => {
    const f = mount(t);
    f.enable();
    await f.start();
    f.audio.record.spectrum = [120];
    f.tick();
    f.disable();
    assert.equal(f.samplers().length, 0);
    assert.deepEqual(f.frames().at(-1).data, new Array(32).fill(0));
    assert.equal(f.states().at(-1), 'off');
    assert.equal(f.audio.record.sources[0].disconnected, false);

    f.media.element.dispatchEvent(new f.dom.window.Event('playing'));
    await f.flush();
    assert.equal(f.samplers().length, 0);
});

test('dinyalakan saat lagu sudah berbunyi: langsung disambung tanpa menunggu event berikutnya', async t => {
    const f = mount(t);
    await f.start();
    assert.equal(f.audio.record.contexts.length, 0);
    f.enable();
    await f.flush();
    assert.equal(f.audio.record.sources.length, 1);
    assert.equal(f.samplers().length, 1);
});

test('perintah yang sama dikirim dua kali tidak menumpuk timer atau status', async t => {
    const f = mount(t);
    f.enable();
    f.enable();
    await f.start();
    f.enable();
    assert.equal(f.samplers().length, 1);
    assert.deepEqual(f.states(), ['waiting']);
});

test('perintah tanpa argumen dianggap mati', async t => {
    const f = mount(t);
    f.enable();
    await f.start();
    f.command(undefined);
    assert.equal(f.states().at(-1), 'off');
    assert.equal(f.samplers().length, 0);
});

test('context yang terhenti saat lagu berbunyi dilaporkan dan dicoba dilanjutkan', async t => {
    const f = mount(t);
    f.enable();
    await f.start();
    f.audio.record.spectrum = [80];
    f.tick();
    const [ctx] = f.audio.record.contexts;
    ctx.state = 'suspended';
    const resumes = () => f.audio.record.log.filter(entry => entry === 'resume').length;
    const before = resumes();
    f.tick();
    assert.equal(f.statuses().at(-1).state, 'failed');
    assert.equal(f.statuses().at(-1).reason, 'context-suspended');
    assert.equal(resumes(), before + 1);
    assert.equal(f.frames().length, 1);
});

// Diagnosis: penyebab diamnya visualizer di Spotify sungguhan harus terbaca dari
// log tanpa menebak, karena toast cuma tampil beberapa detik dan status
// 'waiting' tidak punya toast.

test('status membawa potret keadaan pemutar tanpa URL sumber', async t => {
    const f = mount(t);
    f.enable();
    const stream = f.createMedia({ src: 'blob:https://open.spotify.com/6b1f-rahasia' });
    await f.start(stream);
    f.audio.record.spectrum = [40, 20];
    f.tick();
    const info = f.infos().at(-1);
    assert.equal(info.media, true);
    assert.equal(info.paused, false);
    assert.equal(info.keys, false);
    assert.equal(info.src, 'blob');
    assert.equal(info.tapped, true);
    assert.equal(info.ctx, 'running');
    assert.equal(info.frames, 1);
    assert.equal(info.maxPeak, 40);
    assert.equal(info.seen, 1);
    assert.equal(JSON.stringify(f.infos()).includes('rahasia'), false);
});

test('alasan menunggu: belum ada elemen, lalu elemen yang masih dijeda', async t => {
    const f = mount(t);
    f.enable();
    assert.deepEqual(f.statuses(), [{ state: 'waiting', reason: 'no-media' }]);
    f.primary.element.play();
    f.primary.element.dispatchEvent(new f.dom.window.Event('playing'));
    await f.flush();
    assert.deepEqual(f.statuses().at(-1), { state: 'waiting', reason: 'paused' });
});

test('detak diagnosis: satu langsung saat dinyalakan, lalu tiap interval sampai dimatikan', async t => {
    const f = mount(t);
    f.enable();
    assert.equal(f.diags().length, 1);
    assert.equal(f.diags()[0].media, false);
    await f.start();
    f.fire(f.config.diagMs);
    assert.equal(f.diags().length, 2);
    assert.equal(f.diags()[1].tapped, true);
    f.fire(f.config.diagMs);
    assert.equal(f.diags().length, 3);
    f.disable();
    f.fire(f.config.diagMs);
    assert.equal(f.diags().length, 3);
});

test('potret keadaan menghitung elemen berbeda yang tertangkap hook', async t => {
    const f = mount(t);
    f.enable();
    await f.start();
    await f.start(f.createMedia());
    f.fire(f.config.diagMs);
    assert.equal(f.diags().at(-1).seen, 2);
});

test('status dan detak juga ditulis ke konsol webview Spotify', async t => {
    const f = mount(t);
    f.enable();
    await f.start();
    f.audio.record.spectrum = [50];
    f.tick();
    f.fire(f.config.diagMs);
    const lines = f.consoleLogs.map(args => args.join(' '));
    assert.ok(lines.some(line => /\[Spotify Analyser\] waiting no-media/.test(line)), lines.join('\n'));
    assert.ok(lines.some(line => /\[Spotify Analyser\] running/.test(line)), lines.join('\n'));
    assert.ok(lines.some(line => /\[Spotify Analyser\] diag \{/.test(line)), lines.join('\n'));
});

test('galat penyambungan tercatat di potret keadaan', async t => {
    const f = mount(t, { failTap: 'InvalidStateError' });
    f.enable();
    await f.start();
    assert.match(f.infos().at(-1).error, /^InvalidStateError: elemen sudah tersambung/);
});

test('elemen yang diparkir di DOM disambung ke analyser, dan potret keadaan mencatat keterpasangannya', async t => {
    const f = mount(t);
    f.enable();
    const parked = f.createMedia({ parked: true });
    await f.start(parked);
    assert.equal(f.audio.record.sources.length, 1);
    assert.equal(f.audio.record.sources[0].element, parked.element);
    f.fire(f.config.diagMs);
    const info = f.diags().at(-1);
    assert.equal(info.connected, true);
    assert.equal(info.parked, true);
    assert.equal(info.domMedia, 1);
});

test('video Canvas terpasang di DOM tanpa kunci atau blob dibiarkan: tidak tertangkap, tidak disambung', async t => {
    const f = mount(t);
    f.enable();
    const canvas = f.createMedia({ connected: true, src: 'https://canvaz.scdn.co/upload/loop.mp4' });
    await f.start(canvas);
    assert.equal(f.audio.record.contexts.length, 0);
    assert.deepEqual(f.statuses().at(-1), { state: 'waiting', reason: 'no-media' });
    f.fire(f.config.diagMs);
    assert.equal(f.diags().at(-1).media, false);
    assert.equal(f.diags().at(-1).domMedia, 1);
});

test('resume yang tidak pernah selesai dianggap gagal setelah batas waktu, elemen tidak disambung', async t => {
    const f = mount(t, { hangResume: true }, { resumeTimeoutMs: 5 });
    f.enable();
    await f.start();
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(f.audio.record.sources.length, 0);
    assert.deepEqual(f.statuses().at(-1), { state: 'failed', reason: 'context-not-running' });
    assert.match(f.infos().at(-1).error, /resume\(\) tidak membuat context berjalan/);
});
