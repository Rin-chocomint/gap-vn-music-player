// === editorToolbar.js ===

        // Kumpulkan seluruh isi editor (#script-editor-area) menjadi array data skrip.
        // SATU-SATUNYA serializer kanvas. scriptEditor.js memakainya untuk membawa isi
        // kanvas ke dokumen naskah (scriptDocumentStore.js), dan Simpan, Undo/Redo,
        // penanda kotor, serta cadangan draft membaca potret dokumen itu.
        //
        // Sebelumnya logika ini hanya hidup INLINE di jalur simpan, sementara
        // window.collectScriptDataFromEditor TIDAK PERNAH didefinisikan di codebase.
        // Akibatnya getScriptSnapshot() selalu mengembalikan null sehingga history
        // Undo/Redo script mati total dan scriptIsDirty() selalu false (konfirmasi
        // "belum disimpan" tak pernah muncul, dan _saveAllNovelChanges melewati script).
        //
        // MURNI BACA: tidak menyimpan, tidak menampilkan notifikasi, tidak menyentuh
        // DOM — aman dipanggil sering (snapshot history di-debounce tiap ~280ms).
        /**
         * Kunci entri asli yang TIDAK dimodel UI — supaya ikut tertulis kembali.
         *
         * `phase`/`label` dibangun ULANG dari input headernya (beda dari kartu entri
         * yang sejak FB19 punya baseline). Akibatnya tiap kunci tanpa input dibuang
         * saat disimpan; audit 2026-07-31 membuktikan `spriteSticky`, `audioChannels`,
         * dan `bgmLoopStart` hilang begitu kreator menekan Simpan.
         *
         * Kunci yang DIMODEL sengaja dibuang dari baseline: kalau kreator mengosongkan
         * background atau bgm, nilainya memang harus HILANG — baseline tak boleh
         * menghidupkannya kembali.
         */
        function _sisaTakBermodel(el, dimodel) {
            let dasar;
            try { dasar = JSON.parse(el?.dataset?.rawEntry || '{}'); } catch (e) { return {}; }
            if (!dasar || typeof dasar !== 'object' || Array.isArray(dasar)) return {};
            dimodel.forEach((k) => { delete dasar[k]; });
            return dasar;
        }

        /** Tempelkan kunci tak bermodel TANPA menimpa apa pun yang sudah dikumpulkan UI. */
        function _tempelSisa(obj, sisa) {
            Object.keys(sisa).forEach((k) => { if (!(k in obj)) obj[k] = sisa[k]; });
            return obj;
        }

        function collectScriptDataFromEditor() {
            const newScriptData = [];
            const phaseCards = scriptEditorArea.querySelectorAll('.phase-card');

            phaseCards.forEach(phaseCard => {
                // Pengaman null di seluruh fungsi ini: nilainya identik untuk DOM yang
                // utuh, tapi mencegah lempar-error saat dipanggil di tengah mutasi DOM
                // (snapshot history & cek dirty kini memanggilnya terus-menerus).
                const phaseObject = { type: 'phase', name: (phaseCard.querySelector('.phase-name-input')?.value || '').trim() };

                // --- Logic Background Phase (Image vs Video) ---
                const mediaInput = phaseCard.querySelector('.phase-media-input');
                const mediaValue = mediaInput ? mediaInput.value.trim() : '';

                if (mediaValue) {
                    const ext = mediaValue.split('.').pop().toLowerCase();
                    const isVideo = ['mp4', 'webm', 'mkv', 'avi', 'mov'].includes(ext);

                    if (isVideo) {
                        phaseObject.video = mediaValue;
                    } else {
                        phaseObject.background = mediaValue;
                        const checkedModeRadio = phaseCard.querySelector('.phase-header input[data-key="backgroundMode"]:checked');
                        if (checkedModeRadio) {
                            phaseObject.backgroundMode = checkedModeRadio.value;
                        }
                    }
                }

                const defaultBgm = phaseCard.querySelector('.phase-default-bgm-input')?.value.trim();
                if (defaultBgm) phaseObject.bgm = defaultBgm;

                const phaseHeaderInputs = phaseCard.querySelectorAll('.phase-header .script-input');
                phaseHeaderInputs.forEach(input => {
                    const key = input.dataset.key;
                    // Skip background/video related keys as they are handled above
                    if (['background', 'video', 'backgroundMode', 'media'].includes(key)) return;

                    if (key) {
                        const value = input.value;
                        if (value.trim() !== '' || key.toLowerCase().includes('volume') || key.toLowerCase().includes('pan') || key.toLowerCase().includes('delay')) {
                            if (input.type === 'range' || input.type === 'number') {
                                phaseObject[key] = parseFloat(value);
                            } else if (value.trim() !== '') {
                                phaseObject[key] = value.trim();
                            }
                        }
                    }
                });

                if (phaseCard.querySelector('.is-ending-checkbox')?.checked) {
                    phaseObject.isEnding = true;
                }

                // Simpan transisi keluar fase
                const phaseExitTransition = phaseCard.querySelector('.phase-exit-transition-select')?.value;
                if (phaseExitTransition) {
                    phaseObject.transitionOut = phaseExitTransition;
                }

                // Kunci yang TAK dimodel header ikut dibawa kembali (lihat _sisaTakBermodel).
                const phaseDimodel = ['type', 'name', 'background', 'video', 'backgroundMode',
                    'bgm'];
                // UX-A06: `transitionOut` hanya "dimodel" bila widgetnya benar-benar
                // dirender. Sejak dropdown-nya dicabut (runtime tak pernah menjalankan
                // transisi keluar fase), kunci ini harus jatuh ke baseline supaya nilai
                // lama — termasuk nilai dari extension — terbawa utuh, bukan terhapus.
                if (phaseCard.querySelector('.phase-exit-transition-select')) phaseDimodel.push('transitionOut');
                // Fase pertama legacy tidak menampilkan checkbox ending. Bila raw data
                // memilikinya, jangan masukkan isEnding ke daftar field termodel karena
                // tidak ada widget yang dapat menimpa baseline itu.
                if (phaseCard.querySelector('.is-ending-checkbox')) phaseDimodel.push('isEnding');
                phaseHeaderInputs.forEach((input) => {
                    if (input.dataset.key) phaseDimodel.push(input.dataset.key);
                });
                _tempelSisa(phaseObject, _sisaTakBermodel(phaseCard, phaseDimodel));

                // Header `default` implisit hanya wadah editor bagi script legacy yang
                // dimulai langsung dengan entry; ia bukan node dan tak boleh tercipta
                // hanya karena naskah dibuka lalu disimpan.
                if (phaseCard.dataset.implicitPhase !== 'true') newScriptData.push(phaseObject);

                const processChildren = (children) => {
                    const results = [];
                    children.forEach(element => {
                        if (element.classList.contains('label-group-container')) {
                            const labelName = (element.querySelector('.label-name-input')?.value || '').trim();
                            if (labelName) {
                                const labelObject = { type: 'label', name: labelName };

                                const sceneTransition = element.querySelector('.label-entry-transition-select')?.value;
                                if (sceneTransition) labelObject.transition = sceneTransition;

                                // --- Logic Background Label (Image vs Video) ---
                                const mediaInput = element.querySelector('.label-media-input');
                                const mediaValue = mediaInput ? mediaInput.value.trim() : '';

                                if (mediaValue) {
                                    const ext = mediaValue.split('.').pop().toLowerCase();
                                    const isVideo = ['mp4', 'webm', 'mkv', 'avi', 'mov'].includes(ext);

                                    if (isVideo) {
                                        labelObject.video = mediaValue;
                                    } else {
                                        labelObject.background = mediaValue;
                                        const bgModeInput = element.querySelector('input[data-key="backgroundMode"]:checked');
                                        if (bgModeInput) labelObject.backgroundMode = bgModeInput.value;
                                    }
                                }

                                const headerAssetInputs = element.querySelectorAll('.phase-assets input[data-key]');
                                headerAssetInputs.forEach(input => {
                                    const key = input.dataset.key;
                                    // Skip background/video related keys as they are handled above
                                    if (['background', 'video', 'backgroundMode', 'media'].includes(key)) return;

                                    if (input.type === 'radio' && !input.checked) {
                                        return;
                                    }
                                    const value = input.value.trim();
                                    // Angka disimpan sebagai ANGKA — kolektor phase sudah begitu, label
                                    // belum, sehingga `bgmVolume` dkk berubah jadi string tiap disimpan
                                    // (label shipped memang berisi "1", bekas simpanan lama).
                                    if (input.type === 'range' || input.type === 'number') {
                                        if (value !== '') labelObject[key] = parseFloat(value);
                                    } else if (value) {
                                        labelObject[key] = value;
                                    }
                                });

                                // Simpan transisi keluar label
                                const labelExitTransition = element.querySelector('.label-exit-transition-select')?.value;
                                if (labelExitTransition) {
                                    labelObject.transitionOut = labelExitTransition;
                                }

                                // Kunci tak bermodel ikut dibawa kembali (alasan sama dgn phase).
                                const labelDimodel = ['type', 'name', 'background', 'video',
                                    'backgroundMode'];
                                // UX-A06: keduanya hanya "dimodel" saat widgetnya dirender.
                                // `transitionOut` dicabut (runtime tak menjalankannya untuk
                                // label); `transition` hanya muncul saat label mengganti media
                                // — di luar itu `core.js:908` tak pernah membacanya.
                                if (element.querySelector('.label-exit-transition-select')) labelDimodel.push('transitionOut');
                                if (element.querySelector('.label-entry-transition-select')) labelDimodel.push('transition');
                                headerAssetInputs.forEach((input) => {
                                    if (input.dataset.key) labelDimodel.push(input.dataset.key);
                                });
                                _tempelSisa(labelObject, _sisaTakBermodel(element, labelDimodel));

                                results.push(labelObject);

                                const labelContentEl = element.querySelector('.label-group-content');
                                results.push(...processChildren(labelContentEl ? Array.from(labelContentEl.children) : []));

                                const mainLabelJumpTarget = element.querySelector('.label-jump-target')?.value;
                                if (mainLabelJumpTarget) {
                                    results.push({ type: 'jump', target: mainLabelJumpTarget });
                                } else if (element.nextElementSibling &&
                                    !element.nextElementSibling.classList.contains('label-group-container')) {
                                    // Marker hanya diperlukan bila ada node level-phase
                                    // setelah grup. Pada akhir phase / sebelum label baru,
                                    // batas sudah eksplisit dan menambah jump mengubah data.
                                    results.push({ type: 'jump', target: '##EXIT_LABEL##' });
                                }
                            }
                        } else if (element.classList.contains('sub-label-container')) {
                            const parentLabelName = element.dataset.parentName;
                            const subLabelName = (element.querySelector('.sub-label-name-input')?.value || '').trim();
                            if (parentLabelName && subLabelName) {
                                // Sub-label = `label` biasa di mata engine, jadi ia sah membawa
                                // bgm/background/audioChannels walau UI-nya hanya memodel nama.
                                // Baseline menutup kelas kebocoran yang sama seperti phase/label.
                                const subLabelObject = { type: 'label', name: `${parentLabelName}.${subLabelName}` };
                                _tempelSisa(subLabelObject, _sisaTakBermodel(element, ['type', 'name']));
                                results.push(subLabelObject);
                                const subContentEl = element.querySelector('.sub-label-content');
                                results.push(...processChildren(subContentEl ? Array.from(subContentEl.children) : []));
                                const subLabelJumpTarget = element.querySelector('.sub-label-jump-target')?.value;
                                if (subLabelJumpTarget && subLabelJumpTarget !== '##EXIT_SUB_LABEL##') {
                                    results.push({ type: 'jump', target: subLabelJumpTarget });
                                }
                            }
                        } else if (element.classList.contains('dialogue-entry-card')) {
                            results.push(extractDataFromCard(element));
                        }
                    });
                    return results;
                };

                const phaseContentEl = phaseCard.querySelector('.phase-content');
                const topLevelChildren = phaseContentEl ? Array.from(phaseContentEl.children) : [];
                let processedEntries = processChildren(topLevelChildren);

                newScriptData.push(...processedEntries);

                const phaseJumpTarget = phaseCard.querySelector('.phase-jump-target')?.value;
                if (phaseJumpTarget && !phaseObject.isEnding) {
                    newScriptData.push({ type: 'jump', target: phaseJumpTarget });
                }
            });
            return newScriptData;
        }
        window.collectScriptDataFromEditor = collectScriptDataFromEditor;

        const PESAN_NASKAH_BELUM_TERMUAT = 'Script chapter ini belum termuat di editor, jadi penyimpanan ' +
            'dibatalkan agar naskahmu tidak tertimpa kosong. Buka ulang chapter-nya lalu simpan.';

        async function saveScriptChanges() {
            if (!currentlyEditing.novel || !currentlyEditing.chapter) {
                showNotification('Tidak ada chapter yang dipilih untuk disimpan.', 'error');
                return;
            }
            const transaksiBerjalan = VN.Documents && typeof VN.Documents.transactionHold === 'function'
                ? VN.Documents.transactionHold() : null;
            if (transaksiBerjalan) {
                showNotification(transaksiBerjalan, 'error');
                return false;
            }

            // PENTING (cegah kehilangan data): isi simpanan dikumpulkan dari DOM
            // #script-editor-area. Bila editor TIDAK sedang memegang isi chapter ini
            // (gagal muat, masih memuat, atau area sudah dibersihkan), koleksi menghasilkan
            // [] dan dulu itu tetap ditulis ke disk — menghapus seluruh naskah chapter.
            // Latch di-set hanya setelah render sukses (loadChapterScript), jadi ia
            // membedakan "chapter memang kosong" (boleh disimpan) dari "editor belum
            // memuatnya" (tolak).
            if (window._scriptLoadedChapter !== currentlyEditing.chapter) {
                showNotification(PESAN_NASKAH_BELUM_TERMUAT, 'error');
                return;
            }

            // Ditandai SEBELUM payload dikumpulkan: cadangan draft yang terkirim sampai
            // titik ini isinya paling baru sama dengan payload, jadi boleh diselesaikan
            // begitu save sukses. Yang terkirim sesudahnya bisa memuat ketikan selama
            // save dan harus tetap hidup (scriptDraftRecovery.js).
            const draftMark = typeof window._scriptDraftBeforeSave === 'function'
                ? window._scriptDraftBeforeSave()
                : null;
            // Potret dokumen naskah, diambil SEBELUM await: generasi, revision, dan isi
            // yang dikirim. Ketikan yang belum masuk dokumen ikut lebih dulu, jadi
            // payload tidak tertinggal satu ketikan walau jeda history belum lewat.
            // Sesudah IPC selesai, isi editor dan chapter yang terbuka sudah boleh
            // berbeda dari potret ini.
            const potret = typeof window._captureScriptDocument === 'function'
                ? window._captureScriptDocument()
                : null;
            if (!potret) {
                showNotification(PESAN_NASKAH_BELUM_TERMUAT, 'error');
                return;
            }
            const newScriptData = potret.content;
            // Revisi DISK (sha256 script.json yang dibaca editor), untuk gerbang tulis.
            // Bukan potret.revision: itu penghitung isi editor, tidak dikenal main.
            const revisiDasar = window._scriptDiskRevision;

            saveScriptBtn.textContent = 'Menyimpan...';
            saveScriptBtn.disabled = true;
            try {
                console.log("Data yang akan disimpan:", JSON.stringify(newScriptData, null, 2));
                // Handler menangkap error filesystem dan mengembalikan
                // `{ success:false }` (bukan me-reject Promise). Wajib lewat helper
                // checked supaya jalur sukses di bawah tidak dijalankan saat disk gagal.
                const result = await VN.Utils.invokeChecked(ipcRenderer, 'save-script-content', {
                    storyTitle: currentlyEditing.novel,
                    chapterName: currentlyEditing.chapter,
                    scriptContent: newScriptData,
                    // Versi berkas yang dibaca editor saat chapter ini dimuat. Backend
                    // menolak menulis kalau isi di disk sudah bukan versi itu lagi,
                    // sehingga suntingan dari luar editor (jendela kedua, editor teks,
                    // pindah branch, atau perbaikan manual atas naskah rusak) tidak
                    // tertimpa oleh payload yang lahir sebelum perubahan itu.
                    baseRevision: revisiDasar
                });
                showNotification(result.message, 'success');

                // Tandai script "bersih" agar konfirmasi saat Back akurat.
                //
                // Yang bersih adalah POTRET yang tadi dikirim, bukan isi editor saat
                // IPC selesai. Ketikan yang masuk selama save berlangsung tidak boleh
                // ikut tercap bersih padahal disk masih berisi versi sebelumnya.
                // Rusaknya diam: tidak ada error, cuma konfirmasi "belum disimpan" yang
                // berhenti muncul untuk perubahan yang memang belum tersimpan.
                //
                // Generasinya ikut diperiksa dokumen. Kalau kreator pindah chapter atau
                // memuat ulang chapter yang sama selagi save menggantung, dokumen di
                // editor bukan lagi milik potret ini. Yang benar dalam kasus itu adalah
                // tidak melakukan apa-apa: dokumen barunya sudah punya baseline
                // sendiri dari pemuatannya.
                if (typeof window._markScriptDocumentSaved === 'function' &&
                    window._markScriptDocumentSaved(potret)) {
                    // Versi berkas sesudah penulisan, supaya menyimpan dua kali berturut-turut
                    // tidak menuntut muat ulang di antaranya. Ikut dipagari guard yang sama:
                    // kalau dokumennya sudah berganti, revisi ini milik chapter yang lain.
                    if (result && result.revision) window._scriptDiskRevision = result.revision;
                    // Save gagal tidak pernah sampai ke sini, jadi draft-nya tetap hidup.
                    if (draftMark && typeof window._scriptDraftAfterSave === 'function') {
                        window._scriptDraftAfterSave(draftMark, {
                            baseRevision: revisiDasar,
                            savedRevision: result && result.revision
                        });
                    }
                }

                // Sprint 4: Jalankan lint ringan setelah save berhasil
                _lintScriptData(newScriptData);
                return true;
            } catch (error) {
                showNotification('Gagal menyimpan: ' + error.message, 'error');
                console.error("Error saat menyimpan skrip:", error);
                return false;
            } finally {
                saveScriptBtn.textContent = 'Simpan Perubahan';
                saveScriptBtn.disabled = false;
            }
        }
        // Ekspor eksplisit untuk orkestrasi lintas-file dan regression test. Classic
        // script sebelumnya mengandalkan implicit global function binding.
        window.saveScriptChanges = saveScriptChanges;

        // ==========================================
        // SPRINT 4: LINT RINGAN SAAT SAVE
        // Validasi non-blocking — hanya informatif
        // ==========================================

        // Aturan pencarian simbol dan penyelesaian target milik engine, dan lint
        // harus memakai aturan yang sama persis dengan yang dijalankan runtime.
        // Dimuat lazy dan di-cache, pola yang sama dengan entryEditorCard memuat
        // story-carry.js.

        async function _lintScriptData(scriptData) {
            const lintResults = [];

            // Konteks label/phase per entri. Ini BUKAN resolusi target, melainkan
            // "entri ini berada di dalam blok apa", dan itu tetap urusan lint karena
            // dipakai untuk orphan label sekaligus untuk menyebut lokasi di pesannya.
            const labelEntryCount = {};  // label → jumlah entry di dalamnya
            const labelNames = new Set();
            const containerByIndex = [];

            let currentContainer = null;

            scriptData.forEach((entry, idx) => {
                containerByIndex[idx] = currentContainer;
                if (!entry || typeof entry !== 'object') return;
                if (entry.type === 'phase' || entry.type === 'label') {
                    if (entry.type === 'label') labelNames.add(entry.name);
                    currentContainer = entry.name;
                    containerByIndex[idx] = entry.name;
                    labelEntryCount[entry.name] = 0;
                } else if (entry.type !== 'jump') {
                    // jump sendiri tidak dihitung sebagai entri konten
                    if (currentContainer && labelEntryCount[currentContainer] !== undefined) {
                        labelEntryCount[currentContainer]++;
                    }
                }
            });

            // 1. Orphan labels — label tanpa entry di dalamnya
            Object.entries(labelEntryCount).forEach(([name, count]) => {
                if (count === 0 && labelNames.has(name)) {
                    lintResults.push({ type: 'warning', text: `Label "${name}" tidak memiliki entri di dalamnya (orphan label).` });
                }
            });

            // 2 dan 3. Tujuan navigasi.
            //
            // Seluruh keputusannya diserahkan ke story-navigation.js, satu-satunya
            // tempat aturannya ditulis. Dulu lint punya salinan aturannya sendiri,
            // dan salinan selalu ketinggalan: yang paling mahal adalah error palsu,
            // karena kreator yang tiap kali menyimpan melihat error yang ternyata
            // bohong akan berhenti membaca panel ini, dan error sungguhan ikut
            // tenggelam bersamanya.
            //
            // Target dinamis (targetVar/targetConcat) TIDAK dilaporkan hilang: tujuannya
            // memang baru ada saat dijalankan. Fallback statis di baliknya tetap
            // diperiksa, karena core memakainya begitu variabelnya kosong.
            const nav = VN.storyNavigation();
            if (nav) {
                const analisis = nav.collectReferences(scriptData);
                const lokasi = (idx) => containerByIndex[idx] || 'unknown';

                analisis.symbols.duplicates.forEach(dup => {
                    lintResults.push({
                        type: 'error',
                        text: `${dup.kind === 'label' ? 'Label' : 'Fase'} "${dup.name}" dideklarasikan ` +
                            `${dup.indexes.length} kali (entri #${dup.indexes.join(', #')}). ` +
                            `Tujuan yang menyebut nama itu tidak dapat dipastikan yang mana.`
                    });
                });

                // Apa yang salah dan seberapa parah ditentukan layanan lewat
                // classifyReference(); yang dikerjakan di sini cuma kalimatnya,
                // karena hanya lint yang tahu nama blok dan teks opsinya. Menilai
                // sendiri di sini berarti aturannya punya dua salinan lagi, dan
                // koreksi di layanan akan berhenti sebelum sampai ke kreator.
                analisis.references.forEach(ref => {
                    const vonis = nav.classifyReference(ref);
                    if (!vonis) return;

                    const entri = scriptData[ref.entryIndex] || {};
                    const opsi = ref.optionIndex !== null && Array.isArray(entri.choices)
                        ? entri.choices[ref.optionIndex] : null;
                    let text;

                    if (vonis.code === 'TUJUAN_HILANG') {
                        text = opsi
                            ? `Pilihan "${opsi.text}" menuju target "${ref.resolution.target}" yang tidak ditemukan (dari ${lokasi(ref.entryIndex)}).`
                            : `Jump target "${ref.resolution.target}" tidak ditemukan (dari ${lokasi(ref.entryIndex)}).`;
                    } else if (vonis.code === 'TUJUAN_AMBIGU') {
                        text = `Target "${ref.resolution.target}" pada entri #${ref.entryIndex} menunjuk ` +
                            `lebih dari satu tujuan (entri #${ref.resolution.matches.map(m => m.index).join(', #')}).`;
                    } else if (vonis.code === 'PERINTAH_KHUSUS_TIDAK_DIKENAL') {
                        text = `"${ref.resolution.special}" pada entri #${ref.entryIndex} bukan perintah yang ` +
                            `dikenal dan bukan nama label atau fase mana pun. Saat dimainkan, cerita ` +
                            `melanjutkan ke baris berikutnya tanpa pesan apa pun.`;
                    } else {
                        text = `Entri #${ref.entryIndex} (${ref.field}) mempunyai tujuan yang bentuknya bukan teks.`;
                    }

                    lintResults.push({ type: vonis.severity === 'error' ? 'error' : 'warning', text });
                });
            }

            // 4. Duplikat menu button di hub (jika hubConfig tersedia)
            if (window.hubConfig && window.hubConfig.menu && window.hubConfig.menu.items) {
                const menuLabels = window.hubConfig.menu.items.map(item => item.label?.trim().toLowerCase()).filter(Boolean);
                const seen = new Set();
                menuLabels.forEach(label => {
                    if (seen.has(label)) {
                        lintResults.push({ type: 'warning', text: `Menu hub memiliki tombol duplikat: "${label}".` });
                    }
                    seen.add(label);
                });
            }

            // 5. Aset hilang (sprite/background/bgm/sfx/voice) — cek main process,
            // referensi aset yang salah ketik/hilang sebelumnya gagal diam-diam saat dimainkan.
            try {
                const assetResult = await ipcRenderer.invoke('lint-novel-assets', {
                    storyTitle: currentlyEditing.novel,
                    chapter: currentlyEditing.chapter,
                    scriptData
                });
                if (assetResult && assetResult.success && assetResult.missing.length > 0) {
                    assetResult.missing.forEach(m => {
                        lintResults.push({
                            type: 'warning',
                            text: `Entri #${m.index} (${m.entryType}): aset "${m.field}" tidak ditemukan → "${m.value}".`
                        });
                    });
                }
            } catch (e) {
                console.warn('[Lint] Gagal menjalankan lint aset:', e);
            }

            // Tampilkan hasil lint
            if (lintResults.length > 0) {
                _showLintResults(lintResults);
            }
        }

        function _showLintResults(results) {
            const errorCount = results.filter(r => r.type === 'error').length;
            const warningCount = results.filter(r => r.type === 'warning').length;
            const infoCount = results.filter(r => r.type === 'info').length;

            let summary = '📋 Lint: ';
            const parts = [];
            if (errorCount > 0) parts.push(`${errorCount} error`);
            if (warningCount > 0) parts.push(`${warningCount} peringatan`);
            if (infoCount > 0) parts.push(`${infoCount} info`);
            summary += parts.join(', ');

            // Buat detail HTML untuk toast
            let detailText = results.map(r => {
                const icon = r.type === 'error' ? '❌' : r.type === 'warning' ? '⚠️' : 'ℹ️';
                return `${icon} ${r.text}`;
            }).join('\n');

            // Tampilkan sebagai toast dengan detail
            VN.Toast.show(summary, {
                type: errorCount > 0 ? 'error' : 'warning',
                duration: 8000,
                actions: [{
                    label: 'Lihat Detail',
                    onClick: function() {
                        _showLintPanel(results);
                    }
                }]
            });

            console.log('[Lint]', summary);
            results.forEach(r => console.log(`  [${r.type}] ${r.text}`));
        }

        function _showLintPanel(results) {
            // Hapus panel sebelumnya jika ada
            const existing = document.getElementById('lint-results-panel');
            if (existing) existing.remove();

            const panel = document.createElement('div');
            panel.id = 'lint-results-panel';
            panel.className = 'lint-results-panel';

            const errorCount = results.filter(r => r.type === 'error').length;
            const warningCount = results.filter(r => r.type === 'warning').length;

            panel.innerHTML = `
                <div class="lint-results-header" onclick="this.nextElementSibling.style.display = this.nextElementSibling.style.display === 'none' ? 'block' : 'none'">
                    <span class="lint-results-title">
                        📋 Hasil Lint — ${errorCount} error, ${warningCount} peringatan
                    </span>
                    <span style="color: #666; font-size: 0.8em;">klik untuk buka/tutup</span>
                </div>
                <div class="lint-results-body">
                    ${results.map(r => `
                        <div class="lint-item lint-${r.type}">
                            <span class="lint-item-icon">${r.type === 'error' ? '❌' : r.type === 'warning' ? '⚠️' : 'ℹ️'}</span>
                            <span>${r.text}</span>
                        </div>
                    `).join('')}
                </div>
            `;

            // Sisipkan panel di bawah save button
            const saveBtn = document.getElementById('save-script-btn');
            if (saveBtn && saveBtn.parentElement) {
                saveBtn.parentElement.insertAdjacentElement('afterend', panel);
            } else {
                // Fallback: tampilkan di workspace controls bar
                const controlsBar = document.getElementById('workspace-controls-bar');
                if (controlsBar) controlsBar.appendChild(panel);
            }
        }

        // Masalah yang dilaporkan BACKEND saat script.json dibaca, bukan hasil lint
        // di berkas ini. Perlu tempat sendiri karena sebagian di antaranya tidak
        // punya kartu di editor sama sekali: syarat yang tidak terbaca dibuang oleh
        // normalisasi sebelum kartunya dibuat, jadi kreator tidak akan pernah melihat
        // syarat itu ada, dan tidak akan tahu ia hilang sampai naskahnya disimpan
        // ulang dan alurnya berubah.
        window.showBackendScriptIssues = function (issues) {
            if (!Array.isArray(issues) || issues.length === 0) return;
            _showLintResults(issues.map(function (masalah) {
                return {
                    type: masalah.severity === 'error' ? 'error' : 'warning',
                    text: masalah.message
                };
            }));
        };

        // Hapus lint panel — dipanggil saat ganti novel atau ganti chapter
        window.clearLintPanel = function() {
            document.getElementById('lint-results-panel')?.remove();
        };
