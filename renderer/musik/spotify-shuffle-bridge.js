'use strict';

const { createSpotifyShuffleController } = require('./spotify-shuffle-controller');

function createSpotifyShuffleBridge({ send, isCurrent, onState = () => {}, timeoutMs = 5000 }) {
    let requestId = 0;
    let generation = 0;
    let playbackRevision = 0;
    let state = { enabled: false, phase: 'stopped', code: null };
    let lastScan = null;
    let committed = null;
    let dirty = false;
    let verifyTimer = null;
    let lastProgress = null;
    const pending = new Map();

    function snapshotIdentity(snapshot) {
        if (!snapshot || typeof snapshot.contextUri !== 'string' || !Array.isArray(snapshot.entries) ||
            snapshot.entries.some(entry => !entry || !Number.isSafeInteger(entry.position) || typeof entry.trackId !== 'string')) return null;
        return JSON.stringify([snapshot.contextUri, snapshot.entries.map(entry => [entry.position, entry.trackId]).sort((a, b) => a[0] - b[0])]);
    }

    function request(command, expectedChannel, arg = {}) {
        if (!isCurrent()) return Promise.reject(new Error('Sumber musik berubah'));
        const id = ++requestId;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                pending.delete(id);
                reject(new Error('Spotify tidak menjawab'));
            }, timeoutMs);
            pending.set(id, { expectedChannel, resolve, reject, timer });
            try {
                send(command, { ...arg, requestId: id });
            } catch (err) {
                clearTimeout(timer);
                pending.delete(id);
                reject(err);
            }
        });
    }

    function receive(channel, data) {
        const item = data && pending.get(data.requestId);
        if (!item || item.expectedChannel !== channel) return false;
        pending.delete(data.requestId);
        clearTimeout(item.timer);
        item.resolve(data);
        return true;
    }

    function scan() {
        return request('scanRenderedPlaylist', 'spotify-rendered-playlist').then(value => {
            lastScan = value;
            return value;
        });
    }

    function cancelPending() {
        for (const item of pending.values()) {
            clearTimeout(item.timer);
            item.reject(new Error('Sesi Spotify berakhir'));
        }
        pending.clear();
    }

    function stop(code = null) {
        generation++;
        dirty = false;
        committed = null;
        lastProgress = null;
        clearTimeout(verifyTimer);
        verifyTimer = null;
        controller.stop(code);
        cancelPending();
    }

    function verifyPlayback() {
        if (verifyTimer || !dirty || !state.enabled) return;
        verifyTimer = setTimeout(async () => {
            verifyTimer = null;
            if (!dirty || !state.enabled) return;
            if (state.phase !== 'ready' || !committed) {
                verifyPlayback();
                return;
            }
            dirty = false;
            const epoch = generation;
            const revision = playbackRevision;
            try {
                const value = await scan();
                if (epoch !== generation || !state.enabled) return;
                if (revision !== playbackRevision || state.phase !== 'ready') {
                    dirty = true;
                    verifyPlayback();
                    return;
                }
                const identity = snapshotIdentity(value.snapshot);
                if (!isCurrent() || !identity || !Number.isSafeInteger(value.currentPosition) ||
                    typeof value.observedTrackId !== 'string' ||
                    (value.currentTrackId != null && value.currentTrackId !== value.observedTrackId)) {
                    stop('current-unverified');
                } else if (identity !== committed.identity) {
                    stop('stale');
                } else if (value.currentPosition !== committed.position || value.observedTrackId !== committed.trackId) {
                    stop('playback-changed');
                }
            } catch (err) {
                if (epoch === generation && state.enabled) {
                    if (revision !== playbackRevision) {
                        dirty = true;
                        verifyPlayback();
                    } else {
                        stop('current-unverified');
                    }
                }
            }
            if (dirty) verifyPlayback();
        }, 350);
    }

    const controller = createSpotifyShuffleController({
        scan,
        play: arg => request('playRenderedEntry', 'spotify-play-entry-result', arg),
        timeoutMs,
        onState(value) {
            state = value;
            if (value.phase !== 'ready') lastProgress = null;
            onState(value);
            if (value.phase === 'ready' && dirty) verifyPlayback();
        }
    });

    async function enable() {
        generation++;
        cancelPending();
        committed = null;
        lastScan = null;
        const epoch = generation;
        const result = await controller.enable();
        if (epoch !== generation || !result.ok) return result;
        if (!lastScan || !lastScan.snapshot || !isCurrent()) {
            stop('current-unverified');
            return { ok: false, code: 'current-unverified' };
        }
        committed = { contextUri: lastScan.snapshot.contextUri, identity: snapshotIdentity(lastScan.snapshot), position: lastScan.currentPosition, trackId: lastScan.observedTrackId };
        if (dirty) verifyPlayback();
        return result;
    }

    async function move(direction) {
        const epoch = generation;
        if (state.phase === 'ready') playbackRevision++;
        const result = await controller[direction]();
        if (epoch === generation && result.ok) {
            committed = { contextUri: result.value.contextUri, identity: snapshotIdentity(lastScan && lastScan.snapshot), position: result.value.position, trackId: result.value.trackId };
            if (dirty) verifyPlayback();
        }
        return result;
    }

    return {
        enable, stop, receive,
        next: () => move('next'),
        previous: () => move('previous'),
        trackChanged() { if (state.enabled) { dirty = true; verifyPlayback(); } },
        observeProgress(seconds) {
            if (!state.enabled || state.phase !== 'ready' || !Number.isFinite(seconds) || seconds < 0) return;
            if (lastProgress !== null && seconds < lastProgress - 3) {
                dirty = true;
                verifyPlayback();
            }
            lastProgress = seconds;
        },
        getState: () => state
    };
}

module.exports = { createSpotifyShuffleBridge };
