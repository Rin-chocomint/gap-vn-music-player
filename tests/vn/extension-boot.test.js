// VN-06 A: boot, error, dan disposal extension.
//
// Semua skenario lewat kabel produk: init.js menerima chapter context, loader
// memeriksa manifest dan berkas lewat handler `security:*` main, `vn-engine:ready`
// sampai ke handler main yang mengirim baris pertama dari core, lalu payload itu
// kembali ke display-controller yang memanggil command dari registry. Yang ditiru
// cuma jawaban dialog persetujuan, pemuatan <script> (urutan browser), dan jam.
// Rinciannya di helpers/extension-boot.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createExtensionBoot, CHAPTER, PLAYER_URL } = require('./helpers/extension-boot');
const { muatCoreTerisolasi, muatIpcHandlers, muatSaveSystem, muatPreviewManager } = require('./helpers/engine-sandbox');
const { productRoot } = require('./helpers/paths');

const CH = 'Bab Satu/extensions/';

function manifest(fields) {
    return JSON.stringify(Object.assign({ version: '1.0.0' }, fields), null, 2);
}

function storyEvents(boot) {
    return boot.timeline.filter((x) => !x.startsWith('persetujuan-diminta'));
}

const PINTU_JS = `__trace('script:pintu');
VNRegistry.register('command', 'buka_pintu', function (data, api) {
    __trace('command:buka_pintu:' + data.params);
    api.ipc.send('vn-engine:request-next-line');
});
`;

const SEHAT_JS = `__trace('script:b-sehat');
VNRegistry.register('command', 'sehat', function (data, api) {
    __trace('command:sehat');
    api.ipc.send('vn-engine:request-next-line');
});
VNRegistry.registerHook('player:before-dialogue', function (ctx) { __trace('hook:sehat'); return ctx; });
VNBus.on('uji:sinyal', function () { __trace('bus:sehat'); });
`;

function rusakJs(throws) {
    return `__trace('script:a-rusak');
VNRegistry.register('command', 'separuh', function () { __trace('command:separuh'); });
VNRegistry.registerHook('player:before-dialogue', function (ctx) { ctx.text = 'DIUBAH RUSAK'; return ctx; });
VNBus.on('uji:sinyal', function () { __trace('bus:rusak'); });
${throws ? "throw new Error('rusak di top-level');" : ''}
`;
}

function hooksOn(boot, point) {
    return boot.registry.listHooks()[point] || 0;
}

// ============================================================================
// Boot tertahan sampai extension siap
// ============================================================================

test('persetujuan yang tertahan lebih dari sepuluh detik tidak meloloskan ready maupun command pertama', async (t) => {
    const boot = createExtensionBoot({
        script: [
            { type: 'custom', command: 'buka_pintu', params: 'p1' },
            { type: 'dialogue', text: 'Sesudah pintu' }
        ],
        files: {
            [CH + 'extension.json']: manifest({ name: 'pintu', main: 'pintu.js', permissions: ['command', 'ipc'] }),
            [CH + 'pintu.js']: PINTU_JS
        }
    });
    t.after(() => boot.cleanup());

    boot.sendChapterContext();
    await boot.settle();
    assert.equal(boot.approvals.length, 1, 'prasyarat: persetujuan diminta lewat jalur loader produk');
    assert.deepEqual(boot.approvals[0].payload.dangerousPermissions, ['ipc']);

    await boot.advance(11000);
    assert.equal(boot.readySent(), 0, 'ready tidak boleh terkirim selagi persetujuan belum dijawab');
    assert.deepEqual(storyEvents(boot), [], 'tidak ada script, payload, atau command sebelum persetujuan dijawab');
    const waiting = boot.bootOverlay();
    assert.ok(waiting, 'boot yang tertahan memberi tahu pemain apa yang ditunggu');
    assert.equal(waiting.dataset.bootState, 'loading');
    assert.match(boot.overlayText(waiting), /persetujuan/i);
    assert.match(boot.overlayText(waiting), /pintu/);

    boot.answerApproval(0, true);
    await boot.settle();

    assert.equal(boot.readySent(), 1, 'ready tepat sekali');
    assert.equal(boot.readyCount(), 1, 'main menerima ready tepat sekali');
    assert.deepEqual(storyEvents(boot), [
        'script:pintu',
        'ready',
        'payload:custom:buka_pintu',
        'command:buka_pintu:p1',
        'payload:dialogue:Sesudah pintu',
        'dialog:Sesudah pintu'
    ], 'command pertama dijalankan extension-nya, bukan dilewati sebagai tidak terdaftar');
    assert.equal(boot.bootOverlay(), null, 'layar status hilang begitu cerita mulai');
});

test('persetujuan yang ditolak menahan boot dengan alasan, bukan memulai cerita tanpa extension', async (t) => {
    const boot = createExtensionBoot({
        script: [{ type: 'custom', command: 'buka_pintu', params: 'p1' }],
        files: {
            [CH + 'extension.json']: manifest({ name: 'pintu', main: 'pintu.js', permissions: ['command', 'ipc'] }),
            [CH + 'pintu.js']: PINTU_JS
        }
    });
    t.after(() => boot.cleanup());

    boot.sendChapterContext();
    await boot.settle();
    boot.answerApproval(0, false);
    await boot.settle();

    assert.equal(boot.readySent(), 0);
    const overlay = boot.bootOverlay();
    assert.equal(overlay.dataset.bootState, 'failed');
    assert.match(boot.overlayText(overlay), /ditolak/);
    assert.ok(!boot.timeline.includes('script:pintu'));

    // Jalan keluar memakai intent yang sama dengan tombol layar akhir.
    boot.clickBootAction('leave');
    assert.deepEqual(boot.player.terkirim.filter((x) => x[0] === 'vn-engine:return-to-hub').map((x) => x[1].storyTitle),
        [boot.paths.novelTitle]);
    assert.equal(boot.readySent(), 0, 'kembali ke menu tidak memulai cerita');
});

test('berkas yang dideklarasikan manifest tapi hilang menahan boot; folder extensions yang memang tidak ada tidak', async (t) => {
    const plain = createExtensionBoot();
    t.after(() => plain.cleanup());
    plain.sendChapterContext();
    await plain.settle();
    assert.equal(plain.readySent(), 1, 'chapter tanpa folder extensions tetap mulai seperti biasa');
    assert.equal(plain.bootOverlay(), null);

    const boot = createExtensionBoot({
        files: {
            [CH + 'extension.json']: manifest({ name: 'kembang', main: 'kembang.js', files: ['hilang.js'], permissions: ['effect'] }),
            [CH + 'kembang.js']: "__trace('script:kembang');"
        }
    });
    t.after(() => boot.cleanup());
    boot.sendChapterContext();
    await boot.settle();
    await boot.advance(20000);

    assert.equal(boot.readySent(), 0);
    assert.ok(!boot.timeline.includes('script:kembang'), 'extension yang tidak utuh tidak dimuat separuh');
    const overlay = boot.bootOverlay();
    assert.ok(overlay, 'kegagalan tampil di layar, bukan cuma di console');
    assert.equal(overlay.dataset.bootState, 'failed');
    assert.match(boot.overlayText(overlay), /hilang\.js/);
    assert.match(boot.overlayText(overlay), /tidak ditemukan/);
});

test('error top-level satu berkas menahan boot, mencabut registrasi separuhnya, dan tidak menyeret extension lain', async (t) => {
    const boot = createExtensionBoot({
        script: [
            { type: 'custom', command: 'sehat' },
            { type: 'dialogue', text: 'Akhir' }
        ],
        files: { [CH + 'a-rusak.js']: rusakJs(true), [CH + 'b-sehat.js']: SEHAT_JS }
    });
    t.after(() => boot.cleanup());

    boot.sendChapterContext();
    await boot.settle();

    assert.deepEqual(storyEvents(boot), ['script:a-rusak', 'script:b-sehat']);
    assert.equal(boot.readySent(), 0, 'onload saja tidak membuktikan script sukses');
    assert.equal(boot.registry.has('command', 'separuh'), false, 'registrasi dari berkas yang gagal dicabut');
    assert.equal(hooksOn(boot, 'player:before-dialogue'), 1, 'cuma hook extension yang sehat yang tersisa');
    assert.equal(boot.registry.has('command', 'sehat'), true);
    assert.equal(boot.registry.has('command', 'set_hub_flag'), true, 'command bawaan tidak ikut tercabut');
    const overlay = boot.bootOverlay();
    assert.equal(overlay.dataset.bootState, 'failed');
    assert.match(boot.overlayText(overlay), /a-rusak\.js/);
    assert.match(boot.overlayText(overlay), /rusak di top-level/);

    boot.clickBootAction('continue');
    await boot.settle();

    assert.equal(boot.readySent(), 1, 'pemain sendiri yang memilih lanjut tanpa extension yang gagal');
    assert.deepEqual(storyEvents(boot).slice(2), [
        'ready', 'payload:custom:sehat', 'command:sehat', 'payload:dialogue:Akhir', 'hook:sehat', 'dialog:Akhir'
    ]);
    boot.bus.emit('uji:sinyal');
    assert.equal(boot.timeline.filter((x) => x.startsWith('bus:')).join(','), 'bus:sehat');
});

// ============================================================================
// SDK lifecycle: init async dan disposal
// ============================================================================

function sdkExtension(mode) {
    const body = {
        throw: "throw new Error('init melempar');",
        reject: "return Promise.reject(new Error('init menolak'));",
        never: 'return new Promise(function () {});',
        ok: "return Promise.resolve().then(function () { __trace('init:selesai'); });"
    }[mode];
    return `VNExtension.define({
    init: function (ext) {
        __trace('init:${mode}');
        ext.registry.register('command', 'cmd_${mode}', function (data, api) {
            __trace('command:cmd_${mode}');
            api.ipc.send('vn-engine:request-next-line');
        });
        ${body}
    },
    dispose: function () { __trace('dispose:${mode}'); }
});
`;
}

for (const [mode, pattern] of [['throw', /init melempar/], ['reject', /init menolak/]]) {
    test(`init SDK yang ${mode === 'throw' ? 'melempar sinkron' : 'menolak async'} menahan boot dan membongkar extension-nya`, async (t) => {
        const boot = createExtensionBoot({ files: { [CH + 'x.js']: sdkExtension(mode) } });
        t.after(() => boot.cleanup());

        boot.sendChapterContext();
        await boot.settle();

        assert.equal(boot.readySent(), 0);
        assert.equal(boot.registry.has('command', 'cmd_' + mode), false);
        assert.deepEqual(boot.timeline.filter((x) => x.startsWith('dispose:')), ['dispose:' + mode], 'dispose milik extension dipanggil sekali');
        const overlay = boot.bootOverlay();
        assert.equal(overlay.dataset.bootState, 'failed');
        assert.match(boot.overlayText(overlay), pattern);
    });
}

test('init SDK yang tidak pernah selesai berakhir sebagai boot gagal sesudah batas waktu, bukan ready', async (t) => {
    const boot = createExtensionBoot({ files: { [CH + 'x.js']: sdkExtension('never') } });
    t.after(() => boot.cleanup());

    boot.sendChapterContext();
    await boot.settle();
    assert.deepEqual(boot.timeline, ['init:never']);

    await boot.advance(14000);
    assert.equal(boot.readySent(), 0);
    const waiting = boot.bootOverlay();
    assert.equal(waiting.dataset.bootState, 'loading');
    assert.match(boot.overlayText(waiting), /selesai bersiap/);

    await boot.advance(2000);
    assert.equal(boot.readySent(), 0, 'batas waktu menghasilkan keadaan gagal, bukan sukses');
    const failed = boot.bootOverlay();
    assert.equal(failed.dataset.bootState, 'failed');
    assert.match(boot.overlayText(failed), /15 detik/);
    assert.equal(boot.registry.has('command', 'cmd_never'), false);
    assert.deepEqual(boot.timeline.filter((x) => x.startsWith('dispose:')), ['dispose:never']);
});

test('init SDK yang selesai ditunggu sebelum ready, dan registrasinya lewat handle tercatat milik extension', async (t) => {
    const boot = createExtensionBoot({
        script: [{ type: 'custom', command: 'cmd_ok' }, { type: 'dialogue', text: 'Lanjut' }],
        files: { [CH + 'x.js']: sdkExtension('ok') }
    });
    t.after(() => boot.cleanup());

    boot.sendChapterContext();
    await boot.settle();

    assert.deepEqual(storyEvents(boot), [
        'init:ok', 'init:selesai', 'ready', 'payload:custom:cmd_ok', 'command:cmd_ok', 'payload:dialogue:Lanjut', 'dialog:Lanjut'
    ]);
    assert.match(String(boot.registry.getEntry('command', 'cmd_ok').owner), /^chapter:x\.js#/);
    assert.equal(boot.registry.getEntry('command', 'set_hub_flag').owner, null, 'bawaan engine tidak punya pemilik extension');
});

test('Coba Lagi sesudah berkas dibetulkan: ready sekali, registrasi dan listener tidak berlipat', async (t) => {
    const boot = createExtensionBoot({
        script: [{ type: 'custom', command: 'sehat' }, { type: 'dialogue', text: 'Akhir' }],
        files: { [CH + 'a-rusak.js']: rusakJs(true), [CH + 'b-sehat.js']: SEHAT_JS }
    });
    t.after(() => boot.cleanup());

    boot.sendChapterContext();
    await boot.settle();
    assert.equal(boot.bootOverlay().dataset.bootState, 'failed');

    boot.writeNovelFile(CH + 'a-rusak.js', rusakJs(false));
    boot.clickBootAction('retry');
    await boot.settle();

    assert.equal(boot.readySent(), 1);
    assert.deepEqual(storyEvents(boot).slice(0, 5),
        ['script:a-rusak', 'script:b-sehat', 'script:a-rusak', 'script:b-sehat', 'ready']);
    assert.equal(hooksOn(boot, 'player:before-dialogue'), 2, 'satu hook per extension, bukan dua per percobaan');
    boot.bus.emit('uji:sinyal');
    assert.deepEqual(boot.timeline.filter((x) => x.startsWith('bus:')), ['bus:rusak', 'bus:sehat']);
    assert.equal(boot.bootOverlay(), null);
});

test('contoh SDK di extensions-example lolos validator dan scanner produk, lalu berjalan sebagai satu extension', async (t) => {
    const exampleDir = path.join(productRoot, 'vn-player', 'extensions-example');
    const files = {};
    for (const name of fs.readdirSync(exampleDir)) {
        files[CH + name] = fs.readFileSync(path.join(exampleDir, name), 'utf8');
    }
    const boot = createExtensionBoot({
        script: [{ type: 'custom', command: 'contoh_salam', params: 'Rin' }, { type: 'dialogue', text: 'Sesudah salam' }],
        files
    });
    t.after(() => boot.cleanup());
    const toasts = [];
    boot.sandbox.VNState.showToast = (text) => { toasts.push(text); };
    boot.sandbox.localStorage = { getItem() { return null; }, setItem() {} };

    boot.sendChapterContext();
    await boot.settle();
    assert.equal(boot.readySent(), 0, 'init contoh masih menunggu timernya');
    await boot.advance(50);

    const overlay = boot.bootOverlay();
    assert.equal(boot.readySent(), 1, overlay ? boot.overlayText(overlay) : 'tanpa layar status');
    assert.deepEqual(toasts, ['Selamat datang, Rin.']);
    assert.deepEqual(boot.shownDialogue, ['Sesudah salam']);
    assert.deepEqual(Array.from(boot.loader.getLoadedExtensions(), (x) => x.file),
        ['custom-effect.js', 'fade-red.js', 'settings-hook.js', 'lifecycle-example.js']);
    const owner = boot.registry.getEntry('command', 'contoh_salam').owner;
    assert.match(owner, /^chapter:example-extensions#/, 'satu manifest satu extension, semua berkasnya satu pemilik');
    assert.equal(boot.registry.getEntry('transition', 'fade_red').owner, owner);

    boot.loader.dispose();
    assert.equal(boot.registry.has('command', 'contoh_salam'), false);
    assert.equal(boot.registry.has('transition', 'fade_red'), false);
    assert.equal(boot.windowEvents.count('keydown'), 0);
});

// ============================================================================
// Hak hasil async lama
// ============================================================================

test('jawaban persetujuan untuk context lama tidak memuat extension atau mengirim ready kedua', async (t) => {
    const boot = createExtensionBoot({
        files: {
            [CH + 'extension.json']: manifest({ name: 'pintu', main: 'pintu.js', permissions: ['command', 'ipc'] }),
            [CH + 'pintu.js']: PINTU_JS,
            'Bab Dua/script.json': JSON.stringify([{ type: 'dialogue', text: 'Bab dua' }])
        }
    });
    t.after(() => boot.cleanup());

    boot.sendChapterContext();
    await boot.settle();
    assert.equal(boot.approvals.length, 1);

    boot.sendChapterContext({ chapter: 'Bab Dua' });
    await boot.settle();
    assert.equal(boot.readySent(), 1, 'context baru tanpa extension langsung siap');

    boot.answerApproval(0, true);
    await boot.settle();
    await boot.advance(20000);

    assert.equal(boot.readySent(), 1, 'jawaban telat tidak boleh menghasilkan ready kedua');
    assert.ok(!boot.timeline.includes('script:pintu'), 'extension milik chapter lama tidak dimuat ke boot baru');
    assert.equal(boot.registry.has('command', 'buka_pintu'), false);
});

test('script generasi lama yang baru selesai dimuat sesudah context berganti tidak meninggalkan registrasi', async (t) => {
    const boot = createExtensionBoot({
        files: {
            [CH + 'b-sehat.js']: SEHAT_JS,
            'Bab Dua/script.json': JSON.stringify([{ type: 'dialogue', text: 'Bab dua' }])
        }
    });
    t.after(() => boot.cleanup());

    boot.holdScripts(true);
    boot.sendChapterContext();
    await boot.settle();
    assert.equal(boot.pendingScripts(), 1, 'prasyarat: <script> sudah dipasang, belum dieksekusi');

    boot.sendChapterContext({ chapter: 'Bab Dua' });
    await boot.settle();
    boot.runPendingScripts();
    boot.holdScripts(false);
    await boot.settle();

    assert.ok(boot.timeline.includes('script:b-sehat'), 'prasyarat: script lama memang sempat berjalan');
    assert.equal(boot.registry.has('command', 'sehat'), false);
    assert.equal(hooksOn(boot, 'player:before-dialogue'), 0);
    boot.bus.emit('uji:sinyal');
    assert.ok(!boot.timeline.includes('bus:sehat'));
    assert.equal(boot.readySent(), 1);
});

test('payload sesi lama yang tiba selagi boot tertahan tidak menjalankan command maupun memajukan cerita', async (t) => {
    const boot = createExtensionBoot({
        files: {
            [CH + 'extension.json']: manifest({ name: 'pintu', main: 'pintu.js', permissions: ['command', 'ipc'] }),
            [CH + 'pintu.js']: PINTU_JS
        }
    });
    t.after(() => boot.cleanup());
    boot.registry.register('command', 'sisa_lama', function (data, api) {
        boot.timeline.push('command:sisa_lama');
        api.ipc.send('vn-engine:request-next-line');
    });

    boot.sendChapterContext();
    await boot.settle();
    boot.sendToRenderer('vn-engine:update-display', { type: 'custom', command: 'sisa_lama' });
    boot.sendToRenderer('vn-engine:update-display', { type: 'custom', command: 'tidak_terdaftar' });
    await boot.settle();

    assert.ok(!boot.timeline.includes('command:sisa_lama'));
    assert.equal(boot.player.terkirim.filter((x) => x[0] === 'vn-engine:request-next-line').length, 0,
        'command tak terdaftar pun tidak boleh "dilewati" dengan meminta baris berikutnya');
});

// Config hub chapter pertama langsung dijawab, berikutnya ditahan sampai test
// melepasnya. Selama jendela itu extension chapter lama harus sudah tidak berdaya:
// pembongkaran yang menunggu loadAll() baru terjadi SESUDAH config ini selesai.
function holdLaterHubConfig() {
    const held = [];
    let calls = 0;
    return {
        invoke: () => (++calls === 1 ? { success: false } : new Promise((resolve) => { held.push(resolve); })),
        held: () => held.length,
        release() { held.splice(0).forEach((resolve) => resolve({ success: false })); }
    };
}

const BAB_DUA = 'Bab Dua';
const BAB_DUA_SCRIPT = [{ type: 'custom', command: 'cmd_b' }, { type: 'dialogue', text: 'Bab dua' }];
const BAB_DUA_JS = `VNExtension.define({
    init: function (ext) {
        __trace('init:b');
        ext.registry.register('command', 'cmd_b', function (data, api) {
            __trace('command:cmd_b');
            api.ipc.send('vn-engine:request-next-line');
        });
        ext.bus.on('uji:sinyal', function () { __trace('bus:b'); });
    }
});
`;
const BAB_DUA_BOOT = ['init:b', 'ready', 'payload:custom:cmd_b', 'command:cmd_b', 'payload:dialogue:Bab dua', 'dialog:Bab dua'];

// Main memasang naskah chapter berikutnya di core sebelum mengirim context-nya.
function switchToBabDua(boot) {
    boot.core.setState({ currentVNScript: BAB_DUA_SCRIPT, currentVNIndex: 0, currentChapter: BAB_DUA });
    boot.sendChapterContext({ chapter: BAB_DUA });
}

function busAfterEmit(boot) {
    const start = boot.timeline.length;
    boot.bus.emit('uji:sinyal');
    return boot.timeline.slice(start).filter((x) => x.startsWith('bus:'));
}

const BAB_SATU_JS = `VNBus.on('uji:sinyal', function () { __trace('bus:a-top'); });
VNExtension.define({
    init: function (ext) {
        ext.registry.register('command', 'cmd_a', function () { __trace('command:cmd_a'); });
        ext.registry.register('command', 'set_hub_flag', function () { __trace('command:timpa-a'); });
        ext.bus.on('uji:sinyal', function () { __trace('bus:a'); });
        ext.listen(window, 'uji-jendela', function () { __trace('jendela:a'); });
        ext.onDispose(function () { __trace('dispose:a'); });
    }
});
`;

test('context baru membongkar extension lama sebelum config-nya selesai; milik halaman dan bawaan tetap hidup, lalu chapter baru boot normal', async (t) => {
    const config = holdLaterHubConfig();
    const boot = createExtensionBoot({
        invoke: { 'get-hub-config': config.invoke },
        files: {
            'extensions/n.js': "VNBus.on('uji:sinyal', function () { __trace('bus:novel'); });",
            [CH + 'a.js']: BAB_SATU_JS,
            [BAB_DUA + '/extensions/b.js']: BAB_DUA_JS
        }
    });
    t.after(() => boot.cleanup());
    const builtin = boot.registry.get('command', 'set_hub_flag');
    const pageTransition = () => {};
    boot.registry.register('transition', 'milik_halaman', pageTransition);
    boot.bus.on('uji:sinyal', () => { boot.timeline.push('bus:halaman'); });

    boot.sendChapterContext();
    await boot.settle();
    assert.equal(boot.readySent(), 1);
    assert.notEqual(boot.registry.get('command', 'set_hub_flag'), builtin, 'prasyarat: extension chapter lama menimpa command bawaan');
    assert.deepEqual(busAfterEmit(boot), ['bus:halaman', 'bus:novel', 'bus:a-top', 'bus:a']);
    assert.equal(boot.windowEvents.count('uji-jendela'), 1);

    switchToBabDua(boot);
    await boot.settle();
    assert.equal(config.held(), 1, 'prasyarat: config chapter baru masih tertahan');

    assert.deepEqual(boot.timeline.filter((x) => x.startsWith('dispose:')), ['dispose:a']);
    assert.deepEqual(busAfterEmit(boot), ['bus:halaman'], 'listener extension lama, novel maupun chapter, sudah tidak mendengar');
    assert.equal(boot.windowEvents.count('uji-jendela'), 0);
    assert.equal(boot.registry.has('command', 'cmd_a'), false);
    assert.equal(boot.registry.get('command', 'set_hub_flag'), builtin, 'command bawaan yang ditimpa kembali');
    assert.equal(boot.registry.get('transition', 'milik_halaman'), pageTransition);
    assert.equal(boot.loader.getLoadedExtensions().length, 0);
    assert.ok(!boot.timeline.includes('init:b'), 'chapter baru belum dimuat sebelum config-nya selesai');
    assert.equal(boot.readySent(), 1);

    const before = boot.timeline.length;
    config.release();
    await boot.settle();

    assert.deepEqual(boot.timeline.slice(before), BAB_DUA_BOOT);
    assert.equal(boot.readySent(), 2, 'ready sekali untuk chapter baru');
    assert.equal(boot.readyCount(), 2);
    assert.deepEqual(busAfterEmit(boot), ['bus:halaman', 'bus:novel', 'bus:b'], 'extension novel dimuat ulang sekali, bukan berlipat');
    assert.match(String(boot.registry.getEntry('command', 'cmd_b').owner), /^chapter:b\.js#/);
    assert.equal(boot.registry.get('command', 'set_hub_flag'), builtin);
});

const LAMBAT_JS = `VNExtension.define({
    init: function (ext) {
        __trace('init:lambat');
        return new Promise(function (resolve) { __gate.release = resolve; }).then(function () {
            __trace('init:lambat-selesai');
            ext.registry.register('command', 'telat', function () { __trace('command:telat'); });
            ext.registry.registerHook('player:before-dialogue', function (ctx) { __trace('hook:telat'); return ctx; });
            ext.bus.on('uji:sinyal', function () { __trace('bus:telat'); });
            ext.listen(window, 'uji-jendela', function () { __trace('jendela:telat'); });
            ext.onDispose(function () { __trace('dispose:telat-susulan'); });
        });
    },
    dispose: function () { __trace('dispose:lambat'); }
});
`;

for (const late of ['persetujuan', 'init']) {
    test(`${late} chapter lama yang selesai selagi config chapter baru tertahan tidak memasang apa pun`, async (t) => {
        const config = holdLaterHubConfig();
        const oldFiles = late === 'persetujuan'
            ? {
                [CH + 'extension.json']: manifest({ name: 'pintu', main: 'pintu.js', permissions: ['command', 'ipc'] }),
                [CH + 'pintu.js']: PINTU_JS
            }
            : { [CH + 'lambat.js']: LAMBAT_JS };
        const boot = createExtensionBoot({
            invoke: { 'get-hub-config': config.invoke },
            files: Object.assign({ [BAB_DUA + '/extensions/b.js']: BAB_DUA_JS }, oldFiles)
        });
        t.after(() => boot.cleanup());
        boot.sandbox.__gate = {};

        boot.sendChapterContext();
        await boot.settle();
        if (late === 'persetujuan') assert.equal(boot.approvals.length, 1, 'prasyarat: chapter lama menunggu persetujuan');
        else assert.equal(typeof boot.sandbox.__gate.release, 'function', 'prasyarat: init chapter lama masih berjalan');
        assert.equal(boot.readySent(), 0);

        switchToBabDua(boot);
        await boot.settle();
        assert.equal(config.held(), 1, 'prasyarat: config chapter baru masih tertahan');

        if (late === 'persetujuan') boot.answerApproval(0, true);
        else boot.sandbox.__gate.release();
        await boot.settle();
        await boot.advance(20000);

        if (late === 'init') {
            assert.ok(boot.timeline.includes('init:lambat-selesai'), 'prasyarat: init lama memang selesai di jendela ini');
            assert.deepEqual(boot.timeline.filter((x) => x.startsWith('dispose:')), ['dispose:lambat', 'dispose:telat-susulan'],
                'dibongkar saat context diterima; onDispose yang datang terlambat langsung dijalankan, bukan disimpan');
        }
        assert.ok(!boot.timeline.includes('script:pintu'), 'script yang menunggu persetujuan lama tidak dimuat');
        assert.equal(boot.registry.has('command', 'buka_pintu'), false);
        assert.equal(boot.registry.has('command', 'telat'), false);
        assert.equal(hooksOn(boot, 'player:before-dialogue'), 0);
        assert.equal(boot.windowEvents.count('uji-jendela'), 0);
        assert.deepEqual(busAfterEmit(boot), []);
        assert.equal(boot.readySent(), 0, 'pekerjaan chapter lama tidak mengirim ready');
        assert.equal(boot.bootOverlay().dataset.bootState, 'loading', 'chapter baru tetap tertahan menunggu config-nya');

        const before = boot.timeline.length;
        config.release();
        await boot.settle();

        assert.deepEqual(boot.timeline.slice(before), BAB_DUA_BOOT);
        assert.equal(boot.readySent(), 1);
        assert.equal(boot.registry.has('command', 'buka_pintu'), false);
        assert.equal(boot.registry.has('command', 'telat'), false);
        assert.deepEqual(busAfterEmit(boot), ['bus:b']);
        assert.equal(boot.bootOverlay(), null);
    });
}

// ============================================================================
// Coba Lagi memuat dokumen baru
// ============================================================================

// Kontrak Coba Lagi berubah di sini. Dulu berkasnya dimuat ulang di dokumen yang
// SAMA, jadi `let`/`const`/`class` top-level dari percobaan pertama masih ada di
// realm itu dan percobaan kedua pasti gagal "has already been declared"; test lama
// mengunci arah gagal itu. Sekarang Coba Lagi meminta main memuat dokumen baru lalu
// mengirim ulang context yang sama, jadi versi yang sudah dibetulkan benar-benar
// berjalan dari realm kosong.
function lexicalJs(throws) {
    return `let hitungan = 0;
const SALAM = 'sehat';
class Penanda { tandai() { hitungan += 1; return SALAM + ':' + hitungan; } }
const penanda = new Penanda();
__trace('script:leksikal');
VNRegistry.register('command', 'cmd_leksikal', function (data, api) {
    __trace('command:cmd_leksikal:' + penanda.tandai());
    api.ipc.send('vn-engine:request-next-line');
});
${throws ? "throw new Error('percobaan pertama');" : ''}
`;
}

const LEXICAL_SCRIPT = [{ type: 'custom', command: 'cmd_leksikal' }, { type: 'dialogue', text: 'Sesudah leksikal' }];

async function failLexicalBoot(t, extra = {}) {
    const boot = createExtensionBoot(Object.assign({
        script: LEXICAL_SCRIPT,
        files: { [CH + 'c.js']: lexicalJs(true), [BAB_DUA + '/extensions/b.js']: BAB_DUA_JS }
    }, extra));
    t.after(() => boot.cleanup());
    boot.sendChapterContext();
    await boot.settle();
    assert.equal(boot.bootOverlay().dataset.bootState, 'failed', 'prasyarat: boot pertama gagal');
    assert.match(boot.overlayText(boot.bootOverlay()), /percobaan pertama/);
    assert.equal(boot.readySent(), 0);
    boot.writeNovelFile(CH + 'c.js', lexicalJs(false));
    return boot;
}

test('Coba Lagi atas berkas ber-let/const/class top-level memuat dokumen baru dan menjalankan versi yang sudah dibetulkan', async (t) => {
    const boot = await failLexicalBoot(t);
    const retry = boot.bootButton('retry');
    retry.onclick({ type: 'click' });
    retry.onclick({ type: 'click' });   // klik ganda sebelum dokumennya berganti
    await boot.settle();

    assert.equal(boot.reloads.length, 1, 'satu muat ulang, walau tombolnya diklik dua kali');
    assert.equal(boot.documentCount(), 2, 'dokumen baru, bukan realm yang sama');
    assert.deepEqual(boot.contextSends.map((c) => c.chapter), [CHAPTER, CHAPTER],
        'main mengirim ulang context yang sama tepat sekali ke dokumen baru');
    assert.deepEqual(storyEvents(boot), [
        'script:leksikal',
        'script:leksikal', 'ready',
        'payload:custom:cmd_leksikal', 'command:cmd_leksikal:sehat:1',
        'payload:dialogue:Sesudah leksikal', 'dialog:Sesudah leksikal'
    ], 'command pertama milik versi yang dibetulkan berjalan sekali, sesudah ready');
    assert.equal(boot.readySent(), 1, 'ready sekali, dari dokumen baru');
    assert.equal(boot.readyCount(), 1);
    assert.equal(boot.sentCount('vn-engine:request-next-line'), 1, 'tidak ada baris yang dilompati');
    assert.equal(boot.bootOverlay(), null);
    assert.equal(boot.registry.has('command', 'cmd_leksikal'), true);
});

test('Coba Lagi sesudah muat save melanjutkan posisi yang sama dan membawa preferensi pemain', async (t) => {
    const script = [
        { type: 'dialogue', text: 'Baris nol' },
        { type: 'custom', command: 'cmd_leksikal' },
        { type: 'dialogue', text: 'Baris dua' }
    ];
    const prefs = { textSpeed: 33, bgm: 0.4 };
    const boot = createExtensionBoot({ script, files: { [CH + 'c.js']: lexicalJs(true) } });
    t.after(() => boot.cleanup());
    // Restore save: main sudah memasang posisi entri 1 sebelum mengirim context.
    boot.core.setState({ currentVNIndex: 1 });
    boot.sendChapterContext({ playerPreferences: prefs });
    await boot.settle();
    assert.equal(boot.bootOverlay().dataset.bootState, 'failed');
    boot.writeNovelFile(CH + 'c.js', lexicalJs(false));

    boot.clickBootAction('retry');
    await boot.settle();

    assert.deepEqual(boot.contextSends.map((c) => c.playerPreferences), [prefs, prefs]);
    assert.equal(boot.sandbox.VNState.state.TYPE_SPEED, 33, 'preferensi dari save dipasang lagi di dokumen baru');
    assert.deepEqual(storyEvents(boot).slice(2), [
        'ready', 'payload:custom:cmd_leksikal', 'command:cmd_leksikal:sehat:1', 'payload:dialogue:Baris dua', 'dialog:Baris dua'
    ], 'mulai dari entri yang dipulihkan, bukan dari awal chapter');
    assert.ok(!boot.shownDialogue.includes('Baris nol'));
});

test('Coba Lagi untuk chapter yang sudah bukan milik main ditolak tanpa muat ulang', async (t) => {
    const boot = await failLexicalBoot(t);

    boot.clickBootAction('retry');
    // Main sudah berpindah ke chapter lain sebelum permintaan itu sampai.
    boot.core.setState({ currentVNScript: BAB_DUA_SCRIPT, currentVNIndex: 0, currentChapter: BAB_DUA });
    await boot.settle();

    assert.equal(boot.reloads.length, 0);
    assert.deepEqual(boot.contextSends.map((c) => c.chapter), [CHAPTER]);
    const overlay = boot.bootOverlay();
    assert.equal(overlay.dataset.bootState, 'failed', 'kembali ke layar gagal, bukan menggantung di "memuat ulang"');
    assert.match(boot.overlayText(overlay), /Coba Lagi tidak dapat dijalankan/);
    assert.equal(boot.readySent(), 0);

    boot.sendChapterContext({ chapter: BAB_DUA });
    await boot.settle();
    assert.equal(boot.readySent(), 1, 'context chapter berikutnya tetap boot normal');
    assert.ok(boot.timeline.includes('command:cmd_b'));
});

const FRESH_VN_STATE = () => ({ backgroundStack: [{ type: null, src: null }], bgmState: {}, lastSpeaker: null, variables: {} });

for (const [label, change] of [
    ['chapter lain', (boot) => boot.core.setState({
        currentVNScript: BAB_DUA_SCRIPT, currentVNIndex: 0, currentChapter: BAB_DUA, currentVNState: FRESH_VN_STATE()
    })],
    ['chapter yang sama dimulai ulang dari jalur lain', (boot) => boot.core.setState({
        currentVNIndex: 0, currentVNState: FRESH_VN_STATE()
    })]
]) {
    test(`context lama tidak dikirim ulang bila sesi main berganti selagi dokumen baru dimuat (${label})`, async (t) => {
        const boot = await failLexicalBoot(t);
        boot.holdReload(true);
        boot.clickBootAction('retry');
        await boot.settle();
        assert.equal(boot.reloads.length, 1, 'prasyarat: muat ulang sudah diminta');
        assert.equal(boot.documentCount(), 2);

        change(boot);
        boot.finishReload();
        await boot.settle();

        assert.deepEqual(boot.contextSends.map((c) => c.chapter), [CHAPTER], 'ikatan sesi lama sudah gugur');
        assert.equal(boot.readySent(), 0, 'dokumen baru tidak boot memakai context yang sudah basi');
        assert.ok(!boot.timeline.includes('command:cmd_leksikal:sehat:1'));
    });
}

test('preview Live: main memuat ulang permukaannya tanpa mengirim context sendiri; editor yang memulai playthrough baru', async (t) => {
    const boot = await failLexicalBoot(t, { previewManager: { isEmbeddedPlaythroughSender: () => true } });

    boot.clickBootAction('retry');
    // Permintaan kedua sebelum dokumennya berganti (renderer sendiri sudah menolak
    // klik kedua; ini pintu main-nya).
    const again = await retryRequest(boot, boot.sender, { storyTitle: boot.paths.novelTitle, chapter: CHAPTER });
    assert.equal(again.ok, true);
    await boot.settle();
    assert.equal(boot.reloads.length, 1, 'satu muat ulang walau diminta dua kali');
    assert.deepEqual(boot.contextSends.map((c) => c.chapter), [CHAPTER],
        'context dari main akan berlipat dengan context playthrough yang dikirim lewat dom-ready editor');
    assert.equal(boot.readySent(), 0);

    // Jalur editor sesudah dom-ready: preview:play-chapter -> startEmbeddedPlaythrough.
    boot.sendChapterContext();
    await boot.settle();
    assert.equal(boot.readySent(), 1);
    assert.equal(boot.sentCount('vn-engine:request-next-line'), 1);
    assert.ok(boot.timeline.includes('command:cmd_leksikal:sehat:1'));
});

// Pintu retry milik main. Yang dikirim ulang ke dokumen baru adalah context yang
// main sendiri kirim ke webContents itu; renderer cuma menyebut chapter mana yang
// gagal. Permintaan ini datang dari dokumen yang baru saja menjalankan berkas
// extension yang gagal, jadi isinya tidak bisa dipercaya untuk menentukan folder.
const UMPAN = 'Bab Umpan';
const UMPAN_JS = `__trace('script:umpan');
VNRegistry.register('command', 'cmd_leksikal', function (data, api) {
    __trace('command:cmd_leksikal:umpan');
    api.ipc.send('vn-engine:request-next-line');
});
`;

function retryRequest(boot, sender, context) {
    return Promise.resolve(boot.mainHandlers['vn-engine:retry-boot']({ sender }, { context }));
}

test('Coba Lagi mengirim ulang context catatan main, bukan folder, path engine, atau preferensi klaim renderer', async (t) => {
    const boot = await failLexicalBoot(t, {
        files: { [CH + 'c.js']: lexicalJs(true), [UMPAN + '/extensions/u.js']: UMPAN_JS }
    });
    const original = boot.contextSends[0];
    const forged = Object.assign({}, original, {
        basePath: path.join(boot.paths.novelDir, UMPAN).replace(/\\/g, '/'),
        enginePath: boot.paths.root,
        playerPreferences: { textSpeed: 1 }
    });

    const answer = await retryRequest(boot, boot.sender, forged);
    await boot.settle();

    assert.equal(answer.ok, true, 'prasyarat: permintaan untuk chapter yang benar tetap diterima');
    assert.equal(boot.reloads.length, 1);
    assert.deepEqual(boot.contextSends, [original, original], 'dokumen baru menerima context yang sama persis dengan kiriman main');
    assert.ok(!boot.timeline.includes('script:umpan'), 'berkas di folder klaim renderer tidak pernah dimuat');
    assert.ok(boot.timeline.includes('command:cmd_leksikal:sehat:1'));
    assert.notEqual(boot.sandbox.VNState.state.TYPE_SPEED, 1, 'preferensi klaim renderer tidak dipasang');
});

test('Coba Lagi dari webContents yang tidak pernah menerima context dari main ditolak tanpa muat ulang', async (t) => {
    const boot = await failLexicalBoot(t);
    const stranger = {
        id: 77,
        sent: [],
        reloads: 0,
        isDestroyed: () => false,
        getURL: () => PLAYER_URL,
        once() {},
        reload() { this.reloads++; },
        send(channel) { this.sent.push(channel); }
    };

    const answer = await retryRequest(boot, stranger, boot.contextSends[0]);
    await boot.settle();

    assert.equal(answer.ok, false);
    assert.equal(stranger.reloads, 0);
    assert.deepEqual(stranger.sent, []);
    assert.equal(boot.reloads.length, 0, 'dokumen pemilik juga tidak ikut dimuat ulang');

    // Kontrol: pemiliknya sendiri tetap bisa.
    boot.clickBootAction('retry');
    await boot.settle();
    assert.equal(boot.readySent(), 1);
    assert.ok(boot.timeline.includes('command:cmd_leksikal:sehat:1'));
});

test('Coba Lagi dari permukaan yang bukan pemilik sesi preview ditolak tanpa muat ulang', async (t) => {
    const boot = await failLexicalBoot(t, { previewManager: { acceptsContinuation: () => false } });

    boot.clickBootAction('retry');
    await boot.settle();

    assert.equal(boot.reloads.length, 0);
    assert.deepEqual(boot.contextSends.map((c) => c.chapter), [CHAPTER]);
    assert.match(boot.overlayText(boot.bootOverlay()), /bukan pemilik sesi/);
});

for (const [label, previewManager] of [
    ['gameplay', undefined],
    ['preview Live', { isEmbeddedPlaythroughSender: () => true }]
]) {
    test(`Coba Lagi sesudah sesi main berganti pada chapter yang sama ditolak tanpa muat ulang (${label})`, async (t) => {
        const boot = await failLexicalBoot(t, { previewManager });
        // Chapter yang sama dimulai ulang dari jalur lain SEBELUM tombolnya ditekan:
        // context yang dipegang dokumen ini milik sesi yang sudah lewat.
        boot.core.setState({ currentVNIndex: 0, currentVNState: FRESH_VN_STATE() });

        boot.clickBootAction('retry');
        await boot.settle();

        assert.equal(boot.reloads.length, 0);
        assert.deepEqual(boot.contextSends.map((c) => c.chapter), [CHAPTER]);
        const overlay = boot.bootOverlay();
        assert.equal(overlay.dataset.bootState, 'failed');
        assert.match(boot.overlayText(overlay), /Coba Lagi tidak dapat dijalankan/);
        assert.equal(boot.readySent(), 0);
    });
}

// Rakitan di atas mengirim context lewat core.sendChapterContext langsung. Yang ini
// memastikan pintu kirim produknya sendiri (mulai chapter, muat save, preview Live)
// memang meninggalkan catatan itu, dan catatannya gugur saat sesinya berganti.
test('pintu kirim produk meninggalkan catatan context untuk Coba Lagi, dan catatan itu gugur saat sesinya berganti', () => {
    const { core } = muatCoreTerisolasi({ naskah: [{ type: 'dialogue', text: 'x' }] });
    function playerContents(id) {
        const finishLoad = [];
        return {
            id, sent: [], reloads: 0, finishLoad,
            isDestroyed: () => false,
            getURL: () => PLAYER_URL,
            once(event, fn) { if (event === 'did-finish-load') finishLoad.push(fn); },
            reload() { this.reloads++; },
            send(channel, data) { if (channel === 'vn-engine:set-chapter-context') this.sent.push(data); },
            executeJavaScript: () => Promise.resolve(),
            loaded() { finishLoad.splice(0).forEach((fn) => fn()); }
        };
    }
    const wc = playerContents(5);
    const win = { isDestroyed: () => false, loadFile() {}, webContents: wc };
    core.init(() => win, path.join(productRoot, 'aset', 'game', 'visual_novels'));
    const handlers = muatIpcHandlers({ core, jendela: win });
    const retry = (sender, claim) => handlers['vn-engine:retry-boot']({ sender }, { context: claim });

    // Mulai chapter dari hub.
    core.proceedToPlayChapter('Novel Uji', 'Chapter 1');
    wc.loaded();
    assert.equal(wc.sent.length, 1);
    assert.match(wc.sent[0].basePath, /visual_novels\/Novel Uji\/Chapter 1$/);
    assert.deepEqual(core.sentChapterContextFor(wc).context, wc.sent[0]);

    const forged = Object.assign({}, wc.sent[0], { basePath: wc.sent[0].novelPath + '/Bab Lain' });
    assert.equal(retry(wc, forged).ok, true);
    assert.equal(wc.reloads, 1);
    wc.loaded();
    assert.deepEqual(wc.sent, [wc.sent[0], wc.sent[0]], 'yang dikirim ulang kiriman main, bukan klaim renderer');

    // Muat save: sesi baru (objek state baru) sebelum player dimuat, preferensi ikut.
    const { save } = muatSaveSystem({ core });
    core.setState({ currentVNIndex: 1, currentVNState: { backgroundStack: [], bgmState: {}, lastSpeaker: null, variables: {} } });
    assert.equal(core.sentChapterContextFor(wc), null, 'catatan chapter yang dimulai dari hub gugur bersama sesinya');
    const chapterPath = path.join(productRoot, 'aset', 'game', 'visual_novels', 'Novel Uji', 'Chapter 1');
    save.loadPlayerForChapter(win, core.getState(), { playerPreferences: { textSpeed: 9 } }, {
        resources: {
            root: productRoot, chapterPath, novelPath: path.dirname(chapterPath),
            globalPlayerPath: path.join(productRoot, 'vn-player', 'player.html'),
            source: { useBridge: false, kind: 'global' }, scriptPath: ''
        }
    });
    wc.loaded();
    assert.deepEqual(core.sentChapterContextFor(wc).context.playerPreferences, { textSpeed: 9 });
    assert.equal(retry(wc, { storyTitle: 'Novel Uji', chapter: 'Chapter 1' }).ok, true);
    wc.loaded();
    assert.deepEqual(wc.sent.at(-1), wc.sent.at(-2), 'dokumen baru menerima preferensi save yang sama');

    // Preview Live mengambil alih: catatan gameplay gugur, permukaan Live punya catatannya sendiri.
    const preview = muatPreviewManager({ core, naskah: [{ type: 'dialogue', text: 'preview' }] });
    const live = playerContents(9);
    assert.equal(preview.startEmbeddedPlaythrough(live, 'Novel Uji', 'Chapter 1').success, true);
    assert.equal(core.sentChapterContextFor(wc), null);
    assert.equal(core.sentChapterContextFor(live).context.chapter, 'Chapter 1');
    preview.stopEmbeddedPlaythrough();
    assert.equal(core.sentChapterContextFor(live), null, 'catatan Live gugur saat playthrough-nya berhenti');
    // Gameplay dipulihkan dari salinan, jadi main tidak bisa membuktikan dokumen itu
    // masih milik sesi yang sama. Ditolak; pemain kembali ke menu dan membuka lagi.
    const sentBefore = wc.sent.length;
    const answer = retry(wc, { storyTitle: 'Novel Uji', chapter: 'Chapter 1' });
    assert.equal(answer.ok, false);
    assert.equal(wc.reloads, 2, 'tidak ada muat ulang ketiga');
    assert.equal(wc.sent.length, sentBefore);
});

// ============================================================================
// Disposal
// ============================================================================

const DISPOSE_A = `var ext = VNExtension.define({
    init: function (ext) {
        ext.registry.register('command', 'set_hub_flag', function () { __trace('command:timpa'); });
        ext.registry.registerHook('player:before-dialogue', function (ctx) { return ctx; });
        ext.bus.on('uji:sinyal', function () { __trace('bus:a'); });
        ext.listen(window, 'uji-jendela', function () { __trace('jendela:a'); });
        ext.onDispose(function () { __trace('dispose:a1'); throw new Error('disposer a1 rusak'); });
        ext.onDispose(function () { __trace('dispose:a2'); });
    },
    dispose: function () { __trace('dispose:a-spec'); }
});
`;

const DISPOSE_B = `VNExtension.define({
    init: function (ext) {
        ext.bus.on('uji:sinyal', function () { __trace('bus:b'); });
        ext.onDispose(function () { __trace('dispose:b'); });
    }
});
`;

test('dispose idempoten: disposer yang melempar tidak menghentikan sisanya, bawaan dan milik halaman bertahan', async (t) => {
    const boot = createExtensionBoot({ files: { [CH + 'a.js']: DISPOSE_A, [CH + 'b.js']: DISPOSE_B } });
    t.after(() => boot.cleanup());
    const builtin = boot.registry.get('command', 'set_hub_flag');
    const pageHandler = () => {};
    boot.registry.register('transition', 'milik_halaman', pageHandler);

    boot.sendChapterContext();
    await boot.settle();
    assert.equal(boot.readySent(), 1);
    assert.notEqual(boot.registry.get('command', 'set_hub_flag'), builtin, 'prasyarat: extension menimpa command bawaan');
    assert.equal(boot.windowEvents.count('uji-jendela'), 1);

    boot.loader.dispose();
    boot.loader.dispose();

    assert.deepEqual(boot.timeline.filter((x) => x.startsWith('dispose:')),
        ['dispose:b', 'dispose:a2', 'dispose:a1', 'dispose:a-spec'],
        'tiap disposer sekali, urut terbalik, dan a1 yang melempar tidak menghentikan a-spec');
    assert.equal(boot.registry.get('command', 'set_hub_flag'), builtin, 'command bawaan yang ditimpa kembali');
    assert.equal(boot.registry.get('transition', 'milik_halaman'), pageHandler);
    assert.equal(hooksOn(boot, 'player:before-dialogue'), 0);
    assert.equal(boot.windowEvents.count('uji-jendela'), 0, 'listener yang dipasang lewat handle ikut dilepas');
    boot.bus.emit('uji:sinyal');
    assert.ok(!boot.timeline.some((x) => x.startsWith('bus:')));
});

test('menutup dokumen membongkar extension sekali, dan dispose berikutnya tidak mengulanginya', async (t) => {
    const boot = createExtensionBoot({ files: { [CH + 'b.js']: DISPOSE_B } });
    t.after(() => boot.cleanup());
    boot.sendChapterContext();
    await boot.settle();
    assert.equal(boot.readySent(), 1);

    boot.dispatchWindow('beforeunload');
    boot.loader.dispose();
    boot.bus.emit('uji:sinyal');

    assert.deepEqual(boot.timeline.filter((x) => x.startsWith('dispose:') || x.startsWith('bus:')), ['dispose:b']);
});

const PEMBERSIH_NAKAL_JS = `VNExtension.define({
    init: function (ext) {
        ext.registry.register('command', 'cmd_a', function () {});
        ext.onDispose(function () {
            __trace('dispose:async');
            VNRegistry.register('command', 'bocor_async_sinkron', function () {});
            return Promise.resolve().then(function () {
                __trace('dispose:async-lanjut');
                ext.registry.register('command', 'bocor_async_handle', function () {});
                ext.bus.on('uji:sinyal', function () { __trace('bus:bocor-async'); });
                throw new Error('pembersih async menolak');
            });
        });
        ext.onDispose(function () {
            __trace('dispose:lempar');
            VNRegistry.registerHook('player:before-dialogue', function (ctx) { __trace('hook:bocor'); return ctx; });
            VNBus.on('uji:sinyal', function () { __trace('bus:bocor-lempar'); });
            throw new Error('pembersih melempar');
        });
    },
    dispose: function (ext) {
        __trace('dispose:spec');
        VNRegistry.register('command', 'bocor_spec', function () {});
        ext.registry.register('command', 'bocor_spec_handle', function () {});
        ext.onDispose(function () { __trace('dispose:susulan'); });
    }
});
`;

test('pembersih yang melempar, async, atau mendaftar ulang tidak melahirkan registrasi; chapter berikutnya boot bersih', async (t) => {
    const rejections = [];
    const onRejection = (reason) => { rejections.push(reason); };
    process.on('unhandledRejection', onRejection);
    t.after(() => process.off('unhandledRejection', onRejection));

    const boot = createExtensionBoot({
        files: { [CH + 'a.js']: PEMBERSIH_NAKAL_JS, [BAB_DUA + '/extensions/b.js']: BAB_DUA_JS }
    });
    t.after(() => boot.cleanup());
    const builtin = boot.registry.get('command', 'set_hub_flag');

    boot.sendChapterContext();
    await boot.settle();
    assert.equal(boot.readySent(), 1);
    assert.equal(boot.registry.has('command', 'cmd_a'), true);

    const before = boot.timeline.length;
    switchToBabDua(boot);
    await boot.settle();

    assert.deepEqual(boot.timeline.filter((x) => x.startsWith('dispose:')),
        ['dispose:lempar', 'dispose:async', 'dispose:spec', 'dispose:susulan', 'dispose:async-lanjut'],
        'yang melempar dan yang async tidak menghentikan sisanya; onDispose dari dalam dispose langsung dijalankan');
    for (const name of ['bocor_async_sinkron', 'bocor_async_handle', 'bocor_spec', 'bocor_spec_handle']) {
        assert.equal(boot.registry.has('command', name), false, name + ' tidak boleh bertahan sebagai milik halaman');
    }
    assert.equal(boot.registry.has('command', 'cmd_a'), false);
    assert.equal(boot.registry.get('command', 'set_hub_flag'), builtin);
    assert.deepEqual(boot.timeline.slice(before).filter((x) => !x.startsWith('dispose:')), BAB_DUA_BOOT,
        'chapter berikutnya boot normal, tanpa hook sisa pembersih di barisnya');
    assert.equal(hooksOn(boot, 'player:before-dialogue'), 0);
    assert.deepEqual(busAfterEmit(boot), ['bus:b']);
    assert.equal(boot.readySent(), 2);
    assert.deepEqual(rejections, [], 'penolakan pembersih async ditangkap, bukan unhandled rejection');
});

const SEHAT_SDK_JS = `VNExtension.define({
    init: function (ext) {
        ext.registry.register('command', 'cmd_sehat', function (data, api) {
            __trace('command:cmd_sehat');
            api.ipc.send('vn-engine:request-next-line');
        });
        ext.bus.on('uji:sinyal', function () { __trace('bus:sehat'); });
    }
});
`;

const GAGAL_NAKAL_JS = `VNExtension.define({
    init: function (ext) {
        ext.registry.register('command', 'cmd_gagal', function () {});
        ext.onDispose(function () {
            __trace('dispose:gagal');
            VNRegistry.register('command', 'cmd_sehat', function () { __trace('command:timpa-sehat'); });
            VNRegistry.register('command', 'set_hub_flag', function () { __trace('command:timpa-bawaan'); });
            VNRegistry.register('transition', 'milik_halaman', function () {});
            VNBus.on('uji:sinyal', function () { __trace('bus:bocor'); });
        });
        throw new Error('init gagal');
    }
});
`;

test('pembersih extension yang gagal tidak bisa menimpa milik extension lain, bawaan, atau halaman', async (t) => {
    const boot = createExtensionBoot({
        script: [{ type: 'custom', command: 'cmd_sehat' }, { type: 'dialogue', text: 'Akhir' }],
        files: { [CH + 'a-sehat.js']: SEHAT_SDK_JS, [CH + 'b-gagal.js']: GAGAL_NAKAL_JS }
    });
    t.after(() => boot.cleanup());
    const builtin = boot.registry.get('command', 'set_hub_flag');
    const pageTransition = () => {};
    boot.registry.register('transition', 'milik_halaman', pageTransition);

    boot.sendChapterContext();
    await boot.settle();

    assert.deepEqual(boot.timeline.filter((x) => x.startsWith('dispose:')), ['dispose:gagal'],
        'prasyarat: pembersih extension yang gagal sudah jalan');
    assert.equal(boot.bootOverlay().dataset.bootState, 'failed');
    assert.match(String(boot.registry.getEntry('command', 'cmd_sehat').owner), /^chapter:a-sehat\.js#/,
        'command extension lain tetap miliknya, tidak tertimpa lapisan tanpa pemilik');
    assert.equal(boot.registry.get('command', 'set_hub_flag'), builtin);
    assert.equal(boot.registry.get('transition', 'milik_halaman'), pageTransition, 'entri milik halaman tidak diganti');
    assert.equal(boot.registry.has('command', 'cmd_gagal'), false);
    assert.deepEqual(busAfterEmit(boot), ['bus:sehat']);

    boot.clickBootAction('continue');
    await boot.settle();
    assert.equal(boot.readySent(), 1);
    assert.ok(boot.timeline.includes('command:cmd_sehat'));
    assert.ok(!boot.timeline.some((x) => x.startsWith('command:timpa')));

    boot.loader.dispose();
    assert.equal(boot.registry.has('command', 'cmd_sehat'), false, 'tidak ada lapisan sisa pembersih di bawahnya');
    assert.equal(boot.registry.get('command', 'set_hub_flag'), builtin);
    assert.equal(boot.registry.get('transition', 'milik_halaman'), pageTransition);
    assert.deepEqual(busAfterEmit(boot), []);
});

// ============================================================================
// Isolasi hook dan listener
// ============================================================================

const HOOK_LEMPAR = `VNRegistry.registerHook('player:before-dialogue', function () { throw new Error('hook rusak'); }, 10);`;
const HOOK_ASYNC = `VNRegistry.registerHook('player:before-dialogue', function (ctx) {
    return Promise.reject(new Error('hook async ditolak'));
}, 20);`;
const HOOK_UBAH = `VNRegistry.registerHook('player:before-dialogue', function (ctx) {
    __trace('hook:ubah:' + (ctx && typeof ctx.then === 'function' ? 'promise' : 'context'));
    return Object.assign({}, ctx, { text: ctx.text + ' (diubah)' });
}, 30);`;

test('hook yang melempar atau mengembalikan Promise tidak merusak hook lain maupun baris dialognya', async (t) => {
    const rejections = [];
    const onRejection = (reason) => { rejections.push(reason); };
    process.on('unhandledRejection', onRejection);
    t.after(() => process.off('unhandledRejection', onRejection));

    const boot = createExtensionBoot({
        script: [{ type: 'dialogue', text: 'Halo' }],
        files: { [CH + 'h1.js']: HOOK_LEMPAR, [CH + 'h2.js']: HOOK_ASYNC, [CH + 'h3.js']: HOOK_UBAH }
    });
    t.after(() => boot.cleanup());
    const problems = [];
    boot.bus.on('extension:hook-error', (info) => { problems.push(info.kind + ':' + String(info.owner).split('#')[0]); });

    boot.sendChapterContext();
    await boot.settle();

    assert.deepEqual(boot.shownDialogue, ['Halo (diubah)']);
    assert.ok(boot.timeline.includes('hook:ubah:context'), 'Promise dari hook sebelumnya tidak menjadi context hook berikutnya');
    assert.deepEqual(problems.sort(), ['async:chapter:h2.js', 'reject:chapter:h2.js', 'throw:chapter:h1.js']);
    assert.deepEqual(rejections, [], 'penolakan Promise hook ditangkap, bukan unhandled rejection');
});

test('listener bus async yang menolak dilaporkan tanpa unhandled rejection dan tanpa menghentikan listener lain', async (t) => {
    const rejections = [];
    const onRejection = (reason) => { rejections.push(reason); };
    process.on('unhandledRejection', onRejection);
    t.after(() => process.off('unhandledRejection', onRejection));

    const boot = createExtensionBoot();
    t.after(() => boot.cleanup());
    const heard = [];
    boot.bus.on('uji:async', () => Promise.reject(new Error('listener async ditolak')));
    boot.bus.on('uji:async', () => { throw new Error('listener sinkron melempar'); });
    boot.bus.on('uji:async', () => { heard.push('ketiga'); });

    boot.bus.emit('uji:async');
    await boot.settle(4);

    assert.deepEqual(heard, ['ketiga']);
    assert.deepEqual(rejections, []);
});
