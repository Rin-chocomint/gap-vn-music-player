'use strict';
// =============================================
// Adapter capability ke core engine produk (VN-06 C1, diperluas C2)
// =============================================
// Penghubung sempit antara pintu capability (player-capability.js) dan interpreter
// yang SAMA dengan gameplay: `core.js`. Tidak ada interpreter kedua di sini. Langkah
// tiap kelanjutan (ready, next, pilihan, input teks, transisi, rollback) diambil
// dari story-continuation.js, yang juga dipakai handler IPC lama; adapter ini tidak
// meneruskan apa pun ke ipcMain atau handler lama.
//
// core.js mengirim keluarannya lewat `jendela.webContents.send(kanal, payload)`
// secara sinkron di dalam processAndSendVNUpdate(). Perakit memasang `sinkWindow`
// adapter ini sebagai jendela keluaran sesi (core.setSessionSink, C2; harness C1
// lewat core.init), lalu keluaran yang lahir selama satu operasi capability
// diteruskan lewat emitter milik dokumen pemanggilnya. Keluaran yang lahir di luar
// operasi capability dibuang: tidak ada dokumen yang memintanya, jadi tidak ada
// pemilik yang sah.
//
// Core masih singleton satu sesi. Siapa yang memegang sesi diputuskan main lewat
// penanda sesi: sink cuma berlaku untuk penanda yang diikatnya, dan handler IPC
// lama menolak menggerakkan sesi yang sedang dipegang sink (ipc-handlers.js).

const { resolveNovelChapterPath } = require('./path-utils');
const { DIAGNOSIS, capabilityError } = require('./player-capability');
const { createStoryContinuation } = require('./story-continuation');

const DISPLAY_CHANNEL = 'vn-engine:update-display';
const END_CHANNEL = 'vn-engine:end-of-chapter';
const TRANSITION_CHANNEL = 'vn-engine:execute-transition';

/**
 * @param {object} options
 * @param {object} options.engineCore modul core.js yang sudah di-init perakit
 * @param {string} options.visualNovelsDirectory akar novel tepercaya
 * @param {object} [options.logger]
 */
function createCoreCapabilityAdapter(options) {
    const opts = options || {};
    const engineCore = opts.engineCore;
    const visualNovelsDirectory = opts.visualNovelsDirectory;
    const logger = opts.logger || console;
    if (!engineCore || typeof engineCore.processAndSendVNUpdate !== 'function' || typeof engineCore.sessionMarker !== 'function') {
        throw new TypeError('engineCore produk wajib diisi.');
    }
    if (typeof visualNovelsDirectory !== 'string' || !visualNovelsDirectory) {
        throw new TypeError('Akar novel wajib diisi.');
    }

    const continuation = createStoryContinuation(engineCore);
    const sessions = new WeakMap();   // penanda sesi core -> { storyTitle, chapter, language }
    let activeEmit = null;
    let activeOutput = null;
    let disposed = false;

    // Token sesi milik gerbang preview/handler lama. Di pintu ini sesi dinilai main
    // lewat pendaftaran dokumen, jadi token itu tidak ikut ke renderer.
    function withoutToken(payload) {
        const copy = Object.assign({}, payload);
        delete copy.sessionToken;
        return copy;
    }

    function route(channel, payload) {
        if (!activeEmit) {
            logger.warn('[VN Capability] Keluaran engine di luar operasi capability dibuang: ' + channel);
            return;
        }
        if (channel === DISPLAY_CHANNEL) {
            activeOutput.push(activeEmit('display', withoutToken(payload)));
            return;
        }
        if (channel === TRANSITION_CHANNEL) {
            // Transisi independen label berlatar. Renderer memajukan cerita sendiri
            // sesudah titik tengahnya, jadi payload ini bernomor seq seperti display.
            activeOutput.push(activeEmit('transition', withoutToken(payload)));
            return;
        }
        if (channel === END_CHANNEL) {
            activeOutput.push(activeEmit('chapter-end', payload));
            return;
        }
        activeOutput.unsupported.push(channel);
    }

    const sinkWindow = Object.freeze({
        isDestroyed: () => disposed,
        webContents: Object.freeze({
            send: (channel, payload) => route(channel, payload)
        })
    });

    function sessionInfo(view) {
        const info = view ? sessions.get(view.session) : undefined;
        if (!info || info.storyTitle !== view.storyTitle || info.chapter !== view.chapter) {
            throw capabilityError(DIAGNOSIS.SESSION_REPLACED, 'Pendaftaran tidak cocok dengan sesi yang dipasang adapter.');
        }
        return info;
    }

    function drive(view, emit, step) {
        sessionInfo(view);
        if (activeEmit) throw new Error('Operasi capability bertumpuk di core.');
        const output = [];
        output.unsupported = [];
        activeEmit = emit;
        activeOutput = output;
        let value;
        try {
            value = step(output);
        } finally {
            activeEmit = null;
            activeOutput = null;
        }
        if (output.unsupported.length) {
            throw capabilityError(DIAGNOSIS.UNSUPPORTED_ENGINE_OUTPUT,
                'Keluaran engine belum didukung pintu capability: ' + output.unsupported.join(', '));
        }
        return Object.assign({ delivered: output.filter(Boolean).length, dropped: output.filter((x) => !x).length }, value || {});
    }

    function remember(storyTitle, chapter) {
        const session = engineCore.sessionMarker();
        const language = engineCore.getLanguage();
        sessions.set(session, { storyTitle, chapter, language });
        return { session, storyTitle, chapter, language };
    }

    /**
     * Pasang sesi chapter baru di core dari naskah di disk, lewat pembaca yang sama
     * dengan gameplay dan muat save. Naskah dibaca DULU; kalau gagal, sesi yang
     * sedang berjalan tidak disentuh. Dipakai harness C1; produk memasang sesi lewat
     * pintunya sendiri (proceedToPlayChapter, muat save, ulang) lalu adoptSession().
     * @returns {{ session: object, storyTitle: string, chapter: string, language: string }}
     */
    function startSession(spec) {
        if (disposed) throw new Error('Adapter capability sudah dibongkar.');
        const s = spec || {};
        const { chapterDir } = resolveNovelChapterPath(visualNovelsDirectory, s.storyTitle, s.chapter);
        if (!chapterDir) {
            // resolveNovelChapterPath sengaja menerima chapter kosong (folder novel
            // saja); sesi player selalu butuh satu chapter.
            const error = new Error('Nama chapter tidak valid.');
            error.code = 'INVALID_PATH_COMPONENT';
            throw error;
        }
        const language = engineCore.getLanguage();
        const read = engineCore.readChapterSession(s.storyTitle, s.chapter, chapterDir, language);
        if (!read.read || !read.read.ok) {
            throw capabilityError(DIAGNOSIS.OPERATION_FAILED, (read.read && read.read.error) || 'Naskah chapter tidak dapat dibaca.');
        }
        engineCore.setPlayerAuthorityMode('engine');
        engineCore.setState({
            currentStoryTitle: s.storyTitle,
            currentChapter: s.chapter,
            currentVNScript: read.read.script,
            currentVNIdentity: read.identity,
            currentVNIndex: 0,
            vnDialogueHistory: [],
            // Bentuk awal sama dengan proceedToPlayChapter(); urutan undian dibuat
            // core sendiri di tick pertama (_rngUntukUndian).
            currentVNState: {
                backgroundStack: [{ type: null, src: null }],
                bgmState: { src: null, volume: undefined },
                lastSpeaker: null,
                variables: {}
            }
        });
        return remember(s.storyTitle, s.chapter);
    }

    /**
     * Ambil sesi yang SEDANG berjalan di core sebagai sesi adapter ini. Judul dan
     * chapter harus milik sesi itu; yang tidak cocok ditolak, tidak dipasang.
     */
    function adoptSession(spec) {
        if (disposed) throw new Error('Adapter capability sudah dibongkar.');
        const s = spec || {};
        const state = engineCore.getState();
        if (state.currentStoryTitle !== s.storyTitle || state.currentChapter !== s.chapter) {
            throw new Error('Sesi core bukan milik novel/chapter yang diminta.');
        }
        if (state.playerAuthorityMode !== 'engine') {
            throw new Error('Sesi core tidak digerakkan engine (custom player).');
        }
        return remember(s.storyTitle, s.chapter);
    }

    function isCurrentSession(session) {
        if (disposed || !sessions.has(session)) return false;
        const state = engineCore.getState();
        return engineCore.sessionMarker() === session && state.playerAuthorityMode === 'engine';
    }

    function getContext(view) {
        const info = sessionInfo(view);
        return { storyTitle: info.storyTitle, chapter: info.chapter, language: info.language };
    }

    function ready(view, emit) {
        return drive(view, emit, () => { continuation.ready(); });
    }

    function next(view, emit) {
        return drive(view, emit, () => { continuation.next(); });
    }

    function transitionDone(view, emit) {
        return drive(view, emit, () => { continuation.transitionDone(); });
    }

    // Intent minimal, sama dengan player lama: token dari payload pilihan dan nomor
    // opsi yang tampil. Teks, setVariable, dan jump di-resolve ulang dari naskah.
    // Payload dialog otomatis (opsi ber-autoDialogue) lahir di luar
    // processAndSendVNUpdate, jadi dikirim lewat emitter yang sama di sini.
    function choose(view, emit, args) {
        let result = null;
        const out = drive(view, emit, (output) => {
            result = continuation.choose({ choiceToken: args.choiceToken, optionIndex: args.optionIndex }, {
                sendAutoDialogue: (payload) => output.push(emit('display', payload))
            });
        });
        if (!result || !result.ok) {
            throw capabilityError(DIAGNOSIS.REFUSED, 'Pilihan ditolak: ' + String((result && result.reason) || 'tanpa alasan').slice(0, 120));
        }
        return Object.assign(out, { autoDialogue: result.autoDialogue === true });
    }

    function submitText(view, emit, args) {
        return drive(view, emit, () => { continuation.submitText(args.value); });
    }

    function prev(view, emit) {
        return drive(view, emit, () => ({ rolledBack: continuation.prev() === true }));
    }

    function setVariable(view, _emit, args) {
        sessionInfo(view);
        return continuation.setVariable(args.name, args.op, args.value);
    }

    function getHistory(view) {
        sessionInfo(view);
        const history = engineCore.getState().vnDialogueHistory;
        return Array.isArray(history) ? history.slice() : [];
    }

    function dispose() {
        disposed = true;
    }

    return Object.freeze({
        sinkWindow,
        startSession,
        adoptSession,
        isCurrentSession,
        getContext,
        ready,
        next,
        transitionDone,
        choose,
        submitText,
        prev,
        setVariable,
        getHistory,
        dispose
    });
}

module.exports = { createCoreCapabilityAdapter };
