// View terjemahan di atas DOM sungguhan (jsdom).
//
// `translationEditor.js` seluruhnya menumbuhkan barisnya dari HTML string lalu
// membaca kembali `cell.firstElementChild`, jadi elemen tiruan tidak bisa dipakai
// sama sekali di sini: yang dibutuhkan parser HTML betulan.
//
// IPC-nya diarahkan test. `i18n:list-languages` dan `i18n:get-translation` dijawab
// langsung supaya view-nya terisi, sementara `i18n:save-translation` digantung
// sampai test yang memutuskan kapan selesai. Jendela itulah yang mau diuji.
//
// Tiga jendela lain bisa dibuka dengan cara yang sama: pemuatan tabel yang lambat
// (`tundaPemuatanBerikutnya`), konfirmasi hapus yang belum dijawab
// (`tundaKonfirmasi`), dan penghapusan yang belum kembali (`selesaikanHapus`).
// Ketiganya tempat dokumen yang terbuka bisa berganti di belakang punggung.
const fs = require('node:fs');
const path = require('node:path');
const { productRoot } = require('./paths');

const { JSDOM, VirtualConsole } = require(path.join(productRoot, 'node_modules', 'jsdom'));

function buatEditorTerjemahan(opsi = {}) {
    const novel = opsi.novel || 'Novel Uji';
    const chapter = opsi.chapter || 'Chapter 1';
    const naskahDasar = opsi.naskahDasar || [];
    let bahasaTersedia = (opsi.bahasa || []).slice();
    // Tiap chapter punya daftar bahasanya sendiri di disk. Itu yang membuat
    // kebocoran acknowledgement lintas chapter kelihatan.
    const bahasaPerChapter = Object.assign({}, opsi.bahasaPerChapter);
    const terjemahanTersimpan = Object.assign({}, opsi.terjemahan);

    const html = fs.readFileSync(path.join(productRoot, 'aset', 'game', 'vnManager.html'), 'utf8')
        .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
    const dom = new JSDOM(html, {
        url: 'file:///novel/vnManager.html',
        runScripts: 'outside-only',
        pretendToBeVisual: true,
        virtualConsole: new VirtualConsole()
    });
    const win = dom.window;

    const notifikasi = [];
    const permintaanSimpan = [];
    const permintaanMuat = [];
    const permintaanHapus = [];
    let savePending = null;
    let loadPending = null;
    let deletePending = null;
    let confirmPending = null;
    let muatDigantung = false;
    let konfirmasiDigantung = false;
    let jawabanKonfirmasi = true;

    // Revisi palsu, tapi bentuknya sama dengan yang dipakai produk: sumber punya
    // revisinya sendiri, dan bahasa yang belum ada punya revisi `null`. Bedanya
    // dua keadaan itu yang paling gampang hilang saat tabelnya dimuat ulang.
    const revisiSumber = Object.assign({ [chapter]: 'rev-sumber-1' }, opsi.revisiSumber);
    const revisiBahasa = Object.assign({}, opsi.revisiBahasa);
    const revisiBahasaSaatIni = (chapterName, lang) => {
        const kunci = chapterName + '/' + lang;
        if (Object.prototype.hasOwnProperty.call(revisiBahasa, kunci)) return revisiBahasa[kunci];
        return terjemahanTersimpan[lang] ? 'rev-' + lang + '-1' : null;
    };

    function jawabanMuat(payload) {
        return {
            success: true,
            base: JSON.parse(JSON.stringify(naskahDasar)),
            translation: terjemahanTersimpan[payload.lang]
                ? JSON.parse(JSON.stringify(terjemahanTersimpan[payload.lang]))
                : null,
            parityErrors: [],
            sourceRevision: revisiSumber[payload.chapterName] || 'rev-sumber-1',
            revision: revisiBahasaSaatIni(payload.chapterName, payload.lang)
        };
    }

    const currentlyEditing = { novel, chapter };
    Object.assign(win, {
        currentlyEditing,
        ipcRenderer: {
            invoke(channel, payload) {
                if (channel === 'i18n:list-languages') {
                    const daftar = bahasaPerChapter[payload.chapterName] || bahasaTersedia;
                    return Promise.resolve({
                        success: true,
                        known: [{ code: 'en', label: 'English' }, { code: 'ja', label: 'Nihongo' }],
                        languages: daftar.slice()
                    });
                }
                if (channel === 'i18n:get-translation') {
                    permintaanMuat.push(payload);
                    if (muatDigantung) {
                        muatDigantung = false;
                        // Jawabannya disusun SEKARANG, bukan saat digantung dilepas.
                        // Respons memang mewakili keadaan disk saat handler-nya
                        // berjalan; menyusunnya belakangan membuat respons "lama"
                        // ikut membawa perubahan yang terjadi sesudahnya, dan test
                        // yang memeriksa keusangan berubah jadi tidak menguji apa pun.
                        const jawaban = jawabanMuat(payload);
                        return new Promise((resolve) => {
                            loadPending = { resolve, payload, jawaban };
                        });
                    }
                    return Promise.resolve(jawabanMuat(payload));
                }
                if (channel === 'i18n:save-translation') {
                    permintaanSimpan.push(payload);
                    return new Promise((resolve, reject) => { savePending = { resolve, reject }; });
                }
                if (channel === 'i18n:delete-translation') {
                    permintaanHapus.push(payload);
                    return new Promise((resolve) => { deletePending = { resolve }; });
                }
                return Promise.resolve({ success: true });
            },
            on() {}, send() {}, removeListener() {}
        },
        switchWorkspaceView() {}
    });
    win.require = (nama) => {
        if (nama === 'electron') return { ipcRenderer: win.ipcRenderer };
        throw new Error('Modul tak tersedia di editor terjemahan uji: ' + nama);
    };

    win.eval(fs.readFileSync(path.join(productRoot, 'aset/game/vnModules/shared/utils.js'), 'utf8'));
    win.showNotification = (pesan, jenis) => { notifikasi.push({ pesan, jenis }); };
    // Konfirmasi hapus boleh digantung test: jendela antara dialog terbuka dan
    // jawabannya adalah tempat dokumen bisa berganti di belakang punggung.
    win.showConfirmation = (pesan) => {
        if (!konfirmasiDigantung) return Promise.resolve(jawabanKonfirmasi);
        return new Promise((resolve) => { confirmPending = { resolve, pesan }; });
    };
    // VN.Workspace dan VN.Events aslinya milik shared/state.js, yang menarik separuh
    // workspace editor ikut serta. Yang dipakai translationEditor.js cuma dua titik
    // ini, jadi disediakan langsung.
    win.VN.Workspace = { current: 'translation' };
    win.VN.Events = { on() {}, emit() {} };
    win.eval(fs.readFileSync(path.join(productRoot, 'aset/game/vnModules/editor/translationEditor.js'), 'utf8'));

    const el = (id) => win.document.getElementById(id);

    return {
        win, notifikasi, permintaanSimpan, permintaanMuat, permintaanHapus,

        /** Buka view terjemahan sampai tabelnya benar-benar terisi. */
        async buka() { await win.renderTranslationView(); },

        /** Kolom terjemahan pada baris ke-`i`, urut seperti yang terlihat di layar. */
        kolom(i) {
            const baris = [...el('trans-tbody').querySelectorAll('tr')];
            const sel = baris[i] && baris[i].children[2].firstElementChild;
            if (!sel) throw new Error('Tidak ada kolom terjemahan di baris ' + i);
            return sel;
        },

        ketikDi(i, teks) {
            const kolom = this.kolom(i);
            kolom.value = teks;
            kolom.dispatchEvent(new win.Event('input', { bubbles: true }));
            return kolom;
        },

        dirty() { return win._translationIsDirty(); },
        mulaiSimpan() { return win.saveTranslationChanges(); },

        payloadTerkirim() {
            return permintaanSimpan[permintaanSimpan.length - 1] || null;
        },

        selesaikanSave(hasil) {
            const pending = savePending;
            savePending = null;
            pending.resolve(hasil || { success: true, message: 'Terjemahan tersimpan.' });
        },

        gagalkanSave(pesan) {
            const pending = savePending;
            savePending = null;
            pending.resolve({ success: false, message: pesan || 'Disk penuh.' });
        },

        /** Ganti chapter yang sedang dibuka lalu muat ulang view-nya. */
        async pindahChapter(nama) {
            currentlyEditing.chapter = nama;
            await win.renderTranslationView();
        },

        /** Pemuatan tabel berikutnya digantung sampai `selesaikanPemuatan()`. */
        tundaPemuatanBerikutnya() { muatDigantung = true; },

        selesaikanPemuatan(hasil) {
            const pending = loadPending;
            if (!pending) throw new Error('Tidak ada pemuatan tabel yang tergantung.');
            loadPending = null;
            pending.resolve(hasil || pending.jawaban);
        },

        pemuatanTergantung() { return !!loadPending; },

        /** Klik tab bahasa seperti penerjemah, lewat DOM-nya sendiri. */
        async klikTabBahasa(kode) {
            const tabs = el('trans-lang-tabs');
            const btn = tabs && [...tabs.querySelectorAll('.trans-lang-tab')]
                .find(b => b.dataset.lang === kode);
            if (!btn) throw new Error('Tidak ada tab bahasa "' + kode + '".');
            btn.click();
            // Handler tab-nya async dan promise-nya tidak dipegang siapa pun.
            // Ditunggu sampai pemilik dokumennya benar-benar berganti, bukan
            // sampai sekian putaran timer: yang kedua lulus atau gagal tergantung
            // beban mesin, dan test seperti itu tidak membuktikan apa-apa.
            for (let i = 0; i < 200; i++) {
                const pemilik = win._translationDocOwner();
                if (pemilik && pemilik.lang === kode) return;
                await new Promise(r => setTimeout(r, 0));
            }
            throw new Error('Tab bahasa tidak pernah berpindah ke "' + kode + '".');
        },

        pemilikDokumen() { return win._translationDocOwner(); },

        /**
         * Klik tab bahasa lalu langsung kembali.
         *
         * `klikTabBahasa()` menunggu sampai pemilik dokumennya benar-benar
         * berpindah, jadi ia tidak bisa dipakai untuk pergantian yang memang
         * seharusnya DITAHAN: yang dilihatnya cuma timeout, dan timeout tidak
         * membedakan "ditahan dengan benar" dari "handler-nya mati".
         */
        pressLangTab(code) {
            const tabs = el('trans-lang-tabs');
            const btn = tabs && [...tabs.querySelectorAll('.trans-lang-tab')]
                .find(b => b.dataset.lang === code);
            if (!btn) throw new Error('Tidak ada tab bahasa "' + code + '".');
            btn.click();
        },

        /** Baris "tambah bahasa", dijalankan lewat tombol dan input aslinya. */
        pressAddLanguage(code) {
            el('trans-add-lang').click();
            el('trans-new-lang').value = code;
            el('trans-add-confirm').click();
        },

        /** Jawaban tetap untuk dialog draft yang belum disimpan. */
        answerDraftDecision(decision) {
            win.VN.Utils.showDirtyDecision = async () => decision;
        },

        /**
         * Apakah keputusan draft masih berjalan. Dipakai sebagai penanda selesai
         * yang bukan tebakan waktu: gerbangnya sendiri yang melepas penanda ini.
         */
        draftDecisionPending() { return !!win.VN.Utils._dirtyDecisionPending; },

        // Dialog keputusan draft yang SUNGGUHAN, bukan stub yang menjawab seketika.
        // Yang mau dibuka dengan ini jendela antara pertanyaan muncul dan pengguna
        // menjawabnya: selama itu dokumen yang terbuka masih boleh berganti, dan
        // jawaban yang datang belakangan tertuju pada dokumen yang disebut kalimat
        // di layar, bukan pada dokumen yang kebetulan aktif saat tombolnya ditekan.
        draftDialogVisible() { return !!el('confirmation-modal-overlay')
            && el('confirmation-modal-overlay').classList.contains('visible'); },

        draftDialogMessage() {
            const teks = el('confirmation-modal-text');
            return teks ? teks.textContent : '';
        },

        /** Tekan salah satu tombol dialog produk: Simpan, Buang, atau Batal. */
        answerDraftDialog(decision) {
            const id = { save: 'confirm-yes-btn', discard: 'confirm-discard-btn',
                cancel: 'confirm-no-btn' }[decision];
            if (!id) throw new Error('Keputusan draft tidak dikenal: ' + decision);
            const btn = el(id);
            if (!btn) throw new Error('Tombol keputusan draft tidak ada: ' + id);
            btn.click();
        },

        /** Ubah revisi yang DILAYANI disk, seperti penulis lain yang menyimpan. */
        setRevisiBahasa(chapterName, kode, nilai) {
            revisiBahasa[chapterName + '/' + kode] = nilai;
        },

        setRevisiSumber(chapterName, nilai) { revisiSumber[chapterName] = nilai; },

        /** Konfirmasi hapus digantung sampai `jawabKonfirmasi()`. */
        tundaKonfirmasi() { konfirmasiDigantung = true; },

        jawabKonfirmasi(jawaban) {
            const pending = confirmPending;
            if (!pending) throw new Error('Tidak ada konfirmasi yang tergantung.');
            confirmPending = null;
            pending.resolve(jawaban === undefined ? true : jawaban);
        },

        pesanKonfirmasi() { return confirmPending ? confirmPending.pesan : null; },

        mulaiHapus() { return win._translationDeleteLanguage(); },

        selesaikanHapus(hasil) {
            const pending = deletePending;
            if (!pending) throw new Error('Tidak ada penghapusan yang tergantung.');
            deletePending = null;
            pending.resolve(hasil || { success: true, deleted: true, alreadyAbsent: false,
                message: 'Terjemahan dihapus.' });
        },

        penghapusanTergantung() { return !!deletePending; },

        /** Beberapa putaran timer, supaya efek yang memang akan terjadi sempat terjadi. */
        async tenang(putaran = 5) {
            for (let i = 0; i < putaran; i++) await new Promise(r => setTimeout(r, 0));
        },

        payloadHapus() { return permintaanHapus[permintaanHapus.length - 1] || null; },

        pesanTerakhir() { return notifikasi[notifikasi.length - 1] || null; },

        tabBahasa() {
            const tabs = el('trans-lang-tabs');
            return tabs ? [...tabs.querySelectorAll('.trans-lang-tab')].map(b => b.dataset.lang) : [];
        },

        daftarBahasaDisk() { return bahasaTersedia.slice(); },
        tambahBahasaDiDisk(kode) { if (!bahasaTersedia.includes(kode)) bahasaTersedia.push(kode); },

        tutup() { win.close(); }
    };
}

module.exports = { buatEditorTerjemahan };
