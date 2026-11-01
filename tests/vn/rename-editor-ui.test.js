// VN-05 B2B putaran 3D: tombol drawer produk, bukan salinan logika test.
const test = require('node:test');
const assert = require('node:assert/strict');
const { buatPanelRename } = require('./helpers/rename-preview-dom');

async function waitFor(check, label) {
    for (let count = 0; count < 100; count++) {
        if (check()) return;
        await new Promise(resolve => setTimeout(resolve, 0));
    }
    throw new Error('Tidak terjadi: ' + label);
}

test('drawer meninjau lalu menerapkan, Undo, dan Redo lewat tombol transaksi terpisah', async () => {
    const panel = buatPanelRename();
    try {
        await panel.ikatDokumenTransaksi();
        panel.klikBuka();
        await waitFor(() => !!panel.pemilikDokumen(), 'daftar simbol');
        panel.pilihSimbol(1);
        panel.ketikNamaBaru('Ibukota');
        panel.klikLihatRencana();
        await waitFor(() => panel.adaHasil(), 'preview');
        assert.equal(panel.tombolAktif('rename-begin-review-btn'), true);

        panel.klikTinjauPenerapan();
        await waitFor(() => panel.permintaanOperasi.some(item => item.channel === 'rename:begin-review'),
            'peninjauan penerapan');
        await waitFor(() => panel.tombolAktif('rename-apply-btn'), 'persetujuan penerapan aktif');
        assert.match(panel.teksOperasi(), /Transaksi sudah ditinjau/);

        panel.klikTerapkanRename();
        await waitFor(() => panel.permintaanOperasi.some(item => item.channel === 'rename:apply-reviewed'),
            'penerapan');
        await panel.tenang();
        const apply = panel.permintaanOperasi.find(item => item.channel === 'rename:apply-reviewed');
        assert.equal(apply.payload.approval.direction, 'rename');
        assert.match(apply.payload.planFingerprint, /^fingerprint-/);

        panel.klikPeriksaRiwayat();
        await waitFor(() => panel.tombolAktif('rename-undo-btn'), 'undo aktif');
        panel.klikUndoRename();
        await waitFor(() => panel.permintaanOperasi.some(item => item.channel === 'rename:begin-undo-review'),
            'peninjauan undo');
        await waitFor(() => panel.tombolAktif('rename-apply-btn'), 'persetujuan undo aktif');
        panel.klikTerapkanRename();
        await waitFor(() => panel.permintaanOperasi.filter(item => item.channel === 'rename:apply-reviewed').length === 2,
            'penerapan undo');
        await panel.tenang();

        panel.klikPeriksaRiwayat();
        await waitFor(() => panel.tombolAktif('rename-redo-btn'), 'redo aktif');
        panel.klikRedoRename();
        await waitFor(() => panel.permintaanOperasi.some(item => item.channel === 'rename:begin-redo-review'),
            'peninjauan redo');
        await waitFor(() => panel.tombolAktif('rename-apply-btn'), 'persetujuan redo aktif');
        panel.klikTerapkanRename();
        await waitFor(() => panel.permintaanOperasi.filter(item => item.channel === 'rename:apply-reviewed').length === 3,
            'penerapan redo');
        await panel.tenang();
    } finally {
        panel.tutup();
    }
});

test('draft menahan peninjauan transaksi tanpa menyentuh channel tulis', async () => {
    const panel = buatPanelRename({ naskahKotor: true, terjemahanKotor: true });
    try {
        await panel.ikatDokumenTransaksi();
        panel.klikBuka();
        await waitFor(() => !!panel.pemilikDokumen(), 'daftar simbol');
        panel.pilihSimbol(1);
        panel.ketikNamaBaru('Ibukota');
        panel.klikLihatRencana();
        await waitFor(() => panel.adaHasil(), 'preview draft');
        assert.equal(panel.tombolAktif('rename-begin-review-btn'), false);
        panel.klikTinjauPenerapan();
        await panel.tenang();
        assert.equal(panel.permintaanOperasi.some(item => item.channel === 'rename:begin-review'), false);
        assert.equal(panel.permintaanOperasi.some(item => item.channel === 'rename:apply-reviewed'), false);
    } finally {
        panel.tutup();
    }
});

test('penerapan yang menunggu mengunci interaksi editor lalu melepasnya saat jawaban tiba', async () => {
    const panel = buatPanelRename({ penerapanTergantung: true });
    try {
        await panel.ikatDokumenTransaksi();
        panel.klikBuka();
        await waitFor(() => !!panel.pemilikDokumen(), 'daftar simbol');
        panel.pilihSimbol(1);
        panel.ketikNamaBaru('Ibukota');
        panel.klikLihatRencana();
        await waitFor(() => panel.adaHasil(), 'preview');
        panel.klikTinjauPenerapan();
        await waitFor(() => panel.tombolAktif('rename-apply-btn'), 'persetujuan penerapan aktif');

        panel.klikTerapkanRename();
        await waitFor(() => panel.permintaanOperasi.some(item => item.channel === 'rename:apply-reviewed'),
            'penerapan tertunda');
        const screen = panel.win.document.getElementById('editor-main-screen');
        assert.equal(screen.inert, true);
        const keyboardEvent = new panel.win.KeyboardEvent('keydown', {
            key: 's', ctrlKey: true, cancelable: true, bubbles: true
        });
        assert.equal(panel.win.document.dispatchEvent(keyboardEvent), false);

        panel.selesaikanPenerapan();
        await panel.tenang();
        assert.equal(screen.inert, false);
    } finally {
        panel.tutup();
    }
});

async function siapkanReview(panel) {
    await panel.ikatDokumenTransaksi();
    panel.klikBuka();
    await waitFor(() => !!panel.pemilikDokumen(), 'daftar simbol');
    panel.pilihSimbol(1);
    panel.ketikNamaBaru('Ibukota');
    panel.klikLihatRencana();
    await waitFor(() => panel.adaHasil(), 'preview');
    panel.klikTinjauPenerapan();
    await waitFor(() => panel.tombolAktif('rename-apply-btn'), 'persetujuan penerapan aktif');
}

test('R1: status draft yang tak dapat dipastikan menahan apply sampai pemeriksaan kembali tersedia', async () => {
    const panel = buatPanelRename();
    try {
        await siapkanReview(panel);

        // Pemeriksaan draft melempar: statusnya tidak dapat dipastikan, dan itu
        // BUKAN izin menulis. Apply harus terkunci, dan kliknya tidak boleh lolos.
        panel.win._scriptIsDirty = () => { throw new Error('status draft tidak tersedia'); };
        panel.win.VN.Events.emit('documents:dirty-changed', { id: 'script', dirty: false });
        await panel.tenang();
        assert.equal(panel.tombolAktif('rename-apply-btn'), false,
            'Apply harus terkunci saat status draft tidak dapat dipastikan.');
        panel.klikTerapkanRename();
        await panel.tenang();
        assert.equal(panel.permintaanOperasi.filter(x => x.channel === 'rename:apply-reviewed').length, 0,
            'Tidak boleh ada penulisan saat status draft belum diketahui.');

        // Pemeriksaan kembali tersedia dan melaporkan bersih: apply hidup lagi dan
        // menulis tepat sekali. Status unknown menahan, tidak mematikan permanen.
        panel.win._scriptIsDirty = () => false;
        panel.win.VN.Events.emit('documents:dirty-changed', { id: 'script', dirty: false });
        await waitFor(() => panel.tombolAktif('rename-apply-btn'), 'apply hidup lagi setelah pemeriksaan tersedia');
        panel.win.loadChapterScript = async () => {};
        panel.klikTerapkanRename();
        await waitFor(() => panel.permintaanOperasi.some(x => x.channel === 'rename:apply-reviewed'), 'penerapan');
        await panel.tenang();
        assert.equal(panel.permintaanOperasi.filter(x => x.channel === 'rename:apply-reviewed').length, 1);
    } finally {
        panel.tutup();
    }
});

test('R2: commit lalu reload gagal menahan editing basi, Baca Ulang memuat ulang tanpa apply kedua', async () => {
    const panel = buatPanelRename();
    try {
        await siapkanReview(panel);
        let calls = 0;
        panel.win.loadChapterScript = async () => { calls++; throw new Error('gagal render setelah commit'); };
        panel.klikTerapkanRename();
        await waitFor(() => panel.permintaanOperasi.some(x => x.channel === 'rename:apply-reviewed'), 'penerapan');
        await panel.tenang();
        assert.equal(calls, 1);
        assert.match(panel.teksOperasi(), /sudah tercatat/);
        assert.match(panel.status(), /Baca Ulang/);

        const doc = panel.win.document;
        assert.equal(doc.getElementById('script-editor-area').inert, true,
            'Naskah basi harus tertahan sampai reload sukses.');
        assert.equal(doc.getElementById('editor-main-screen').inert, false,
            'Seluruh halaman tidak boleh inert, tombol Baca Ulang harus tetap dapat dipakai.');

        // Baca Ulang benar-benar memuat ulang naskah, bukan sekadar daftar simbol,
        // dan tidak menerapkan transaksi kedua.
        panel.win.loadChapterScript = async () => { calls++; };
        panel.klikBacaUlang();
        await waitFor(() => calls === 2, 'reload naskah oleh Baca Ulang');
        await panel.tenang();
        assert.equal(panel.permintaanOperasi.filter(x => x.channel === 'rename:apply-reviewed').length, 1,
            'Baca Ulang tidak boleh menerapkan transaksi kedua.');
        assert.equal(doc.getElementById('script-editor-area').inert, false,
            'Penahanan naskah basi dilepas setelah reload sukses.');
    } finally {
        panel.tutup();
    }
});

test('R2: loader yang selesai tanpa melempar tetapi gagal memuat tetap memicu jalur retry', async () => {
    const panel = buatPanelRename();
    try {
        await siapkanReview(panel);
        let calls = 0;
        // Loader produk dapat menangkap galatnya sendiri lalu return, sambil
        // mengosongkan penanda chapter yang dimuat. Promise yang selesai tanpa
        // exception itu tidak boleh dianggap render berhasil.
        panel.win.loadChapterScript = async () => { calls++; panel.win._scriptLoadedChapter = null; };
        panel.klikTerapkanRename();
        await waitFor(() => panel.permintaanOperasi.some(x => x.channel === 'rename:apply-reviewed'), 'penerapan');
        await panel.tenang();
        assert.equal(calls, 1);
        assert.match(panel.status(), /Baca Ulang/);
        assert.equal(panel.win.document.getElementById('script-editor-area').inert, true,
            'Loader yang gagal diam-diam tetap menahan naskah basi.');

        panel.win.loadChapterScript = async () => { calls++; panel.win._scriptLoadedChapter = 'Chapter 1'; };
        panel.klikBacaUlang();
        await waitFor(() => calls === 2, 'retry reload naskah');
        await panel.tenang();
        assert.equal(panel.permintaanOperasi.filter(x => x.channel === 'rename:apply-reviewed').length, 1);
        assert.equal(panel.win.document.getElementById('script-editor-area').inert, false,
            'Penahanan dilepas setelah retry reload berhasil.');
    } finally {
        panel.tutup();
    }
});

test('R2: reload yang menerbitkan owner baru untuk chapter yang sama tetap dapat di-retry sampai sukses', async () => {
    const panel = buatPanelRename();
    try {
        await siapkanReview(panel);
        let calls = 0;
        // Loader meniru kontrak loader produk: memancarkan opening (yang menerbitkan
        // owner konteks BARU untuk chapter yang sama) sebelum render gagal. Kebutuhan
        // reload tidak boleh dibuang hanya karena objek konteksnya berganti.
        panel.win.loadChapterScript = async () => {
            calls++;
            await panel.win._renameEditorDocumentOpening({ storyTitle: 'Novel Uji', chapterName: 'Chapter 1' });
            throw new Error('gagal render setelah opening');
        };
        panel.klikTerapkanRename();
        await waitFor(() => panel.permintaanOperasi.some(x => x.channel === 'rename:apply-reviewed'), 'penerapan');
        await panel.tenang();
        assert.equal(calls, 1);
        assert.match(panel.status(), /Baca Ulang/);
        assert.equal(panel.win.document.getElementById('script-editor-area').inert, true);

        // Retry yang berhasil, memancarkan opening lalu loaded seperti loader produk.
        panel.win.loadChapterScript = async () => {
            calls++;
            panel.win._scriptLoadedChapter = 'Chapter 1';
            await panel.win._renameEditorDocumentLoaded({ storyTitle: 'Novel Uji', chapterName: 'Chapter 1' });
        };
        panel.klikBacaUlang();
        await waitFor(() => calls === 2, 'retry loader dipanggil walau opening menerbitkan owner baru');
        await panel.tenang();
        assert.equal(panel.permintaanOperasi.filter(x => x.channel === 'rename:apply-reviewed').length, 1,
            'Retry tidak boleh menerapkan transaksi kedua.');
        assert.equal(panel.win.document.getElementById('script-editor-area').inert, false,
            'Penahanan naskah basi dilepas setelah retry sukses.');
        assert.equal(panel.tombolAktif('rename-inspect-btn'), true,
            'Kontrol normal kembali hidup setelah pemuatan sukses.');
    } finally {
        panel.tutup();
    }
});

test('R2: retry yang gagal berulang mempertahankan hak reload sampai akhirnya sukses', async () => {
    const panel = buatPanelRename();
    try {
        await siapkanReview(panel);
        let calls = 0, sisaGagal = 2;
        // Loader meniru kontrak produk: memancarkan opening (yang mengosongkan
        // _reloadRequired) tiap kali, gagal dua kali, lalu sukses.
        panel.win.loadChapterScript = async () => {
            calls++;
            await panel.win._renameEditorDocumentOpening({ storyTitle: 'Novel Uji', chapterName: 'Chapter 1' });
            if (sisaGagal > 0) { sisaGagal--; panel.win._scriptLoadedChapter = null; throw new Error('gagal render ' + calls); }
            panel.win._scriptLoadedChapter = 'Chapter 1';
        };
        panel.klikTerapkanRename();
        await waitFor(() => panel.permintaanOperasi.some(x => x.channel === 'rename:apply-reviewed'), 'penerapan');
        await panel.tenang();
        const stale = () => panel.win.document.getElementById('script-editor-area').inert;
        assert.equal(calls, 1);
        assert.equal(stale(), true, 'Reload apply gagal menahan naskah basi.');

        panel.klikBacaUlang();
        await waitFor(() => calls === 2, 'retry pertama memanggil loader');
        await panel.tenang();
        assert.equal(stale(), true, 'Retry gagal kedua tetap menahan naskah basi, hak reload tidak hilang.');

        panel.klikBacaUlang();
        await waitFor(() => calls === 3, 'retry kedua memanggil loader');
        await panel.tenang();
        assert.equal(stale(), false, 'Penahanan dilepas setelah retry akhirnya sukses.');
        assert.equal(panel.permintaanOperasi.filter(x => x.channel === 'rename:apply-reviewed').length, 1,
            'Tidak ada penerapan ulang selama retry berulang.');
    } finally {
        panel.tutup();
    }
});

test('R2: pergantian dokumen selama await retry tidak menahan chapter baru', async () => {
    const panel = buatPanelRename();
    try {
        await siapkanReview(panel);
        panel.win.loadChapterScript = async () => { throw new Error('gagal render setelah commit'); };
        panel.klikTerapkanRename();
        await waitFor(() => panel.permintaanOperasi.some(x => x.channel === 'rename:apply-reviewed'), 'penerapan');
        await panel.tenang();
        assert.equal(panel.win.document.getElementById('script-editor-area').inert, true, 'perlu-reload aktif');

        // Di tengah await loader retry, kreator berpindah ke chapter lain.
        panel.win.loadChapterScript = async () => {
            panel.gantiChapter('Chapter 2');
            throw new Error('gagal render selama pindah dokumen');
        };
        panel.klikBacaUlang();
        await panel.tenang();
        assert.equal(panel.win.currentlyEditing.chapter, 'Chapter 2');
        assert.equal(panel.win.document.getElementById('script-editor-area').inert, false,
            'Chapter baru tidak boleh ikut tertahan oleh kebutuhan reload chapter lama.');
        // Tidak ada penerapan yang lahir dari pergantian dokumen di tengah retry.
        assert.equal(panel.permintaanOperasi.filter(x => x.channel === 'rename:apply-reviewed').length, 1);
    } finally {
        panel.tutup();
    }
});

test('R2: Ctrl+S/Undo dari dalam drawer saat perlu-reload tetap ditahan, tombol lain tidak', async () => {
    const panel = buatPanelRename();
    try {
        await siapkanReview(panel);
        panel.win.loadChapterScript = async () => { throw new Error('gagal render'); };
        panel.klikTerapkanRename();
        await waitFor(() => panel.permintaanOperasi.some(x => x.channel === 'rename:apply-reviewed'), 'penerapan');
        await panel.tenang();
        const doc = panel.win.document;
        assert.equal(doc.getElementById('script-editor-area').inert, true, 'perlu-reload aktif');

        // Shortcut simpan/undo dari DALAM drawer tidak boleh lolos ke handler global:
        // Ctrl+S yang lolos sama saja menimpa disk yang sudah berganti.
        const dalamDrawer = doc.getElementById('rename-new-name');
        const tekan = (opsi) => dalamDrawer.dispatchEvent(new panel.win.KeyboardEvent('keydown',
            Object.assign({ cancelable: true, bubbles: true }, opsi)));
        assert.equal(tekan({ key: 's', ctrlKey: true }), false, 'Ctrl+S dari drawer harus ditahan.');
        assert.equal(tekan({ key: 'z', ctrlKey: true }), false, 'Ctrl+Z dari drawer harus ditahan.');
        assert.equal(tekan({ key: 'y', ctrlKey: true }), false, 'Ctrl+Y dari drawer harus ditahan.');
        // Ketikan biasa (tanpa modifier) tetap diteruskan agar interaksi drawer jalan.
        assert.equal(tekan({ key: 'a' }), true, 'Ketikan biasa di drawer tidak boleh ikut ditahan.');
        // Ctrl+S dari luar drawer juga ditahan.
        assert.equal(doc.dispatchEvent(new panel.win.KeyboardEvent('keydown',
            { key: 's', ctrlKey: true, cancelable: true, bubbles: true })), false);
    } finally {
        panel.tutup();
    }
});

test('recovery tertunda dengan draft kotor menawarkan salinan lokal tanpa menulis chapter', async () => {
    const panel = buatPanelRename({
        naskahKotor: true,
        pendingPerChapter: {
            'Chapter 1': [{ transactionId: 'tx-sebagian', state: 'sebagian-menerapkan',
                ownedByThisChapter: true, stateKnown: true }]
        }
    });
    try {
        await panel.ikatDokumenTransaksi();
        panel.klikPeriksaRiwayat();
        await waitFor(() => /tx-sebagian/.test(panel.teksRecovery()), 'diagnosis recovery');
        assert.match(panel.teksRecovery(), /Salin draft lokal/);
        panel.klikSalinDraft();
        await waitFor(() => panel.clipboardTexts.length === 1, 'salinan draft');
        await panel.tenang();
        assert.match(panel.clipboardTexts[0], /"source"/);
        assert.equal(panel.permintaanOperasi.some(item => item.channel === 'rename:recover-pending'), false);
    } finally {
        panel.tutup();
    }
});
