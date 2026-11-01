// =============================================
// Rin.js: POTRET STATE EXTENSION LINTAS PROSES (VN-06 B)
// =============================================
// State engine hidup di main, state extension hidup di renderer. Save yang benar
// memotret keduanya di SATU titik permainan, padahal tidak ada jam bersama: pesan
// main -> renderer dan renderer -> main sama-sama bisa sedang di jalan.
//
// Titik yang dipakai: state engine dipotret SINKRON tepat saat permintaan dikirim
// (T), dan renderer memotret state extension saat ia memproses permintaan itu (R).
// Pesan dari satu pengirim tiba berurutan di kedua arah, dan itu yang membuat
// pasangan ini sah:
//
//   - main -> renderer: semua payload yang main kirim sebelum T sudah diproses
//     renderer sebelum R, yang dikirim sesudah T baru diproses sesudah R. Dua sisi
//     sama-sama "sudah menerima semua yang dikirim sebelum T".
//   - renderer -> main: kelanjutan cerita (request-next-line, choice, set-variable,
//     dst.) yang renderer kirim sebelum R tapi baru tiba di main sesudah T berarti
//     renderer sudah maju melewati T. Pasangan semacam itu TIDAK dipakai. Selama
//     menunggu jawaban, kelanjutan dari pengirim itu ditahan (bukan dibuang); bila
//     ada yang tertahan, potretnya dibuang, kelanjutan dilepas berurutan, lalu
//     potret diulang di titik baru. Paling banyak MAX_ATTEMPTS kali.
//
// PEMILIK. Tiap permintaan diikat pada pemiliknya SAAT DITERIMA, termasuk permintaan
// yang masih antre di belakang permintaan lain: dokumen player (catatan context dan
// klaim generasinya) dan sesi engine (penanda sesi, judul, chapter, nomor sesi
// preview/gameplay). Sebelum memotret, tiap percobaan memeriksa pemilik itu masih
// berlaku; yang sudah gugur gagal tanpa memotret apa pun, jadi save yang diminta di
// sesi lama tidak pernah ditulis dari isi sesi baru.
//
// Kelanjutan yang ditahan juga milik pemilik itu. Penahan SELALU berakhir (jawaban
// sah, jawaban gagal, batas waktu, jendela ditutup/berpindah halaman, context chapter
// baru, atau sesi berganti), tetapi kelanjutannya cuma DIJALANKAN bila pemiliknya
// masih berlaku saat itu, termasuk batas waktu di sesi yang sama. Bila sesi atau
// dokumennya sudah berganti, kelanjutan itu GUGUR: Promise-nya selesai dengan nilai
// gugur tanpa menjalankan handler. Tanpa ini, satu klik di sesi lama (mis. sebelum
// Ulangi Chapter) memajukan sesi baru, karena kelanjutan tanpa token tidak bisa
// dibedakan dari milik sesi baru di webContents yang sama.
//
// Yang ditahan cuma kelanjutan dari webContents yang dipotret. Payload keluar,
// jendela lain, dan IPC non-kelanjutan tidak disentuh.
//
// Yang TIDAK bisa dibekukan: timer, listener, animasi, dan efek samping Node milik
// extension tetap jalan di antara T dan R. Potret extension adalah isi state-nya
// saat R, bukan saat T. Extension yang mengubah state-nya dari timer harus
// menerima itu (kontrak bagian 10).
//
// Modul ini tidak menulis save dan tidak punya antrean tulis sendiri: hasilnya
// diserahkan ke save-system, yang menulis lewat antrean dan writer yang sama.
'use strict';

const crypto = require('crypto');
const extensionStateFormat = require('../vn-player/js/extension-state');

// Serialisasi state extension sinkron menurut kontrak, jadi jawaban normal datang
// dalam hitungan milidetik. Batas ini untuk renderer yang macet: selama itu cerita
// pengirimnya tertahan, jadi lebih lama dari ini terasa seperti aplikasi beku.
const REPLY_TIMEOUT_MS = 5000;
// Satu ulangan cukup untuk kelanjutan yang kebetulan sedang di jalan; yang ketiga
// gagal berarti renderer maju terus (mis. skip menyala) dan pemain diminta
// menyimpan lagi saat cerita berhenti.
const MAX_ATTEMPTS = 3;

const REQUEST_CHANNEL = 'vn-engine:extension-state-request';

function _failure(reason) {
    return { ok: false, reason };
}

function _isDestroyed(webContents) {
    try {
        return !webContents || (typeof webContents.isDestroyed === 'function' && webContents.isDestroyed());
    } catch (e) {
        return true;
    }
}

function _frameOf(webContents) {
    try {
        const frame = webContents && webContents.mainFrame;
        return frame ? { processId: frame.processId, routingId: frame.routingId } : null;
    } catch (e) {
        return null;
    }
}

// Electron 33 memanggil listener `did-start-navigation` dengan objek detail; versi
// lama dengan argumen posisi (event, url, isInPlace, isMainFrame). Navigasi di
// dalam dokumen yang sama (hash) bukan pergantian dokumen.
function _isDocumentNavigation(args) {
    const first = args[0];
    if (first && typeof first.isMainFrame === 'boolean') return first.isMainFrame && first.isSameDocument !== true;
    return args[3] === true && args[2] !== true;
}

function _textOf(value, fallback) {
    const text = typeof value === 'string' ? value : '';
    if (!text) return fallback;
    return text.length > 400 ? text.slice(0, 397) + '...' : text;
}

/**
 * @param {object} deps
 * @param {function(): {vnState: object, storyTitle: string, chapter: string}} deps.engineMarker
 *   penanda sesi engine saat ini; objek `vnState` diganti tiap sesi berganti (di core:
 *   penanda sesi, bukan currentVNState, karena rollback mengganti objek itu)
 * @param {function(object): object|null} deps.contextRecordFor catatan context chapter
 *   terakhir untuk dokumen yang tampil di webContents itu (objeknya diganti tiap kirim)
 * @param {function(): *} deps.sessionId nomor sesi preview/gameplay yang berjalan
 * @param {number} [deps.replyTimeoutMs] batas jawaban; cuma diperpendek perakit uji,
 *   produk memakai REPLY_TIMEOUT_MS
 * @param {function(object, object): void} [deps.sendRequest] pengirim permintaan ke
 *   dokumen player. Bawaannya kanal lama; player terisolasi (VN-06 C2) mengirimnya
 *   sebagai event capability milik dokumen terikat. Melempar = permintaan gagal.
 */
function createExtensionStateSnapshot(deps) {
    const { engineMarker, contextRecordFor, sessionId } = deps;
    const replyTimeoutMs = deps.replyTimeoutMs > 0 ? deps.replyTimeoutMs : REPLY_TIMEOUT_MS;
    const sendRequest = typeof deps.sendRequest === 'function'
        ? deps.sendRequest
        : (webContents, payload) => webContents.send(REQUEST_CHANNEL, payload);
    // Namespace yang dilaporkan player saat ready, per catatan context. Catatan baru
    // (context chapter berikutnya, dokumen Coba Lagi) berarti laporan kosong lagi
    // sampai ready generasi itu datang.
    const claims = new WeakMap();
    const pendingById = new Map();
    const pendingBySender = new Map();
    // webContents -> { active, waiting, gone }. `gone` diisi saat dokumen pemilik
    // hilang (ditutup, berpindah halaman, context baru); semua yang antre di belakangnya
    // gagal tanpa memotret.
    const queues = new Map();

    function claimFor(webContents) {
        const record = _isDestroyed(webContents) ? null : contextRecordFor(webContents);
        return record ? { record, claim: claims.get(record) || null } : { record: null, claim: null };
    }

    /**
     * Catat namespace yang player nyatakan siap. Dipanggil handler `vn-engine:ready`.
     * Player lama atau preview tanpa context tidak melapor; itu berarti tanpa state
     * extension, bukan klaim kosong yang perlu dibuktikan.
     */
    function noteReady(webContents, envelope) {
        const record = webContents ? contextRecordFor(webContents) : null;
        if (!record) return;
        const declared = envelope && typeof envelope === 'object' ? envelope.extensionState : undefined;
        if (declared === undefined || declared === null) {
            claims.delete(record);
            return;
        }
        const names = declared && Array.isArray(declared.namespaces) ? declared.namespaces : null;
        const valid = !!names && names.length <= extensionStateFormat.LIMITS.namespaces &&
            names.every(extensionStateFormat.isNamespace) && new Set(names).size === names.length;
        if (!valid) {
            // Laporan yang tak terbaca tidak boleh jatuh ke "tanpa state": save
            // berikutnya akan diam-diam membuang state yang sebenarnya ada.
            claims.set(record, { invalid: 'player melaporkan daftar state extension yang tidak dapat dibaca' });
            return;
        }
        claims.set(record, { namespaces: names.slice().sort() });
    }

    /** Apakah save dari/untuk webContents ini butuh potret state extension. */
    function needsSnapshot(webContents) {
        const { claim } = claimFor(webContents);
        return !!claim && (!!claim.invalid || claim.namespaces.length > 0);
    }

    // Pemilik permintaan pada saat diterima: dokumen (catatan + klaim) dan sesi engine.
    function captureOwner(record, claim) {
        const marker = engineMarker();
        return {
            record,
            claim,
            session: marker.vnState,
            storyTitle: marker.storyTitle,
            chapter: marker.chapter,
            sessionId: sessionId()
        };
    }

    /** '' bila pemilik permintaan ini masih berlaku; selain itu sebabnya. */
    function ownerChange(job) {
        const webContents = job.webContents;
        if (_isDestroyed(webContents)) return 'jendela player ditutup';
        const queue = queues.get(webContents);
        if (queue && queue.gone) return queue.gone;
        const owner = job.owner;
        const { record, claim } = claimFor(webContents);
        if (record !== owner.record || claim !== owner.claim) return 'chapter atau dokumen player berganti';
        const now = engineMarker();
        if (now.vnState !== owner.session || now.storyTitle !== owner.storyTitle ||
            now.chapter !== owner.chapter || sessionId() !== owner.sessionId) {
            return 'sesi cerita berganti';
        }
        return '';
    }

    /**
     * Potret engine + state extension di satu titik.
     *
     * Pemilik permintaan diikat SEKARANG, juga bila webContents ini sedang dipotret
     * dan permintaan ini harus antre. `capture` baru dipanggil saat gilirannya, SINKRON
     * tepat sebelum permintaan dikirim (dan lagi untuk tiap ulangan), dan hanya bila
     * pemiliknya masih berlaku.
     *
     * @param {object} webContents player yang state extension-nya dipotret
     * @param {function(): (object|null)} capture potret engine (bangunSaveData)
     * @returns {Promise<{ok: true, value: object, block: object}|{ok: false,
     *   reason?: string, empty?: true, captureError?: Error}>} tidak pernah menolak
     */
    function request(webContents, capture) {
        return new Promise((resolve) => {
            if (_isDestroyed(webContents)) {
                resolve(_failure('jendela player sudah ditutup'));
                return;
            }
            const { record, claim } = claimFor(webContents);
            if (!record || !claim) {
                resolve(_failure('player belum melaporkan state extension untuk chapter ini'));
                return;
            }
            if (claim.invalid) {
                resolve(_failure(claim.invalid));
                return;
            }
            const job = { webContents, capture, resolve, attempts: 0, owner: captureOwner(record, claim) };
            let queue = queues.get(webContents);
            if (!queue) {
                queue = { active: null, waiting: [], gone: '' };
                queues.set(webContents, queue);
            }
            if (queue.active) {
                queue.waiting.push(job);
                return;
            }
            queue.active = job;
            startAttempt(job);
        });
    }

    function finishJob(job, result) {
        const queue = queues.get(job.webContents);
        job.resolve(result);
        if (!queue) return;
        queue.active = null;
        const next = queue.waiting.shift();
        if (next) {
            queue.active = next;
            startAttempt(next);
        } else {
            queues.delete(job.webContents);
        }
    }

    function startAttempt(job) {
        job.attempts++;
        const webContents = job.webContents;
        // Pemilik yang sudah gugur tidak dipotret sama sekali: capture tidak dipanggil,
        // tidak ada permintaan ke player, dan hasilnya gagal.
        const changed = ownerChange(job);
        if (changed) {
            finishJob(job, _failure(changed + (job.attempts > 1
                ? ' selagi state extension dipotret'
                : ' sebelum state extension sempat dipotret')));
            return;
        }

        let value;
        try {
            value = job.capture();
        } catch (error) {
            finishJob(job, { ok: false, captureError: error });
            return;
        }
        if (!value) {
            finishJob(job, { ok: false, empty: true });
            return;
        }

        const marker = engineMarker();
        const attempt = {
            id: crypto.randomUUID(),
            job,
            value,
            frame: _frameOf(webContents),
            held: [],
            deferred: [],
            done: false,
            timer: null,
            unwatch: () => {}
        };
        pendingById.set(attempt.id, attempt);
        pendingBySender.set(webContents, attempt);
        watch(attempt);
        attempt.timer = setTimeout(() => {
            endAttempt(attempt, _failure('player tidak menjawab dalam ' + (replyTimeoutMs / 1000) + ' detik'));
        }, replyTimeoutMs);
        try {
            sendRequest(webContents, {
                requestId: attempt.id,
                storyTitle: marker.storyTitle,
                chapter: marker.chapter
            });
        } catch (error) {
            endAttempt(attempt, _failure('permintaan ke player gagal dikirim (' + error.message + ')'));
        }
    }

    function watch(attempt) {
        const webContents = attempt.job.webContents;
        if (!webContents || typeof webContents.on !== 'function') return;
        const onGone = () => documentGone(webContents, 'jendela player ditutup');
        const onNavigation = (...args) => {
            if (_isDocumentNavigation(args)) documentGone(webContents, 'player berpindah halaman');
        };
        webContents.on('destroyed', onGone);
        webContents.on('render-process-gone', onGone);
        webContents.on('did-start-navigation', onNavigation);
        attempt.unwatch = () => {
            if (typeof webContents.removeListener !== 'function') return;
            webContents.removeListener('destroyed', onGone);
            webContents.removeListener('render-process-gone', onGone);
            webContents.removeListener('did-start-navigation', onNavigation);
        };
    }

    // Dokumen pemilik hilang: potret yang berjalan gagal dan kelanjutannya gugur, lalu
    // semua yang antre untuk webContents ini gagal tanpa memotret.
    function documentGone(webContents, reason) {
        const queue = queues.get(webContents);
        if (queue) queue.gone = reason;
        const attempt = pendingBySender.get(webContents);
        if (attempt) endAttempt(attempt, _failure(reason + ' selagi state extension dipotret'));
    }

    // Kelanjutan yang tertahan dijalankan ulang berurutan lewat handler aslinya, jadi
    // penjaga sesinya (`_allowContinuation`) menilai lagi saat ia benar-benar jalan.
    function release(attempt) {
        attempt.deferred.splice(0).forEach((item) => {
            try {
                item.resolve(item.run());
            } catch (error) {
                item.reject(error);
            }
        });
    }

    // Kelanjutan milik pemilik yang sudah gugur tidak dijalankan. Promise-nya selesai
    // dengan nilai gugur (bukan ditolak), jadi tidak ada unhandled rejection dan
    // pemanggil invoke menerima jawaban.
    function drop(attempt, reason) {
        const items = attempt.deferred.splice(0);
        if (!items.length) return;
        console.warn('[Save System] Kelanjutan ' + items.map((item) => item.channel).join(', ') +
            ' dibuang: ' + reason + ', jadi kelanjutan itu milik sesi atau dokumen yang sudah lewat.');
        items.forEach((item) => item.resolve(item.dropped));
    }

    function endAttempt(attempt, result) {
        if (attempt.done) return;
        attempt.done = true;
        clearTimeout(attempt.timer);
        attempt.unwatch();
        pendingById.delete(attempt.id);
        const webContents = attempt.job.webContents;
        if (pendingBySender.get(webContents) === attempt) pendingBySender.delete(webContents);
        // Dinilai saat penahan berakhir, untuk SEMUA sebab: batas waktu di sesi yang
        // sama melepas kelanjutan, batas waktu sesudah sesi berganti menggugurkannya.
        const gone = ownerChange(attempt.job);
        if (gone) drop(attempt, gone);
        else release(attempt);
        if (result.retry) {
            if (!gone && attempt.job.attempts < MAX_ATTEMPTS && !_isDestroyed(webContents)) {
                console.warn('[Save System] Potret state extension diulang: ' + result.reason + '.');
                startAttempt(attempt.job);
                return;
            }
            result = gone
                ? _failure(gone + ' selagi state extension dipotret')
                : _failure('cerita terus bergerak selama state extension dipotret (' + MAX_ATTEMPTS +
                    ' percobaan); simpan lagi saat cerita berhenti di satu baris');
        }
        finishJob(attempt.job, result);
    }

    /**
     * Tahan satu kelanjutan cerita bila pengirimnya sedang dipotret.
     * @param {*} [dropped] nilai penyelesaian bila kelanjutan ini gugur karena sesi atau
     *   dokumennya berganti (mis. jawaban `{ ok: false }` untuk kanal invoke)
     * @returns {Promise|null} null bila tidak ditahan dan pemanggil boleh langsung
     *   menjalankan handler-nya; selain itu Promise hasil handler sesudah dilepas, atau
     *   `dropped` bila kelanjutan itu gugur.
     */
    function holdContinuation(event, channel, run, dropped) {
        const webContents = event && event.sender;
        const attempt = webContents ? pendingBySender.get(webContents) : null;
        if (!attempt) return null;
        attempt.held.push(channel);
        return new Promise((resolve, reject) => {
            attempt.deferred.push({ channel, run, resolve, reject, dropped });
        });
    }

    function sameFrame(event, expected) {
        // Tanpa WebFrameMain (perakitan uji lama) tidak ada yang bisa dibandingkan;
        // di Electron 33 webContents selalu punya mainFrame.
        if (!expected) return true;
        let frame = null;
        try { frame = event.senderFrame; } catch (e) { frame = null; }
        return !!frame && frame.processId === expected.processId && frame.routingId === expected.routingId;
    }

    /** Handler `vn-engine:extension-state-reply`. */
    function handleReply(event, reply) {
        const requestId = reply && typeof reply === 'object' ? reply.requestId : undefined;
        const attempt = typeof requestId === 'string' ? pendingById.get(requestId) : null;
        if (!attempt) {
            console.warn('[Save System] Jawaban state extension diabaikan: tidak ada permintaan yang menunggunya ' +
                '(terlambat, sudah gagal, atau bukan milik jendela ini).');
            return;
        }
        const webContents = attempt.job.webContents;
        // Pengirim atau frame lain tidak menyelesaikan permintaan ini, dan juga tidak
        // menggagalkannya: jawaban yang sah dari player masih bisa datang.
        if (!event || event.sender !== webContents) {
            console.warn('[Save System] Jawaban state extension diabaikan: pengirimnya bukan jendela yang dipotret.');
            return;
        }
        if (!sameFrame(event, attempt.frame)) {
            console.warn('[Save System] Jawaban state extension diabaikan: datang dari frame lain, bukan dokumen player.');
            return;
        }

        const changed = ownerChange(attempt.job);
        if (changed) {
            endAttempt(attempt, _failure(changed + ' selagi state extension dipotret'));
            return;
        }
        if (attempt.held.length > 0) {
            endAttempt(attempt, { retry: true, reason: 'player sudah mengirim ' + attempt.held.join(', ') + ' sebelum menjawab' });
            return;
        }
        if (reply.ok !== true) {
            endAttempt(attempt, _failure(_textOf(reply.reason, 'player tidak menyebut alasannya')));
            return;
        }
        const owner = attempt.job.owner;
        const context = reply.context;
        if (!context || context.storyTitle !== owner.storyTitle || context.chapter !== owner.chapter) {
            endAttempt(attempt, _failure('jawaban player menyebut chapter lain'));
            return;
        }
        const checked = extensionStateFormat.checkBlock(reply.block);
        if (!checked.ok) {
            endAttempt(attempt, _failure('potret dari player tidak sah: ' + checked.reason));
            return;
        }
        // Namespace yang dinyatakan siap saat boot harus ada semuanya, dan tidak boleh
        // ada yang baru. Yang hilang di sini akan hilang dari save tanpa suara.
        const expected = owner.claim.namespaces;
        const missing = expected.filter((name) => checked.namespaces.indexOf(name) < 0);
        const extra = checked.namespaces.filter((name) => expected.indexOf(name) < 0);
        if (missing.length || extra.length) {
            endAttempt(attempt, _failure(missing.length
                ? 'namespace ' + missing.join(', ') + ' tidak ada di potret'
                : 'namespace ' + extra.join(', ') + ' tidak pernah dinyatakan siap'));
            return;
        }
        endAttempt(attempt, { ok: true, value: attempt.value, block: checked.block });
    }

    /** Context chapter baru dikirim ke webContents ini: potret yang menunggu dan yang antre gugur. */
    function contextReplaced(webContents) {
        documentGone(webContents, 'context chapter baru dikirim ke player');
    }

    function pendingCount() {
        return pendingById.size;
    }

    return {
        noteReady,
        needsSnapshot,
        request,
        holdContinuation,
        handleReply,
        contextReplaced,
        pendingCount
    };
}

module.exports = {
    createExtensionStateSnapshot,
    REPLY_TIMEOUT_MS,
    MAX_ATTEMPTS,
    REQUEST_CHANNEL,
    REPLY_CHANNEL: 'vn-engine:extension-state-reply'
};
