'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM, VirtualConsole } = require('jsdom');

const source = fs.readFileSync(path.join(__dirname, '../../spotify-preload.js'), 'utf8');
const playlistId = '1234567890123456789012';
const trackA = 'AAAAAAAAAAAAAAAAAAAAAA';
const trackB = 'BBBBBBBBBBBBBBBBBBBBBB';

function row(position, trackId, title = 'Judul') {
    return `<div role="row" aria-rowindex="${position}"><div data-testid="tracklist-row">
        <div role="gridcell" aria-colindex="1"><button aria-label="Putar ${title}"></button></div>
        <a data-testid="internal-track-link" href="/intl-id/track/${trackId}">${title}</a>
        <a href="/intl-id/artist/ARTIS">Artis</a>
    </div></div>`;
}

function mount(html, pathname) {
    const dom = new JSDOM(html, {
        url: `https://open.spotify.com${pathname}`,
        runScripts: 'outside-only',
        virtualConsole: new VirtualConsole()
    });
    const ctx = dom.getInternalVMContext();
    const messages = [];
    const listeners = {};
    const intervals = [];
    ctx.require = () => ({
        contextBridge: { executeInMainWorld() {} },
        ipcRenderer: {
            sendToHost: (channel, data) => messages.push({ channel, data: JSON.parse(JSON.stringify(data)) }),
            on: (channel, handler) => { listeners[channel] = handler; }
        }
    });
    ctx.setInterval = (handler) => { intervals.push(handler); return intervals.length; };
    vm.runInContext(source, ctx, { filename: 'spotify-preload.js' });
    return {
        dom, messages, intervals,
        send(command, arg) {
            listeners['spotify-command'](null, { command, arg });
        },
        scanState() {
            this.send('scanRenderedPlaylist', { requestId: 1 });
            const message = messages.at(-1);
            assert.equal(message.channel, 'spotify-rendered-playlist');
            return message.data;
        },
        scan() { return this.scanState().snapshot; }
    };
}

function playlistPage(rows) {
    return `<main data-testid="playlist-page" data-test-uri="spotify:playlist:${playlistId}">
        <div data-testid="playlist-tracklist" role="grid">${rows}</div>
    </main>`;
}

test('scan eksplisit membaca baris yang ter-render dan mempertahankan lagu duplikat', (t) => {
    const app = mount(playlistPage(row(2, trackA, 'Pertama') + row(3, trackA, 'Pertama') + row(4, trackB, 'Kedua')),
        `/playlist/${playlistId}`);
    t.after(() => app.dom.window.close());
    assert.equal(app.messages.length, 0);
    assert.equal(app.intervals.length, 1);
    const result = app.scan();
    assert.equal(result.contextUri, `spotify:playlist:${playlistId}`);
    assert.equal(result.observedOnly, true);
    assert.deepEqual(result.entries.map(entry => [entry.position, entry.trackId, entry.title, entry.artist]), [
        [2, trackA, 'Pertama', 'Artis'], [3, trackA, 'Pertama', 'Artis'], [4, trackB, 'Kedua', 'Artis']
    ]);
    assert.deepEqual(app.scan(), result);
});

test('perubahan lokasi, URI basi dan halaman lain mengosongkan snapshot', (t) => {
    const app = mount(playlistPage(row(2, trackA)), `/playlist/${playlistId}`);
    t.after(() => app.dom.window.close());
    assert.equal(app.scan().entries.length, 1);
    app.dom.window.history.pushState({}, '', '/playlist/0000000000000000000000');
    assert.deepEqual(app.scan(), { contextUri: null, observedOnly: true, entries: [] });
    app.dom.window.history.pushState({}, '', '/search/lagu');
    assert.deepEqual(app.scan(), { contextUri: null, observedOnly: true, entries: [] });
});

test('grid rekomendasi di luar daftar playlist tidak ikut terbaca', (t) => {
    const html = playlistPage(row(2, trackA)) + `<aside role="grid">${row(2, trackB)}</aside>`;
    const app = mount(html, `/playlist/${playlistId}`);
    t.after(() => app.dom.window.close());
    assert.deepEqual(app.scan().entries.map(entry => entry.trackId), [trackA]);
});

test('baris dengan posisi atau tautan tidak sah menolak snapshot', (t) => {
    const app = mount(playlistPage(row(2, trackA) + row(2, trackB)), `/playlist/${playlistId}`);
    t.after(() => app.dom.window.close());
    assert.equal(app.scan().contextUri, null);
    const rows = app.dom.window.document.querySelectorAll('[data-testid="tracklist-row"]');
    rows[1].closest('[role="row"]').setAttribute('aria-rowindex', '3');
    rows[1].querySelector('a').setAttribute('href', `https://contoh.invalid/track/${trackB}`);
    assert.equal(app.scan().contextUri, null);
});

test('album menerima grid track-list hanya jika induk dan URL cocok', (t) => {
    const html = `<main data-test-uri="spotify:album:${playlistId}"><div data-testid="track-list" role="grid">
        <div data-testid="tracklist-row-placeholder"></div>${row(2, trackA)}${row(3, trackB)}
    </div></main>`;
    const app = mount(html, `/intl-id/album/${playlistId}`);
    t.after(() => app.dom.window.close());
    assert.equal(app.scan().contextUri, `spotify:album:${playlistId}`);
    assert.deepEqual(app.scan().entries.map(entry => entry.position), [2, 3]);
    app.dom.window.document.querySelector('main').removeAttribute('data-test-uri');
    assert.deepEqual(app.scan(), { contextUri: null, observedOnly: true, entries: [] });
});

test('album dengan lebih dari satu induk atau grid tidak menebak sumber', (t) => {
    const html = `<main data-test-uri="spotify:album:${playlistId}">
        <div data-testid="track-list" role="grid">${row(2, trackA)}</div>
        <div data-testid="track-list" role="grid">${row(2, trackB)}</div>
    </main>`;
    const app = mount(html, `/album/${playlistId}`);
    t.after(() => app.dom.window.close());
    assert.equal(app.scan().contextUri, null);
    const main = app.dom.window.document.querySelector('main');
    main.lastElementChild.remove();
    assert.equal(app.scan().entries.length, 1);
    main.after(main.cloneNode(true));
    assert.equal(app.scan().contextUri, null);
});


test('hasil pencarian campuran dan player aktif tidak menjadi daftar shuffle', (t) => {
    const stalePlaylist = playlistPage(row(2, trackA));
    const search = `<main id="searchPage"><div role="grid" aria-label="Search results">
        <div role="row" aria-rowindex="1"><a href="/playlist/${playlistId}">Playlist</a></div>
        <div role="row" aria-rowindex="2"><a href="/artist/Artis">Artis</a></div>
        ${row(3, trackB, 'Lagu')}
    </div></main><div data-testid="now-playing-widget">Lagu yang sedang diputar</div>`;
    const app = mount(stalePlaylist + search, '/intl-id/search/genshin%20impact');
    t.after(() => app.dom.window.close());
    const result = app.scan();
    assert.deepEqual(result, { contextUri: null, observedOnly: true, entries: [] });
    const { createSpotifyShuffle } = require('../../renderer/musik/spotify-shuffle');
    const shuffle = createSpotifyShuffle();
    assert.equal(shuffle.begin(result, 3).code, 'unavailable');
    assert.equal(shuffle.next(result).code, 'inactive');
});


test('scan mengenali row aktif dari equaliser unik, bukan link album di widget', (t) => {
    const html = playlistPage(row(2, trackA, 'Pertama') + row(3, trackB, 'Kedua')) +
        `<div data-testid="now-playing-widget"><div data-testid="context-item-info-title"><a data-testid="context-item-link" href="/album/${playlistId}">Pertama</a></div></div>`;
    const app = mount(html, `/playlist/${playlistId}`);
    t.after(() => app.dom.window.close());
    const rows = app.dom.window.document.querySelectorAll('[data-testid="tracklist-row"]');
    rows[0].insertAdjacentHTML('beforeend', '<img src="https://open.spotifycdn.com/cdn/images/equaliser-green.123.svg">');
    let state = app.scanState();
    assert.equal(state.requestId, 1);
    assert.equal(state.currentPosition, 2);
    assert.equal(state.currentTrackId, null);
    assert.equal(state.observedTrackId, trackA);
    rows[1].insertAdjacentHTML('beforeend', '<img src="https://open.spotifycdn.com/cdn/images/equaliser-green.123.svg">');
    assert.equal(app.scanState().currentPosition, null);
    rows[1].lastElementChild.remove();
    app.dom.window.document.querySelector('[data-testid="context-item-link"]').setAttribute('href', `/track/${trackB}`);
    state = app.scanState();
    assert.equal(state.currentTrackId, trackB);
    assert.equal(state.currentPosition, null);
    assert.equal(state.observedTrackId, null);
});

test('permintaan play hanya mengklik row yang cocok dengan snapshot dan mengirim hasil dispatch', (t) => {
    const app = mount(playlistPage(row(2, trackA, 'Pertama') + row(3, trackB, 'Kedua')) + `<div data-testid="now-playing-widget"><div data-testid="context-item-info-title">Pertama</div></div>`, `/playlist/${playlistId}`);
    t.after(() => app.dom.window.close());
    app.dom.window.document.querySelector('[data-testid="tracklist-row"]').insertAdjacentHTML('beforeend', '<img src="https://open.spotifycdn.com/cdn/images/equaliser-green.123.svg">');
    const snapshot = app.scan();
    const buttons = app.dom.window.document.querySelectorAll('[role="gridcell"][aria-colindex="1"] button');
    const hits = [0, 0];
    buttons.forEach((button, index) => button.addEventListener('click', () => hits[index]++));
    app.send('playRenderedEntry', { requestId: 19, snapshot, position: 3, trackId: trackB, expectedPosition: 2, expectedTrackId: trackA });
    assert.deepEqual(hits, [0, 1]);
    assert.deepEqual(app.messages.at(-1), {channel:'spotify-play-entry-result',data:{requestId:19,ok:true,code:'dispatched',contextUri:snapshot.contextUri,position:3,trackId:trackB}});
    app.dom.window.document.querySelectorAll('[data-testid="internal-track-link"]')[0].href = `/track/${trackB}`;
    app.send('playRenderedEntry', { requestId: 20, snapshot, position: 3, trackId: trackB, expectedPosition: 2, expectedTrackId: trackA });
    assert.deepEqual(hits, [0, 1]);
    assert.equal(app.messages.at(-1).data.code, 'stale');
    app.dom.window.history.pushState({}, '', '/search/lain');
    app.send('playRenderedEntry', { requestId: 21, snapshot, position: 3, trackId: trackB, expectedPosition: 2, expectedTrackId: trackA });
    assert.equal(app.messages.at(-1).data.code, 'stale');
});

test('row hilang, tombol bukan play, nonaktif, marker aktif dan request rusak tidak memicu klik', (t) => {
    const app = mount(playlistPage(row(2, trackA, 'Pertama') + row(3, trackB, 'Kedua')) +
        `<div data-testid="now-playing-widget"><div data-testid="context-item-info-title">Pertama</div></div>`, `/playlist/${playlistId}`);
    t.after(() => app.dom.window.close());
    const snapshot = app.scan();
    const doc = app.dom.window.document;
    const rows = doc.querySelectorAll('[data-testid="tracklist-row"]');
    rows[0].insertAdjacentHTML('beforeend', '<img src="https://open.spotifycdn.com/cdn/images/equaliser-green.123.svg">');
    app.send('playRenderedEntry', {requestId: 1, snapshot, position: 2, trackId: trackA, expectedPosition: 2, expectedTrackId: trackA});
    assert.equal(app.messages.at(-1).data.code, 'already-current');
    const button = rows[1].querySelector('button');
    button.disabled = true;
    app.send('playRenderedEntry', {requestId: 2, snapshot, position: 3, trackId: trackB, expectedPosition: 2, expectedTrackId: trackA});
    assert.equal(app.messages.at(-1).data.code, 'unavailable');
    button.disabled = false;
    const cell = button.closest('[role="gridcell"]');
    cell.appendChild(button.cloneNode());
    app.send('playRenderedEntry', {requestId: 3, snapshot, position: 3, trackId: trackB, expectedPosition: 2, expectedTrackId: trackA});
    assert.equal(app.messages.at(-1).data.code, 'unavailable');
    const count = app.messages.length;
    app.send('playRenderedEntry', {requestId: -1, snapshot, position: 3, trackId: trackB, expectedPosition: 2, expectedTrackId: trackA});
    assert.equal(app.messages.length, count);
    rows[1].remove();
    app.send('playRenderedEntry', {requestId: 4, snapshot, position: 3, trackId: trackB, expectedPosition: 2, expectedTrackId: trackA});
    assert.equal(app.messages.at(-1).data.code, 'stale');
});

test('exception pada click dilaporkan sebagai hasil tidak diketahui', (t) => {
    const app = mount(playlistPage(row(2, trackA, 'Pertama') + row(3, trackB, 'Kedua')) + `<div data-testid="now-playing-widget"><div data-testid="context-item-info-title">Pertama</div></div>`, `/playlist/${playlistId}`);
    t.after(() => app.dom.window.close());
    app.dom.window.document.querySelector('[data-testid="tracklist-row"]').insertAdjacentHTML('beforeend', '<img src="https://open.spotifycdn.com/cdn/images/equaliser-green.123.svg">');
    const snapshot = app.scan();
    app.dom.window.document.querySelectorAll('[role="gridcell"] button')[1].click = () => { throw new Error('click'); };
    app.send('playRenderedEntry', {requestId: 4, snapshot, position: 3, trackId: trackB, expectedPosition: 2, expectedTrackId: trackA});
    assert.equal(app.messages.at(-1).data.ok, false);
    assert.equal(app.messages.at(-1).data.code, 'outcome-unknown');
});


test('pergantian lagu atau marker palsu sebelum dispatch menolak perintah', (t) => {
    const app = mount(playlistPage(row(2, trackA, 'Pertama') + row(3, trackB, 'Kedua')) +
        `<div data-testid="now-playing-widget"><div data-testid="context-item-info-title">Pertama</div></div>`, `/playlist/${playlistId}`);
    t.after(() => app.dom.window.close());
    const rows = app.dom.window.document.querySelectorAll('[data-testid="tracklist-row"]');
    rows[0].insertAdjacentHTML('beforeend', '<img src="https://open.spotifycdn.com/cdn/images/equaliser-green.123.svg">');
    const snapshot = app.scan();
    const target = rows[1].querySelector('button');
    let hits = 0;
    target.addEventListener('click', () => hits++);
    rows[0].lastElementChild.remove();
    rows[1].insertAdjacentHTML('beforeend', '<img src="https://open.spotifycdn.com/cdn/images/equaliser-green.123.svg">');
    app.dom.window.document.querySelector('[data-testid="context-item-info-title"]').textContent = 'Kedua';
    app.send('playRenderedEntry', {requestId: 10, snapshot, position: 3, trackId: trackB, expectedPosition: 2, expectedTrackId: trackA});
    assert.equal(app.messages.at(-1).data.code, 'stale');
    assert.equal(hits, 0);
    rows[1].lastElementChild.setAttribute('src', 'https://contoh.invalid/cdn/images/equaliser-green.123.svg');
    assert.equal(app.scanState().currentPosition, null);
});
