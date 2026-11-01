'use strict';

const { createSpotifyShuffle } = require('./spotify-shuffle');

function createSpotifyShuffleController({ scan, play, onState = () => {}, timeoutMs = 5000, random = Math.random } = {}) {
    if (typeof scan !== 'function' || typeof play !== 'function' || typeof onState !== 'function' ||
        !Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new TypeError('Konfigurasi controller tidak sah');

    const model = createSpotifyShuffle({ random });
    let generation = 0;
    let enabled = false;
    let busy = false;
    let currentPosition = null;
    let currentTrackId = null;

    function report(phase, code = null) {
        try { onState({ enabled, phase, code }); } catch (err) { /* UI tidak boleh mengubah state controller */ }
    }

    function stop(code = null) {
        // Balasan lama diabaikan, tetapi klik yang sudah dikirim belum tentu
        // batal. Pemanggil harus menyelaraskan playback sebelum mulai lagi.
        generation++;
        enabled = false;
        busy = false;
        currentPosition = null;
        currentTrackId = null;
        model.stop();
        report('stopped', code);
    }

    function bounded(action, limit = timeoutMs) {
        return new Promise(resolve => {
            const timer = setTimeout(() => resolve({ timeout: true }), Math.max(1, limit));
            try {
                Promise.resolve(action()).then(
                    value => { clearTimeout(timer); resolve({ value }); },
                    () => { clearTimeout(timer); resolve({ error: true }); }
                );
            } catch (err) {
                clearTimeout(timer);
                resolve({ error: true });
            }
        });
    }

    function currentFromScan(value) {
        const snapshot = value && value.snapshot;
        const entries = snapshot && snapshot.entries;
        if (!Array.isArray(entries) || !Number.isSafeInteger(value.currentPosition) ||
            typeof value.observedTrackId !== 'string' || !value.observedTrackId) return null;
        const matches = entries.filter(entry => entry && entry.position === value.currentPosition);
        if (matches.length !== 1 || matches[0].trackId !== value.observedTrackId ||
            (value.currentTrackId != null && value.currentTrackId !== value.observedTrackId)) return null;
        return { position: value.currentPosition, trackId: value.observedTrackId };
    }

    function identity(snapshot) {
        if (!snapshot || !Array.isArray(snapshot.entries) || snapshot.entries.some(entry => !entry ||
            !Number.isSafeInteger(entry.position) || typeof entry.trackId !== 'string')) return null;
        return JSON.stringify([snapshot.contextUri, snapshot.entries.map(entry => [entry.position, entry.trackId]).sort((a, b) => a[0] - b[0])]);
    }

    async function enable() {
        stop();
        const epoch = generation;
        busy = true;
        report('scanning');
        const result = await bounded(scan);
        if (epoch !== generation) return { ok: false, code: 'stale' };
        const current = currentFromScan(result.value);
        if (result.timeout || result.error || !current) {
            const code = result.timeout ? 'timeout' : 'current-unverified';
            stop(code);
            return { ok: false, code };
        }
        const started = model.begin(result.value.snapshot, current.position);
        if (!started.ok) { stop(started.code); return started; }
        currentPosition = current.position;
        currentTrackId = current.trackId;
        enabled = true;
        busy = false;
        report('ready');
        return { ok: true };
    }

    async function move(direction) {
        if (!enabled) return { ok: false, code: 'inactive' };
        if (busy) return { ok: false, code: 'busy' };
        busy = true;
        const epoch = generation;
        report('scanning');
        const scanned = await bounded(scan);
        if (epoch !== generation) return { ok: false, code: 'stale' };
        const current = currentFromScan(scanned.value);
        if (scanned.timeout || scanned.error || !current || current.position !== currentPosition || current.trackId !== currentTrackId) {
            const code = scanned.timeout ? 'timeout' : 'current-unverified';
            stop(code);
            return { ok: false, code };
        }
        const snapshot = scanned.value.snapshot;
        const before = identity(snapshot);
        const proposal = model[direction](snapshot);
        if (!proposal.ok) {
            if (proposal.code === 'no-previous') { busy = false; report('ready', proposal.code); return proposal; }
            stop(proposal.code);
            return proposal;
        }
        const { token, position, trackId, contextUri } = proposal.value;
        report('dispatching');
        if (epoch !== generation) return { ok: false, code: 'stale' };
        const result = await bounded(() => play({ snapshot, position, trackId, expectedPosition: currentPosition, expectedTrackId: currentTrackId }));
        if (epoch !== generation) return { ok: false, code: 'stale' };
        if (result.timeout || result.error || !result.value || !result.value.ok || result.value.code !== 'dispatched' ||
            result.value.position !== position || result.value.trackId !== trackId || result.value.contextUri !== contextUri) {
            const code = result.timeout || result.error ? 'outcome-unknown' : (result.value && result.value.code) || 'failed';
            stop(code);
            return { ok: false, code };
        }
        report('confirming');
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            const checked = await bounded(scan, deadline - Date.now());
            if (epoch !== generation) return { ok: false, code: 'stale' };
            if (checked.timeout || checked.error || !checked.value || identity(checked.value.snapshot) !== before) {
                stop(checked.timeout || checked.error ? 'outcome-unknown' : 'stale');
                return { ok: false, code: checked.timeout || checked.error ? 'outcome-unknown' : 'stale' };
            }
            const observed = currentFromScan(checked.value);
            if (observed && observed.position === position && observed.trackId === trackId) {
                const committed = model.commit(token, checked.value.snapshot);
                if (!committed.ok) { stop(committed.code); return committed; }
                currentPosition = position;
                currentTrackId = trackId;
                busy = false;
                report('ready');
                return { ok: true, value: committed.value };
            }
            if (observed && (observed.position !== currentPosition || observed.trackId !== currentTrackId)) {
                stop('playback-changed');
                return { ok: false, code: 'playback-changed' };
            }
            await new Promise(resolve => setTimeout(resolve, Math.min(200, Math.max(1, timeoutMs / 4), Math.max(1, deadline - Date.now()))));
            if (epoch !== generation) return { ok: false, code: 'stale' };
        }
        stop('outcome-unknown');
        return { ok: false, code: 'outcome-unknown' };
    }

    // Pergantian provider, navigasi, atau perintah putar di luar controller
    // wajib memanggil stop; scan berkala di sini hanya ada saat konfirmasi.
    return { enable, stop, next: () => move('next'), previous: () => move('previous') };
}

module.exports = { createSpotifyShuffleController };
