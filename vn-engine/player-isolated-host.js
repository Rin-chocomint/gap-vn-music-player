'use strict';
// =============================================
// Host player global terisolasi (VN-06 C2)
// =============================================
// Player global (vn-player/player.html beserta modulnya) tidak lagi dimuat ke
// mainWindow bersama yang ber-Node. Ia tampil sebagai WebContentsView di dalam
// jendela game yang sama, dengan preferensi dari player-capability-window.js
// (sandbox, contextIsolation, tanpa Node) dan preload capability. Preferensi
// mainWindow sendiri tidak disentuh: hub, editor, dan musik tetap seperti dulu.
//
// Yang dipegang host:
//   - pendaftaran dokumen di pintu capability, SEBELUM tiap load/reload (main yang
//     memuat; dokumen tidak bisa berganti sendiri, lihat factory jendela);
//   - sink keluaran core untuk penanda sesi yang dibuka host (core.setSessionSink);
//   - protokol `vn-player://` pada partition sendiri, dengan akar engine, novel
//     aktif, dan font aplikasi saja (player-resource-protocol.js);
//   - kebijakan jaringan partition itu (VN-06 D1): http(s)/ws(s) cuma lolos untuk
//     dokumen terikat yang keputusan main-nya "boleh internet" (onBeforeNetworkRequest);
//   - data boot yang dulu dibaca renderer sendiri lewat fs/path: cascade CSS,
//     rencana extension (manifest, scan, kebijakan isolasi), locale, config hub;
//   - operasi bernama (save/muat/riwayat, navigasi, persetujuan extension, flag hub,
//     achievement, fullscreen) yang memanggil fungsi main yang sama dengan kanal
//     lama, dengan novel/chapter dari pendaftaran, bukan dari renderer;
//   - potret state extension (VN-06 B) milik dokumen terisolasi, lewat event dan
//     operasi capability, bukan kanal lama.
//
// Yang TIDAK dipegang: shim chapter, custom player, preview Live/Per-scene/Player
// Preview. Semuanya tetap jalur kompatibilitas ber-Node di jendela masing-masing.
// Kode extension tidak pernah dijalankan di sini; berkasnya cuma dibaca sebagai
// teks oleh pemindai.

const fs = require('fs');
const path = require('path');
const { resolveNovelChapterPath, isPathSafe } = require('./path-utils');
const capability = require('./player-capability');
const { createCoreCapabilityAdapter } = require('./player-capability-core');
const { createIsolatedPlayerView } = require('./player-capability-window');
const resourceProtocol = require('./player-resource-protocol');
const { createExtensionStateSnapshot } = require('./extension-state-snapshot');
const { resolveEffectiveThemeFiles } = require('./player-theme-resolver');
const progressGate = require('./progress-gate');

const { DIAGNOSIS, capabilityError } = capability;

// Penyimpanan halaman player (volume di localStorage, cache) terpisah dari editor,
// hub, dan musik. `persist:` supaya pengaturan player bertahan antar-sesi aplikasi.
const PARTITION = 'persist:vn-player';
// Dokumen mainWindow selama player tampil. Hub yang ditinggal hidup di bawah view
// akan terus memutar BGM menu; dulu dokumen player memang menggantikannya.
const PLACEHOLDER_URL = 'about:blank';
const LOCALE_PATTERN = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/;

// Izin manifest yang artinya "butuh Node atau IPC mentah". Dokumen terisolasi tidak
// punya keduanya, jadi extension yang memintanya ditolak dengan alasan, bukan
// dimuat lalu gagal di tengah cerita.
const NODE_ONLY_PERMISSIONS = Object.freeze(['ipc', 'fs']);
const REQUIRE_PATTERN = /\brequire\s*\(/;
// Skema yang dinilai penyaring jaringan. Selain ini (vn-player:, data:, blob:)
// bukan jaringan dan sudah dibatasi protokol resource, CSP, dan webSecurity.
const NETWORK_URL = /^(?:https?|wss?):/i;

function comparablePath(value) {
    const resolved = path.resolve(value);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function realpathOrNull(value) {
    try { return fs.realpathSync(value); } catch (e) { return null; }
}

// Penyaring partition player sesudah host dibongkar. Partition-nya tetap hidup di
// Electron; tanpa pengganti, apa pun yang masih memakainya bebas ke jaringan.
function refuseNetworkRequest(details, callback) {
    callback({ cancel: NETWORK_URL.test(String((details && details.url) || '')) });
}

function toUrlPath(relative) {
    return String(relative || '').split(path.sep).join('/');
}

// =============================================
// 1. DATA BOOT DARI MAIN
// Pengganti fs/path renderer: hasilnya data dan URL `vn-player://`, tidak pernah
// path berkas. Fungsi di bagian ini murni terhadap disk, jadi bisa diuji langsung.
// =============================================

function failureOf(source, name, file, kind, reason, extra) {
    return Object.assign({ kind, scope: source.scope, label: source.label, name, file, reason }, extra || {});
}

function scanFile(filePath, permissions, validator) {
    const scan = validator.scanExtensionCode(filePath, permissions);
    const risk = validator.assessExtensionRisk({ permissions }, scan);
    let usesRequire = false;
    try { usesRequire = REQUIRE_PATTERN.test(fs.readFileSync(filePath, 'utf8')); } catch (e) { /* scanner sudah melapor berkasnya */ }
    const usesFs = (scan.violations || []).some((v) => v.permission === 'fs');
    return { risk, usesRequire, usesFs, warnings: scan.warnings || [] };
}

function jsFileOf(source, novelDir, file) {
    const full = path.join(source.dir, file);
    if (!isPathSafe(full, source.dir)) return null;
    const real = realpathOrNull(full);
    if (!real || !isPathSafe(real, realpathOrNull(source.dir) || source.dir)) return null;
    return { file, url: resourceProtocol.novelUrl(toUrlPath(path.relative(novelDir, full))), real: comparablePath(real) };
}

function planManifest(source, novelDir, validator) {
    const manifestPath = path.join(source.dir, 'extension.json');
    const validation = validator.validateManifest(manifestPath);
    const manifest = validation && validation.manifest;
    const name = (manifest && typeof manifest.name === 'string' && manifest.name) ? manifest.name : 'extension.json';
    const declared = manifest && typeof manifest === 'object'
        ? [manifest.main].concat(Array.isArray(manifest.files) ? manifest.files : []) : [];
    const missing = declared.filter((f) => typeof f === 'string' && f &&
        !f.includes('..') && !path.isAbsolute(f) && !fs.existsSync(path.join(source.dir, f)));
    const base = {
        scope: source.scope, label: source.label, name,
        version: (manifest && manifest.version) || '?', legacy: false,
        permissions: (manifest && Array.isArray(manifest.permissions)) ? manifest.permissions.slice() : [],
        author: (manifest && manifest.author) || 'Unknown',
        description: (manifest && manifest.description) || '',
        files: [], failure: null, approval: null, warning: null
    };

    if (!validation || !validation.valid) {
        const errors = (validation && validation.errors) || [];
        base.failure = missing.length
            ? failureOf(source, name, missing[0], 'missing-file',
                'Berkas yang dideklarasikan extension.json tidak ditemukan: ' + missing.join(', '), { missing, errors })
            : failureOf(source, name, 'extension.json', 'invalid-manifest',
                'extension.json tidak valid: ' + errors.join('; '), { errors });
        return base;
    }
    if (missing.length) {
        base.failure = failureOf(source, name, missing[0], 'missing-file',
            'Berkas yang dideklarasikan extension.json tidak ditemukan: ' + missing.join(', '), { missing });
        return base;
    }

    const nodeOnly = base.permissions.filter((p) => NODE_ONLY_PERMISSIONS.includes(p));
    if (nodeOnly.length) {
        base.failure = failureOf(source, name, 'extension.json', 'isolation-refused',
            'Extension ini meminta izin ' + nodeOnly.join(', ') + ' (Node atau IPC mentah). Player global berjalan ' +
            'terisolasi tanpa keduanya, jadi extension ini tidak dimuat.');
        return base;
    }

    const allFiles = [manifest.main, ...(manifest.files || [])].filter(Boolean);
    const reasons = [];
    const refusals = [];
    for (const file of allFiles) {
        const result = scanFile(path.join(source.dir, file), base.permissions, validator);
        if (result.risk.level === 'blocked' || result.risk.level === 'dangerous') {
            reasons.push(file + ': ' + (result.risk.reasons || []).join('; '));
        }
        if (file.endsWith('.js') && (result.usesRequire || result.usesFs)) refusals.push(file);
    }
    if (reasons.length) {
        base.failure = failureOf(source, name, 'extension.json', 'blocked', 'Diblokir pemeriksa keamanan. ' + reasons.join(' | '));
        return base;
    }
    if (refusals.length) {
        base.failure = failureOf(source, name, refusals[0], 'isolation-refused',
            'Berkas ' + refusals.join(', ') + ' memakai require() atau fs (Node). Player global berjalan terisolasi ' +
            'tanpa Node, jadi extension ini tidak dimuat.');
        return base;
    }

    for (const file of allFiles) {
        if (!file.endsWith('.js')) continue;
        const js = jsFileOf(source, novelDir, file);
        if (!js) {
            base.failure = failureOf(source, name, file, 'missing-file', 'Berkas ' + file + ' tidak dapat dibaca dari folder extension.');
            base.files = [];
            return base;
        }
        base.files.push(js);
    }
    const dangerous = base.permissions.filter((p) => ['ipc', 'fs', 'network'].includes(p));
    if (dangerous.length) base.approval = { permissions: dangerous };
    return base;
}

function planLegacy(source, novelDir, validator) {
    const entries = [];
    let files = [];
    try {
        files = fs.readdirSync(source.dir).filter((f) => f.endsWith('.js')).sort();
    } catch (e) {
        return entries;
    }
    for (const file of files) {
        const full = path.join(source.dir, file);
        let stat;
        try { stat = fs.statSync(full); } catch (e) { stat = null; }
        if (!stat || !stat.isFile()) continue;
        const entry = {
            scope: source.scope, label: source.label, name: file, version: '?', legacy: true,
            permissions: [], files: [], failure: null, approval: null, warning: null
        };
        const result = scanFile(full, [], validator);
        if (result.risk.level === 'blocked') {
            entry.failure = failureOf(source, file, file, 'blocked',
                'Diblokir pemeriksa keamanan. ' + (result.risk.reasons || []).join('; '));
        } else if (result.usesRequire || result.usesFs) {
            entry.failure = failureOf(source, file, file, 'isolation-refused',
                'Berkas ini memakai require() atau fs (Node). Player global berjalan terisolasi tanpa Node, ' +
                'jadi berkas ini tidak dimuat.');
        } else {
            // Risiko lain (fitur jaringan, ipcRenderer lewat api.ipc) dimuat dengan
            // peringatan seperti jalur lama; kanal yang tidak dipetakan adapter
            // renderer gagal dengan pesan saat dipakai, bukan diam.
            if (result.risk.level === 'dangerous' || result.risk.level === 'warning') entry.warning = result.risk.level;
            const js = jsFileOf(source, novelDir, file);
            if (js) entry.files.push(js);
            else entry.failure = failureOf(source, file, file, 'missing-file', 'Berkas ' + file + ' tidak dapat dibaca.');
        }
        entries.push(entry);
    }
    return entries;
}

/**
 * Rencana extension satu dokumen player: urutan, kegagalan yang sudah pasti, dan
 * yang menunggu persetujuan. Semantik kegagalannya sama dengan loader lama
 * (extension-loader.js), ditambah penolakan isolasi.
 * @returns {{entries: object[]}} entri berisi `files[].real` (path pembanding,
 *   cuma untuk main) yang dibuang sebelum dikirim ke renderer
 */
function buildExtensionPlan(spec) {
    const { novelDir, chapterDir, validator } = spec;
    const sources = [
        { scope: 'novel', label: 'Novel Extension', dir: path.join(novelDir, 'extensions') },
        { scope: 'chapter', label: 'Chapter Extension', dir: path.join(chapterDir, 'extensions') }
    ];
    const entries = [];
    for (const source of sources) {
        if (!fs.existsSync(source.dir)) continue;
        if (fs.existsSync(path.join(source.dir, 'extension.json'))) entries.push(planManifest(source, novelDir, validator));
        else planLegacy(source, novelDir, validator).forEach((entry) => entries.push(entry));
    }
    return { entries };
}

/** Lapisan CSS kreator untuk dokumen player, urutan sama dengan loadCSSCascade(). */
function buildCssPlan(spec) {
    const { appRoot, novelDir, chapterDir } = spec;
    const resolved = resolveEffectiveThemeFiles({
        engineThemePath: path.join(appRoot, 'vn-player', 'themes', 'default', 'theme.css'),
        novelDir,
        chapterDir
    });
    const urlOf = (file) => resourceProtocol.novelUrl(toUrlPath(path.relative(novelDir, file)));
    const fontCss = path.join(novelDir, 'novel-font.css');
    return {
        cascadeMode: resolved.cascadeMode,
        novelSkipped: resolved.novelSkipped,
        layers: [
            { label: 'Font Novel', href: fs.existsSync(fontCss) ? urlOf(fontCss) : null },
            { label: 'Novel Theme', href: resolved.novelPath ? urlOf(resolved.novelPath) : null },
            { label: 'Chapter Theme', href: resolved.chapterPath ? urlOf(resolved.chapterPath) : null }
        ]
    };
}

/** Kamus UI player untuk bahasa aktif. null = pakai kamus dasar (id) bawaan player. */
function readLocaleStrings(appRoot, language, logger) {
    const lang = (!language || language === 'default') ? 'id' : String(language);
    if (lang === 'id' || !LOCALE_PATTERN.test(lang)) return { lang, strings: null };
    const file = path.join(appRoot, 'vn-player', 'locales', lang + '.json');
    try {
        if (!fs.existsSync(file)) return { lang, strings: null };
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        const strings = {};
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            for (const key of Object.keys(parsed)) {
                if (typeof parsed[key] === 'string') strings[key] = parsed[key];
            }
        }
        return { lang, strings };
    } catch (e) {
        (logger || console).warn('[VN Player Host] Locale "' + lang + '" tidak terbaca:', e.message);
        return { lang, strings: null };
    }
}

// =============================================
// 2. HOST
// =============================================

/**
 * @param {object} options
 * @param {{WebContentsView: Function, session: object, protocol: object, net: object}} options.electron
 * @param {object} options.ipcMain
 * @param {object} options.engineCore core.js
 * @param {object} options.saveSystem save-system.js
 * @param {function(): object} options.getMainWindow
 * @param {string} options.visualNovelsDirectory
 * @param {string} options.appRoot akar aplikasi (berisi vn-player/ dan aset/fonts/)
 * @param {object} options.services { playChapter, playNextChapter(ownerCurrent), returnToHub,
 *   exitToManager, setStoryFlag, getHubConfig, unlockAchievement, updateRpcActivity,
 *   networkAllowedWithoutPrompt(storyTitle, chapter) }
 * @param {object} options.dialog modul dialog Electron (atau tiruan uji)
 * @param {object} options.extensionValidator extension-validator.js
 * @param {function(object): void} [options.onResourceRequest] pengamat protokol (harness)
 * @param {function(object): void} [options.onNetworkRequest] pengamat penyaring jaringan
 *   (harness); menerima salinan keputusan, tidak bisa mengubahnya
 * @param {object} [options.logger]
 */
function createIsolatedPlayerHost(options) {
    const opts = options || {};
    const electron = opts.electron || {};
    const { ipcMain, engineCore, saveSystem, getMainWindow, visualNovelsDirectory, appRoot, dialog } = opts;
    const services = opts.services || {};
    const validator = opts.extensionValidator;
    const logger = opts.logger || console;
    for (const name of ['WebContentsView', 'session', 'protocol', 'net']) {
        if (!electron[name]) throw new TypeError('Perlengkapan Electron "' + name + '" wajib diisi untuk player terisolasi.');
    }
    if (!validator || typeof validator.validateManifest !== 'function') throw new TypeError('extensionValidator wajib diisi.');

    const engineRoot = path.join(appRoot, 'vn-player');
    const fontsRoot = path.join(appRoot, 'aset', 'fonts');
    const coreAdapter = createCoreCapabilityAdapter({ engineCore, visualNovelsDirectory, logger });

    let current = null;          // catatan dokumen yang terdaftar sekarang
    let view = null;
    let viewHost = null;         // jendela tempat view ditempel
    let detachHost = null;
    let playerSession = null;
    let disposed = false;
    // id request webRequest -> catatan dokumen pemiliknya saat request itu pertama
    // terlihat (null = tanpa pemilik). Dihapus saat request selesai atau gagal.
    const requestOwners = new Map();

    function liveContents() {
        return view && !view.webContents.isDestroyed() ? view.webContents : null;
    }

    // ---- Potret state extension milik dokumen terisolasi (VN-06 B) ----
    const snapshot = createExtensionStateSnapshot({
        engineMarker: () => {
            const state = engineCore.getState();
            return { vnState: engineCore.sessionMarker(), storyTitle: state.currentStoryTitle, chapter: state.currentChapter };
        },
        contextRecordFor: (contents) => (current && current.contents === contents &&
            current.registration.status().state !== 'revoked') ? current.contextRecord : null,
        sessionId: () => {
            const token = progressGate.captureSessionToken();
            return token ? token.sessionId : null;
        },
        sendRequest: (contents, payload) => {
            if (!service.emitToCurrent(contents, 'snapshot-request', payload)) {
                throw new Error('dokumen player tidak terikat');
            }
        }
    });

    // Kelanjutan cerita ikut ditahan selama potret berjalan, persis seperti kanal
    // lama (_heldContinuation). Yang gugur selesai dengan `dropped`; pintu capability
    // lalu menolak hasilnya karena pemiliknya sudah berganti.
    function held(channel, doc, run, dropped) {
        const waiting = snapshot.holdContinuation({ sender: doc.contents }, channel, run, dropped);
        return waiting || run();
    }

    function recordFor(view) {
        if (!current || current.generation !== view.generation) {
            throw capabilityError(DIAGNOSIS.SESSION_REPLACED, 'Dokumen ini bukan dokumen player yang sedang dibuka main.');
        }
        return current;
    }

    function requireCurrentSession(view) {
        if (!coreAdapter.isCurrentSession(view.session)) {
            throw capabilityError(DIAGNOSIS.SESSION_REPLACED, 'Sesi cerita dokumen ini sudah diganti.');
        }
    }

    // Jawaban save/muat dikirim lewat emitter OPERASI yang memintanya: kalau dokumen
    // sudah berganti saat antrean tulis selesai, jawaban itu dibuang, tidak mampir
    // ke dokumen baru.
    function noticeVia(emit) {
        return (channel, payload) => {
            const kind = String(channel).replace(/^vn-engine:/, '');
            try {
                emit('notice', { kind, data: payload === undefined ? null : payload });
            } catch (e) {
                logger.warn('[VN Player Host] Notice ' + kind + ' tidak terkirim:', e && e.message);
            }
        };
    }

    async function askApproval(entry) {
        const labels = {
            ipc: 'IPC (komunikasi ke main process)',
            fs: 'Filesystem (baca/tulis file)',
            network: 'Network (akses internet)'
        };
        const list = entry.approval.permissions.map((p) => '  • ' + (labels[p] || p)).join('\n');
        const detail = 'Extension "' + entry.name + '" v' + entry.version + ' oleh ' + entry.author + '\n' +
            (entry.description ? entry.description + '\n\n' : '\n') +
            'Meminta permission sensitif:\n' + list + '\n\n' +
            'Permission ini memberikan akses yang bisa berbahaya.\n' +
            'Pastikan kamu mempercayai pembuat extension ini.';
        const result = await dialog.showMessageBox(getMainWindow(), {
            type: 'warning',
            title: '⚡ Extension Permission',
            message: 'Extension meminta permission sensitif',
            detail,
            buttons: ['Izinkan', 'Tolak'],
            defaultId: 1,
            cancelId: 1,
            noLink: true
        });
        const approved = !!result && result.response === 0;
        logger.log('[Security] Extension "' + entry.name + '" ' + (approved ? 'DIIZINKAN' : 'DITOLAK') + ' oleh user (player terisolasi).');
        return approved;
    }

    const hostAdapter = {
        isCurrentSession: (session) => coreAdapter.isCurrentSession(session),

        getContext(view) {
            const record = recordFor(view);
            const base = coreAdapter.getContext(view);
            return Object.assign({}, record.context, { language: base.language });
        },

        ready(view, emit, args, doc) {
            recordFor(view);
            // Namespace yang dipulihkan dokumen ini. Save berikutnya wajib membawa
            // semuanya, sama dengan laporan `vn-engine:ready` jalur lama.
            snapshot.noteReady(doc.contents, { extensionState: { namespaces: Array.isArray(args.namespaces) ? args.namespaces : [] } });
            if (typeof services.updateRpcActivity === 'function' && view.storyTitle !== 'VN Player') {
                try {
                    services.updateRpcActivity({
                        details: 'Membaca: ' + view.storyTitle,
                        state: view.chapter,
                        largeImageKey: 'vn_icon',
                        smallImageKey: 'main_icon',
                        smallImageText: 'Sedang Membaca'
                    });
                } catch (e) { /* status Discord tidak boleh menahan cerita */ }
            }
            return coreAdapter.ready(view, emit);
        },

        next: (view, emit, args, doc) => held('request-next-line', doc, () => coreAdapter.next(view, emit)),
        transitionDone: (view, emit, args, doc) => held('transition-done', doc, () => coreAdapter.transitionDone(view, emit)),
        choose: (view, emit, args, doc) => held('choice-made', doc, () => coreAdapter.choose(view, emit, args)),
        submitText: (view, emit, args, doc) => held('text-input-submitted', doc, () => coreAdapter.submitText(view, emit, args)),
        prev: (view, emit, args, doc) => held('request-prev-line', doc, () => coreAdapter.prev(view, emit)),
        setVariable: (view, emit, args, doc) => held('set-variable', doc,
            () => coreAdapter.setVariable(view, emit, args), { ok: false, reason: 'sesi kedaluwarsa' }),

        getHistory: (view) => coreAdapter.getHistory(view),

        snapshotReply(view, emit, args, doc) {
            snapshot.handleReply({ sender: doc.contents, senderFrame: doc.frame }, args);
            return null;
        },

        listSaves(view) {
            requireCurrentSession(view);
            return saveSystem.listSaveSlots(view.storyTitle);
        },

        save(view, emit, args, doc) {
            requireCurrentSession(view);
            saveSystem.requestPlayerSave({
                slotId: args.slot,
                previewType: args.previewType,
                previewImage: args.previewImage,
                playerPreferences: args.playerPreferences,
                senderId: doc.contents.id,
                notify: noticeVia(emit),
                snapshot,
                player: doc.contents
            });
            return { accepted: true };
        },

        async load(view, emit, args, doc) {
            const record = recordFor(view);
            requireCurrentSession(view);
            // Save ke chapter engine-shim/custom menunggu persetujuan kode proyek di main
            // (VN-06 D2). Pemilik diikat SEKARANG, sama dengan playNextChapter.
            const loaded = await saveSystem.loadSlotForPlayer({
                storyTitle: view.storyTitle, slotId: args.slot, notify: noticeVia(emit),
                isIntentCurrent: () => current === record && doc.isCurrent()
            });
            return { loaded: loaded === true };
        },

        deleteSave(view, emit, args) {
            requireCurrentSession(view);
            return saveSystem.deleteSaveSlot(view.storyTitle, args.slot);
        },

        async setHubFlag(view, emit, args, doc) {
            requireCurrentSession(view);
            if (typeof services.setStoryFlag !== 'function') throw capabilityError(DIAGNOSIS.OPERATION_UNAVAILABLE, 'setHubFlag');
            const value = args.value === undefined ? null : args.value;
            return services.setStoryFlag({ sender: doc.contents }, { novelTitle: view.storyTitle, key: args.key, value });
        },

        async unlockAchievement(view, emit, args, doc) {
            requireCurrentSession(view);
            if (typeof services.unlockAchievement !== 'function') throw capabilityError(DIAGNOSIS.OPERATION_UNAVAILABLE, 'unlockAchievement');
            return services.unlockAchievement({ sender: doc.contents }, { novelTitle: view.storyTitle, id: args.id });
        },

        async approveExtension(view, emit, args) {
            const record = recordFor(view);
            const entry = record.plan.entries.find((e) => e.scope === args.scope && e.approval && !e.failure);
            if (!entry) throw capabilityError(DIAGNOSIS.REFUSED, 'Tidak ada extension ' + args.scope + ' yang menunggu persetujuan.');
            if (entry.decision === undefined) {
                // Ditanya sekali per dokumen. Jawaban lama tidak dipakai lagi untuk
                // dokumen baru (Coba Lagi, Ulangi Chapter), sama dengan jalur lama.
                entry.decision = askApproval(entry).then((approved) => {
                    if (approved && current === record) entry.files.forEach((f) => record.allowed.add(f.real));
                    return approved;
                }, (error) => {
                    logger.error('[VN Player Host] Dialog persetujuan gagal:', error && error.message);
                    return false;
                });
            }
            return { approved: (await entry.decision) === true };
        },

        retryBoot(view) {
            const record = recordFor(view);
            requireCurrentSession(view);
            if (record.registration.status().readyState !== 'none') {
                throw capabilityError(DIAGNOSIS.REFUSED, 'Coba Lagi hanya untuk boot yang belum siap.');
            }
            // Dokumen diganti SESUDAH jawaban ini terkirim. Diganti di tempat, jawaban
            // diterima dokumen yang sedang dibongkar sebagai "pemilik berganti", dan
            // pemain sempat melihat penolakan untuk Coba Lagi yang sebenarnya jalan.
            setImmediate(() => {
                if (current !== record || record.registration.status().state === 'revoked') return;
                if (!coreAdapter.isCurrentSession(view.session)) return;
                try {
                    openDocument(record.spec, 'retry');
                } catch (e) {
                    logger.error('[VN Player Host] Coba Lagi gagal memuat dokumen baru:', e && e.message);
                }
            });
            return { ok: true };
        },

        replayChapter(view) {
            const record = recordFor(view);
            requireCurrentSession(view);
            // Reset engine dan dokumen baru sekaligus: instance extension putaran
            // sebelumnya tidak ikut, dan state extension mulai dari initial (VN-06 B).
            engineCore.resetState();
            openChapter(Object.assign({}, record.spec, { extensionState: undefined, reason: 'replay' }));
            return { replaced: true };
        },

        async playNextChapter(view, emit, args, doc) {
            const record = recordFor(view);
            requireCurrentSession(view);
            if (typeof services.playNextChapter !== 'function') throw capabilityError(DIAGNOSIS.OPERATION_UNAVAILABLE, 'playNextChapter');
            // Layanan canonical bisa menunggu dialog keamanan. Pemilik ini diikat SEKARANG
            // dan dinilai layanan itu sesudah dialog, sebelum chapter dibuka atau pemain
            // dikembalikan ke hub. Penilaian hasil di pintu capability datang sesudah efek.
            const ownerCurrent = () => current === record && doc.isCurrent();
            return { started: (await services.playNextChapter(ownerCurrent)) === true };
        },

        returnToHub(view) {
            const storyTitle = view.storyTitle;
            close('return-to-hub');
            const done = typeof services.returnToHub === 'function' ? services.returnToHub(storyTitle) : false;
            return { returned: done === true };
        },

        exitToManager() {
            close('exit-to-manager');
            const done = typeof services.exitToManager === 'function' ? services.exitToManager() : false;
            return { exited: done === true };
        },

        getFullscreen() {
            const win = getMainWindow();
            return { on: !!(win && !win.isDestroyed() && win.isFullScreen()) };
        },

        setFullscreen(view, emit, args) {
            const win = getMainWindow();
            if (!win || win.isDestroyed()) throw capabilityError(DIAGNOSIS.REFUSED, 'Jendela game tidak tersedia.');
            win.setFullScreen(args.on === true);
            return { on: win.isFullScreen() };
        }
    };

    const service = capability.createPlayerCapabilityService({
        ipcMain,
        adapter: hostAdapter,
        logger,
        onRefusal: opts.onRefusal
    });

    // ---- Protokol resource ----
    const roots = {
        engine: () => realpathOrNull(engineRoot),
        novel: () => (current ? current.novelReal : null),
        fonts: () => realpathOrNull(fontsRoot)
    };

    function permit(resolved) {
        if (resolved.root !== 'novel' || path.extname(resolved.file).toLowerCase() !== '.js') return '';
        if (current && current.allowed.has(comparablePath(resolved.file))) return '';
        return 'script novel di luar rencana extension dokumen ini';
    }

    // ---- Kebijakan jaringan (VN-06 D1) ----
    // Keputusan internet milik main dan terikat ke catatan dokumen (record), bukan ke
    // session, bukan ke mode internet aplikasi (defaultSession, main.js). Yang lolos
    // cuma request dari webContents player yang tampil sekarang, untuk dokumen yang
    // sudah terikat di pintu capability dan sesi core-nya masih berjalan. Kode novel
    // baru jalan sesudah dokumen terikat (context dan extension datang lewat pintu
    // itu), jadi "belum terikat" berarti dokumen lama yang sedang dibongkar, bukan
    // request sah yang terlalu cepat.
    //
    // Pemilik diikat saat request PERTAMA kali terlihat dan dipakai lagi untuk hop
    // redirect ber-id sama. Kalau dinilai ulang terhadap `current` di tiap hop,
    // request dokumen lama (keepalive, beacon) yang redirect-nya baru datang sesudah
    // dokumen baru terikat ikut menumpang izin novel baru.
    function networkOwnerAtStart(details) {
        const record = current;
        const contents = liveContents();
        if (!record || !record.registration || !contents || record.contents !== contents) return null;
        return details.webContentsId === contents.id ? record : null;
    }

    function networkRefusal(owner) {
        if (!owner) return 'tanpa pemilik';
        if (owner !== current) return 'pemilik sudah berganti';
        if (owner.allowInternet !== true) return 'tanpa internet';
        if (owner.registration.status().state !== 'bound') return 'dokumen belum terikat';
        if (!coreAdapter.isCurrentSession(owner.session)) return 'sesi sudah diganti';
        return '';
    }

    function onBeforeNetworkRequest(details, callback) {
        const d = details || {};
        const url = String(d.url || '');
        if (!NETWORK_URL.test(url)) {
            callback({ cancel: false });
            return;
        }
        const tracked = d.id !== undefined && d.id !== null;
        let owner = tracked ? requestOwners.get(d.id) : undefined;
        if (owner === undefined) {
            owner = networkOwnerAtStart(d);
            if (tracked) requestOwners.set(d.id, owner);
        }
        let why;
        try { why = networkRefusal(owner); } catch (e) { why = 'penilai melempar'; }
        if (why) logger.warn('[VN Player Host] Jaringan ditolak (' + why + '): ' + url.slice(0, 200));
        if (typeof opts.onNetworkRequest === 'function') {
            try {
                opts.onNetworkRequest({
                    id: d.id, url, resourceType: d.resourceType, webContentsId: d.webContentsId,
                    allowed: !why, reason: why, generation: owner ? owner.generation : 0
                });
            } catch (e) { /* pengamat */ }
        }
        callback({ cancel: !!why });
    }

    function forgetRequest(details) {
        if (details && details.id !== undefined) requestOwners.delete(details.id);
    }

    function ensureProtocol() {
        if (playerSession) return playerSession;
        const ses = electron.session.fromPartition(PARTITION);
        const web = ses.webRequest;
        if (!web || typeof web.onBeforeRequest !== 'function') {
            throw new TypeError('Session player tanpa webRequest: kebijakan jaringan tidak bisa dipasang.');
        }
        // Electron cuma menyimpan satu listener per event per session; memasang yang
        // ini menggantikan penyaring perakitan sebelumnya, tidak menumpuk. Session
        // lain, termasuk defaultSession milik mode internet aplikasi, tidak disentuh.
        web.onBeforeRequest(onBeforeNetworkRequest);
        web.onCompleted(forgetRequest);
        web.onErrorOccurred(forgetRequest);
        const handler = resourceProtocol.createResourceHandler({
            net: electron.net,
            roots,
            permit,
            onRequest: (info) => {
                if (!info.ok) logger.warn('[VN Player Host] Resource ditolak (' + info.status + ', ' + info.reason + '): ' + info.url);
                if (typeof opts.onResourceRequest === 'function') {
                    try { opts.onResourceRequest(info); } catch (e) { /* pengamat */ }
                }
            }
        });
        if (typeof ses.protocol.isProtocolHandled === 'function' && ses.protocol.isProtocolHandled(resourceProtocol.SCHEME)) {
            ses.protocol.unhandle(resourceProtocol.SCHEME);
        }
        ses.protocol.handle(resourceProtocol.SCHEME, handler);
        playerSession = ses;
        return ses;
    }

    // ---- View di jendela game ----
    function layout() {
        if (!view || !viewHost || viewHost.isDestroyed()) return;
        const bounds = viewHost.getContentBounds();
        view.setBounds({ x: 0, y: 0, width: bounds.width, height: bounds.height });
    }

    function dropView() {
        if (detachHost) {
            detachHost();
            detachHost = null;
        }
        const oldView = view;
        const oldHost = viewHost;
        view = null;
        viewHost = null;
        if (!oldView) return;
        try {
            if (oldHost && !oldHost.isDestroyed()) oldHost.contentView.removeChildView(oldView);
        } catch (e) { /* jendela sedang dibongkar */ }
        try {
            if (!oldView.webContents.isDestroyed()) oldView.webContents.close();
        } catch (e) { /* sudah hancur */ }
    }

    function ensureView(mainWindow) {
        if (view && viewHost === mainWindow && !view.webContents.isDestroyed()) return view;
        dropView();
        const created = createIsolatedPlayerView({ WebContentsView: electron.WebContentsView, session: ensureProtocol() });
        created.setBackgroundColor('#000000');
        mainWindow.contentView.addChildView(created);
        view = created;
        viewHost = mainWindow;
        layout();
        // Overlay yang sudah menempel di jendela ini (label versi) tetap di atas,
        // seperti saat player masih dokumen jendela itu sendiri.
        try {
            (mainWindow.getBrowserViews ? mainWindow.getBrowserViews() : []).forEach((bv) => mainWindow.setTopBrowserView(bv));
        } catch (e) { /* tanpa overlay */ }

        const mainContents = mainWindow.webContents;
        const onLayout = () => layout();
        const layoutEvents = ['resize', 'enter-full-screen', 'leave-full-screen', 'maximize', 'unmaximize', 'restore'];
        layoutEvents.forEach((name) => mainWindow.on(name, onLayout));
        // Halaman lain di jendela ini (hub, VN Manager, editor) berarti player
        // sudah ditinggal, lewat pintu mana pun.
        const onMainNavigate = (_event, url) => {
            if (url !== PLACEHOLDER_URL) close('main-window-navigated');
        };
        const onMainClosed = () => close('main-window-closed');
        const onGone = (_event, details) => {
            logger.error('[VN Player Host] Proses renderer player berhenti:', details && details.reason);
        };
        mainContents.on('did-navigate', onMainNavigate);
        mainWindow.on('closed', onMainClosed);
        created.webContents.on('render-process-gone', onGone);
        detachHost = () => {
            layoutEvents.forEach((name) => mainWindow.removeListener(name, onLayout));
            try { mainContents.removeListener('did-navigate', onMainNavigate); } catch (e) { /* sudah hancur */ }
            mainWindow.removeListener('closed', onMainClosed);
        };
        if (mainContents.getURL() !== PLACEHOLDER_URL) {
            mainContents.loadURL(PLACEHOLDER_URL).catch((e) => logger.warn('[VN Player Host] Halaman pengganti gagal dimuat:', e.message));
        }
        return created;
    }

    function buildRecord(spec, paths) {
        const novelContext = fs.existsSync(path.join(paths.novelDir, 'novel-meta.json'));
        const plan = novelContext ? buildExtensionPlan({ novelDir: paths.novelDir, chapterDir: paths.chapterDir, validator }) : { entries: [] };
        const css = novelContext
            ? buildCssPlan({ appRoot, novelDir: paths.novelDir, chapterDir: paths.chapterDir })
            : { cascadeMode: 'inherit', novelSkipped: false, layers: [] };
        const allowed = new Set();
        plan.entries.forEach((entry) => {
            if (!entry.failure && !entry.approval) entry.files.forEach((f) => allowed.add(f.real));
        });
        const chapterRel = toUrlPath(path.relative(paths.novelDir, paths.chapterDir));
        let hubConfig = { success: false };
        if (typeof services.getHubConfig === 'function') {
            const full = services.getHubConfig(spec.storyTitle) || {};
            hubConfig = full.success && full.config
                ? {
                    success: true,
                    config: {
                        playerProfile: full.config.playerProfile || {},
                        chapterConfig: (full.config.chapterConfig && full.config.chapterConfig[spec.chapter])
                            ? { [spec.chapter]: full.config.chapterConfig[spec.chapter] } : {}
                    }
                }
                : { success: false };
        }
        const context = {
            storyTitle: spec.storyTitle,
            chapter: spec.chapter,
            basePath: resourceProtocol.novelFolderUrl(chapterRel),
            novelPath: resourceProtocol.novelFolderUrl(''),
            playerPreferences: spec.playerPreferences || null,
            novelContext,
            hubConfig,
            css,
            extensions: plan.entries.map((entry) => {
                const copy = Object.assign({}, entry);
                delete copy.decision;
                copy.files = entry.files.map((f) => ({ file: f.file, url: f.url }));
                return copy;
            }),
            locale: readLocaleStrings(appRoot, engineCore.getLanguage(), logger)
        };
        if (spec.extensionState !== undefined) context.extensionState = spec.extensionState;
        return {
            spec,
            storyTitle: spec.storyTitle,
            chapter: spec.chapter,
            novelDir: paths.novelDir,
            chapterDir: paths.chapterDir,
            novelReal: realpathOrNull(paths.novelDir),
            plan,
            allowed,
            // Selain true berarti tanpa internet, termasuk keputusan yang tidak ada.
            allowInternet: spec.allowInternet === true,
            context,
            // Identitas dokumen di mata potret state extension: objek baru per dokumen,
            // jadi klaim namespace dokumen lama tidak terbawa.
            contextRecord: { context: { storyTitle: spec.storyTitle, chapter: spec.chapter }, url: resourceProtocol.PLAYER_URL },
            contents: null,
            registration: null,
            generation: 0,
            session: null
        };
    }

    // Muat save tidak lewat dialog keamanan, jadi keputusannya diturunkan main di sini,
    // tidak pernah dari isi save atau renderer. Player yang sedang terbuka untuk novel
    // dan chapter yang sama mewariskan keputusannya: pemain sudah memilih untuk chapter
    // itu. Selain itu dipakai jawaban pipeline canonical saat pemain TIDAK ditawari
    // pilihan; chapter yang memicu tawaran "Jalankan Tanpa Internet" jatuh ke tanpa
    // internet, karena belum ada yang mengizinkannya.
    function networkDecisionWithoutPrompt(spec) {
        if (current && current.storyTitle === spec.storyTitle && current.chapter === spec.chapter) {
            return current.allowInternet === true;
        }
        if (typeof services.networkAllowedWithoutPrompt !== 'function') return false;
        try {
            return services.networkAllowedWithoutPrompt(spec.storyTitle, spec.chapter) === true;
        } catch (e) {
            logger.warn('[VN Player Host] Keputusan jaringan tanpa dialog gagal; dibuka tanpa internet:', e && e.message);
            return false;
        }
    }

    // Satu dokumen player baru di view untuk sesi core yang SEDANG berjalan. Dipakai
    // buka chapter, muat save, ulang chapter (sesudah sesi direset) dan Coba Lagi
    // (sesi yang sama). Keputusan internet ikut `spec`, jadi Coba Lagi dan Ulangi
    // Chapter memakai keputusan dokumen asalnya.
    function openDocument(spec, reason) {
        if (disposed) throw new Error('Host player terisolasi sudah dibongkar.');
        const mainWindow = getMainWindow();
        if (!mainWindow || mainWindow.isDestroyed()) throw new Error('Jendela game tidak tersedia untuk player.');
        const paths = resolveNovelChapterPath(visualNovelsDirectory, spec.storyTitle, spec.chapter);
        if (!paths.chapterDir) throw new Error('Nama chapter tidak valid.');
        if (typeof spec.allowInternet !== 'boolean') {
            spec = Object.assign({}, spec, { allowInternet: networkDecisionWithoutPrompt(spec) });
        }
        const adopted = coreAdapter.adoptSession({ storyTitle: spec.storyTitle, chapter: spec.chapter });
        const record = buildRecord(spec, paths);
        const playerView = ensureView(mainWindow);
        const contents = playerView.webContents;

        engineCore.setSessionSink(coreAdapter.sinkWindow, adopted.session);
        // Potret yang masih menunggu dokumen lama gugur di sini, bukan di batas waktunya.
        snapshot.contextReplaced(contents);
        record.contents = contents;
        record.session = adopted.session;
        record.registration = service.register({
            webContents: contents,
            expectedUrl: resourceProtocol.PLAYER_URL,
            storyTitle: spec.storyTitle,
            chapter: spec.chapter,
            session: adopted.session
        });
        record.generation = record.registration.generation;
        current = record;
        logger.log('[VN Player Host] Dokumen player generasi ' + record.generation + ' (' + reason + '): ' +
            spec.storyTitle + ' / ' + spec.chapter);
        logger.log('[VN Player Host] Kebijakan jaringan generasi ' + record.generation + ': ' +
            (record.allowInternet ? 'boleh internet' : 'tanpa internet') + '.');
        contents.loadURL(resourceProtocol.PLAYER_URL).catch((e) => {
            logger.error('[VN Player Host] player.html gagal dimuat:', e && e.message);
        });
        try { contents.focus(); } catch (e) { /* fokus cuma kenyamanan */ }
        return { generation: record.generation };
    }

    /**
     * Buka player global untuk sesi yang baru dipasang core (play, muat save, ulang).
     * @param {{storyTitle: string, chapter: string, playerPreferences?: object,
     *   extensionState?: object, allowInternet?: boolean, reason?: string}} spec
     *   `allowInternet` dari keputusan main (pipeline canonical); tanpa itu (muat save)
     *   host menurunkannya sendiri, lihat networkDecisionWithoutPrompt
     */
    function openChapter(spec) {
        const s = spec || {};
        return openDocument({
            storyTitle: s.storyTitle,
            chapter: s.chapter,
            playerPreferences: s.playerPreferences || null,
            extensionState: s.extensionState,
            allowInternet: typeof s.allowInternet === 'boolean' ? s.allowInternet : undefined
        }, s.reason || 'play');
    }

    /** Tutup player: cabut hak dokumen, lepas sink, lepas view. Idempoten. */
    function close(reason) {
        const record = current;
        current = null;
        if (record && record.registration) record.registration.revoke(reason || 'closed');
        if (record && engineCore.hasSessionSink()) engineCore.setSessionSink(null);
        const contents = liveContents();
        if (contents) snapshot.contextReplaced(contents);
        if (view) logger.log('[VN Player Host] Player ditutup (' + (reason || 'closed') + ').');
        dropView();
    }

    /** Target potret autosave bila sesi yang berjalan milik dokumen host ini. */
    function autosaveTarget() {
        if (!current || !engineCore.hasSessionSink() || engineCore.sessionMarker() !== current.session) return null;
        const contents = liveContents();
        return contents ? { snapshot, player: contents } : null;
    }

    function notifyGlobalVolume(volume) {
        const contents = liveContents();
        if (!contents || !current) return false;
        return service.emitToCurrent(contents, 'volume', Number(volume));
    }

    function registerScheme() {
        resourceProtocol.registerPrivilegedScheme(electron.protocol);
    }

    function status() {
        const contents = liveContents();
        return {
            open: !!view,
            webContentsId: contents ? contents.id : null,
            generation: current ? current.generation : 0,
            registration: contents ? service.statusOf(contents) : null,
            storyTitle: current ? current.storyTitle : null,
            chapter: current ? current.chapter : null,
            allowInternet: current ? current.allowInternet : null
        };
    }

    function dispose() {
        if (disposed) return;
        close('host-disposed');
        disposed = true;
        if (playerSession) {
            const web = playerSession.webRequest;
            web.onBeforeRequest(refuseNetworkRequest);
            web.onCompleted(null);
            web.onErrorOccurred(null);
        }
        requestOwners.clear();
        service.dispose();
        coreAdapter.dispose();
    }

    return Object.freeze({
        registerScheme,
        openChapter,
        close,
        autosaveTarget,
        notifyGlobalVolume,
        status,
        contents: liveContents,
        dispose
    });
}

module.exports = {
    PARTITION,
    PLACEHOLDER_URL,
    NODE_ONLY_PERMISSIONS,
    buildExtensionPlan,
    buildCssPlan,
    readLocaleStrings,
    createIsolatedPlayerHost
};
