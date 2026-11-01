'use strict';

// Kapabilitas `options` dan tambahan musicPlayer untuk tema shell. Katalognya
// dibaca dari markup index.html asli, jadi test ini juga yang pertama gagal
// kalau modal Pengaturan Default berubah dan kuncinya kehilangan kontrol.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM, VirtualConsole } = require('jsdom');

const root = path.join(__dirname, '../..');
const indexHtml = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const optionsSource = fs.readFileSync(path.join(root, 'renderer/screens/themes/theme-options.js'), 'utf8');
const stateSource = fs.readFileSync(path.join(root, 'renderer/screens/themes/theme-state.js'), 'utf8');
const manifest = require(path.join(root, 'gui-theme/theme-manifest.js'));

const plain = value => JSON.parse(JSON.stringify(value));
const flush = () => new Promise(r => setImmediate(r));

function fixture(t) {
    // Hanya markup; skrip aplikasi tidak dijalankan.
    const dom = new JSDOM(indexHtml.replace(/<script[\s\S]*?<\/script>/g, ''), {
        url: 'http://localhost/', runScripts: 'outside-only', virtualConsole: new VirtualConsole()
    });
    t.after(() => dom.window.close());
    const ctx = dom.getInternalVMContext();
    const doc = dom.window.document;
    const log = [];
    const warnings = [];
    Object.assign(ctx, {
        async syncOptionsUiFromSettings() {
            log.push('sync');
            doc.getElementById('idle-return-checkbox').checked = true;
        },
        getOptionsUIPartialSnapshot() { return { baseline: true }; },
        optionsUiBaselineSnapshot: null
    });
    ctx.console = { log() {}, warn(...a) { warnings.push(a.join(' ')); }, error() {} };
    doc.getElementById('apply-options').addEventListener('click', () => log.push('apply'));
    vm.runInContext(`${optionsSource}\nglobalThis.guiThemeOptions = guiThemeOptions;`, ctx);
    return { dom, ctx, doc, log, warnings, opts: ctx.guiThemeOptions };
}

test('setiap kunci katalog menemukan kontrolnya di modal Default dan berlabel', t => {
    const f = fixture(t);
    const snap = plain(f.opts.snapshot());
    assert.deepEqual(snap.groups.map(g => g.id), ['game', 'display', 'wallpaper', 'musicPlayer', 'network', 'update', 'debug']);
    const found = snap.groups.flatMap(g => g.items.map(i => i.key));
    const { fields, actions } = plain(f.opts.keys());
    assert.deepEqual(found.sort(), [...fields, ...actions].sort(), 'ada kunci yang kontrolnya hilang dari index.html');
    for (const item of snap.groups.flatMap(g => g.items)) {
        assert.ok(item.label && item.label !== item.key, `label kosong untuk ${item.key}`);
    }
    const byKey = Object.fromEntries(snap.groups.flatMap(g => g.items).map(i => [i.key, i]));
    assert.equal(byKey.idleReturn.type, 'toggle');
    assert.equal(typeof byKey.idleReturn.value, 'boolean');
    assert.equal(byKey.darkness.type, 'range');
    assert.deepEqual([byKey.darkness.min, byKey.darkness.max], [0, 100]);
    assert.ok(byKey.playbackSpeed.choices.some(c => c.value === 'nightcore'));
    assert.equal(byKey.checkUpdate.type, 'action');
    assert.equal(snap.synced, false);
});

test('set pertama menyinkronkan modal dulu, lalu menulis dan memicu listener Default', async t => {
    const f = fixture(t);
    const box = f.doc.getElementById('idle-return-checkbox');
    box.addEventListener('change', () => f.log.push('change:' + box.checked));
    f.opts.set('idleReturn', false);
    await f.opts.apply();
    assert.deepEqual(f.log, ['sync', 'change:false', 'apply']);
    assert.equal(box.checked, false);
    assert.deepEqual(plain(f.ctx.optionsUiBaselineSnapshot), { baseline: true });
    const snap = f.opts.snapshot();
    assert.equal(snap.synced, true);
    assert.equal(snap.pending, false);
});

test('nilai dari tema divalidasi: tipe salah, pilihan asing, dan kontrol mati ditolak', async t => {
    const f = fixture(t);
    await f.opts.refresh();
    const speed = f.doc.getElementById('playback-speed-select');
    const before = speed.value;
    await f.opts.set('playbackSpeed', 'x9');
    await f.opts.set('idleReturn', 'ya');
    await f.opts.set('kunciAsing', true);
    assert.equal(speed.value, before);
    assert.equal(f.doc.getElementById('idle-return-checkbox').checked, true);
    assert.equal(f.warnings.length, 3);

    f.doc.getElementById('webgpu-visualizer-style').disabled = true;
    await f.opts.set('webgpuVisualizerStyle', '0');
    assert.equal(f.warnings.length, 4);
    assert.equal(f.opts.snapshot().pending, false, 'penolakan tidak boleh menandai ada perubahan');
});

test('slider dijepit ke rentang kontrolnya dan menandai perubahan tertunda', async t => {
    const f = fixture(t);
    await f.opts.set('darkness', 250);
    await f.opts.set('wallpaperZoom', 0.2);
    assert.equal(f.doc.querySelector('#wallpaper-options-pane .wallpaper-darkness').value, '100');
    assert.equal(f.doc.querySelector('#wallpaper-options-pane .wallpaper-zoom').value, '1');
    assert.equal(f.opts.snapshot().pending, true);
});

test('aksi menekan tombol Default yang terdaftar saja', async t => {
    const f = fixture(t);
    let clicked = 0;
    f.doc.getElementById('check-update-btn').addEventListener('click', () => clicked++);
    await f.opts.run('checkUpdate');
    await f.opts.run('hapusSemua');
    assert.equal(clicked, 1);
    assert.equal(f.warnings.length, 1);
});

test('manifest mengenal options sebagai kapabilitas yang sudah ada isinya', () => {
    assert.ok(manifest.IMPLEMENTED_CAPABILITIES.includes('options'));
    const preload = fs.readFileSync(path.join(root, 'gui-theme/shell-preload.js'), 'utf8');
    assert.match(preload, /options: \['refresh', 'set', 'apply', 'run'\]/);
    assert.match(preload, /'playIndex', 'playOnlineIndex'/);
});

// ---- theme-state: perintah options dan musicPlayer baru ----

function stateFixture(t) {
    const dom = new JSDOM('<audio id="background-audio"></audio>', {
        url: 'http://localhost/', runScripts: 'outside-only', virtualConsole: new VirtualConsole()
    });
    t.after(() => dom.window.close());
    const ctx = dom.getInternalVMContext();
    const calls = [];
    const sent = [];
    Object.assign(ctx, {
        ipcRenderer: { send() {}, invoke: async () => ({}), on() {} },
        songs: [{ title: 'A' }, { title: 'B' }],
        latestOnlinePlaylistData: [{ title: 'Online 1', artist: 'X' }],
        playLocalSongAt(i) { calls.push(['local', i]); },
        playOnlineSongByTitle(title) { calls.push(['online', title]); },
        guiThemeOptions: {
            snapshot: () => ({ groups: [], pending: false }),
            refresh: async () => calls.push(['refresh']),
            set: async (k, v) => calls.push(['set', k, v]),
            apply: async () => calls.push(['apply']),
            run: async (k) => calls.push(['run', k])
        },
        buildPlayerState: () => ({
            playlist: [{ title: 'A', artist: '' }, { title: 'B', artist: '' }],
            onlinePlaylist: [{ title: 'Online 1', artist: 'X', thumbnail: 'https://x', duration: '3:00' }]
        }),
        setTimeout(fn) { fn(); return 0; },
        setInterval() { return 0; },
        clearInterval() {}
    });
    ctx.console = { log() {}, warn() {}, error() {} };
    vm.runInContext(`${stateSource}\nglobalThis.guiThemeState = guiThemeState;`, ctx);
    ctx.guiThemeState.start((domain, data) => sent.push([domain, plain(data)]));
    return { ctx, calls, sent, state: ctx.guiThemeState };
}

test('playIndex dan playOnlineIndex memakai jalur Default dan menolak indeks di luar daftar', t => {
    const f = stateFixture(t);
    f.state.runCommand('musicPlayer', 'playIndex', [1]);
    f.state.runCommand('musicPlayer', 'playIndex', [5]);
    f.state.runCommand('musicPlayer', 'playIndex', ['1']);
    f.state.runCommand('musicPlayer', 'playOnlineIndex', [0]);
    f.state.runCommand('musicPlayer', 'playOnlineIndex', [3]);
    assert.deepEqual(plain(f.calls), [['local', 1], ['local', 1], ['online', 'Online 1']]);
});

test('openOnline memilih ikon layanan menurut argumen dan tetap YouTube Music tanpa argumen', t => {
    const f = stateFixture(t);
    const doc = f.ctx.document;
    doc.body.innerHTML = '<div class="online-icon" id="yt"></div>'
        + '<div class="online-icon" id="sp" data-service="spotify"></div>';
    const klik = [];
    doc.getElementById('yt').addEventListener('click', () => klik.push('yt'));
    doc.getElementById('sp').addEventListener('click', () => klik.push('sp'));

    f.state.runCommand('musicPlayer', 'openOnline', []);
    f.state.runCommand('musicPlayer', 'openOnline', ['ytmusic']);
    f.state.runCommand('musicPlayer', 'openOnline', ['spotify']);
    f.state.runCommand('musicPlayer', 'openOnline', ['tidal']);
    f.state.runCommand('musicPlayer', 'openOnline', [null]);
    assert.deepEqual(klik, ['yt', 'yt', 'sp'], 'layanan tak dikenal tidak boleh jatuh ke YouTube Music');
});

test('openOnline memakai markup index.html asli: dua ikon, hanya Spotify yang bertanda layanan', () => {
    const dom = new JSDOM(indexHtml.replace(/<script[\s\S]*?<\/script>/g, ''), { url: 'http://localhost/' });
    const doc = dom.window.document;
    assert.equal(doc.querySelectorAll('.online-icon').length, 2);
    assert.equal(doc.querySelectorAll('.online-icon[data-service="spotify"]').length, 1);
    assert.equal(doc.querySelectorAll('.online-icon:not([data-service])').length, 1);
    assert.match(doc.querySelector('.online-icon:not([data-service])').getAttribute('data-url'), /music\.youtube\.com/);
    assert.match(doc.querySelector('.online-icon[data-service="spotify"]').getAttribute('data-url'), /open\.spotify\.com/);
    dom.window.close();
});

test('snapshot membawa onlineQueue tanpa sampul atau durasi, dan katalog options', t => {
    const f = stateFixture(t);
    const snap = plain(f.state.snapshot());
    assert.deepEqual(snap.musicPlayer.onlineQueue, [{ title: 'Online 1', artist: 'X' }]);
    assert.deepEqual(snap.options, { groups: [], pending: false });
});

test('perintah options meneruskan ke katalog lalu mengirim katalog terbaru ke tema', async t => {
    const f = stateFixture(t);
    f.state.runCommand('options', 'refresh', []);
    f.state.runCommand('options', 'set', ['idleReturn', true]);
    f.state.runCommand('options', 'apply', []);
    await flush();
    await flush();
    assert.deepEqual(plain(f.calls), [['refresh'], ['set', 'idleReturn', true], ['apply']]);
    const optionSends = f.sent.filter(([domain]) => domain === 'options');
    assert.ok(optionSends.length >= 3, 'katalog harus dikirim sesudah tiap perintah');
});
