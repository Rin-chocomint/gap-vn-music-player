// === translationEditor.js ===
// Terjemahan konten — view side-by-side untuk script.<code>.json per-chapter.
// Dibuka dari tombol "🌐 Terjemahan" di HEADER chapter (vnManager.html): scope-nya
// chapter yang sedang dibuka, jadi pintunya berada di konteks itu, bukan di sidebar.
// Backend: IPC i18n:list-languages / get-translation / save-translation /
// delete-translation (vn-engine/novel-crud.js).
//
// Prinsip: struktur script.<code>.json WAJIB identik dengan script.json (engine
// memuat per-index). Editor menjamin ini by-construction — teks dasar di-clone,
// hanya text/speaker/choices[].text yang di-override. Field lain (tipe, jump,
// kondisi, aset) read-only dari dasar.
//
// Catatan UI: penambahan bahasa memakai baris inline, BUKAN window.prompt —
// prompt sistem tidak bisa ditema, memblokir renderer, dan persis "pop window"
// yang ingin dihilangkan dari alur ini.

(function () {
    'use strict';

    const esc = s => String(s === undefined || s === null ? '' : s)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

    const FIELD_LABEL = { speaker: '👤 Pembicara', text: '💬 Teks', choice: '🔀 Opsi' };

    // Field yang bisa diterjemahkan per entri dasar → daftar {index, field, optIndex?, base}.
    function extractTranslatable(base) {
        const rows = [];
        base.forEach((entry, i) => {
            if (!entry || typeof entry !== 'object') return;
            if (typeof entry.speaker === 'string' && entry.speaker.trim()) {
                rows.push({ index: i, field: 'speaker', base: entry.speaker, type: entry.type });
            }
            if (typeof entry.text === 'string' && entry.text.trim()) {
                rows.push({ index: i, field: 'text', base: entry.text, type: entry.type });
            }
            if (Array.isArray(entry.choices)) {
                entry.choices.forEach((opt, j) => {
                    if (opt && typeof opt.text === 'string' && opt.text.trim()) {
                        rows.push({ index: i, field: 'choice', optIndex: j, base: opt.text, type: 'choice-opt' });
                    }
                });
            }
        });
        return rows;
    }

    function getTransValue(translation, row) {
        if (!translation) return '';
        const e = translation[row.index];
        if (!e) return '';
        if (row.field === 'speaker') return typeof e.speaker === 'string' ? e.speaker : '';
        if (row.field === 'text') return typeof e.text === 'string' ? e.text : '';
        if (row.field === 'choice') {
            const opt = Array.isArray(e.choices) ? e.choices[row.optIndex] : null;
            return opt && typeof opt.text === 'string' ? opt.text : '';
        }
        return '';
    }

    // Bangun array terjemahan LENGKAP: clone dasar, override dari input; input
    // kosong → pakai teks dasar (fallback bahasa sumber, bukan string kosong).
    function buildTranslation(base, rows, inputs) {
        const clone = JSON.parse(JSON.stringify(base));
        rows.forEach((row, idx) => {
            const v = inputs[idx].value;
            const finalV = v.trim() ? v : row.base;
            if (row.field === 'speaker') clone[row.index].speaker = finalV;
            else if (row.field === 'text') clone[row.index].text = finalV;
            else if (row.field === 'choice') clone[row.index].choices[row.optIndex].text = finalV;
        });
        return clone;
    }

    // ---- State view -------------------------------------------------------
    let _known = [];
    let _languages = [];
    let _activeLang = null;
    let _loadedChapter = null;   // latch: view benar-benar termuat untuk chapter ini
    let _inputs = [];
    let _rows = [];
    let _base = [];
    let _inputBaseline = null;

    // Revisi milik DOKUMEN, bukan variabel global tanpa pemilik.
    //
    // Satu tabel terjemahan lahir dari dua berkas: naskah sumber dan berkas
    // bahasanya. Keduanya punya revisi sendiri, dan keduanya ikut dikirim saat
    // menyimpan. `null` di sini berarti satu hal yang tegas: berkas bahasanya
    // memang belum ada saat tabel ini dimuat. Itu yang membuat dua penerjemah
    // yang sama-sama membuat bahasa baru tidak bisa berdua-duanya berhasil.
    //
    // `_docOwner` menyimpan siapa pemilik revisi itu. Generasinya ikut naik tiap
    // kali tabel dimuat, jadi menutup lalu membuka lagi chapter dan bahasa yang
    // sama pun menghasilkan pemilik yang berbeda. Tanpa itu, respons pemuatan
    // yang datang terlambat akan terlihat "masih dokumen yang sama" lalu memasang
    // tabel, revisi, dan baseline milik pemuatan yang sudah dibatalkan.
    let _docGeneration = 0;
    let _docOwner = null;
    let _sourceRevision = undefined;
    let _langRevision = undefined;

    function _dokumenMasih(pemilik) {
        return !!pemilik && _docOwner === pemilik &&
            currentlyEditing.novel === pemilik.novel &&
            currentlyEditing.chapter === pemilik.chapter &&
            _loadedChapter === pemilik.chapter &&
            _activeLang === pemilik.lang;
    }

    const el = (id) => document.getElementById(id);

    // Transaksi chapter yang sedang ditulis main (VN.Documents.holdForTransaction).
    // Simpan dan hapus dari tabel ini menunggu sampai hasilnya kembali.
    function transactionHold() {
        return typeof VN !== 'undefined' && VN.Documents && typeof VN.Documents.transactionHold === 'function'
            ? VN.Documents.transactionHold() : null;
    }

    function inputSnapshot() {
        return JSON.stringify(_inputs.map(input => input.value));
    }

    function translationIsDirty() {
        return !!(_activeLang && _loadedChapter && _inputBaseline !== null &&
            inputSnapshot() !== _inputBaseline);
    }

    // Salinan lokal untuk pemulihan transaksi. Ini sengaja hanya membaca kolom
    // yang sedang ter-mount; ia tidak menyimpan atau mengubah baseline apa pun.
    function exportTranslationDraft() {
        if (!translationIsDirty() || !_docOwner) return null;
        return {
            novel: _docOwner.novel,
            chapter: _docOwner.chapter,
            language: _docOwner.lang,
            rows: _rows.map((row, index) => ({
                index: row.index,
                source: row.base,
                translation: _inputs[index] ? _inputs[index].value : ''
            }))
        };
    }

    // Keputusan yang sudah tidak menyangkut dokumen yang terbuka sekarang.
    // Dibatalkan, bukan dialihkan: dialognya menyebut satu dokumen dengan nama dan
    // bahasanya, dan izin yang diberikan pengguna cuma berlaku untuk yang disebut itu.
    function _tolakKeputusanBasi(pemilik, awalan) {
        const sebutan = pemilik
            ? `terjemahan "${pemilik.lang}" pada chapter "${pemilik.chapter}"`
            : 'dokumen yang tadi terbuka';
        showNotification(
            `${awalan}: keputusan tadi menyebut ${sebutan}, sedangkan dokumen yang terbuka ` +
            `sekarang sudah berganti. Draft yang ada sekarang dibiarkan apa adanya. Buka lagi ` +
            `dokumen itu kalau memang mau melanjutkannya.`,
            'error');
    }

    // Gerbang navigasi untuk pergantian tab maupun tambah bahasa. Dua hal yang
    // sama-sama gampang tertukar dijaga di sini, dan keduanya soal DOKUMEN MANA.
    //
    // Pertama, dialognya. Ia menggantung selama pengguna belum menjawab, dan selama
    // itu chapter yang terbuka boleh berganti. Owner karena itu diikat SEKARANG,
    // sebelum dialognya ditunggu. Membacanya sesudah jawaban tiba berarti pengguna
    // menjawab pertanyaan tentang dokumen A sementara keputusannya dikenakan pada
    // dokumen B: Simpan menulis isi B ke disk, dan Buang membuang draft B. Keduanya
    // tidak bisa dibatalkan. Perbandingannya identitas objek owner, jadi menutup lalu
    // membuka lagi chapter dan bahasa yang namanya sama persis pun sudah cukup untuk
    // menggugurkan keputusan generasi lama.
    //
    // Kedua, jendela save-nya. `simpan()` membaca isi kolom sebelum await, jadi
    // ketikan yang masuk selagi IPC berjalan memang tidak ikut terkirim dan memang
    // tetap dirty. Itu yang benar. Yang salah: membaca `true` dari save sebagai
    // "dokumen ini sudah aman ditinggal", lalu memuat tabel bahasa berikutnya di atas
    // ketikan tadi tanpa satu pun pesan.
    //
    // Pemeriksaan owner sebelum menulis TIDAK bisa diganti dengan pemeriksaan
    // sesudahnya: byte yang telanjur mendarat di dokumen lain tidak ditarik kembali
    // oleh kesimpulan yang datang belakangan. Jalan pintas lain yang kelihatan
    // menggoda dan semuanya salah: mengirim save kedua diam-diam (isi yang belum
    // pernah dilihat penerjemah ikut mendarat di disk), menyamakan baseline dengan
    // input terbaru (ketikannya hilang juga, cuma lewat pintu lain), dan melaporkan
    // penulisan yang sudah berhasil sebagai kegagalan.
    //
    // Buang yang dokumennya masih sama tetap membuang: sisa ketikan sesudah itu
    // memang yang diminta pengguna, jadi cuma jalur save yang diperiksa ulang.
    async function resolveTranslationDraft(nextLabel) {
        const kotor = translationIsDirty();
        const pemilikKeputusan = _docOwner;
        let tersimpan = false;

        const allowed = await VN.Utils.resolveDirtyDecision({
            dirty: kotor,
            message: `Terjemahan "${_activeLang}" untuk "${_loadedChapter}" belum disimpan. Simpan sebelum ${nextLabel}?`,
            saveAction: async () => {
                if (!_dokumenMasih(pemilikKeputusan)) {
                    _tolakKeputusanBasi(pemilikKeputusan, 'Penyimpanan dibatalkan');
                    return false;
                }
                tersimpan = (await simpan()) === true;
                return tersimpan;
            }
        });

        // Tanpa dialog tidak ada keputusan yang bisa basi, dan tidak ada draft yang
        // perlu dijaga.
        if (!allowed || !kotor) return allowed;

        if (!_dokumenMasih(pemilikKeputusan)) {
            if (tersimpan) {
                showNotification(
                    `Terjemahan "${pemilikKeputusan.lang}" sudah tersimpan, tetapi dokumen yang ` +
                    `terbuka sudah berganti sejak permintaan simpan tadi. Lanjutkan dari dokumen ` +
                    `yang sekarang terbuka.`,
                    'error');
            } else {
                _tolakKeputusanBasi(pemilikKeputusan, 'Pergantian dibatalkan');
            }
            return false;
        }
        if (tersimpan && translationIsDirty()) {
            showNotification(
                `Terjemahan "${pemilikKeputusan.lang}" sudah tersimpan, tetapi ada ketikan yang ` +
                `masuk sesudah permintaan simpan dikirim. Ketikan itu masih ada di kolomnya. ` +
                `Simpan sekali lagi sebelum ${nextLabel}.`,
                'error');
            return false;
        }
        return true;
    }

    function langLabel(code) {
        const k = _known.find(x => x.code === code);
        return k ? `${k.label} (${code})` : code;
    }

    // ---- Render -----------------------------------------------------------

    async function renderView() {
        const body = el('translation-body');
        const title = el('translation-title');
        if (!body) return;

        const novel = currentlyEditing.novel;
        const chapter = currentlyEditing.chapter;
        // Pemuatan ini membatalkan pemuatan mana pun yang masih menggantung.
        const generasi = ++_docGeneration;

        if (!novel || !chapter) {
            _loadedChapter = null;
            _inputBaseline = null;
            _docOwner = null;
            if (title) title.textContent = 'Terjemahan';
            body.innerHTML = '<p class="trans-empty">Buka sebuah chapter dulu — terjemahan selalu terikat pada satu chapter.</p>';
            return;
        }

        // Workspace me-mount ulang view ini setiap dibuka. Bila dokumen chapter
        // yang sama masih dirty, DOM sekarang adalah draft authoritative; jangan
        // menggantinya dengan file disk hanya karena user sempat melihat tab lain.
        if (_loadedChapter === chapter && translationIsDirty()) {
            if (title) title.textContent = 'Terjemahan: ' + chapter;
            return;
        }

        if (title) title.textContent = 'Terjemahan: ' + chapter;
        body.innerHTML = '<p class="trans-empty">Memuat…</p>';

        const listRes = await ipcRenderer.invoke('i18n:list-languages', { storyTitle: novel, chapterName: chapter });
        // Chapter yang lambat dijawab tidak boleh menimpa chapter yang sudah
        // dibuka sesudahnya. Yang membedakannya generasi, bukan nama chapter:
        // berpindah ke chapter lain lalu kembali menghasilkan nama yang sama
        // persis, dan respons lama akan mengaku sebagai miliknya.
        if (generasi !== _docGeneration) return;
        if (!listRes || !listRes.success) {
            _loadedChapter = null;
            body.innerHTML = '<p class="trans-empty trans-error">Gagal membaca bahasa: ' +
                esc((listRes && listRes.message) || 'unknown') + '</p>';
            return;
        }

        _known = listRes.known || [];
        _languages = listRes.languages || [];
        if (!_languages.includes(_activeLang)) _activeLang = _languages[0] || null;
        _loadedChapter = chapter;

        body.innerHTML =
            '<div class="trans-langbar">' +
                '<span class="trans-langbar-label">Bahasa dasar: <b>script.json</b> (sumber) →</span>' +
                '<div id="trans-lang-tabs" class="trans-lang-tabs"></div>' +
                '<button type="button" id="trans-add-lang" class="trans-add-btn">＋ Tambah bahasa</button>' +
                '<div id="trans-add-row" class="trans-add-row" hidden>' +
                    '<input type="text" id="trans-new-lang" class="script-input trans-new-lang" list="trans-known-langs" ' +
                        'placeholder="kode ISO: en, ja, ko…" maxlength="5">' +
                    '<datalist id="trans-known-langs"></datalist>' +
                    '<button type="button" id="trans-add-confirm" class="trans-confirm-btn">Tambah</button>' +
                    '<button type="button" id="trans-add-cancel" class="trans-cancel-btn">Batal</button>' +
                '</div>' +
            '</div>' +
            '<div id="trans-table"></div>';

        renderTabs();
        bindAddLang();
        await renderTable();
    }

    function renderTabs() {
        const tabsEl = el('trans-lang-tabs');
        if (!tabsEl) return;
        tabsEl.innerHTML = _languages.map(code =>
            `<button type="button" class="trans-lang-tab${code === _activeLang ? ' is-active' : ''}" data-lang="${esc(code)}">${esc(langLabel(code))}</button>`
        ).join('') || '<span class="trans-langbar-hint">Belum ada terjemahan. Klik "＋ Tambah bahasa".</span>';

        tabsEl.querySelectorAll('.trans-lang-tab').forEach(btn => {
            btn.addEventListener('click', async () => {
                if (btn.dataset.lang === _activeLang) return;
                const allowed = await resolveTranslationDraft('mengganti bahasa');
                if (!allowed) return;
                _activeLang = btn.dataset.lang;
                renderTabs();
                await renderTable();
            });
        });
    }

    function bindAddLang() {
        const addBtn = el('trans-add-lang');
        const row = el('trans-add-row');
        const input = el('trans-new-lang');
        const datalist = el('trans-known-langs');
        const confirmBtn = el('trans-add-confirm');
        const cancelBtn = el('trans-add-cancel');
        if (!addBtn || !row || !input) return;

        const avail = _known.filter(k => !_languages.includes(k.code));
        if (datalist) datalist.innerHTML = avail.map(a => `<option value="${esc(a.code)}">${esc(a.label)}</option>`).join('');

        const tutup = () => { row.hidden = true; addBtn.hidden = false; input.value = ''; };

        addBtn.addEventListener('click', () => {
            row.hidden = false;
            addBtn.hidden = true;
            input.value = avail[0] ? avail[0].code : '';
            input.focus();
            input.select();
        });
        if (cancelBtn) cancelBtn.addEventListener('click', tutup);

        const tambah = async () => {
            const code = (input.value || '').trim().toLowerCase();
            if (!code) return;
            if (!/^[a-z]{2,5}$/.test(code)) {
                showNotification('Kode bahasa harus 2–5 huruf (mis. en, ja, ko).', 'error');
                return;
            }
            if (code !== _activeLang) {
                const allowed = await resolveTranslationDraft('menambah bahasa "' + code + '"');
                if (!allowed) return;
            }
            tutup();
            if (!_languages.includes(code)) _languages.push(code);
            _activeLang = code;
            renderTabs();
            await renderTable();   // berkas belum ada → tabel kosong (placeholder = teks sumber)
        };
        if (confirmBtn) confirmBtn.addEventListener('click', tambah);
        input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') { e.preventDefault(); tambah(); }
            if (e.key === 'Escape') { e.preventDefault(); tutup(); }
        });
    }

    async function renderTable() {
        const tableEl = el('trans-table');
        if (!tableEl) return;
        _inputBaseline = null;
        _docOwner = null;
        _sourceRevision = undefined;
        _langRevision = undefined;

        const generasi = ++_docGeneration;
        const novelDimuat = currentlyEditing.novel;
        const chapterDimuat = currentlyEditing.chapter;
        const langDimuat = _activeLang;

        if (!langDimuat) {
            tableEl.innerHTML = '<p class="trans-empty">Pilih atau tambah bahasa untuk mulai menerjemahkan.</p>';
            return;
        }

        tableEl.innerHTML = '<p class="trans-empty">Memuat…</p>';
        const res = await ipcRenderer.invoke('i18n:get-translation', {
            storyTitle: novelDimuat, chapterName: chapterDimuat, lang: langDimuat
        });
        // Respons pemuatan yang sudah dibatalkan tidak memasang apa pun: bukan
        // tabelnya, bukan revisinya, dan bukan baseline bersihnya. Yang paling
        // mahal justru yang terakhir. Revisi milik dokumen lain yang terpasang di
        // sini akan membuat simpan berikutnya lolos gerbang dengan versi berkas
        // yang tidak pernah dibuka penerjemah.
        if (generasi !== _docGeneration) return;
        if (!res || !res.success) {
            _inputBaseline = null;
            tableEl.innerHTML = '<p class="trans-empty trans-error">Gagal memuat: ' + esc(res && res.message) + '</p>';
            return;
        }

        _base = res.base;
        _rows = extractTranslatable(_base);
        const translation = res.translation;

        const parityWarn = (res.parityErrors && res.parityErrors.length)
            ? '<div class="trans-parity-warn">⚠️ File terjemahan ini TIDAK sejajar dengan dasar (di-edit tangan?):<br>• ' +
              res.parityErrors.map(esc).join('<br>• ') +
              '<br><b>Menyimpan dari editor ini akan memperbaikinya</b> (struktur diambil ulang dari dasar).</div>'
            : '';

        const doneCount = _rows.filter(r => { const v = getTransValue(translation, r); return v && v !== r.base; }).length;

        tableEl.innerHTML = parityWarn +
            `<p class="trans-note">${_rows.length} string dapat diterjemahkan · ${doneCount} sudah diisi. ` +
            'Kotak kosong = pakai teks sumber (fallback). Struktur (tipe/jump/kondisi/aset) tetap dari dasar.</p>' +
            // Tabel ini bukan pintu ke overlay. Bila overlay bahasa yang sama ada,
            // reader engine memilih overlay dan berkas legacy cuma dibaca custom player.
            `<p class="trans-note">Tabel ini menyunting berkas legacy script.${esc(_activeLang)}.json. Bila chapter ` +
            'punya overlay untuk bahasa yang sama, player global dan engine-shim memakai overlay itu; berkas ' +
            'legacy tetap dipakai custom player penuh.</p>' +
            '<table class="trans-table"><thead><tr>' +
            '<th class="trans-col-idx">#</th>' +
            '<th>Sumber (script.json)</th>' +
            '<th>Terjemahan</th></tr></thead><tbody id="trans-tbody"></tbody></table>' +
            '<div class="trans-actions">' +
                `<button type="button" id="trans-save-btn" class="trans-save-btn">💾 Simpan Terjemahan (${esc(_activeLang)})</button>` +
                '<button type="button" id="trans-delete-btn" class="trans-danger-btn">🗑 Hapus Bahasa Ini</button>' +
            '</div>';

        const tbody = el('trans-tbody');
        _inputs = [];
        _rows.forEach((row) => {
            const tr = document.createElement('tr');
            const existing = getTransValue(translation, row);
            const val = (existing && existing !== row.base) ? existing : '';
            const inputHTML = row.field === 'text'
                ? `<textarea class="script-input" rows="2" placeholder="${esc(row.base)}">${esc(val)}</textarea>`
                : `<input type="text" class="script-input" placeholder="${esc(row.base)}" value="${esc(val)}">`;
            tr.innerHTML =
                `<td class="trans-col-idx">${row.index}<br><span class="trans-field-label">${esc(FIELD_LABEL[row.field] || row.field)}</span></td>` +
                `<td class="trans-col-src">${esc(row.base)}</td>` +
                '<td class="trans-col-dst"></td>';
            const cell = tr.children[2];
            cell.innerHTML = inputHTML;
            _inputs.push(cell.firstElementChild);
            tbody.appendChild(tr);
        });

        _inputBaseline = inputSnapshot();

        // Dipasang paling akhir, sesudah tabelnya benar-benar berdiri. Selama
        // pemilik dokumen belum terpasang, tombol Simpan menolak dirinya sendiri,
        // dan itu memang jawaban yang benar untuk tabel yang gagal berdiri.
        _sourceRevision = res.sourceRevision;
        _langRevision = res.revision;
        _docOwner = { novel: novelDimuat, chapter: chapterDimuat, lang: langDimuat, generation: generasi };

        el('trans-save-btn').addEventListener('click', simpan);
        el('trans-delete-btn').addEventListener('click', hapusBahasa);
    }

    // ---- Aksi -------------------------------------------------------------

    async function simpan() {
        if (transactionHold()) {
            showNotification(transactionHold(), 'error');
            return false;
        }
        // Guard pelajaran FB18: jangan menulis berkas terjemahan kalau view belum
        // benar-benar memuat chapter ini — "belum termuat" ≠ "memang kosong".
        if (!_activeLang || _loadedChapter !== currentlyEditing.chapter) {
            showNotification('Terjemahan belum termuat untuk chapter ini — buka ulang.', 'error');
            return;
        }
        // Tabel tanpa pemilik berarti pemuatannya gagal atau dibatalkan. Isinya
        // boleh saja terlihat wajar, tapi revisinya tidak ada, dan menyimpan tanpa
        // revisi persis yang dilarang kontraknya.
        if (!_docOwner || _docOwner.novel !== currentlyEditing.novel ||
            _docOwner.chapter !== currentlyEditing.chapter || _docOwner.lang !== _activeLang) {
            showNotification('Tabel terjemahan ini belum terikat pada dokumen yang terbuka. Buka ulang chapter-nya.', 'error');
            return false;
        }
        try {
            const built = buildTranslation(_base, _rows, _inputs);
            // Identitas, revisi, dan isi yang dikirim dibaca SEBELUM await, sama
            // seperti jalur simpan naskah: sesudah IPC selesai, kolom terjemahan
            // dan chapter/bahasa yang terbuka sudah boleh berbeda dari yang barusan
            // ditulis ke disk.
            const baselineDikirim = inputSnapshot();
            const pemilik = _docOwner;
            const novelDikirim = pemilik.novel;
            const chapterDikirim = pemilik.chapter;
            const langDikirim = pemilik.lang;
            const r = await VN.Utils.invokeChecked(ipcRenderer, 'i18n:save-translation', {
                storyTitle: novelDikirim, chapterName: chapterDikirim,
                lang: langDikirim, scriptContent: built,
                // Dua revisi, karena payload ini dirakit dari dua berkas. Tanpa
                // `sourceRevision`, naskah yang teksnya sudah berubah tetap punya
                // struktur yang sejajar, jadi parity meloloskannya dan terjemahan
                // mendarat di baris yang isinya sudah lain.
                baseRevision: _langRevision,
                sourceRevision: _sourceRevision
            });
            showNotification(r.message, 'success');
            // Dua kepemilikan berbeda, jadi dua guard berbeda.
            //
            // Baseline input dan revisi milik satu DOKUMEN + BAHASA + generasi
            // pemuatan. Keduanya dibandingkan dengan isi kolom yang sedang tampil,
            // jadi keduanya hanya sah kalau tabelnya masih tabel yang tadi dikirim.
            const chapterMasihSama = currentlyEditing.novel === novelDikirim &&
                currentlyEditing.chapter === chapterDikirim &&
                _loadedChapter === chapterDikirim;
            if (_dokumenMasih(pemilik)) {
                _inputBaseline = baselineDikirim;
                // Revisi sesudah penulisan, supaya menyimpan dua kali berturut-turut
                // tidak menuntut muat ulang di antaranya. Diperiksa bentuknya: respons
                // yang tidak menyebutkannya tidak boleh menghapus revisi yang sah dan
                // menggantinya dengan `undefined`, karena itu akan dibaca gerbang
                // sebagai "permintaan tanpa revisi" pada simpan berikutnya.
                if (typeof r.revision === 'string') _langRevision = r.revision;
                if (typeof r.sourceRevision === 'string') _sourceRevision = r.sourceRevision;
            }
            // Daftar tab milik CHAPTER, bukan bahasa. Bahasa yang barusan ditulis ke
            // disk memang harus muncul walau penerjemah sudah pindah tab, tapi hanya
            // di chapter yang menerimanya. Tanpa guard ini, save chapter lama menyuntik
            // tab ke chapter yang sekarang terbuka: tabnya mengaku ada terjemahan yang
            // di sini tidak pernah dibuat, dan mengkliknya membuka tabel kosong yang
            // terasa seperti terjemahan hilang.
            if (chapterMasihSama && !_languages.includes(langDikirim)) {
                _languages.push(langDikirim);
                renderTabs();
            }
            return true;
        } catch (error) {
            showNotification('Gagal menyimpan terjemahan: ' + error.message, 'error');
            return false;
        }
    }

    async function hapusBahasa() {
        if (!_activeLang || !_docOwner) return;
        if (transactionHold()) {
            showNotification(transactionHold(), 'error');
            return;
        }

        // Pemilik dan revisinya ditangkap SEBELUM dialog dibuka. Dulu keduanya
        // dibaca sesudah konfirmasi selesai, jadi yang terhapus adalah bahasa yang
        // kebetulan aktif saat pengguna menekan "ya", bukan bahasa yang tertulis
        // di kalimat yang dibacanya.
        const pemilik = _docOwner;
        const revisiDikirim = _langRevision;
        const ok = await showConfirmation(
            `Hapus terjemahan "${pemilik.lang}" untuk chapter "${pemilik.chapter}"? ` +
            `script.${pemilik.lang}.json akan dihapus.`);
        if (!ok) return;

        // Dokumennya boleh sudah berganti selama dialog terbuka. Yang dibatalkan
        // di sini penghapusannya, bukan cuma tampilannya: menghapus berkas atas
        // dasar konfirmasi yang menyebut dokumen lain tidak bisa dibatalkan, dan
        // meminta satu klik konfirmasi lagi jauh lebih murah daripada itu.
        if (!_dokumenMasih(pemilik)) {
            showNotification(
                `Penghapusan dibatalkan: dokumen yang terbuka sudah berganti sejak konfirmasi tadi. ` +
                `Buka lagi "${pemilik.lang}" pada chapter itu kalau memang mau menghapusnya.`, 'error');
            return;
        }

        const r = await ipcRenderer.invoke('i18n:delete-translation', {
            storyTitle: pemilik.novel, chapterName: pemilik.chapter, lang: pemilik.lang,
            // Versi berkas yang benar-benar dibaca tabel ini. Berkas yang sudah
            // berubah di luar editor bukan berkas yang disetujui untuk dihapus.
            baseRevision: revisiDikirim
        });
        showNotification(r.message, r.success ? 'success' : 'error');
        // Tab, pilihan bahasa, dan tabel milik dokumen yang menerima penghapusan
        // ini, bukan milik dokumen yang kebetulan terbuka saat responsnya tiba.
        if (r.success && _dokumenMasih(pemilik)) {
            _languages = _languages.filter(l => l !== pemilik.lang);
            _activeLang = _languages[0] || null;
            renderTabs();
            await renderTable();
        }
    }

    // ---- Integrasi workspace ---------------------------------------------

    window.renderTranslationView = renderView;
    window._translationIsDirty = translationIsDirty;
    window.saveTranslationChanges = simpan;
    window._translationDeleteLanguage = hapusBahasa;
    // Pemilik dokumen yang sedang dipegang tabel, dibaca saja. Handler tab bahasa
    // async dan promise-nya tidak dipegang siapa pun, jadi tanpa ini satu-satunya
    // cara mengetahui pemuatannya sudah selesai adalah menebak lewat timer.
    window._translationDocOwner = () => (_docOwner ? Object.assign({}, _docOwner) : null);
    window._exportTranslationDraft = exportTranslationDraft;
    window.resolveTranslationDraft = resolveTranslationDraft;

    const openBtn = el('open-translation-editor-btn');
    if (openBtn) {
        openBtn.addEventListener('click', () => {
            if (!currentlyEditing.chapter) {
                showNotification('Buka sebuah chapter dulu untuk mengelola terjemahannya.', 'error');
                return;
            }
            switchWorkspaceView('translation');
        });
    }

    const backBtn = el('trans-back-btn');
    if (backBtn) backBtn.addEventListener('click', () => switchWorkspaceView('script'));

    // Tombol hanya bermakna saat ada chapter terbuka — statusnya dibaca dari
    // kenyataan (currentlyEditing.chapter), lewat event yang sudah dipancarkan
    // state.js saat properti itu berubah.
    function syncOpenBtn() {
        if (!openBtn) return;
        openBtn.disabled = !currentlyEditing.chapter;
    }
    if (typeof VN !== 'undefined' && VN.Events) {
        VN.Events.on('editing:chapter', () => {
            syncOpenBtn();
            // Chapter berganti saat view terjemahan terbuka → muat ulang isinya,
            // jangan biarkan menampilkan (dan menyimpan ke) chapter yang salah.
            if (VN.Workspace && VN.Workspace.current === 'translation') renderView();
        });
    }
    syncOpenBtn();

    console.log('[VN TranslationEditor] Module dimuat.');
})();
