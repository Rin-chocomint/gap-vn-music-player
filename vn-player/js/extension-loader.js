/**
 * VN Player — Extension Loader
 * Menangani pemuatan CSS theme cascade dan JS extensions secara dinamis.
 * 
 * ============================================================
 * URUTAN CASCADE KANONIK (audit B1/B2) — SATU-SATUNYA acuan.
 * Specificity semuanya setara (:root / selector elemen), jadi
 * yang MENANG = yang dimuat PALING BELAKANG.
 *
 *   1. css/variables.css               baseline engine
 *   2. css/*.css + dialogue-variants   modul engine
 *   3. themes/default/theme.css        <link> statis di player.html
 *   4. <novel>/novel-font.css          font global novel  ← loadCSSCascade()
 *   5. <novel>/theme.css               milik kreator      ← loadCSSCascade()
 *   6. <chapter>/theme.css             milik kreator      ← loadCSSCascade()  ★MENANG
 *
 *   Lapisan 4 (2026-08-23) dibuat editor dari Profil Novel > Tampilan; ia
 *   menyetel `--vn-novel-font` lalu meng-alias `--vn-font-family` ke sana.
 *   Letaknya SENGAJA di depan theme.css kreator: font yang ditulis tangan di
 *   theme.css harus menang atas pilihan dropdown. Berkas yang sama juga
 *   ditautkan `hub.html`, jadi Hub dan Player memakai satu sumber font.
 *   `replace-novel` TIDAK melewatinya — itu aturan tentang theme, bukan font.
 *
 *   Pengecualian eksplisit: theme.css chapter bertanda
 *   `@vn-theme-cascade: replace-novel` melewati lapisan 5. Baseline engine tetap
 *   dimuat. Ini membuat template Default per-chapter benar-benar bisa mengganti
 *   template struktural di novel, bukan menjadi stylesheet kosong di atasnya.
 *
 * ★ N5 (2026-07-31): DUA lapisan dicabut dari daftar ini — `themes/<tema>` yang
 *   dipilih lewat `playerProfile.playerTheme`, dan `profile.customCSS` yang dulu
 *   menang atas segalanya. Keduanya bernilai di JSON, tak terlihat di pohon
 *   berkas, dan sejak D3/D4 TAK PUNYA PINTU UI mana pun — kreator tak bisa
 *   mengubahnya, tapi runtime tetap menurutinya. Isinya dimaterialisasi ke
 *   lapisan 4/5 (`tools/materialisasi-tema-n5.js`).
 *
 *   Akibatnya yang MENANG sekarang selalu berupa BERKAS yang bisa dibuka kreator.
 *   Tak ada lagi "lapisan yang tak kutulis dan tak bisa kulihat".
 * ============================================================
 *
 * JS Extension Loading:
 *   - Novel-level: ../../extensions/*.js (relatif dari chapter/index.html)
 *   - Chapter-level: extensions/*.js (relatif dari chapter/)
 * 
 * Struktur folder novel:
 *   aset/game/visual_novels/{novelTitle}/
 *   ├── theme.css          ← Novel-level theme
 *   ├── extensions/        ← Novel-level JS extensions
 *   │   └── custom-transition.js
 *   └── {chapterName}/
 *       ├── index.html      ← Player (copy dari template)
 *       ├── script.json
 *       ├── theme.css        ← Chapter-level theme override
 *       └── extensions/      ← Chapter-level JS extensions
 *           └── chapter-effect.js
 */

const VNExtensionLoader = (() => {
    // Player global terisolasi (VN-06 C2) tidak punya Node. Penemuan extension,
    // pemeriksaan manifest dan scan, serta resolusi cascade CSS dikerjakan main;
    // dokumen menerima hasilnya bersama context (`extensions`, `css`) berupa data
    // dan URL `vn-player://`. Persetujuan izin tetap ditanya main lewat operasi
    // bernama. Sisanya (record, SDK, init, state, pembongkaran) sama untuk dua jalur.
    const isolated = typeof VNEnginePort !== 'undefined' && VNEnginePort.isolated === true;
    const path = isolated ? null : require('path');
    const fs = isolated ? null : require('fs');
    const { ipcRenderer } = (typeof VNEnginePort !== 'undefined') ? VNEnginePort : require('electron');

    // Deteksi path folder saat ini (chapter folder) dan novel folder
    let chapterDir = '';
    let novelDir = '';
    let isPlayerContext = false;

    // Extension yang diblokir pada boot terakhir. Yang berhasil dimuat dibaca dari
    // record yang masih aktif (getLoadedExtensions), supaya extension yang sudah
    // dibongkar tidak tetap terdaftar sebagai "dimuat".
    let blockedExtensions = [];

    // ------------------------------------------------------------------
    // GENERASI BOOT
    // ------------------------------------------------------------------
    // Tiap loadAll() membuka generasi baru dan mencabut hak semua pekerjaan async
    // generasi sebelumnya: hasil validasi dan scan, jawaban dialog persetujuan,
    // script yang baru selesai dimuat, init yang baru resolve. Tanpa ini jawaban
    // telat untuk chapter LAMA (preview Live yang ganti chapter di webview yang
    // sama) ikut memuat extension ke boot yang baru, dan registrasinya menumpuk
    // tanpa pemilik.
    let generation = 0;
    let cancelGeneration = null;
    const CANCELLED = Object.freeze({ cancelled: true });
    // Penanda dokumen untuk query <script>. Generasi mulai lagi dari 1 di tiap
    // dokumen, termasuk dokumen baru hasil Coba Lagi, jadi generasi saja akan
    // mengulang URL percobaan yang gagal dan berisiko dijawab salinan lama dari
    // cache renderer, bukan isi berkas yang sudah dibetulkan kreator.
    const DOCUMENT_STAMP = Date.now().toString(36);

    // Batas init async milik SDK (VNExtension.define). Yang dibatasi cuma kode
    // extension sendiri, bukan dialog persetujuan atau scan: pemain boleh membaca
    // dialog selama apa pun, dan cerita tetap tertahan selama itu. Lewat batas ini
    // boot GAGAL, bukan lanjut; extension yang tak pernah selesai bersiap tidak
    // boleh diam-diam dianggap siap.
    const INIT_TIMEOUT_MS = 15000;

    function step(ctx, promise) {
        return Promise.race([Promise.resolve(promise), ctx.cancelled]).then((value) => {
            if (value === CANCELLED || !ctx.isCurrent()) throw CANCELLED;
            return value;
        });
    }

    function messageOf(error) {
        return (error && error.message) ? String(error.message) : String(error);
    }

    function isThenable(value) {
        return value !== null && (typeof value === 'object' || typeof value === 'function') &&
            typeof value.then === 'function';
    }

    // ------------------------------------------------------------------
    // KEPEMILIKAN: registrasi, listener, dan pembersih milik satu extension
    // ------------------------------------------------------------------
    let records = [];                       // extension generasi aktif, urut muat
    let cssLinks = [];                      // <link> cascade yang dipasang loader
    const scriptOwners = new WeakMap();     // <script> extension -> record pemiliknya
    let activeRecord = null;                // record yang sedang menjalankan kode lewat SDK

    // `document.currentScript` menunjuk <script> yang SEDANG dieksekusi, jadi
    // registrasi di top-level berkas extension dikenali pemiliknya tanpa extension
    // perlu menyebut dirinya, termasuk berkas legacy yang tak tahu soal SDK.
    // Callback yang jalan belakangan (timer, sesudah await) tidak punya
    // currentScript dan jatuh ke milik halaman: registrasi semacam itu harus lewat
    // handle SDK supaya ikut dibongkar. Record yang sudah dibongkar menjawab false,
    // dan registry/bus menolak registrasinya.
    function resolveOwner() {
        if (activeRecord) return activeRecord.active ? activeRecord.id : false;
        const script = (typeof document !== 'undefined') ? document.currentScript : null;
        const record = script ? scriptOwners.get(script) : null;
        if (!record) return null;
        return record.active ? record.id : false;
    }
    if (typeof VNRegistry !== 'undefined' && VNRegistry.setOwnerResolver) VNRegistry.setOwnerResolver(resolveOwner);
    if (typeof VNBus !== 'undefined' && VNBus.setOwnerResolver) VNBus.setOwnerResolver(resolveOwner);

    // Identitas record ikut terbawa walau record-nya sudah tidak aktif, dan itu
    // disengaja. Pembersih jalan SESUDAH record ditandai dibongkar; kalau record
    // tak aktif disamakan dengan "tanpa pemilik", VNRegistry.register di dalam
    // dispose() jatuh ke milik halaman dan bertahan selamanya. Dengan identitasnya
    // tetap terbawa, resolveOwner menjawab false dan registrasinya ditolak.
    function runAs(record, fn) {
        const previous = activeRecord;
        activeRecord = record;
        try {
            return fn();
        } finally {
            activeRecord = previous;
        }
    }

    function createRecord(ctx, source, name, version, legacy, permissions) {
        const record = {
            id: source.scope + ':' + name + '#' + ctx.generation,
            name,
            version: version || '?',
            label: source.label,
            scope: source.scope,
            legacy: !!legacy,
            permissions: permissions || [],
            files: [],
            scripts: [],
            definitions: [],
            disposers: [],
            listeners: [],
            // Deklarasi state lewat define({ state }); bagian 10 kontrak.
            states: [],
            active: true,
            handle: null
        };
        record.handle = createHandle(record);
        records.push(record);
        return record;
    }

    /**
     * Handle SDK untuk satu extension. Semua yang didaftarkan lewat sini tercatat
     * milik extension itu dan dicabut saat ia dibongkar. Sesudah dibongkar, handle
     * yang masih dipegang kode async lama menjadi diam.
     */
    function createHandle(record) {
        function alive(what) {
            if (record.active) return true;
            console.warn(`[ExtLoader] ${what} dari extension "${record.name}" diabaikan: extension ini sudah dibongkar.`);
            return false;
        }
        return Object.freeze({
            id: record.id,
            name: record.name,
            version: record.version,
            scope: record.scope,
            legacy: record.legacy,
            isActive: () => record.active,
            registry: Object.freeze({
                register(namespace, name, handler, meta) {
                    if (alive('Registrasi')) runAs(record, () => VNRegistry.register(namespace, name, handler, meta));
                },
                registerHook(point, handler, priority) {
                    if (alive('Registrasi hook')) runAs(record, () => VNRegistry.registerHook(point, handler, priority));
                }
            }),
            bus: Object.freeze({
                on(event, callback) {
                    if (alive('Listener bus')) runAs(record, () => VNBus.on(event, callback));
                },
                once(event, callback) {
                    if (alive('Listener bus')) runAs(record, () => VNBus.once(event, callback));
                },
                off(event, callback) {
                    VNBus.off(event, callback);
                },
                emit(event, ...args) {
                    if (alive('Emit bus')) VNBus.emit(event, ...args);
                }
            }),
            /** addEventListener yang dilepas otomatis saat extension dibongkar. */
            listen(target, type, handler, options) {
                if (!alive('Listener') || !target || typeof target.addEventListener !== 'function') return () => {};
                target.addEventListener(type, handler, options);
                const item = { target, type, handler, options };
                record.listeners.push(item);
                return () => {
                    const i = record.listeners.indexOf(item);
                    if (i < 0) return;
                    record.listeners.splice(i, 1);
                    target.removeEventListener(type, handler, options);
                };
            },
            /** Pembersih tambahan; dijalankan sekali, urut terbalik, saat dibongkar. */
            onDispose(fn) {
                if (typeof fn !== 'function') return;
                // Didaftarkan sesudah dibongkar (kode async lama): jalankan sekarang,
                // jangan disimpan untuk pembongkaran yang tak akan datang lagi.
                if (!record.active) { runDisposer(record, fn); return; }
                record.disposers.push(fn);
            }
        });
    }

    // Pembersih jalan atas nama record yang sedang dibongkar (lihat runAs):
    // registrasi baru dari dalamnya ditolak, bukan menjadi milik halaman. Lapisan
    // yang dulu ditimpa extension ini muncul lagi sendiri lewat removeOwner, jadi
    // pembersih tidak perlu, dan tidak bisa, mendaftarkan ulang apa pun.
    function runDisposer(record, fn) {
        try {
            const result = runAs(record, fn);
            if (isThenable(result)) {
                Promise.resolve(result).catch((e) => console.error(`[ExtLoader] Pembersih async "${record.name}" gagal:`, e));
            }
        } catch (e) {
            console.error(`[ExtLoader] Pembersih "${record.name}" melempar error; pembersih lain tetap jalan:`, e);
        }
    }

    /**
     * Bongkar satu extension: pembersih miliknya (urut terbalik), listener yang
     * dipasang lewat handle, lalu registry dan bus atas namanya. Idempoten.
     *
     * Yang TIDAK dibongkar dari sini: timer, listener DOM/IPC, node, dan state
     * global yang dibuat extension langsung tanpa handle. Engine tak pernah
     * melihatnya, jadi tak ada yang bisa dijanjikan.
     */
    function disposeRecord(record, reason) {
        if (!record.active) return false;
        record.active = false;
        record.disposers.splice(0).reverse().forEach((fn) => runDisposer(record, fn));
        record.listeners.splice(0).forEach(({ target, type, handler, options }) => {
            try { target.removeEventListener(type, handler, options); } catch (e) { /* target sudah hilang */ }
        });
        if (typeof VNRegistry !== 'undefined' && VNRegistry.removeOwner) VNRegistry.removeOwner(record.id);
        if (typeof VNBus !== 'undefined' && VNBus.removeOwner) VNBus.removeOwner(record.id);
        // Mencabut <script> tidak membatalkan apa yang sudah ia jalankan; ini cuma
        // supaya dokumen tidak menimbun tag dari percobaan yang sudah lewat.
        record.scripts.splice(0).forEach((script) => { try { script.remove(); } catch (e) { /* abaikan */ } });
        console.log(`[ExtLoader] Dibongkar: ${record.name} (${reason}).`);
        return true;
    }

    function disposeRecords(reason) {
        const list = records;
        records = [];
        let count = 0;
        // Terbalik dari urutan muat: yang dimuat belakangan bisa bergantung pada
        // yang lebih dulu, tidak sebaliknya.
        for (let i = list.length - 1; i >= 0; i--) {
            if (disposeRecord(list[i], reason)) count++;
        }
        return count;
    }

    // ------------------------------------------------------------------
    // KEGAGALAN BOOT
    // ------------------------------------------------------------------
    // Kebijakan bawaan: SEMUA extension di folder extensions/ dianggap dibutuhkan
    // chapter ini. Tidak ada penanda opsional, dan naskah memanggil command
    // extension tanpa deklarasi ketergantungan; extension yang dilewati diam-diam
    // berarti command-nya kelak "tidak terdaftar" dan barisnya ikut terlewat. Jadi
    // kegagalan dikumpulkan, boot berhenti, dan pemain yang memutuskan.
    function failure(source, name, file, kind, reason, extra) {
        return Object.assign({ kind, scope: source.scope, label: source.label, name, file, reason }, extra || {});
    }

    function addFailure(ctx, item) {
        ctx.failures.push(item);
        console.error(`[ExtLoader] ✗ ${item.label} "${item.name}": ${item.reason}`);
    }

    function failRecord(ctx, record, file, error) {
        addFailure(ctx, {
            kind: (error && error.bootKind) || 'unexpected',
            scope: record.scope,
            label: record.label,
            name: record.name,
            file,
            reason: messageOf(error)
        });
        VNBus.emit('extension:js-error', { label: record.label, file, error: messageOf(error) });
        disposeRecord(record, 'gagal disiapkan');
        records = records.filter((r) => r !== record);
    }

    function bootError(kind, message, cause) {
        return Object.assign(new Error(message), { bootKind: kind, cause });
    }

    function missingDeclaredFiles(dir, manifest) {
        if (!manifest || typeof manifest !== 'object') return [];
        const declared = [manifest.main].concat(Array.isArray(manifest.files) ? manifest.files : []);
        return declared.filter((f) => typeof f === 'string' && f &&
            !f.includes('..') && !path.isAbsolute(f) && !fs.existsSync(path.join(dir, f)));
    }

    /**
     * Inisialisasi path berdasarkan chapter context dari IPC (Opsi B).
     * Dipanggil setelah VNState.state.basePath diisi oleh init.js.
     */
    function init() {
        if (isolated) {
            // Penanda konteks novel (novel-meta.json ada) diperiksa main. Nama folder
            // dicatat untuk getPathInfo(); path berkas memang tidak pernah ada di sini.
            const context = VNEnginePort.context();
            isPlayerContext = !!(context && context.novelContext);
            novelDir = context ? context.storyTitle : '';
            chapterDir = context ? context.chapter : '';
            if (!isPlayerContext) console.log('[ExtLoader] novel-meta.json tidak ditemukan (menurut main). Extension loading dilewati.');
            return;
        }
        try {
            const { state } = VNState;

            // Opsi B: path diambil dari IPC context, bukan window.location
            if (state.basePath) {
                chapterDir = state.basePath;
                novelDir = state.novelPath || path.dirname(chapterDir);
                
                // Validasi: cek novel-meta.json
                const metaPath = path.join(novelDir, 'novel-meta.json');
                isPlayerContext = fs.existsSync(metaPath);
                
                if (isPlayerContext) {
                    console.log(`[ExtLoader] Konteks terdeteksi — Novel: ${path.basename(novelDir)}, Chapter: ${path.basename(chapterDir)}`);
                } else {
                    console.log('[ExtLoader] novel-meta.json tidak ditemukan. Extension loading dilewati.');
                }
            } else {
                // Preview mode: tidak ada chapter context
                console.log('[ExtLoader] Tidak ada chapter context (preview mode). Extension loading dilewati.');
                isPlayerContext = false;
            }
        } catch (e) {
            console.warn('[ExtLoader] Gagal mendeteksi path:', e.message);
            isPlayerContext = false;
        }
    }

    /**
     * Load CSS cascade efektif dari resolver main: novel → chapter, atau hanya
     * chapter ketika marker replacement aktif.
     * File CSS di-inject sebagai <link> di <head>, setelah default theme.
     *
     * B3 (audit): file yang TIDAK ada dilewati — itu normal (theme.css opsional).
     * Yang dulu hilang adalah VISIBILITAS-nya: kreator tak pernah tahu file-nya
     * terbaca atau tidak. Sekarang seluruh hasil resolusi dilaporkan sekali.
     */
    async function loadCSSCascade(ctx) {
        if (!isPlayerContext) return;

        let cssFiles;
        let cascadeMode = 'inherit';
        if (isolated) {
            // Urutan dan aturan replace-novel sudah diterapkan main dengan resolver
            // yang sama; yang datang cuma lapisan yang ADA, sebagai URL.
            const css = (VNEnginePort.context() || {}).css || {};
            cascadeMode = css.cascadeMode || 'inherit';
            cssFiles = (css.layers || []).map((layer) => ({ label: layer.label, href: layer.href || null }));
        } else {
            try {
                // Satu resolver untuk runtime, preview editor, dan custom player.
                // Ini membuat marker replacement punya arti yang sama di semua jalur.
                const css = await step(ctx, ipcRenderer.invoke('vn-engine:resolve-effective-css', {
                    storyTitle: path.basename(novelDir),
                    // `path.basename(chapterDir)` merusak identitas SideStories/<nama>.
                    // Relatif ke novel mempertahankan bentuk canonical dua komponen.
                    chapter: path.relative(novelDir, chapterDir).replace(/\\/g, '/')
                }));
                cascadeMode = (css && css.cascadeMode) || 'inherit';
                cssFiles = [
                    { label: 'Novel Theme', href: css && css.novelUrl },
                    { label: 'Chapter Theme', href: css && css.chapterUrl }
                ];
            } catch (e) {
                if (e === CANCELLED) throw e;
                // Host lama/tanpa handler tetap dapat bermain lewat perilaku historis.
                // Jangan menebak replace saat resolver gagal: itu berisiko menghilangkan
                // gaya novel secara senyap.
                console.warn('[ExtLoader] Resolver cascade tidak tersedia; memakai inherit:', e.message);
                cssFiles = [
                    { label: 'Novel Theme', path: path.join(novelDir, 'theme.css') },
                    { label: 'Chapter Theme', path: path.join(chapterDir, 'theme.css') }
                ];
            }

            // Font global novel: SELALU di depan cascade theme, dan sengaja TIDAK
            // lewat resolver: `replace-novel` berarti "theme chapter menggantikan
            // theme novel", bukan "novel ini berganti font". Kreator yang memang
            // ingin font lain di satu chapter menulisnya di theme.css chapter, yang
            // dimuat SESUDAH ini dan karena itu menang.
            cssFiles.unshift({ label: 'Font Novel', path: path.join(novelDir, 'novel-font.css') });
        }

        const resolved = [];
        const fresh = [];
        cssFiles.forEach(({ label, path: cssPath, href }) => {
            const available = href || (!isolated && cssPath && fs.existsSync(cssPath));
            if (available) {
                const link = document.createElement('link');
                link.rel = 'stylesheet';
                link.href = href || `file:///${cssPath.replace(/\\/g, '/')}`;
                document.head.appendChild(link);
                fresh.push(link);
                resolved.push(`✓ ${label}`);
                VNBus.emit('extension:css-loaded', { label, path: cssPath || href });
            } else {
                const reason = label === 'Novel Theme' && cascadeMode === 'replace-novel'
                    ? 'diganti oleh theme chapter'
                    : 'tidak ada';
                resolved.push(`· ${label} — ${reason}`);
            }
        });
        console.log(`[ExtLoader] Cascade theme.css (${cascadeMode}):\n  ` + resolved.join('\n  '));

        // Cascade boot sebelumnya dicabut SESUDAH yang baru terpasang: chapter yang
        // berganti di dokumen yang sama (preview Live) tidak sempat tampil tanpa
        // tema, dan link-nya tidak menumpuk tiap boot.
        const previous = cssLinks;
        cssLinks = fresh;
        previous.forEach((link) => { try { link.remove(); } catch (e) { /* abaikan */ } });
    }

    // (applyCustomCSS DICABUT — N5. Satu-satunya sumbernya adalah
    //  `playerProfile.customCSS` di hub-config.json, dan lapisan itu sudah tak ada:
    //  isinya dimaterialisasi ke `theme.css` milik kreator. Membiarkan fungsinya
    //  hidup tanpa penyuap berarti menyimpan pipa mati yang tampak seperti titik
    //  konfigurasi — kelas kebersihan yang sama dengan `--sprite-x`.)

    /**
     * Load JS extensions dari folder novel dan chapter.
     * Flow: manifest check → code scan → permission check → load → init SDK
     *
     * Extension yang valid:
     * - Jika ada extension.json: validasi manifest, scan code, cek permission
     * - Jika tidak ada manifest (legacy): scan code, load jika bersih
     * - Extension dengan kode berbahaya (eval, shell) SELALU diblokir
     * - Extension dengan permission berbahaya (ipc, fs, network) butuh approval user
     *
     * Apa yang menahan boot (kegagalan dikumpulkan di ctx.failures):
     * - Folder extensions/ yang tidak ada: normal, dilewati tanpa suara.
     * - Manifest: tidak valid, berkas yang dideklarasikan tapi tidak ada, kode
     *   diblokir/fitur tak dideklarasi, atau izin sensitif ditolak pemain.
     * - Legacy: berkas yang diblokir scanner. Risiko 'dangerous'/'warning' tetap
     *   dimuat dengan peringatan seperti sebelumnya; kebijakan scanner tidak
     *   diubah di sini.
     * - Keduanya: berkas gagal dimuat, melempar di top-level, atau init SDK-nya
     *   melempar/menolak/lewat batas waktu. Registrasinya dicabut.
     *
     * @returns {Promise<void>}
     */
    async function loadJSExtensions(ctx) {
        if (!isPlayerContext) return;

        if (isolated) {
            await loadIsolatedPlan(ctx);
            logLoadSummary();
            return;
        }

        const extensionSources = [
            { scope: 'novel', label: 'Novel Extension', dir: path.join(novelDir, 'extensions') },
            { scope: 'chapter', label: 'Chapter Extension', dir: path.join(chapterDir, 'extensions') },
        ];

        for (const source of extensionSources) {
            if (!fs.existsSync(source.dir)) continue;

            const manifestPath = path.join(source.dir, 'extension.json');
            const hasManifest = fs.existsSync(manifestPath);

            if (hasManifest) {
                // ---- Manifest-based loading ----
                await loadWithManifest(ctx, source, manifestPath);
            } else {
                // ---- Legacy loading (no manifest) ----
                await loadLegacyExtensions(ctx, source);
            }
        }

        logLoadSummary();
    }

    function logLoadSummary() {
        const totalLoaded = getLoadedExtensions().length;
        if (totalLoaded > 0) {
            console.log(`[ExtLoader] Total ${totalLoaded} JS extension(s) dimuat.`);
        }
        if (blockedExtensions.length > 0) {
            console.warn(`[ExtLoader] ${blockedExtensions.length} extension(s) DIBLOKIR.`);
        }
    }

    const BLOCKED_REASON = {
        'invalid-manifest': 'invalid_manifest',
        'missing-file': 'invalid_manifest',
        blocked: 'dangerous_code',
        'isolation-refused': 'isolation_refused'
    };

    /**
     * Jalankan rencana extension dari main (player terisolasi). Tiap entri satu
     * extension: manifest per folder, atau satu berkas legacy. Kegagalan yang sudah
     * pasti di main (manifest, berkas hilang, scan, kebijakan isolasi) masuk sebagai
     * kegagalan boot apa adanya; sisanya dimuat dan di-init seperti jalur lama.
     */
    async function loadIsolatedPlan(ctx) {
        const plan = (VNEnginePort.context() || {}).extensions || [];
        for (const entry of plan) {
            const source = { scope: entry.scope, label: entry.label };
            const firstFile = (entry.files && entry.files[0] && entry.files[0].file) || (entry.legacy ? entry.name : 'extension.json');
            if (entry.failure) {
                const item = Object.assign({}, entry.failure);
                blockedExtensions.push({
                    label: entry.label,
                    file: item.file,
                    reason: BLOCKED_REASON[item.kind] || item.kind,
                    details: item.errors || [item.reason]
                });
                if (item.kind === 'invalid-manifest') {
                    VNBus.emit('extension:manifest-invalid', { label: entry.label, errors: item.errors || [] });
                } else if (item.kind === 'blocked' || item.kind === 'isolation-refused') {
                    VNBus.emit('extension:blocked', entry.legacy
                        ? { label: entry.label, file: entry.name, legacy: true, isolated: item.kind === 'isolation-refused' }
                        : { label: entry.label, manifest: entry.name, isolated: item.kind === 'isolation-refused' });
                }
                addFailure(ctx, item);
                continue;
            }
            if (entry.warning) {
                console.warn(`[ExtLoader] ⚡ Legacy warning: ${entry.name} (${entry.label}), risiko: ${entry.warning}`);
                VNBus.emit('extension:legacy-warning', { label: entry.label, file: entry.name, risk: entry.warning });
            }
            if (entry.approval) {
                // Tanpa batas waktu, sama dengan jalur lama: dialog ini menunggu PEMAIN.
                ctx.onStatus({ phase: 'approval', name: entry.name });
                let approved;
                try {
                    approved = await step(ctx, VNEnginePort.approveExtension(entry.scope));
                } catch (e) {
                    if (e === CANCELLED) throw e;
                    addFailure(ctx, failure(source, entry.name, firstFile, 'unexpected',
                        'Persetujuan tidak dapat diminta: ' + messageOf(e)));
                    continue;
                }
                if (!approved) {
                    console.log(`[ExtLoader] User menolak extension: ${entry.name}`);
                    blockedExtensions.push({
                        label: entry.label,
                        file: firstFile,
                        reason: 'user_rejected',
                        details: [`User menolak permission: ${entry.approval.permissions.join(', ')}`]
                    });
                    VNBus.emit('extension:rejected', { label: entry.label, manifest: entry.name });
                    addFailure(ctx, failure(source, entry.name, firstFile, 'rejected',
                        `Izin ${entry.approval.permissions.join(', ')} ditolak.`));
                    continue;
                }
                ctx.onStatus({ phase: 'loading', name: entry.name });
            }

            const record = createRecord(ctx, source, entry.name, entry.version, entry.legacy, entry.permissions);
            let loaded = true;
            for (const file of entry.files || []) {
                try {
                    await loadScript(ctx, record, { src: file.url, name: file.file },
                        `${entry.label}: ${file.file} [${entry.legacy ? 'legacy' : entry.name}]`);
                } catch (e) {
                    if (e === CANCELLED) throw e;
                    console.error(`[ExtLoader] Gagal load '${file.file}':`, e);
                    failRecord(ctx, record, file.file, e);
                    loaded = false;
                    break;
                }
                record.files.push(file.file);
                VNBus.emit('extension:js-loaded', entry.legacy
                    ? { label: entry.label, file: file.file, path: file.url, legacy: true }
                    : { label: entry.label, file: file.file, path: file.url, manifest: entry.name });
            }
            if (loaded) await initRecord(ctx, record);
        }
    }

    /**
     * Load extension berdasarkan manifest (extension.json). Satu manifest = satu
     * extension: `main` dan `files` semuanya bagian darinya.
     */
    async function loadWithManifest(ctx, source, manifestPath) {
        const { label, dir } = source;

        // 1. Validasi manifest via IPC (main process)
        let validation;
        try {
            validation = await step(ctx, ipcRenderer.invoke('security:validate-extension-manifest', {
                manifestPath
            }));
        } catch (e) {
            if (e === CANCELLED) throw e;
            addFailure(ctx, failure(source, 'extension.json', 'extension.json', 'unexpected',
                'Manifest tidak dapat diperiksa: ' + messageOf(e)));
            return;
        }

        const manifest = validation && validation.manifest;
        const name = (manifest && typeof manifest.name === 'string' && manifest.name) ? manifest.name : 'extension.json';
        // Berkas yang DIDEKLARASIKAN tapi tidak ada beda dari folder extensions/
        // yang tidak ada: manifest bilang berkas itu bagian extension ini, jadi
        // tanpa dia extension-nya tidak utuh dan tidak dimuat separuh. Validator
        // main cuma memeriksa `main`; `files` diperiksa di sini.
        const missing = missingDeclaredFiles(dir, manifest);

        if (!validation || !validation.valid) {
            const errors = (validation && validation.errors) || [];
            console.error(`[ExtLoader] Manifest tidak valid (${label}):`, errors);
            blockedExtensions.push({
                label,
                file: 'extension.json',
                reason: 'invalid_manifest',
                errors
            });
            VNBus.emit('extension:manifest-invalid', { label, errors });
            addFailure(ctx, missing.length
                ? failure(source, name, missing[0], 'missing-file',
                    'Berkas yang dideklarasikan extension.json tidak ditemukan: ' + missing.join(', '), { missing, errors })
                : failure(source, name, 'extension.json', 'invalid-manifest',
                    'extension.json tidak valid: ' + errors.join('; '), { errors }));
            return;
        }

        console.log(`[ExtLoader] Manifest valid: ${manifest.name} v${manifest.version} (${label})`);
        if (missing.length) {
            addFailure(ctx, failure(source, name, missing[0], 'missing-file',
                'Berkas yang dideklarasikan extension.json tidak ditemukan: ' + missing.join(', '), { missing }));
            return;
        }

        // 2. Scan code via IPC (main process)
        const allFiles = [manifest.main, ...(manifest.files || [])].filter(Boolean);
        let allClean = true;
        let hasDangerousPerms = false;
        const scanReports = [];
        const reasons = [];

        for (const file of allFiles) {
            const filePath = path.join(dir, file);
            let scanResult;
            try {
                scanResult = await step(ctx, ipcRenderer.invoke('security:scan-extension-file', {
                    filePath,
                    permissions: manifest.permissions || []
                }));
            } catch (e) {
                if (e === CANCELLED) throw e;
                addFailure(ctx, failure(source, name, file, 'unexpected',
                    `Berkas ${file} tidak dapat diperiksa: ${messageOf(e)}`));
                return;
            }

            scanReports.push({ file, ...scanResult });

            if (scanResult.risk === 'blocked') {
                allClean = false;
                blockedExtensions.push({
                    label,
                    file,
                    reason: 'dangerous_code',
                    details: scanResult.reasons
                });
                reasons.push(`${file}: ${(scanResult.reasons || []).join('; ')}`);
                console.error(`[ExtLoader] ⛔ DIBLOKIR: ${file} (${label}): kode berbahaya`);
            } else if (scanResult.risk === 'dangerous') {
                allClean = false;
                blockedExtensions.push({
                    label,
                    file,
                    reason: 'undeclared_usage',
                    details: scanResult.reasons
                });
                reasons.push(`${file}: ${(scanResult.reasons || []).join('; ')}`);
                console.error(`[ExtLoader] ⚠️ DIBLOKIR: ${file} (${label}): fitur tidak dideklarasi`);
            }

            if (scanResult.risk === 'warning') {
                hasDangerousPerms = true;
            }
        }

        if (!allClean) {
            VNBus.emit('extension:blocked', { label, manifest: manifest.name, reports: scanReports });
            addFailure(ctx, failure(source, name, 'extension.json', 'blocked',
                'Diblokir pemeriksa keamanan. ' + reasons.join(' | ')));
            return;
        }

        // 3. Jika ada permission berbahaya, minta approval user
        if (hasDangerousPerms) {
            const dangerousPerms = (manifest.permissions || []).filter(p =>
                ['ipc', 'fs', 'network'].includes(p)
            );

            // Tanpa batas waktu, dan itu disengaja: dialog ini menunggu PEMAIN.
            // Selama belum dijawab boot tetap 'loading' dan cerita tidak mulai.
            ctx.onStatus({ phase: 'approval', name: manifest.name });
            let approved;
            try {
                approved = await step(ctx, ipcRenderer.invoke('security:approve-extension', {
                    name: manifest.name,
                    version: manifest.version,
                    author: manifest.author || 'Unknown',
                    description: manifest.description || '',
                    dangerousPermissions: dangerousPerms
                }));
            } catch (e) {
                if (e === CANCELLED) throw e;
                addFailure(ctx, failure(source, name, manifest.main, 'unexpected',
                    'Persetujuan tidak dapat diminta: ' + messageOf(e)));
                return;
            }

            if (!approved) {
                console.log(`[ExtLoader] User menolak extension: ${manifest.name}`);
                blockedExtensions.push({
                    label,
                    file: manifest.main,
                    reason: 'user_rejected',
                    details: [`User menolak permission: ${dangerousPerms.join(', ')}`]
                });
                VNBus.emit('extension:rejected', { label, manifest: manifest.name });
                addFailure(ctx, failure(source, name, manifest.main, 'rejected',
                    `Izin ${dangerousPerms.join(', ')} ditolak.`));
                return;
            }
            ctx.onStatus({ phase: 'loading', name: manifest.name });
        }

        // 4. Load semua file, lalu init SDK-nya
        const record = createRecord(ctx, source, manifest.name, manifest.version, false, manifest.permissions);
        for (const file of allFiles) {
            if (!file.endsWith('.js')) continue;
            const fullPath = path.join(dir, file);

            try {
                await loadScript(ctx, record, fullPath, `${label}: ${file} [${manifest.name}]`);
            } catch (e) {
                if (e === CANCELLED) throw e;
                console.error(`[ExtLoader] Gagal load '${file}':`, e);
                failRecord(ctx, record, file, e);
                return;
            }
            record.files.push(file);
            VNBus.emit('extension:js-loaded', { label, file, path: fullPath, manifest: manifest.name });
        }
        await initRecord(ctx, record);
    }

    /**
     * Jalankan init SDK milik satu extension, berurutan per define(). Init yang
     * melempar, menolak, atau melewati INIT_TIMEOUT_MS membuat extension itu gagal
     * dan dibongkar.
     */
    async function initRecord(ctx, record) {
        for (const spec of record.definitions.slice()) {
            if (typeof spec.init !== 'function') continue;
            ctx.onStatus({ phase: 'init', name: record.name });
            let outcome;
            try {
                const result = runAs(record, () => spec.init(record.handle));
                outcome = isThenable(result) ? await step(ctx, settleInit(result)) : { status: 'ok' };
            } catch (e) {
                if (e === CANCELLED) throw e;
                outcome = { status: 'rejected', error: e };
            }
            if (outcome.status === 'ok') continue;
            const error = outcome.status === 'timeout'
                ? bootError('init-timeout', `Persiapan extension tidak selesai dalam ${INIT_TIMEOUT_MS / 1000} detik.`)
                : bootError('init-failed', 'Persiapan extension gagal: ' + messageOf(outcome.error), outcome.error);
            failRecord(ctx, record, record.files[0] || '', error);
            return;
        }
    }

    // Resolve, tolak, atau tak pernah selesai: semuanya berakhir di satu jawaban.
    // Penolakan yang datang SESUDAH batas waktu tetap ditangkap di sini, jadi tidak
    // ada unhandled rejection yang tertinggal dari init yang sudah dinyatakan gagal.
    // Dipakai juga oleh migrate/restore state dengan batas yang sama.
    function settleInit(promise, what) {
        return new Promise((resolve) => {
            let done = false;
            const timer = setTimeout(() => finish({ status: 'timeout' }), INIT_TIMEOUT_MS);
            function finish(outcome) {
                if (done) return;
                done = true;
                clearTimeout(timer);
                resolve(outcome);
            }
            Promise.resolve(promise).then(
                (value) => finish({ status: 'ok', value }),
                (error) => {
                    if (done) console.warn(`[ExtLoader] ${what || 'Init extension'} menolak sesudah dinyatakan gagal:`, error);
                    finish({ status: 'rejected', error });
                }
            );
        });
    }

    // ------------------------------------------------------------------
    // STATE EXTENSION (VN-06 B)
    // ------------------------------------------------------------------
    // Extension menyatakan state-nya lewat define({ state: { namespace, version,
    // initial, serialize, restore, migrate? } }). Engine tidak memegang state hidup
    // extension; yang dipegang cuma deklarasinya, per record generasi ini. Generasi
    // baru (context baru, dokumen Coba Lagi) berarti record baru tanpa sisa namespace
    // generasi lama.
    //
    // Urutan per boot: semua init selesai, lalu tiap namespace dipulihkan TEPAT
    // sekali (dari save, hasil migrasi, atau initial), baru boot boleh siap. Gagal
    // memulihkan satu saja berarti generasi ini tidak memainkan cerita: semua
    // extension-nya dibongkar dan pemain cuma ditawari Coba Lagi atau kembali.
    let restoredGeneration = 0;

    function stateFormat() {
        return (typeof VNExtensionState !== 'undefined') ? VNExtensionState : null;
    }

    /** Namespace aktif generasi ini, urut muat extension lalu urut define. */
    function stateOwners() {
        const list = [];
        records.forEach((record) => {
            if (!record.active) return;
            record.states.forEach((state) => list.push({ record, state }));
        });
        return list;
    }

    /**
     * Periksa deklarasi state di define(). Melempar TypeError, jadi deklarasi yang
     * salah menjadi kegagalan `script-threw` berkas itu dengan pesan yang terbaca,
     * sama seperti spec yang bukan objek.
     */
    function declareState(record, declaration) {
        const format = stateFormat();
        if (!format) {
            throw new TypeError('Deklarasi state butuh js/extension-state.js, tetapi player ini tidak memuatnya.');
        }
        if (!declaration || typeof declaration !== 'object') {
            throw new TypeError('state harus objek { namespace, version, initial, serialize, restore }.');
        }
        const { namespace, version } = declaration;
        if (!format.isNamespace(namespace)) {
            throw new TypeError(`Namespace state ${JSON.stringify(namespace)} tidak sah: huruf kecil, angka, ` +
                `"-" atau "_", segmen dipisah titik dan diawali huruf, paling panjang ${format.LIMITS.namespaceLength} karakter.`);
        }
        if (!format.isStateVersion(version)) {
            throw new TypeError(`Versi state "${namespace}" harus bilangan bulat 1 atau lebih, bukan ${JSON.stringify(version)}.`);
        }
        if (typeof declaration.serialize !== 'function' || typeof declaration.restore !== 'function') {
            throw new TypeError(`State "${namespace}" wajib punya fungsi serialize() dan restore().`);
        }
        if (declaration.migrate !== undefined && typeof declaration.migrate !== 'function') {
            throw new TypeError(`migrate pada state "${namespace}" harus fungsi bila diisi.`);
        }
        if (!Object.prototype.hasOwnProperty.call(declaration, 'initial')) {
            throw new TypeError(`State "${namespace}" wajib menyatakan initial: nilai JSON, atau fungsi yang mengembalikannya.`);
        }
        let initialValue = null;
        const initialIsFunction = typeof declaration.initial === 'function';
        if (!initialIsFunction) {
            const copy = format.copyJson(declaration.initial, { label: namespace + ' (initial)' });
            if (!copy.ok) throw new TypeError('initial tidak sah: ' + copy.reason);
            initialValue = copy.value;
        }
        const owner = stateOwners().find((item) => item.state.namespace === namespace);
        if (owner) {
            throw new TypeError(`Namespace state "${namespace}" sudah dipakai extension "${owner.record.name}". ` +
                'Satu namespace cuma boleh punya satu pemilik.');
        }
        if (stateOwners().length >= format.LIMITS.namespaces) {
            throw new TypeError(`Lebih dari ${format.LIMITS.namespaces} namespace state di chapter ini.`);
        }
        return { namespace, version, spec: declaration, initialIsFunction, initialValue };
    }

    function stateFailure(ctx, record, namespace, kind, reason) {
        const item = {
            kind,
            scope: record ? record.scope : '',
            label: record ? record.label : 'State extension',
            name: record ? record.name : namespace,
            file: record ? (record.files[0] || '') : '',
            namespace,
            state: true,
            reason
        };
        addFailure(ctx, item);
        VNBus.emit('extension:state-error', { phase: 'restore', namespace, owner: record ? record.id : null, kind, message: reason });
    }

    // Satu panggilan kode extension di jalur pemulihan, dengan pemilik yang sama
    // seperti init dan batas waktu yang sama.
    async function runStateStep(ctx, record, fn, what) {
        try {
            const result = runAs(record, fn);
            if (!isThenable(result)) return { status: 'ok', value: result };
            return await step(ctx, settleInit(result, what));
        } catch (e) {
            if (e === CANCELLED) throw e;
            return { status: 'rejected', error: e };
        }
    }

    function stepError(outcome, what) {
        return outcome.status === 'timeout'
            ? `${what} tidak selesai dalam ${INIT_TIMEOUT_MS / 1000} detik.`
            : `${what} gagal: ${messageOf(outcome.error)}`;
    }

    /**
     * Pulihkan semua namespace generasi ini. `block` adalah blok `extensionState`
     * dari context (undefined = tidak ada save, atau save tanpa state extension).
     *
     * Yang diperiksa SEBELUM kode extension mana pun dijalankan: blok terbaca,
     * tiap namespace di save punya pemilik aktif, tidak ada versi masa depan, dan
     * versi lama punya migrate. Baru sesudah itu migrate/restore dijalankan
     * berurutan, berhenti di kegagalan pertama.
     */
    async function restoreExtensionStates(ctx, block) {
        const owners = stateOwners();
        const hasBlock = block !== undefined && block !== null;
        if (!owners.length && !hasBlock) {
            restoredGeneration = ctx.generation;
            return;
        }
        const format = stateFormat();
        let saved = null;
        if (hasBlock) {
            const checked = format ? format.checkBlock(block) : { ok: false, reason: 'js/extension-state.js tidak termuat' };
            if (!checked.ok) {
                stateFailure(ctx, null, '', 'state-invalid', 'State extension dari save tidak dapat dibaca: ' + checked.reason + '.');
            } else {
                saved = checked.block.namespaces;
            }
        }
        if (saved) {
            Object.keys(saved).forEach((namespace) => {
                if (owners.some((item) => item.state.namespace === namespace)) return;
                stateFailure(ctx, null, namespace, 'state-unavailable',
                    `Save membawa state "${namespace}", tetapi tidak ada extension aktif yang memilikinya. ` +
                    'Memulai tanpa state itu akan menghilangkannya dari save berikutnya.');
            });
        }
        owners.forEach(({ record, state }) => {
            const entry = saved && Object.prototype.hasOwnProperty.call(saved, state.namespace) ? saved[state.namespace] : null;
            if (!entry) return;
            if (entry.version > state.version) {
                stateFailure(ctx, record, state.namespace, 'state-future',
                    `State "${state.namespace}" di save versi ${entry.version}, extension ini baru mengenal versi ${state.version}. ` +
                    'Perbarui extension-nya; save tidak diubah.');
            } else if (entry.version < state.version && typeof state.spec.migrate !== 'function') {
                stateFailure(ctx, record, state.namespace, 'state-migration-missing',
                    `State "${state.namespace}" di save versi ${entry.version}, extension ini versi ${state.version} tanpa migrate().`);
            }
        });

        if (!ctx.failures.some((item) => item.state)) {
            for (const { record, state } of owners) {
                if (!record.active) continue;
                ctx.onStatus({ phase: 'restore', name: record.name });
                const entry = saved && Object.prototype.hasOwnProperty.call(saved, state.namespace) ? saved[state.namespace] : null;
                let data;
                let info;
                if (entry) {
                    data = entry.data;
                    if (entry.version < state.version) {
                        const migrated = await runStateStep(ctx, record,
                            () => state.spec.migrate(data, entry.version), 'Migrasi state');
                        if (migrated.status !== 'ok') {
                            stateFailure(ctx, record, state.namespace, 'state-migration-failed',
                                stepError(migrated, `Migrasi state "${state.namespace}" dari versi ${entry.version}`));
                            break;
                        }
                        const copy = format.copyJson(migrated.value, { label: state.namespace + ' (hasil migrasi)' });
                        if (!copy.ok) {
                            stateFailure(ctx, record, state.namespace, 'state-migration-invalid',
                                'Hasil migrasi tidak sah: ' + copy.reason + '.');
                            break;
                        }
                        data = copy.value;
                    }
                    info = { source: 'save', savedVersion: entry.version, version: state.version, migrated: entry.version < state.version };
                } else {
                    let initial = state.initialValue;
                    if (state.initialIsFunction) {
                        const produced = await runStateStep(ctx, record, () => state.spec.initial(), 'State awal');
                        const copy = produced.status === 'ok'
                            ? format.copyJson(produced.value, { label: state.namespace + ' (initial)' })
                            : null;
                        if (!copy || !copy.ok) {
                            stateFailure(ctx, record, state.namespace, 'state-initial-invalid', copy
                                ? 'State awal tidak sah: ' + copy.reason + '.'
                                : stepError(produced, `State awal "${state.namespace}"`));
                            break;
                        }
                        initial = copy.value;
                    } else {
                        initial = format.copyJson(initial).value;
                    }
                    data = initial;
                    info = { source: hasBlock ? 'initial-not-in-save' : 'initial', savedVersion: null, version: state.version, migrated: false };
                }
                const restored = await runStateStep(ctx, record,
                    () => state.spec.restore(data, Object.freeze(info)), 'Pemulihan state');
                if (restored.status !== 'ok') {
                    stateFailure(ctx, record, state.namespace, restored.status === 'timeout' ? 'state-restore-timeout' : 'state-restore-failed',
                        stepError(restored, `Pemulihan state "${state.namespace}"`));
                    break;
                }
            }
        }

        if (ctx.failures.some((item) => item.state)) {
            // Sebagian namespace mungkin sudah dipulihkan. Generasi ini dibuang utuh,
            // bukan dimainkan setengah: Coba Lagi memuat dokumen baru dengan instance
            // bersih. Efek samping di luar handle (timer, Node, DOM) tidak bisa
            // ditarik kembali dari sini.
            disposeRecords('pemulihan state gagal');
            return;
        }
        restoredGeneration = ctx.generation;
    }

    /**
     * Potret state semua namespace generasi ini, SINKRON. Dipanggil init.js saat
     * main meminta potret untuk save; serialize() yang mengembalikan Promise
     * ditolak karena titik potretnya akan bergeser ke masa depan.
     * @returns {{ok: true, block: object}|{ok: false, reason: string}}
     */
    function captureState() {
        const format = stateFormat();
        if (!format) return { ok: false, reason: 'js/extension-state.js tidak termuat' };
        if (restoredGeneration !== generation) {
            return { ok: false, reason: 'state extension chapter ini belum selesai dipulihkan' };
        }
        const namespaces = {};
        const problems = [];
        stateOwners().forEach(({ record, state }) => {
            let raw;
            try {
                raw = runAs(record, () => state.spec.serialize());
            } catch (e) {
                problems.push(`"${record.name}" (${state.namespace}): serialize() melempar error: ${messageOf(e)}`);
                return;
            }
            if (isThenable(raw)) {
                Promise.resolve(raw).catch(() => { /* hasilnya memang tidak dipakai */ });
                problems.push(`"${record.name}" (${state.namespace}): serialize() harus mengembalikan data langsung, bukan Promise`);
                return;
            }
            const copy = format.copyJson(raw, { label: state.namespace });
            if (!copy.ok) {
                problems.push(`"${record.name}": ${copy.reason}`);
                return;
            }
            Object.defineProperty(namespaces, state.namespace, {
                value: { version: state.version, data: copy.value },
                enumerable: true, writable: true, configurable: true
            });
        });
        if (problems.length) {
            console.error('[ExtLoader] Potret state extension gagal:', problems);
            VNBus.emit('extension:state-error', { phase: 'serialize', message: problems.join('; ') });
            return { ok: false, reason: problems.join('; ') };
        }
        const checked = format.checkBlock({ format: format.FORMAT, namespaces });
        if (!checked.ok) return { ok: false, reason: checked.reason };
        return { ok: true, block: checked.block };
    }

    /** Namespace yang sudah dipulihkan generasi ini; dilaporkan ke main saat ready. */
    function describeState() {
        if (restoredGeneration !== generation) return { namespaces: [] };
        return { namespaces: stateOwners().map((item) => item.state.namespace) };
    }

    /**
     * Load extension legacy (tanpa manifest) — scan code dulu sebelum load
     * Tiap berkas .js satu extension, bernama sesuai berkasnya.
     */
    async function loadLegacyExtensions(ctx, source) {
        const { label, dir } = source;

        const files = fs.readdirSync(dir)
            .filter(f => f.endsWith('.js'))
            .sort();

        for (const file of files) {
            const fullPath = path.join(dir, file);

            let scanResult;
            try {
                const stat = fs.statSync(fullPath);
                if (!stat.isFile()) {
                    console.warn(`[ExtLoader] Skip (bukan file): ${file}`);
                    continue;
                }

                // Scan code via IPC — tanpa permission, semua penggunaan berbahaya = violation
                scanResult = await step(ctx, ipcRenderer.invoke('security:scan-extension-file', {
                    filePath: fullPath,
                    permissions: []
                }));
            } catch (e) {
                if (e === CANCELLED) throw e;
                addFailure(ctx, failure(source, file, file, 'unexpected',
                    `Berkas ${file} tidak dapat diperiksa: ${messageOf(e)}`));
                continue;
            }

            if (scanResult.risk === 'blocked') {
                blockedExtensions.push({
                    label,
                    file,
                    reason: 'dangerous_code_legacy',
                    details: scanResult.reasons
                });
                console.error(`[ExtLoader] ⛔ Legacy DIBLOKIR: ${file} (${label})`);
                VNBus.emit('extension:blocked', { label, file, legacy: true });
                addFailure(ctx, failure(source, file, file, 'blocked',
                    'Diblokir pemeriksa keamanan. ' + (scanResult.reasons || []).join('; ')));
                continue;
            }

            if (scanResult.risk === 'dangerous' || scanResult.risk === 'warning') {
                // Legacy extension tanpa manifest yang menggunakan fitur berbahaya
                console.warn(`[ExtLoader] ⚡ Legacy warning: ${file} (${label}), risiko: ${scanResult.risk}`);
                VNBus.emit('extension:legacy-warning', { label, file, risk: scanResult.risk });
            }

            // Load, lalu init SDK bila berkasnya memakai VNExtension.define()
            const record = createRecord(ctx, source, file, '?', true, []);
            try {
                await loadScript(ctx, record, fullPath, `${label}: ${file} [legacy]`);
            } catch (e) {
                if (e === CANCELLED) throw e;
                console.error(`[ExtLoader] Gagal load extension '${file}':`, e);
                failRecord(ctx, record, file, e);
                continue;
            }
            record.files.push(file);
            VNBus.emit('extension:js-loaded', { label, file, path: fullPath, legacy: true });
            await initRecord(ctx, record);
        }
    }

    function comparableUrl(url) {
        let text = String(url || '');
        try { text = decodeURI(text); } catch (e) { /* biarkan apa adanya */ }
        return text.replace(/\\/g, '/').toLowerCase();
    }

    /**
     * Helper: load satu file JS sebagai script tag
     * @param {string|{src: string, name: string}} target path berkas (jalur lama) atau
     *   URL `vn-player://` dari rencana main beserta nama tampilnya (terisolasi)
     * @returns {Promise<void>} menolak dengan `bootKind` 'script-unreadable' atau
     *   'script-threw'
     */
    function loadScript(ctx, record, target, label) {
        const source = (target && typeof target === 'object')
            ? target
            : { src: `file:///${target.replace(/\\/g, '/')}`, name: path.basename(target) };
        const loading = new Promise((resolve, reject) => {
            const script = document.createElement('script');
            // Dokumen dan generasi di query: boot ulang sesudah kreator membetulkan
            // berkasnya harus menjalankan isi yang baru, bukan salinan yang masih ada
            // di cache renderer. Path berkasnya sendiri tidak berubah.
            script.src = `${source.src}${source.src.indexOf('?') >= 0 ? '&' : '?'}vnext=${DOCUMENT_STAMP}.${ctx.generation}`;
            scriptOwners.set(script, record);
            record.scripts.push(script);

            // `load` tetap menyala walau top-level script melempar, jadi onload saja
            // tidak membuktikan script itu sukses. Exception top-level dilaporkan ke
            // window SELAGI script itu berjalan. currentScript dicocokkan lebih dulu:
            // error dari script file:// bisa tiba sebagai "Script error." tanpa
            // filename, dan yang tersisa untuk mengenalinya cuma siapa yang sedang
            // berjalan saat itu.
            let thrown = null;
            const onWindowError = (event) => {
                if (!event || thrown) return;
                const mine = (typeof document !== 'undefined' && document.currentScript === script) ||
                    (!!event.filename && comparableUrl(event.filename) === comparableUrl(script.src));
                if (!mine) return;
                thrown = event.error || new Error(event.message || 'error tanpa pesan');
            };
            window.addEventListener('error', onWindowError);
            const finish = () => {
                window.removeEventListener('error', onWindowError);
                script.onload = null;
                script.onerror = null;
            };

            script.onload = () => {
                finish();
                if (thrown) {
                    console.error(`[ExtLoader] ✗ ${label} (melempar error saat dimuat)`);
                    reject(bootError('script-threw',
                        `Berkas ${source.name} melempar error saat dimuat: ${messageOf(thrown)}`, thrown));
                    return;
                }
                console.log(`[ExtLoader] ✓ ${label}`);
                resolve();
            };
            script.onerror = () => {
                finish();
                console.error(`[ExtLoader] ✗ ${label}`);
                reject(bootError('script-unreadable', `Berkas ${source.name} tidak dapat dimuat.`));
            };
            document.body.appendChild(script);
        });
        return step(ctx, loading);
    }

    /**
     * Jalankan seluruh proses loading extension.
     * Dipanggil dari init.js setelah semua built-in module siap.
     */
    /**
     * Jalankan seluruh cascade CSS + extension dalam SATU tempat.
     *
     * ⚠ Ini satu-satunya pemilik URUTAN cascade di jalur engine (audit B1).
     * Sesudah N5 urutannya jauh lebih pendek: nol lapisan yang nilainya hidup di
     * JSON, jadi tak ada lagi yang bisa mengalahkan berkas kreator tanpa terlihat
     * di pohon berkas.
     *
     * Tiap panggilan membuka generasi boot baru: generasi lama dibatalkan dan
     * semua extension-nya dibongkar lebih dulu, jadi pemanggilan ulang (context
     * baru di dokumen yang sama) tidak menumpuk registrasi. Coba Lagi tidak lewat
     * sini lagi: ia memuat dokumen baru (init.js).
     *
     * @param {{onStatus?: function({phase: string, name: string}): void,
     *   extensionState?: object}} [options]
     *   `onStatus` dikabari saat boot menunggu sesuatu yang bisa lama: 'approval'
     *   (dialog persetujuan), 'init' (init SDK extension), 'restore' (migrasi dan
     *   pemulihan state). `extensionState` blok dari save yang dimuat; tanpa itu
     *   tiap namespace mulai dari initial-nya.
     * @returns {Promise<{status: 'ready'|'failed'|'cancelled', generation: number,
     *   failures: object[], loaded: object[]}>} 'cancelled' berarti generasi ini
     *   sudah digantikan; hasilnya bukan milik siapa pun lagi. Kegagalan state
     *   ditandai `state: true`, dan semua extension generasi itu sudah dibongkar.
     */
    async function loadAll(options = {}) {
        if (cancelGeneration) cancelGeneration();
        const current = ++generation;
        const ctx = {
            generation: current,
            failures: [],
            isCurrent: () => current === generation,
            cancelled: new Promise((resolve) => { cancelGeneration = () => resolve(CANCELLED); }),
            onStatus: (status) => {
                if (current !== generation || typeof options.onStatus !== 'function') return;
                try { options.onStatus(status); } catch (e) { console.error('[ExtLoader] onStatus gagal:', e); }
            }
        };
        disposeRecords('boot baru');
        blockedExtensions = [];

        try {
            init();
            await loadCSSCascade(ctx);
            await loadJSExtensions(ctx);
            await restoreExtensionStates(ctx, options.extensionState);
        } catch (e) {
            if (e === CANCELLED) return { status: 'cancelled', generation: current, failures: [], loaded: [] };
            addFailure(ctx, {
                kind: 'unexpected', scope: '', label: 'Extension', name: 'loader', file: '',
                reason: 'Pemuatan extension gagal: ' + messageOf(e)
            });
        }
        if (!ctx.isCurrent()) return { status: 'cancelled', generation: current, failures: [], loaded: [] };
        // Pemuatan yang berhenti di tengah tidak pernah sampai ke pemulihan. Lanjut
        // tanpa yang gagal di keadaan itu berarti mulai dari state kosong diam-diam.
        if (restoredGeneration !== current && !ctx.failures.some((item) => item.state) &&
            ((options.extensionState !== undefined && options.extensionState !== null) || stateOwners().length)) {
            stateFailure(ctx, null, '', 'state-not-restored', 'State extension belum dipulihkan karena pemuatan berhenti di tengah.');
            disposeRecords('pemulihan state tidak selesai');
        }

        const status = ctx.failures.length ? 'failed' : 'ready';
        const loaded = getLoadedExtensions();
        VNBus.emit('extension:all-loaded', {
            count: loaded.length,
            loaded,
            blocked: [...blockedExtensions],
            status,
            failures: ctx.failures.slice()
        });
        return { status, generation: current, failures: ctx.failures.slice(), loaded };
    }

    /**
     * Cabut hak boot yang sedang berjalan dan bongkar semua extension, tanpa
     * menyentuh cascade CSS. Idempoten.
     *
     * init.js memanggilnya tepat saat chapter context baru diterima, SEBELUM await
     * pertama handler-nya. Menunggu loadAll() berikutnya terlambat: config chapter
     * baru bisa tertahan, dan selama itu listener chapter lama masih mendengar,
     * sementara jawaban persetujuan atau init lama yang baru selesai masih
     * berhak memasang registrasi. Cascade CSS lama dibiarkan sampai yang baru
     * terpasang supaya layar tidak sempat tampil tanpa tema.
     * @returns {number} jumlah extension yang dibongkar
     */
    function unloadExtensions(reason) {
        if (cancelGeneration) {
            cancelGeneration();
            cancelGeneration = null;
        }
        generation++;
        return disposeRecords(reason || 'boot dicabut');
    }

    /**
     * Seperti unloadExtensions(), ditambah mencabut cascade CSS milik loader.
     * Dipanggil saat dokumen ditutup. Idempoten.
     * @returns {number} jumlah extension yang dibongkar
     */
    function dispose() {
        const count = unloadExtensions('dokumen ditutup');
        cssLinks.splice(0).forEach((link) => { try { link.remove(); } catch (e) { /* abaikan */ } });
        return count;
    }

    /**
     * Pintu SDK di balik VNExtension.define(). Pemiliknya dikenali dari
     * `document.currentScript`, jadi hanya sah di top-level berkas extension.
     */
    function define(spec) {
        const script = (typeof document !== 'undefined') ? document.currentScript : null;
        const record = script ? scriptOwners.get(script) : null;
        if (!record) {
            console.error('[ExtLoader] VNExtension.define() hanya berlaku di top-level berkas extension ' +
                'yang dimuat engine dari folder extensions/. Panggilan ini diabaikan.');
            return null;
        }
        if (!spec || typeof spec !== 'object') {
            throw new TypeError('VNExtension.define() butuh objek { init, dispose }.');
        }
        if (record.active) {
            // Diperiksa sebelum apa pun dicatat: deklarasi yang ditolak tidak boleh
            // meninggalkan init atau dispose yang tetap dijalankan.
            const state = spec.state !== undefined ? declareState(record, spec.state) : null;
            record.definitions.push(spec);
            if (state) record.states.push(state);
            if (typeof spec.dispose === 'function') record.disposers.push(() => spec.dispose(record.handle));
        }
        return record.handle;
    }

    /** Extension yang sedang aktif beserta berkasnya. */
    function getLoadedExtensions() {
        const list = [];
        records.forEach((record) => {
            if (!record.active) return;
            record.files.forEach((file) => {
                const item = { name: record.name, version: record.version, file, label: record.label, permissions: record.permissions };
                if (record.legacy) item.legacy = true;
                list.push(item);
            });
        });
        return list;
    }

    /**
     * Cek apakah context novel terdeteksi
     */
    function isNovelContext() {
        return isPlayerContext;
    }

    /**
     * Dapatkan info path untuk debugging
     */
    function getPathInfo() {
        if (isolated) {
            // Tanpa path berkas: dokumen terisolasi cuma tahu nama novel dan chapter.
            return {
                chapterDir: '',
                novelDir: '',
                isPlayerContext,
                novelName: isPlayerContext ? novelDir : null,
                chapterName: isPlayerContext ? chapterDir : null,
            };
        }
        return {
            chapterDir,
            novelDir,
            isPlayerContext,
            novelName: isPlayerContext ? path.basename(novelDir) : null,
            chapterName: isPlayerContext ? path.basename(chapterDir) : null,
        };
    }

    return {
        loadAll,
        unloadExtensions,
        dispose,
        define,
        captureState,
        describeState,
        isNovelContext,
        getPathInfo,
        getLoadedExtensions,
        getBlockedExtensions: () => [...blockedExtensions],
        INIT_TIMEOUT_MS,
    };
})();

/**
 * SDK lifecycle extension. Dipanggil di TOP-LEVEL berkas extension:
 *
 *   VNExtension.define({
 *       async init(ext) {      // ditunggu sebelum cerita mulai, batas 15 detik
 *           ext.registry.register('command', 'nama', handler);
 *           ext.bus.on('nama-event', fn);
 *           ext.listen(window, 'keydown', fn);
 *           ext.onDispose(() => { ... });
 *       },
 *       dispose(ext) { ... }   // Coba Lagi, chapter berganti, atau dokumen ditutup
 *   });
 *
 * Contoh lengkap dan batasnya: vn-player/extensions-example/lifecycle-example.js.
 */
const VNExtension = Object.freeze({
    define: VNExtensionLoader.define,
});
