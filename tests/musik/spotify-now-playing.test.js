'use strict';

// Pembacaan status dari halaman Spotify: dua versi widget Now Playing, deteksi
// iklan, dan penangkapan elemen pemutar yang terpasang di DOM (diparkir).
// Fixture iklan meniru DOM Spotify yang diamati: bilah Now Playing bertanda
// data-testadtype="ad-type-ad", widget versi 2 tanpa gambar sampul, dan tautan
// konteks bertipe "ad". Isi widget versi 2 untuk lagu biasa belum dipetakan,
// jadi fixture lagu hanya memuat yang pasti ada: gambar sampul dan tautan artis.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM, VirtualConsole } = require('jsdom');

const source = fs.readFileSync(path.join(__dirname, '../../spotify-preload.js'), 'utf8');

const AD_V2 = (barAttributes = 'data-testadtype="ad-type-ad"', linkAttributes = 'data-context-item-type="ad"') => `
    <aside data-testid="now-playing-bar" ${barAttributes}>
        <div data-testid="now-playing-widget-v2" role="region" aria-label="Iklan">
            <a aria-label="Iklan" data-testid="context-link" ${linkAttributes} href="https://www.spotify.com/premium/"></a>
            <div><span>Spotify</span><span>Iklan - 1 dari 2</span></div>
        </div>
    </aside>`;

const TRACK_V2 = `
    <aside data-testid="now-playing-bar">
        <div data-testid="now-playing-widget-v2" role="region" aria-label="Sedang memutar">
            <img src="https://i.scdn.co/image/abc" alt="">
            <a href="/track/AAAAAAAAAAAAAAAAAAAAAA">Judul</a>
            <a href="/artist/BBBBBBBBBBBBBBBBBBBBBB">Artis</a>
        </div>
    </aside>`;

const TRACK_V1 = `
    <div data-testid="now-playing-widget">
        <img data-testid="cover-art-image" src="https://i.scdn.co/image/abc" alt="">
        <span data-testid="context-item-info-title">Judul</span>
        <a data-testid="context-item-info-artist" href="/artist/x">Artis</a>
    </div>`;

const SLIDER = '<div data-testid="playback-progressbar"><input type="range" min="0" max="200000" value="10000"></div>';

const AD_METADATA = { title: 'Iklan', artist: '', album: '', artwork: [] };
const TRACK_METADATA = { title: 'Judul', artist: 'Artis', album: 'Album', artwork: [] };

function mount(t, html, { metadata = AD_METADATA } = {}) {
    const dom = new JSDOM(html, {
        url: 'https://open.spotify.com/',
        runScripts: 'outside-only',
        virtualConsole: new VirtualConsole()
    });
    t.after(() => dom.window.close());
    const ctx = dom.getInternalVMContext();
    const messages = [];
    const intervals = [];
    const clock = { now: 1000 };
    let mainWorld = null;
    ctx.require = () => ({
        contextBridge: { executeInMainWorld(spec) { mainWorld = spec; } },
        ipcRenderer: {
            sendToHost: (channel, data) => messages.push({ channel, data: JSON.parse(JSON.stringify(data)) }),
            on() {}
        }
    });
    ctx.setInterval = (handler) => { intervals.push(handler); return intervals.length; };
    ctx.Date = { now: () => clock.now };
    if (metadata) Object.defineProperty(dom.window.navigator, 'mediaSession', { value: { metadata }, configurable: true });
    vm.runInContext(source, ctx, { filename: 'spotify-preload.js' });
    const sendState = intervals[0];
    assert.ok(mainWorld, 'hook main world tidak didaftarkan');

    // jsdom tidak mengimplementasikan play(); hook cuma butuh pemanggilannya.
    ctx.HTMLMediaElement.prototype.play = function () { return Promise.resolve(); };
    ctx.__hook = mainWorld.func;
    ctx.__args = mainWorld.args;
    vm.runInContext('__hook(...__args)', ctx);

    const document = dom.window.document;
    // Beri elemen media yang sudah ada di halaman (atau yang dibuat) keadaan terkendali.
    function control(element, initial = {}) {
        const state = { currentTime: 0, duration: 200, paused: false, ...initial };
        for (const key of Object.keys(state)) {
            Object.defineProperty(element, key, { get: () => state[key], configurable: true });
        }
        return state;
    }
    return {
        dom, document, clock, control, sendState,
        update: () => messages.filter(m => m.channel === 'playback-update').at(-1).data,
        tick() { sendState(); return this.update(); }
    };
}

// ---------------------------------------------------------------------------
// Deteksi iklan
// ---------------------------------------------------------------------------

test('penanda eksplisit di bilah Now Playing: iklan terbaca pada tick pertama', t => {
    const f = mount(t, AD_V2());
    const update = f.tick();
    assert.equal(update.isAd, true);
    assert.equal(update.adSignal, 'explicit');
});

test('tautan konteks bertipe ad saja, tanpa atribut di bilah, sudah cukup', t => {
    const f = mount(t, AD_V2(''));
    assert.equal(f.tick().isAd, true);
    assert.equal(f.update().adSignal, 'explicit');
});

test('atribut di bilah saja, tanpa tautan bertipe ad, sudah cukup', t => {
    const f = mount(t, AD_V2('data-testadtype="ad-type-ad"', ''));
    assert.equal(f.tick().isAd, true);
});

test('lagu biasa di widget versi 2 bukan iklan (dulu selektor widget lama membuat semua lagu terbaca iklan)', t => {
    const f = mount(t, TRACK_V2, { metadata: TRACK_METADATA });
    const update = f.tick();
    assert.equal(update.isAd, false);
    assert.equal(update.adSignal, '');
});

test('lagu biasa di widget versi 1 tetap bukan iklan', t => {
    const f = mount(t, TRACK_V1, { metadata: TRACK_METADATA });
    assert.equal(f.tick().isAd, false);
});

test('atribut data-testadtype selain ad-type-ad bukan iklan', t => {
    const f = mount(t, TRACK_V2.replace('data-testid="now-playing-bar"', 'data-testid="now-playing-bar" data-testadtype="ad-type-none"'), { metadata: TRACK_METADATA });
    assert.equal(f.tick().isAd, false);
});

test('ad-type-none di bilah adalah jawaban bukan iklan: aturan cadangan tidak boleh menimpanya', t => {
    // Widget tanpa sampul dan tanpa artis, Media Session tanpa artis: persis keadaan
    // yang oleh aturan cadangan dianggap iklan, tapi bilah menjawab "none".
    const f = mount(t, '<aside data-testid="now-playing-bar" data-testadtype="ad-type-none"><div data-testid="now-playing-widget-v2"></div></aside>');
    f.tick();
    f.clock.now += 5000;
    const update = f.tick();
    assert.equal(update.isAd, false);
    assert.equal(update.adSignal, '');
});

test('ad-type-none tidak menghalangi penanda eksplisit lain (tautan konteks bertipe ad)', t => {
    const f = mount(t, AD_V2('data-testadtype="ad-type-none"'));
    assert.equal(f.tick().isAd, true);
});

test('nilai data-testadtype yang belum dikenal tidak menutup aturan cadangan', t => {
    const f = mount(t, '<aside data-testid="now-playing-bar" data-testadtype="ad-type-baru"><div data-testid="now-playing-widget-v2"></div></aside>');
    f.tick();
    f.clock.now += 1500;
    const update = f.tick();
    assert.equal(update.isAd, true);
    assert.equal(update.adSignal, 'heuristic');
});

test('aturan cadangan: tanpa sampul dan tanpa artis baru dianggap iklan setelah bertahan sebentar', t => {
    const f = mount(t, '<aside data-testid="now-playing-bar"><div data-testid="now-playing-widget-v2"><span>Spotify</span></div></aside>');
    assert.equal(f.tick().isAd, false);
    f.clock.now += 500;
    assert.equal(f.tick().isAd, false);
    f.clock.now += 500;
    const update = f.tick();
    assert.equal(update.isAd, true);
    assert.equal(update.adSignal, 'heuristic');
});

test('aturan cadangan gugur begitu gambar sampul muncul, dan hitungannya mulai dari nol lagi', t => {
    const f = mount(t, '<aside data-testid="now-playing-bar"><div data-testid="now-playing-widget-v2" id="w"></div></aside>');
    f.tick();
    f.clock.now += 1500;
    assert.equal(f.tick().isAd, true);
    f.document.getElementById('w').innerHTML = '<img src="https://i.scdn.co/image/abc" alt="">';
    assert.equal(f.tick().isAd, false);
    f.document.getElementById('w').innerHTML = '';
    f.clock.now += 100;
    assert.equal(f.tick().isAd, false);
});

test('aturan cadangan tidak berlaku bila Media Session punya artis, atau tidak ada widget sama sekali', t => {
    const withArtist = mount(t, '<aside data-testid="now-playing-bar"><div data-testid="now-playing-widget-v2"></div></aside>', { metadata: TRACK_METADATA });
    withArtist.tick();
    withArtist.clock.now += 5000;
    assert.equal(withArtist.tick().isAd, false);

    const noWidget = mount(t, '<main></main>');
    noWidget.tick();
    noWidget.clock.now += 5000;
    assert.equal(noWidget.tick().isAd, false);
});

test('aturan cadangan tidak dipicu oleh tautan artis di widget', t => {
    const f = mount(t, '<aside data-testid="now-playing-bar"><div data-testid="now-playing-widget-v2"><a href="/artist/x">Artis</a></div></aside>');
    f.tick();
    f.clock.now += 5000;
    assert.equal(f.tick().isAd, false);
});

// ---------------------------------------------------------------------------
// Penangkapan elemen pemutar
// ---------------------------------------------------------------------------

test('elemen pemutar yang diparkir di permukaan parkir tertangkap walau terpasang di DOM', t => {
    const f = mount(t, `<div id="video-player-parking-surface"><video id="v"></video></div>${SLIDER}`, { metadata: TRACK_METADATA });
    const video = f.document.getElementById('v');
    const state = f.control(video, { currentTime: 14.6 });
    video.play();
    assert.equal(f.tick().currentTime, 14.6);
    state.currentTime = 15.1;
    assert.equal(f.tick().currentTime, 15.1);
});

test('video Canvas yang terpasang di DOM tanpa kunci atau sumber blob tidak tertangkap', t => {
    const f = mount(t, `<video id="canvas" src="https://canvaz.scdn.co/upload/loop.mp4"></video>${SLIDER}`, { metadata: TRACK_METADATA });
    const video = f.document.getElementById('canvas');
    f.control(video, { currentTime: 3 });
    video.play();
    // Posisi jatuh ke slider (10 dtk), bukan currentTime video latar.
    assert.equal(f.tick().currentTime, 10);
});

test('elemen terpasang yang membawa kunci EME tertangkap', t => {
    const f = mount(t, `<video id="v"></video>${SLIDER}`, { metadata: TRACK_METADATA });
    const video = f.document.getElementById('v');
    f.control(video, { currentTime: 21 });
    Object.defineProperty(video, 'mediaKeys', { value: {}, configurable: true });
    video.play();
    assert.equal(f.tick().currentTime, 21);
});

test('elemen terpasang dengan sumber blob (MSE) tertangkap', t => {
    const f = mount(t, `<video id="v"></video>${SLIDER}`, { metadata: TRACK_METADATA });
    const video = f.document.getElementById('v');
    f.control(video, { currentTime: 33 });
    Object.defineProperty(video, 'currentSrc', { value: 'blob:https://open.spotify.com/6b1f', configurable: true });
    video.play();
    assert.equal(f.tick().currentTime, 33);
});

test('elemen terpasang yang baru mendapat kunci EME sesudah play() tertangkap lewat event playing', t => {
    const f = mount(t, `<video id="v"></video>${SLIDER}`, { metadata: TRACK_METADATA });
    const video = f.document.getElementById('v');
    f.control(video, { currentTime: 44 });
    video.play();
    assert.equal(f.tick().currentTime, 10);
    Object.defineProperty(video, 'mediaKeys', { value: {}, configurable: true });
    video.dispatchEvent(new f.dom.window.Event('playing'));
    assert.equal(f.tick().currentTime, 44);
});

test('elemen lepas dari DOM tetap tertangkap seperti sebelumnya', t => {
    const f = mount(t, SLIDER, { metadata: TRACK_METADATA });
    const video = f.document.createElement('video');
    f.control(video, { currentTime: 7.5 });
    video.play();
    assert.equal(f.tick().currentTime, 7.5);
});
