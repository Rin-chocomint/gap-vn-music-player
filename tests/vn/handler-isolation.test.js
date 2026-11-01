// VN-06 A, sisa review 37: isolasi handler transisi dan efek di jalur pemanggil.
//
// Pemanggil langsung handler dari VNRegistry yang diuji di sini (inventaris):
//   - init.js `vn-engine:update-display`   transisi masuk entri, memegang render baris;
//   - init.js `vn-engine:execute-transition` transisi independen label, memegang
//     titik tengah (gambar aset + kelanjutan cerita);
//   - input-controller.js advanceStory     transisi keluar dan fade gabungan, memegang
//     permintaan baris berikutnya yang haknya sudah diambil;
//   - effects.js executeSpecialEvent       efek khusus, sebelum pembersihan dan
//     auto-continue milik engine.
// Alias `slide_left`/`slide_right` di transitions.js cuma meneruskan ke handler lain
// dan ikut terisolasi lewat pemanggilnya.
//
// Yang dijaga: throw sinkron dan Promise yang ditolak terdiagnosis tanpa unhandled
// rejection, cerita tidak terkunci, dan render/titik tengah/kelanjutan terjadi paling
// banyak sekali, termasuk callback yang datang sesudah entri berganti.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createExtensionBoot } = require('./helpers/extension-boot');
const { buatPlayer } = require('./helpers/player-sandbox');

const CH = 'Bab Satu/extensions/';

function trackRejections(t) {
    const rejections = [];
    const onRejection = (reason) => { rejections.push(reason); };
    process.on('unhandledRejection', onRejection);
    t.after(() => process.off('unhandledRejection', onRejection));
    return rejections;
}

function storyEvents(boot) {
    return boot.timeline.filter((x) => !x.startsWith('persetujuan-diminta'));
}

function watchHandlerErrors(bus) {
    const problems = [];
    bus.on('extension:handler-error', (info) => {
        problems.push(`${info.namespace}:${info.name}:${info.kind}:${String(info.owner).split('#')[0]}`);
    });
    return problems;
}

// ============================================================================
// Transisi masuk entri dan transisi independen: kabel produk penuh
// ============================================================================

const TRANSITIONS_JS = `VNRegistry.register('command', 'cmd_uji', function (data, api) {
    __trace('command:cmd_uji');
    api.ipc.send('vn-engine:request-next-line');
});
VNRegistry.register('transition', 'lempar_dulu', function () {
    __trace('transisi:lempar_dulu');
    throw new Error('transisi melempar sebelum render');
});
VNRegistry.register('transition', 'render_lalu_lempar', function (render) {
    render(false);
    throw new Error('transisi melempar sesudah render');
});
VNRegistry.register('transition', 'tolak_dulu', function () {
    return Promise.reject(new Error('transisi menolak sebelum render'));
});
VNRegistry.register('transition', 'render_lalu_tolak', async function (render) {
    render(false);
    throw new Error('transisi menolak sesudah render');
});
VNRegistry.register('transition', 'render_dua_kali', function (render) {
    render(false);
    render(true);
});
VNRegistry.register('transition', 'gelap_lalu_lempar', function (render) {
    var overlay = VNState.dom.transitionOverlay;
    overlay.style.opacity = '1';
    overlay.style.animation = 'gelapUji 1000ms forwards';
    setTimeout(function () { __trace('transisi:render-telat'); render(true); }, 250);
    throw new Error('transisi berhenti di tengah animasi');
});
VNRegistry.register('transition', 'tahan', function (render) { __gate.render = render; });
VNRegistry.register('transition', 'tahan_lalu_tolak', function (render) {
    __gate.render = render;
    return new Promise(function (resolve, reject) { __gate.reject = reject; });
});
VNRegistry.register('transition', 'sehat_sinkron', function (render) { render(false); return 0; });
VNRegistry.register('transition', 'sehat_async', function (render) {
    return Promise.resolve().then(function () { render(false); });
});
VNRegistry.register('transition', 'et_lempar', function () { throw new Error('label melempar'); });
VNRegistry.register('transition', 'et_tolak', async function () { throw new Error('label menolak'); });
VNRegistry.register('transition', 'et_tengah_lalu_lempar', function (midpoint) {
    midpoint();
    midpoint();
    throw new Error('label melempar sesudah titik tengah');
});
VNRegistry.register('transition', 'et_tahan_lalu_tolak', function (midpoint) {
    __gate.midpoint = midpoint;
    return new Promise(function (resolve, reject) { __gate.reject = reject; });
});
VNRegistry.register('transition', 'et_catat_argumen', function (midpoint, sfx, volume, delay, pan, data) {
    __trace('argumen:' + typeof sfx + ':' + (data && data.background));
    midpoint();
});
`;

function prepareTransitions(gate) {
    return (s) => {
        s.VNState.dynamicStyles = { innerHTML: '' };
        s.window.getComputedStyle = () => ({ opacity: '0' });
        s.document.getElementById = () => null;
        s.__gate = gate;
        // Di browser `window` adalah global. Sandbox memisahkannya, jadi global yang
        // dipasang transitions.js lewat `window.VNTransitions` dijembatani di sini.
        Object.defineProperty(s, 'VNTransitions', { get: () => s.window.VNTransitions, configurable: true });
    };
}

async function bootStory(t, script) {
    const gate = {};
    const rejections = trackRejections(t);
    const boot = createExtensionBoot({
        script,
        state: { transitionDuration: 500 },
        files: { [CH + 't.js']: TRANSITIONS_JS },
        modules: ['effects.js', 'transitions.js'],
        prepareDocument: prepareTransitions(gate)
    });
    t.after(() => boot.cleanup());
    const problems = watchHandlerErrors(boot.bus);
    boot.sendChapterContext();
    await boot.settle();
    assert.equal(boot.readySent(), 1, 'prasyarat: boot selesai');
    return { boot, gate, problems, rejections };
}

function entryWith(transition) {
    return [{ type: 'custom', command: 'cmd_uji', transition }, { type: 'dialogue', text: 'Sesudah' }];
}

const STORY_ONCE = ['ready', 'payload:custom:cmd_uji', 'command:cmd_uji', 'payload:dialogue:Sesudah', 'dialog:Sesudah'];

for (const [name, kind, before] of [
    ['lempar_dulu', 'throw', true],
    ['render_lalu_lempar', 'throw', false],
    ['tolak_dulu', 'reject', true],
    ['render_lalu_tolak', 'reject', false]
]) {
    test(`transisi masuk yang ${kind === 'throw' ? 'melempar' : 'menolak'} ${before ? 'sebelum' : 'sesudah'} render: baris tampil sekali, cerita lanjut sekali, terdiagnosis`, async (t) => {
        const { boot, problems, rejections } = await bootStory(t, entryWith(name));

        const expected = STORY_ONCE.slice();
        if (name === 'lempar_dulu') expected.splice(2, 0, 'transisi:lempar_dulu');
        assert.deepEqual(storyEvents(boot), expected);
        assert.equal(boot.sentCount('vn-engine:request-next-line'), 1, 'command baris itu berjalan sekali, tidak ada baris dilompati');
        assert.deepEqual(problems, [`transition:${name}:${kind}:chapter:t.js`]);
        assert.deepEqual(rejections, [], 'penolakan handler ditangkap, bukan unhandled rejection');
    });
}

test('transisi masuk yang memanggil render dua kali tetap menggambar barisnya sekali', async (t) => {
    const { boot, problems } = await bootStory(t, entryWith('render_dua_kali'));

    assert.deepEqual(storyEvents(boot), STORY_ONCE, 'command baris itu tidak dijalankan dua kali');
    assert.equal(boot.sentCount('vn-engine:request-next-line'), 1);
    assert.deepEqual(problems, []);
});

test('transisi yang berhenti di tengah animasi: overlay dibersihkan, baris digambar sekali, render telatnya diam', async (t) => {
    const { boot, problems } = await bootStory(t, entryWith('gelap_lalu_lempar'));
    const overlay = boot.sandbox.VNState.dom.transitionOverlay;

    assert.equal(overlay.style.opacity, '0', 'layar tidak tinggal gelap');
    assert.equal(overlay.style.animation, '');
    assert.deepEqual(storyEvents(boot), STORY_ONCE, 'fallback menggambar seperti cut, tanpa menunggu timer handler');

    await boot.advance(300);
    assert.ok(boot.timeline.includes('transisi:render-telat'), 'prasyarat: timer handler tetap menyala');
    assert.equal(boot.timeline.filter((x) => x === 'command:cmd_uji').length, 1, 'render telat tidak menggambar ulang');
    assert.equal(boot.sentCount('vn-engine:request-next-line'), 1);
    assert.deepEqual(problems, ['transition:gelap_lalu_lempar:throw:chapter:t.js']);
});

test('callback transisi yang datang sesudah entri berganti tidak menggambar baris lama', async (t) => {
    const { boot, gate } = await bootStory(t, entryWith('tahan'));
    assert.equal(typeof gate.render, 'function', 'prasyarat: render ditahan handler');

    boot.sendToRenderer('vn-engine:update-display', { type: 'dialogue', text: 'Pengganti' });
    await boot.settle();
    gate.render(false);
    await boot.settle();

    assert.ok(!boot.timeline.includes('command:cmd_uji'), 'command baris lama tidak pernah dijalankan');
    assert.deepEqual(boot.shownDialogue, ['Pengganti']);
    assert.equal(boot.sentCount('vn-engine:request-next-line'), 0);
});

test('penolakan transisi yang datang sesudah entri berganti cuma didiagnosis: tanpa fallback, overlay entri baru utuh', async (t) => {
    const { boot, gate, problems, rejections } = await bootStory(t, entryWith('tahan_lalu_tolak'));

    boot.sendToRenderer('vn-engine:update-display', { type: 'dialogue', text: 'Pengganti' });
    await boot.settle();
    const overlay = boot.sandbox.VNState.dom.transitionOverlay;
    overlay.style.opacity = '0.5';   // milik transisi entri pengganti
    gate.reject(new Error('transisi menolak terlambat'));
    await boot.settle();

    assert.equal(overlay.style.opacity, '0.5');
    assert.ok(!boot.timeline.includes('command:cmd_uji'));
    assert.deepEqual(boot.shownDialogue, ['Pengganti']);
    assert.deepEqual(problems, ['transition:tahan_lalu_tolak:reject:chapter:t.js']);
    assert.deepEqual(rejections, []);
});

for (const name of ['sehat_sinkron', 'sehat_async']) {
    test(`kontrol: transisi sehat (${name === 'sehat_async' ? 'Promise yang selesai' : 'nilai balik bukan Promise'}) tidak didiagnosis dan tidak digandakan`, async (t) => {
        const { boot, problems, rejections } = await bootStory(t, entryWith(name));

        assert.deepEqual(storyEvents(boot), STORY_ONCE);
        assert.equal(boot.sentCount('vn-engine:request-next-line'), 1);
        assert.deepEqual(problems, []);
        assert.deepEqual(rejections, []);
    });
}

test('kontrol: fade_black bawaan tetap menggambar di titik tengah dan membersihkan overlay di akhir', async (t) => {
    const { boot, problems } = await bootStory(t, entryWith('fade_black'));
    const overlay = boot.sandbox.VNState.dom.transitionOverlay;
    assert.deepEqual(storyEvents(boot), ['ready', 'payload:custom:cmd_uji'], 'belum digambar sebelum titik tengah');
    assert.equal(overlay.style.opacity, '1');

    await boot.advance(500);
    assert.deepEqual(storyEvents(boot), STORY_ONCE);
    await boot.advance(500);
    assert.equal(overlay.style.opacity, '0');
    assert.equal(overlay.style.animation, '');
    assert.equal(boot.sentCount('vn-engine:request-next-line'), 1);
    assert.deepEqual(problems, []);
});

function labelWith(transition) {
    return [
        { type: 'label', name: 'L1', background: 'latar.png', transition },
        { type: 'dialogue', text: 'Sesudah label' }
    ];
}

for (const [name, kind] of [['et_lempar', 'throw'], ['et_tolak', 'reject'], ['et_tengah_lalu_lempar', 'throw']]) {
    test(`transisi independen (${name}): titik tengah sekali, cerita lanjut sekali sesudah durasinya`, async (t) => {
        const { boot, problems, rejections } = await bootStory(t, labelWith(name));

        assert.equal(boot.sandbox.VNState.dom.background.dataset.src, 'latar.png', 'aset label tetap digambar');
        assert.ok(!boot.shownDialogue.includes('Sesudah label'), 'durasi transisi tetap ditunggu');
        await boot.advance(1000);

        assert.deepEqual(boot.shownDialogue, ['Sesudah label']);
        assert.equal(boot.sentCount('vn-engine:request-next-line'), 1, 'titik tengah ganda tidak memajukan dua baris');
        assert.deepEqual(problems, [`transition:${name}:${kind}:chapter:t.js`]);
        assert.deepEqual(rejections, []);
    });
}

// Smoke Electron C2: payload label yang jatuh di posisi `sfx` diputar fade_black
// bawaan sebagai SFX, lalu player terisolasi meminta berkas "[object Object]".
test('transisi independen memanggil handler dengan urutan argumen yang sama dengan pemanggil lain: payload label di `data`, bukan `sfx`', async (t) => {
    const { boot, problems, rejections } = await bootStory(t, labelWith('et_catat_argumen'));

    assert.ok(boot.timeline.includes('argumen:undefined:latar.png'), JSON.stringify(boot.timeline));
    await boot.advance(1000);
    assert.deepEqual(boot.shownDialogue, ['Sesudah label']);
    assert.equal(boot.sentCount('vn-engine:request-next-line'), 1);
    assert.deepEqual(problems, []);
    assert.deepEqual(rejections, []);
});

test('titik tengah transisi independen yang datang sesudah entri berganti tidak memajukan entri baru', async (t) => {
    const { boot, gate, problems } = await bootStory(t, labelWith('et_tahan_lalu_tolak'));

    boot.sendToRenderer('vn-engine:update-display', { type: 'dialogue', text: 'Pengganti' });
    await boot.settle();
    gate.midpoint();
    gate.reject(new Error('label menolak terlambat'));
    await boot.settle();
    await boot.advance(2000);

    assert.equal(boot.sentCount('vn-engine:request-next-line'), 0);
    assert.deepEqual(boot.shownDialogue, ['Pengganti']);
    assert.deepEqual(problems, ['transition:et_tahan_lalu_tolak:reject:chapter:t.js']);
});

// ============================================================================
// Efek khusus lewat display-controller: baris tetap dirender
// ============================================================================

const EFFECTS_JS = `VNRegistry.register('effect', 'efek_rusak', function () { throw new Error('efek melempar'); });
VNRegistry.register('effect', 'efek_tolak', async function () { throw new Error('efek menolak'); });
`;

test('efek yang melempar tidak menghentikan render baris; pembersihan dan auto-continue tetap pada durasinya, sekali', async (t) => {
    const rejections = trackRejections(t);
    const boot = createExtensionBoot({
        script: [
            { type: 'dialogue', text: 'Halo', specialEvent: { type: 'efek_rusak', duration: 300, autoContinue: true } },
            { type: 'dialogue', text: 'Sesudah efek' }
        ],
        files: { [CH + 'e.js']: EFFECTS_JS },
        modules: ['effects.js', 'transitions.js'],
        prepareDocument: prepareTransitions({})
    });
    t.after(() => boot.cleanup());
    const problems = watchHandlerErrors(boot.bus);
    boot.sendChapterContext();
    await boot.settle();

    const state = boot.sandbox.VNState.state;
    assert.deepEqual(boot.shownDialogue, ['Halo'], 'dialog di baris yang sama tetap tampil');
    assert.equal(state.isEventBlocking, true, 'blocking milik engine tetap berlaku selama durasinya');
    await boot.advance(299);
    assert.equal(boot.sentCount('vn-engine:request-next-line'), 0);
    await boot.advance(1);

    assert.equal(state.isEventBlocking, false);
    assert.deepEqual(boot.shownDialogue, ['Halo', 'Sesudah efek']);
    assert.equal(boot.sentCount('vn-engine:request-next-line'), 1);
    assert.deepEqual(problems, ['effect:efek_rusak:throw:chapter:e.js']);
    assert.deepEqual(rejections, []);
});

// ============================================================================
// Transisi keluar dan efek: modul produk langsung
// ============================================================================

function playerWithRegistry(state) {
    const player = buatPlayer({ state });
    const s = player.sandbox;
    s.document.getElementById = () => null;
    delete s.VNRegistry;
    const bus = player.muat('engine-bus.js', 'VNBus');
    const registry = player.muat('registry.js', 'VNRegistry');
    return { player, bus, registry, problems: watchHandlerErrors(bus) };
}

function exitPlayer(handler, exit) {
    const ctx = playerWithRegistry({
        currentData: { type: 'scene' },
        pendingExitTransition: Object.assign({ effect: 'keluar_uji' }, exit)
    });
    ctx.registry.register('transition', (exit && exit.registerAs) || 'keluar_uji', handler);
    ctx.input = ctx.player.muat('input-controller.js', 'VNInput');
    return ctx;
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

for (const [label, handler, kind] of [
    ['melempar sebelum callback', () => { throw new Error('keluar melempar'); }, 'throw'],
    ['menolak sebelum callback', async () => { throw new Error('keluar menolak'); }, 'reject'],
    ['memanggil callback lalu melempar', (done) => { done(); throw new Error('keluar melempar sesudahnya'); }, 'throw'],
    ['memanggil callback lalu menolak', async (done) => { done(); done(); throw new Error('keluar menolak sesudahnya'); }, 'reject']
]) {
    test(`transisi keluar yang ${label}: baris berikutnya diminta tepat sekali, tidak terkunci`, async (t) => {
        const rejections = trackRejections(t);
        const { player, input, problems } = exitPlayer(handler);

        assert.equal(input.advanceStory(), true);
        await flush();
        input.advanceStory();   // klik lagi: haknya masih dipegang permintaan pertama
        await flush();

        assert.deepEqual(player.terkirim, [['vn-engine:request-next-line']]);
        assert.deepEqual(problems, [`transition:keluar_uji:${kind}:null`]);
        assert.deepEqual(rejections, []);
    });
}

test('transisi keluar yang menolak sesudah entri berganti tidak memajukan entri baru', async (t) => {
    const rejections = trackRejections(t);
    let reject;
    const { player, input, problems } = exitPlayer(() => new Promise((_resolve, rej) => { reject = rej; }));

    input.advanceStory();
    player.lifecycle.beginEntry();   // payload pengganti tiba duluan
    reject(new Error('keluar menolak terlambat'));
    await flush();

    assert.deepEqual(player.terkirim, []);
    assert.deepEqual(problems, ['transition:keluar_uji:reject:null']);
    assert.deepEqual(rejections, []);
});

test('fade gabungan milik extension yang melempar tetap meminta baris berikutnya sekali', async (t) => {
    const { player, input, problems } = exitPlayer(() => { throw new Error('gabungan melempar'); }, {
        effect: 'fade_black', nextEffect: 'fade_white', registerAs: 'combined_fade_black_to_fade_white'
    });

    input.advanceStory();

    assert.deepEqual(player.terkirim, [['vn-engine:request-next-line']]);
    assert.deepEqual(problems, ['transition:combined_fade_black_to_fade_white:throw:null']);
});

test('kontrol: transisi keluar sehat menunggu callback-nya, lalu meminta sekali', async () => {
    let done;
    const { player, input, problems } = exitPlayer((cb) => { done = cb; });

    input.advanceStory();
    assert.deepEqual(player.terkirim, []);
    done();
    done();

    assert.deepEqual(player.terkirim, [['vn-engine:request-next-line']]);
    assert.deepEqual(problems, []);
});

function effectPlayer() {
    const ctx = playerWithRegistry();
    ctx.effects = ctx.player.muat('effects.js', 'VNEffects');
    return ctx;
}

// Efek bawaan memasang timer pembersihnya sendiri dengan durasi yang sama dengan
// pembersih engine; keduanya dijalankan, urut pendaftaran.
function runTimersOf(player, ms) {
    while (player.adaTimer(ms)) player.jalankanTimer(ms);
}

for (const [label, handler, kind] of [
    ['melempar', () => { throw new Error('efek melempar'); }, 'throw'],
    ['menolak', async () => { throw new Error('efek menolak'); }, 'reject']
]) {
    test(`efek yang ${label} tidak lolos ke pemanggil; blocking dilepas dan auto-continue sekali pada durasinya`, async (t) => {
        const rejections = trackRejections(t);
        const { player, registry, effects, problems } = effectPlayer();
        registry.register('effect', 'efek_uji', handler);

        effects.executeSpecialEvent({ type: 'efek_uji', duration: 300, autoContinue: true });
        await flush();
        assert.equal(player.state.isEventBlocking, true);
        assert.deepEqual(player.terkirim, []);

        runTimersOf(player, 300);
        assert.equal(player.state.isEventBlocking, false);
        assert.deepEqual(player.terkirim, [['vn-engine:request-next-line']]);
        assert.deepEqual(problems, [`effect:efek_uji:${kind}:null`]);
        assert.deepEqual(rejections, []);
    });
}

test('auto-continue efek yang entrinya sudah berganti melepas blocking tanpa memajukan entri baru', () => {
    const { player, effects } = effectPlayer();

    effects.executeSpecialEvent({ type: 'invert_colors', duration: 300, autoContinue: true });
    player.lifecycle.beginEntry();
    runTimersOf(player, 300);

    assert.equal(player.state.isEventBlocking, false, 'pembersihan milik engine tetap jalan');
    assert.deepEqual(player.terkirim, []);
});

test('efek ber-delay yang entrinya berganti selama menunggu tidak memajukan entri baru', () => {
    const { player, effects } = effectPlayer();

    effects.executeSpecialEvent({ type: 'invert_colors', delay: 100, duration: 300, autoContinue: true });
    player.lifecycle.beginEntry();
    player.jalankanTimer(100);
    runTimersOf(player, 300);

    assert.equal(player.state.isEventBlocking, false);
    assert.deepEqual(player.terkirim, []);
});

test('kontrol: efek bawaan yang sehat berjalan, dibersihkan, dan auto-continue sekali', () => {
    const { player, effects, problems } = effectPlayer();
    const gc = player.dom.gameContainer;

    effects.executeSpecialEvent({ type: 'invert_colors', duration: 300, autoContinue: true });
    assert.equal(gc.style.filter, 'invert(1)');
    runTimersOf(player, 300);

    assert.equal(gc.style.filter, 'none');
    assert.deepEqual(player.terkirim, [['vn-engine:request-next-line']]);
    assert.deepEqual(problems, []);
});
