'use strict';

// Model ini belum dihubungkan ke player. Pemanggil harus memeriksa kembali
// baris Spotify dan mengonfirmasi pemutaran sebelum memanggil commit.

function normalizeSnapshot(snapshot) {
    if (!snapshot || snapshot.observedOnly !== true || typeof snapshot.contextUri !== 'string' ||
        !/^spotify:(?:album|playlist):[A-Za-z0-9]{22}$/.test(snapshot.contextUri) || !Array.isArray(snapshot.entries)) return null;
    const positions = new Set();
    const entries = [];
    for (const entry of snapshot.entries) {
        if (!entry || !Number.isSafeInteger(entry.position) || entry.position < 1 || positions.has(entry.position) ||
            typeof entry.trackId !== 'string' || !/^[A-Za-z0-9]{22}$/.test(entry.trackId) ||
            typeof entry.title !== 'string' || !entry.title.trim() || typeof entry.artist !== 'string') return null;
        positions.add(entry.position);
        entries.push({ position: entry.position, trackId: entry.trackId, title: entry.title, artist: entry.artist });
    }
    entries.sort((a, b) => a.position - b.position);
    return { contextUri: snapshot.contextUri, entries };
}

function signature(snapshot) {
    return JSON.stringify([snapshot.contextUri, snapshot.entries.map(entry => [entry.position, entry.trackId])]);
}

function createSpotifyShuffle({ random = Math.random } = {}) {
    if (typeof random !== 'function') throw new TypeError('random harus berupa fungsi');
    let session = null;
    let pending = null;
    let nextToken = 0;

    function stop() {
        session = null;
        pending = null;
    }

    function check(snapshot) {
        if (!session) return false;
        const normalized = normalizeSnapshot(snapshot);
        if (!normalized || signature(normalized) !== session.signature) {
            stop();
            return false;
        }
        return true;
    }

    function begin(snapshot, currentPosition) {
        stop();
        const normalized = normalizeSnapshot(snapshot);
        if (!normalized || normalized.entries.length < 2) return { ok: false, code: 'unavailable' };
        const current = normalized.entries.find(entry => entry.position === currentPosition);
        if (!current) return { ok: false, code: 'current-not-found' };
        session = {
            snapshot: normalized,
            signature: signature(normalized),
            history: [current.position],
            historyIndex: 0,
            remaining: normalized.entries.filter(entry => entry.position !== current.position).map(entry => entry.position)
        };
        return { ok: true, value: { contextUri: normalized.contextUri, currentPosition } };
    }

    function propose(direction, snapshot) {
        if (!session) return { ok: false, code: 'inactive' };
        if (!check(snapshot)) return { ok: false, code: 'stale' };
        if (pending) return { ok: false, code: 'busy' };
        const currentPosition = session.history[session.historyIndex];
        let position;
        let nextRemaining = null;
        let historyIndex = session.historyIndex;
        if (direction === 'previous') {
            if (historyIndex === 0) return { ok: false, code: 'no-previous' };
            position = session.history[--historyIndex];
        } else if (historyIndex + 1 < session.history.length) {
            position = session.history[++historyIndex];
        } else {
            // Posisi hanya aman selama isi snapshot sama; baris virtual yang
            // hilang memaksa pemanggil memulai sesi baru, bukan memilih judul sama.
            const pool = session.remaining.length ? session.remaining :
                session.snapshot.entries.filter(entry => entry.position !== currentPosition).map(entry => entry.position);
            let choice;
            try { choice = random(); } catch (err) { return { ok: false, code: 'random-failed' }; }
            if (!Number.isFinite(choice) || choice < 0 || choice >= 1) return { ok: false, code: 'random-failed' };
            const index = Math.floor(choice * pool.length);
            position = pool[index];
            nextRemaining = pool.filter((_, itemIndex) => itemIndex !== index);
            historyIndex++;
        }
        const entry = session.snapshot.entries.find(item => item.position === position);
        pending = { token: ++nextToken, entry, historyIndex, nextRemaining };
        return { ok: true, value: { token: pending.token, contextUri: session.snapshot.contextUri, ...entry } };
    }

    function commit(token, snapshot) {
        if (!session) return { ok: false, code: 'inactive' };
        if (!pending || token !== pending.token) return { ok: false, code: 'invalid-token' };
        if (!check(snapshot)) return { ok: false, code: 'stale' };
        if (pending.nextRemaining) {
            session.remaining = pending.nextRemaining;
            session.history.push(pending.entry.position);
        }
        session.historyIndex = pending.historyIndex;
        const entry = pending.entry;
        pending = null;
        return { ok: true, value: { contextUri: session.snapshot.contextUri, ...entry } };
    }

    // cancel hanya membuang usulan model. Bila hasil perintah Spotify tidak
    // diketahui, hentikan sesi dan selaraskan state sebelum memilih lagi.
    function cancel(token) {
        if (!pending || token !== pending.token) return false;
        pending = null;
        return true;
    }

    return {
        begin, stop, cancel, commit,
        next: snapshot => propose('next', snapshot),
        previous: snapshot => propose('previous', snapshot)
    };
}

module.exports = { createSpotifyShuffle };
