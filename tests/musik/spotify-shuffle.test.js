'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createSpotifyShuffle } = require('../../renderer/musik/spotify-shuffle');
const makeSnapshot = () => ({
    contextUri: 'spotify:playlist:1234567890123456789012', observedOnly: true,
    entries: [
        { position: 2, trackId: 'AAAAAAAAAAAAAAAAAAAAAA', title: 'Sama', artist: 'A' },
        { position: 3, trackId: 'BBBBBBBBBBBBBBBBBBBBBB', title: 'Lain', artist: 'B' },
        { position: 4, trackId: 'AAAAAAAAAAAAAAAAAAAAAA', title: 'Sama', artist: 'A' },
        { position: 5, trackId: 'CCCCCCCCCCCCCCCCCCCCCC', title: 'Lain', artist: 'C' }
    ]
});
function nextAndCommit(shuffle, snapshot) {
    const proposal = shuffle.next(snapshot);
    assert.equal(proposal.ok, true);
    assert.equal(shuffle.commit(proposal.value.token, snapshot).ok, true);
    return proposal.value.position;
}
test('lagu duplikat tetap entri berbeda dan semua mendapat giliran sebelum ulang', () => {
    const snapshot = makeSnapshot();
    const shuffle = createSpotifyShuffle({ random: () => 0 });
    assert.equal(shuffle.begin(snapshot, 2).ok, true);
    assert.deepEqual([nextAndCommit(shuffle, snapshot), nextAndCommit(shuffle, snapshot), nextAndCommit(shuffle, snapshot)], [3, 4, 5]);
    assert.equal(nextAndCommit(shuffle, snapshot), 2);
});
test('sebelumnya dan berikutnya menelusuri riwayat yang dikonfirmasi', () => {
    const snapshot = makeSnapshot();
    const shuffle = createSpotifyShuffle({ random: () => 0 });
    shuffle.begin(snapshot, 2);
    nextAndCommit(shuffle, snapshot);
    nextAndCommit(shuffle, snapshot);
    let result = shuffle.previous(snapshot);
    assert.equal(result.value.position, 3);
    shuffle.commit(result.value.token, snapshot);
    assert.equal(nextAndCommit(shuffle, snapshot), 4);
    assert.equal(nextAndCommit(shuffle, snapshot), 5);
});
test('cancel tidak memajukan history dan token yang basi ditolak', () => {
    const snapshot = makeSnapshot();
    const shuffle = createSpotifyShuffle({ random: () => 0 });
    shuffle.begin(snapshot, 2);
    const first = shuffle.next(snapshot);
    assert.equal(shuffle.next(snapshot).code, 'busy');
    assert.equal(shuffle.cancel(first.value.token), true);
    assert.equal(shuffle.commit(first.value.token, snapshot).code, 'invalid-token');
    assert.equal(shuffle.previous(snapshot).code, 'no-previous');
    assert.equal(nextAndCommit(shuffle, snapshot), 3);
});
test('playlist atau konteks berubah membatalkan permintaan sebelum commit', () => {
    const snapshot = makeSnapshot();
    const shuffle = createSpotifyShuffle({ random: () => 0 });
    shuffle.begin(snapshot, 2);
    const pending = shuffle.next(snapshot);
    const changed = makeSnapshot();
    changed.entries[1].trackId = 'DDDDDDDDDDDDDDDDDDDDDD';
    assert.equal(shuffle.commit(pending.value.token, changed).code, 'stale');
    assert.equal(shuffle.next(snapshot).code, 'inactive');
    shuffle.begin(snapshot, 2);
    changed.contextUri = 'spotify:album:1111111111111111111111';
    assert.equal(shuffle.next(changed).code, 'stale');
});
test('balasan sesi lama tidak membatalkan usulan atau sesi baru', () => {
    const firstSnapshot = makeSnapshot();
    const shuffle = createSpotifyShuffle({ random: () => 0 });
    shuffle.begin(firstSnapshot, 2);
    const first = shuffle.next(firstSnapshot);
    const secondSnapshot = makeSnapshot();
    secondSnapshot.contextUri = 'spotify:album:1111111111111111111111';
    assert.equal(shuffle.begin(secondSnapshot, 2).ok, true);
    const second = shuffle.next(secondSnapshot);
    assert.equal(shuffle.commit(first.value.token, firstSnapshot).code, 'invalid-token');
    assert.equal(shuffle.commit(second.value.token, secondSnapshot).ok, true);
    assert.equal(nextAndCommit(shuffle, secondSnapshot), 4);
});
test('baris hilang, posisi ganda, dan current tidak dikenal ditolak', () => {
    const snapshot = makeSnapshot();
    const shuffle = createSpotifyShuffle();
    assert.equal(shuffle.begin(snapshot, 99).code, 'current-not-found');
    const bad = makeSnapshot();
    bad.entries[1].position = bad.entries[0].position;
    assert.equal(shuffle.begin(bad, 2).code, 'unavailable');
    shuffle.begin(snapshot, 2);
    const hidden = makeSnapshot();
    hidden.entries.pop();
    assert.equal(shuffle.next(hidden).code, 'stale');
});
test('hasil random tidak sah, stop, dan masukan palsu tidak mengubah history', () => {
    const snapshot = makeSnapshot();
    const shuffle = createSpotifyShuffle({ random: () => 1 });
    shuffle.begin(snapshot, 2);
    assert.equal(shuffle.next(snapshot).code, 'random-failed');
    assert.equal(shuffle.previous(snapshot).code, 'no-previous');
    shuffle.stop();
    assert.equal(shuffle.next(snapshot).code, 'inactive');
    snapshot.observedOnly = false;
    assert.equal(shuffle.begin(snapshot, 2).code, 'unavailable');
});
test('label metadata dan urutan scan boleh berubah selama identitas baris sama', () => {
    const snapshot = makeSnapshot();
    const shuffle = createSpotifyShuffle({ random: () => 0 });
    shuffle.begin(snapshot, 2);
    const update = makeSnapshot();
    update.entries.reverse();
    update.entries[0].title = 'Label baru';
    assert.equal(nextAndCommit(shuffle, update), 3);
});
