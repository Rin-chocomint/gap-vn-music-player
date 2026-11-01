// VN-05 B tahap 1: lint dan graph editor menuju tempat yang sama dengan runtime.
//
// Test layanan murni tidak membuktikan apa pun tentang ini. Yang harus dibuktikan
// adalah pemakainya benar-benar tersambung, jadi lint dijalankan lewat callback
// editor asli (`_lintScriptData`) dan graph lewat pembentuk edge produk
// (`extractGraphData`), keduanya di atas DOM jsdom yang tumbuh dari kerangka
// vnManager.html.
//
// Dua perbedaan nyata yang ditutup di sini, keduanya ditemukan saat inventaris:
// graph tidak mengenal prefix `phase:` sama sekali, dan graph tidak punya fallback
// ke phase untuk nama telanjang. Keduanya BERHASIL dijalankan runtime tetapi
// digambar sebagai node 404, jadi cerita tampak putus di tempat yang tersambung.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { engineDir } = require('./helpers/paths');
const { buatEditorDom } = require('./helpers/editor-dom');

const core = require(path.join(engineDir, 'core.js'));
const nav = require(path.join(engineDir, 'story-navigation.js'));

const TIPE_TUJUAN_TIDAK_PASTI = ['missing', 'jump_phase', 'ambiguous', 'unresolved'];

/** Semua baris panel lint, dengan tingkatnya, lewat jalur yang dipakai kreator. */
async function lint(editor, naskah) {
    await editor.win._lintScriptData(naskah);
    if (editor.toast.length === 0) return [];
    editor.tekanAksiToast('Lihat Detail');
    const panel = editor.win.document.getElementById('lint-results-panel');
    if (!panel) return [];
    return [...panel.querySelectorAll('.lint-error, .lint-warning')].map(baris => ({
        level: baris.className.includes('lint-error') ? 'error' : 'warning',
        text: baris.textContent.replace(/\s+/g, ' ').trim()
    }));
}

function errorsOnly(baris) {
    return baris.filter(b => b.level === 'error').map(b => b.text);
}

/** Graph produk, dipecah jadi node dan edge yang gampang ditanyai. */
function graph(editor, naskah) {
    if (naskah) editor.buka(naskah);
    const elemen = JSON.parse(JSON.stringify(editor.win.extractGraphData()));
    const nodes = elemen.filter(x => x.data && !x.data.source).map(x => x.data);
    const edges = elemen.filter(x => x.data && x.data.source).map(x => x.data);
    const byId = new Map(nodes.map(n => [n.id, n]));
    return {
        nodes, edges, byId,
        jumps() {
            return edges.filter(e => e.type === 'jump' || e.type === 'phase_jump')
                .map(e => ({ edge: e, target: byId.get(e.target) || null }));
        },
        ofType(type) { return nodes.filter(n => n.type === type); }
    };
}

// --- Lint lewat callback editor asli ---

test('lint memakai layanan, bukan salinan aturannya sendiri', async () => {
    const editor = buatEditorDom();
    try {
        // Duplicate simbol adalah diagnosis yang HANYA dimiliki layanan. Kalau ia
        // muncul, lint benar-benar memanggil layanan; kalau tidak, lint sedang
        // menempuh jalur fallback dan test ini yang harus gagal, bukan yang lain.
        const baris = await lint(editor, [
            { type: 'label', name: 'Kembar' }, { type: 'dialogue', text: 'a' },
            { type: 'label', name: 'Kembar' }, { type: 'dialogue', text: 'b' },
            { type: 'jump', target: 'Kembar' }
        ]);

        assert.ok(baris.some(b => b.level === 'error' && b.text.includes('dideklarasikan 2 kali')),
            JSON.stringify(baris));
        assert.ok(baris.some(b => b.level === 'error' && b.text.includes('lebih dari satu tujuan')),
            JSON.stringify(baris));
    } finally {
        editor.tutup();
    }
});

test('target dinamis tidak dilaporkan hilang oleh lint', async () => {
    const editor = buatEditorDom();
    try {
        const baris = await lint(editor, [
            { type: 'phase', name: 'Awal' }, { type: 'dialogue', text: 'x' },
            { type: 'jump', targetVar: 'tujuan' },
            { type: 'jump', targetConcat: ['fase:', { var: 'namaFase' }] },
            { type: 'call', targetVar: 'blok' }
        ]);

        assert.deepEqual(errorsOnly(baris), [],
            'Tujuan yang baru ada saat dijalankan bukan tujuan yang hilang.');
    } finally {
        editor.tutup();
    }
});

test('fallback statis di balik targetVar tetap diperiksa lint', async () => {
    const editor = buatEditorDom();
    try {
        const baris = await lint(editor, [
            { type: 'phase', name: 'Awal' }, { type: 'dialogue', text: 'x' },
            { type: 'jump', targetVar: 'tujuan', target: 'Hilang' }
        ]);

        assert.equal(errorsOnly(baris).length, 1, JSON.stringify(baris));
        assert.ok(errorsOnly(baris)[0].includes('Hilang'));
    } finally {
        editor.tutup();
    }
});

test('perintah khusus yang tidak dikenal diberi peringatan, bukan error', async () => {
    const editor = buatEditorDom();
    try {
        const baris = await lint(editor, [
            { type: 'phase', name: 'Awal' }, { type: 'dialogue', text: 'x' },
            { type: 'jump', target: '##EXIT_LABEL##' },
            { type: 'jump', target: '##NGACO##' }
        ]);

        assert.deepEqual(errorsOnly(baris), [], 'Perintah yang dikenal harus tetap diam.');
        assert.ok(baris.some(b => b.level === 'warning' && b.text.includes('##NGACO##')),
            JSON.stringify(baris));
    } finally {
        editor.tutup();
    }
});

// --- Graph lewat pembentuk edge produk ---

const NASKAH_GRAPH = [
    { type: 'phase', name: 'Awal' },
    { type: 'dialogue', speaker: 'N', text: 'mulai' },
    { type: 'label', name: 'Rumah' },
    { type: 'dialogue', speaker: 'N', text: 'di rumah' },
    { type: 'jump', target: 'phase:Penutup' },
    { type: 'label', name: 'Kamar' },
    { type: 'dialogue', speaker: 'N', text: 'di kamar' },
    { type: 'jump', target: 'Penutup' },
    { type: 'label', name: 'Sesat' },
    { type: 'dialogue', speaker: 'N', text: 'sesat' },
    { type: 'jump', target: 'Entah' },
    { type: 'phase', name: 'Penutup' },
    { type: 'dialogue', speaker: 'N', text: 'selesai' }
];

test('setiap tujuan yang ditemukan core tidak digambar sebagai tujuan tak pasti', () => {
    const editor = buatEditorDom();
    try {
        const g = graph(editor, NASKAH_GRAPH);

        const statis = nav.collectReferences(NASKAH_GRAPH).references
            .filter(r => r.form === 'static' && typeof r.value === 'string' && r.value
                && r.resolution.status !== 'special');

        const ditemukan = statis.filter(r => core.resolveNavigationTarget(r.value, NASKAH_GRAPH).index !== -1);
        const hilang = statis.filter(r => core.resolveNavigationTarget(r.value, NASKAH_GRAPH).index === -1);

        assert.ok(ditemukan.length >= 2, 'Fixture harus memuat tujuan yang benar-benar ada.');
        assert.ok(hilang.length >= 1, 'Fixture harus memuat tujuan yang benar-benar hilang.');

        // Satu node 404 untuk satu tujuan hilang, dan tidak lebih. Kelebihan berarti
        // graph menganggap tujuan yang sah sebagai hilang.
        const takPasti = g.nodes.filter(n => TIPE_TUJUAN_TIDAK_PASTI.includes(n.type));
        assert.equal(takPasti.length, hilang.length,
            'Node tujuan tak pasti: ' + JSON.stringify(takPasti.map(n => n.type + ':' + n.sublabel)));
        assert.deepEqual(takPasti.map(n => n.sublabel), hilang.map(r => r.value));
    } finally {
        editor.tutup();
    }
});

test('prefix phase: dikenali graph, bukan digambar 404', () => {
    const editor = buatEditorDom();
    try {
        const g = graph(editor, NASKAH_GRAPH);
        // Sebelum penyatuan, PASS 3 hanya memeriksa prefix `fase:`, jadi
        // `phase:Penutup` jatuh ke pencarian label dan berakhir sebagai node 404.
        assert.equal(g.ofType('missing').some(n => n.sublabel === 'phase:Penutup'), false);
        assert.ok(g.jumps().some(j => j.edge.type === 'phase_jump'));
    } finally {
        editor.tutup();
    }
});

test('nama phase telanjang mengikuti fallback yang sama dengan runtime', () => {
    const editor = buatEditorDom();
    try {
        const g = graph(editor, NASKAH_GRAPH);
        assert.equal(g.ofType('missing').some(n => n.sublabel === 'Penutup'), false,
            'Runtime menemukannya lewat fallback phase, jadi graph tidak boleh menyebutnya hilang.');

        // Dua jump menuju phase Penutup: satu berprefix, satu telanjang. Keduanya
        // harus mendarat di node yang sama.
        const kePhase = g.jumps().filter(j => j.edge.type === 'phase_jump');
        assert.equal(kePhase.length, 2);
        assert.equal(kePhase[0].edge.target, kePhase[1].edge.target);
    } finally {
        editor.tutup();
    }
});

test('jump ke label mendarat di node label yang benar', () => {
    const naskah = [
        { type: 'phase', name: 'Awal' },
        { type: 'dialogue', speaker: 'N', text: 'mulai' },
        { type: 'label', name: 'Rumah' },
        { type: 'dialogue', speaker: 'N', text: 'di rumah' },
        { type: 'jump', target: 'Rumah' }
    ];
    const editor = buatEditorDom();
    try {
        const g = graph(editor, naskah);
        const lompatan = g.jumps();
        assert.equal(lompatan.length, 1);
        assert.equal(lompatan[0].target.type, 'label');
        assert.ok(lompatan[0].target.label.includes('Rumah'));
        assert.equal(core.resolveNavigationTarget('Rumah', naskah).kind, 'label');
    } finally {
        editor.tutup();
    }
});

test('tujuan ambigu digambar sebagai ambigu, bukan panah ke kandidat pertama', () => {
    // Dua batasan editor yang menentukan bentuk fixture ini, keduanya milik model
    // alur dan bukan milik resolusi target:
    //
    // 1. Pending edge lahir dari dropdown `.label-jump-target` milik blok label.
    //    Jump di tingkat phase tidak pernah menghasilkan edge lompatan.
    // 2. Jump terakhir sebuah phase yang berprefix `fase:` diangkat menjadi
    //    terminal jump PHASE, jadi ia tidak pernah sampai ke dropdown label.
    //    Targetnya di sini karena itu nama phase telanjang.
    //
    // Bentroknya pun harus bentrok PHASE: peta label graph berkunci nama, jadi dua
    // label bernama sama sudah menyatu sebelum resolusi dipanggil. Duplicate label
    // didiagnosis lint, bukan graph.
    const naskah = [
        { type: 'phase', name: 'Awal' },
        { type: 'label', name: 'Pergi' },
        { type: 'dialogue', speaker: 'N', text: 'mulai' },
        { type: 'jump', target: 'Kembar' },
        { type: 'phase', name: 'Kembar' },
        { type: 'dialogue', speaker: 'N', text: 'satu' },
        { type: 'phase', name: 'Kembar' },
        { type: 'dialogue', speaker: 'N', text: 'dua' }
    ];
    const editor = buatEditorDom();
    try {
        const g = graph(editor, naskah);
        assert.equal(g.ofType('ambiguous').length, 1,
            'Panah yang salah lebih buruk daripada panah yang mengaku tidak tahu.');
        assert.equal(g.ofType('ambiguous')[0].sublabel, 'Kembar');
    } finally {
        editor.tutup();
    }
});

test('opsi choice yang cuma punya target tidak digambar bercabang', () => {
    // Runtime membaca `choice.jump` dan tidak pernah `opt.target`, jadi opsi ini
    // melanjutkan linear saat dimainkan. Graph yang menggambarnya bercabang
    // menjanjikan percabangan yang tidak pernah terjadi.
    const naskah = [
        { type: 'phase', name: 'Awal' },
        { type: 'label', name: 'Rumah' },
        { type: 'dialogue', speaker: 'N', text: 'di rumah' },
        {
            type: 'choice', text: 'Ke mana?', choices: [
                { text: 'Pakai jump', jump: 'Rumah' },
                { text: 'Pakai target', target: 'Rumah' }
            ]
        }
    ];
    // HARUS mode kartu ringkas. Kartu penuh membaca tujuan dari dropdown
    // `.choice-option-jump`, jadi `opt.target` tidak pernah tersentuh di sana dan
    // test yang memakai kartu penuh akan lulus tanpa menguji apa pun. Jalur yang
    // membaca opsi sebagai objek mentah baru dipakai saat kartunya belum di-hydrate.
    const editor = buatEditorDom();
    try {
        editor.win._vnEditorCompactMode = true;
        const g = graph(editor, naskah);
        assert.equal(g.jumps().length, 1,
            'Hanya opsi ber-jump yang boleh menghasilkan edge lompatan.');
    } finally {
        editor.win._vnEditorCompactMode = false;
        editor.tutup();
    }
});

// --- Sumber terbaru, bukan sumber sebelumnya ---

test('mengganti nama label di editor membuat tujuan lama jadi hilang pada ekstraksi berikutnya', () => {
    const naskah = [
        { type: 'phase', name: 'Awal' },
        { type: 'label', name: 'Rumah' },
        { type: 'dialogue', speaker: 'N', text: 'di rumah' },
        { type: 'jump', target: 'Rumah' }
    ];
    const editor = buatEditorDom();
    try {
        const sebelum = graph(editor, naskah);
        assert.equal(sebelum.ofType('missing').length, 0);

        // Kreator mengganti nama labelnya di DOM, tanpa memuat ulang chapter.
        const kolom = editor.win.document.querySelector('.label-name-input');
        assert.ok(kolom, 'Kolom nama label harus ada di DOM yang dirender.');
        kolom.value = 'Rumah Baru';
        kolom.dispatchEvent(new editor.win.Event('input', { bubbles: true }));

        const sesudah = graph(editor);
        assert.equal(sesudah.ofType('missing').length, 1,
            'Ekstraksi kedua harus memakai nama yang sekarang, bukan daftar target lama.');
        assert.equal(sesudah.ofType('missing')[0].sublabel, 'Rumah');
    } finally {
        editor.tutup();
    }
});

test('membuka chapter lain tidak mewarisi simbol chapter sebelumnya', () => {
    const editor = buatEditorDom();
    try {
        const pertama = graph(editor, [
            { type: 'phase', name: 'Awal' },
            { type: 'label', name: 'Rumah' },
            { type: 'dialogue', speaker: 'N', text: 'x' },
            { type: 'jump', target: 'Rumah' }
        ]);
        assert.equal(pertama.ofType('missing').length, 0);

        // Chapter kedua tidak punya label Rumah sama sekali. Jump-nya tetap di dalam
        // label, karena hanya blok label yang menghasilkan edge lompatan.
        editor.lepaskanChapter();
        const kedua = graph(editor, [
            { type: 'phase', name: 'Bab Dua' },
            { type: 'label', name: 'Pergi' },
            { type: 'dialogue', speaker: 'N', text: 'y' },
            { type: 'jump', target: 'Rumah' }
        ]);

        assert.equal(kedua.ofType('missing').length, 1);
        assert.equal(kedua.ofType('missing')[0].sublabel, 'Rumah');
    } finally {
        editor.tutup();
    }
});

test('naskah yang dipakai lint dan graph tidak termutasi', () => {
    const naskah = JSON.parse(JSON.stringify(NASKAH_GRAPH));
    const sebelum = JSON.stringify(naskah);
    const editor = buatEditorDom();
    try {
        graph(editor, naskah);
        assert.equal(JSON.stringify(naskah), sebelum);
    } finally {
        editor.tutup();
    }
});

// --- Review R2/R3: graph memakai inventaris dokumen, bukan peta buatannya sendiri ---
//
// Memanggil layanan saja belum cukup. Bahan yang diberikan ke layanan harus sama
// dengan yang dilihat runtime. Versi sebelumnya menyerahkan peta buatan graph, dan
// peta itu sudah mengubah makna sebelum resolver dipanggil.

function sublabelScript(extra, target) {
    return [
        { type: 'phase', name: 'Awal' }, ...(extra || []),
        { type: 'dialogue', speaker: 'N', text: 'awal' },
        { type: 'label', name: 'Induk' },
        { type: 'dialogue', speaker: 'N', text: 'induk' },
        { type: 'label', name: 'Induk.Anak' },
        { type: 'dialogue', speaker: 'N', text: 'sub' },
        { type: 'choice', text: 'Ke mana?', choices: [{ text: 'tujuan', jump: target || 'Anak' }] }
    ];
}

function satuTujuan(editor, naskah) {
    const g = graph(editor, naskah);
    const lompatan = g.jumps();
    assert.equal(lompatan.length, 1, 'Prasyarat: choice produk menghasilkan tepat satu edge tujuan.');
    return lompatan[0];
}

test('alias pendek sub-label tidak menjadi tujuan di graph', () => {
    // `Induk.Anak` dulu ikut didaftarkan sebagai `Anak`. Runtime hanya mengenal nama
    // yang tertulis pada entri label, jadi alias itu menciptakan tujuan yang tidak
    // ada saat dimainkan.
    const naskah = sublabelScript();
    assert.equal(core.resolveNavigationTarget('Anak', naskah).index, -1);
    assert.equal(nav.resolveTarget('Anak', naskah).status, 'missing');

    const editor = buatEditorDom();
    try {
        assert.equal(satuTujuan(editor, naskah).target.type, 'missing');
    } finally {
        editor.tutup();
    }
});

test('alias pendek tidak membajak phase maupun label asli bernama sama', () => {
    for (const deklarasi of [
        { type: 'phase', name: 'Anak' },
        { type: 'label', name: 'Anak' }
    ]) {
        const naskah = sublabelScript([deklarasi, { type: 'dialogue', speaker: 'N', text: 'isi' }]);
        const diharapkan = nav.resolveTarget('Anak', naskah);
        assert.equal(diharapkan.status, 'found', deklarasi.type);
        assert.equal(diharapkan.kind, deklarasi.type, deklarasi.type);

        const editor = buatEditorDom();
        try {
            const tujuan = satuTujuan(editor, naskah);
            assert.notEqual(tujuan.target.type, 'missing', deklarasi.type);
            assert.notEqual(tujuan.target.type, 'sublabel',
                'Tujuannya simbol asli bernama Anak, bukan sub-label Induk.Anak.');
        } finally {
            editor.tutup();
        }
    }
});

test('kontrol: nama lengkap sub-label tetap menemukan sub-labelnya', () => {
    const naskah = sublabelScript([], 'Induk.Anak');
    assert.equal(nav.resolveTarget('Induk.Anak', naskah).status, 'found');

    const editor = buatEditorDom();
    try {
        assert.equal(satuTujuan(editor, naskah).target.type, 'sublabel');
    } finally {
        editor.tutup();
    }
});

test('duplicate label lintas phase digambar ambigu, bukan menunjuk kandidat terakhir', () => {
    // Peta bernama unik dulu menyisakan label KEDUA, sementara runtime memakai yang
    // pertama. Graph yang menunjuk tempat berbeda dari runtime lebih berbahaya
    // daripada graph yang mengaku tidak tahu.
    const naskah = [
        { type: 'phase', name: 'Awal' }, { type: 'label', name: 'Kembar' },
        { type: 'dialogue', speaker: 'N', text: 'pertama' },
        { type: 'phase', name: 'Dua' }, { type: 'label', name: 'Kembar' },
        { type: 'dialogue', speaker: 'N', text: 'kedua' },
        { type: 'choice', text: 'Ke mana?', choices: [{ text: 'tujuan', jump: 'Kembar' }] }
    ];
    assert.equal(core.resolveNavigationTarget('Kembar', naskah).index, 1);
    assert.equal(nav.resolveTarget('Kembar', naskah).status, 'ambiguous');

    const editor = buatEditorDom();
    try {
        assert.equal(satuTujuan(editor, naskah).target.type, 'ambiguous');
    } finally {
        editor.tutup();
    }
});

test('phase hilang berprefix tetap didiagnosis hilang, bukan tujuan lintas chapter', () => {
    // Tidak ada kontrak "kalau berprefix fase, berarti ada di chapter lain":
    // handleJump() hanya mencari di chapter yang sedang dimainkan lalu menaikkan
    // indeks satu. Prefix tidak boleh membuat tujuan yang tidak ada terlihat ada.
    for (const target of ['fase:Hilang', 'phase:Hilang']) {
        const naskah = [
            { type: 'phase', name: 'Awal' }, { type: 'label', name: 'Pergi' },
            { type: 'dialogue', speaker: 'N', text: 'isi' },
            { type: 'choice', text: 'Ke mana?', choices: [{ text: 'tujuan', jump: target }] }
        ];
        assert.equal(nav.resolveTarget(target, naskah).status, 'missing', target);

        const editor = buatEditorDom();
        try {
            assert.equal(satuTujuan(editor, naskah).target.type, 'missing', target);
        } finally {
            editor.tutup();
        }
    }
});

test('kontrol: phase berprefix yang tersedia tetap menghasilkan phase_jump', () => {
    const naskah = [
        { type: 'phase', name: 'Awal' }, { type: 'label', name: 'Pergi' },
        { type: 'dialogue', speaker: 'N', text: 'isi' },
        { type: 'choice', text: 'Ke mana?', choices: [{ text: 'tujuan', jump: 'fase:Penutup' }] },
        { type: 'phase', name: 'Penutup' }, { type: 'dialogue', speaker: 'N', text: 'selesai' }
    ];
    const editor = buatEditorDom();
    try {
        const tujuan = satuTujuan(editor, naskah);
        assert.equal(tujuan.edge.type, 'phase_jump');
        assert.notEqual(tujuan.target.type, 'missing');
    } finally {
        editor.tutup();
    }
});

test('graph memakai simbol dokumen yang sekarang, bukan dokumen sebelumnya', () => {
    const editor = buatEditorDom();
    try {
        const naskah = sublabelScript([], 'Induk.Anak');
        assert.equal(satuTujuan(editor, naskah).target.type, 'sublabel');

        editor.lepaskanChapter();
        const lain = [
            { type: 'phase', name: 'Bab Dua' }, { type: 'label', name: 'Pergi' },
            { type: 'dialogue', speaker: 'N', text: 'isi' },
            { type: 'choice', text: 'Ke mana?', choices: [{ text: 'tujuan', jump: 'Induk.Anak' }] }
        ];
        assert.equal(satuTujuan(editor, lain).target.type, 'missing');
    } finally {
        editor.tutup();
    }
});

// --- Data dropdown target memakai inventaris yang sama ---

function opsiDropdown(editor, selector) {
    return [...editor.win.document.querySelectorAll(selector)]
        .map(select => [...select.options].map(o => o.value));
}

test('dropdown label menawarkan nama lengkap sub-label, bukan alias pendek', () => {
    const editor = buatEditorDom();
    try {
        editor.buka([
            { type: 'phase', name: 'Awal' },
            { type: 'label', name: 'Induk' },
            { type: 'dialogue', speaker: 'N', text: 'induk' },
            { type: 'label', name: 'Induk.Anak' },
            { type: 'dialogue', speaker: 'N', text: 'sub' },
            { type: 'label', name: 'Lain' },
            { type: 'dialogue', speaker: 'N', text: 'lain' }
        ]);
        editor.win.updateAllJumpTargetDropdowns();

        const semua = opsiDropdown(editor, '.label-jump-target, .sub-label-jump-target').flat();
        assert.ok(semua.includes('fase:Awal'), JSON.stringify(semua));
        assert.equal(semua.includes('Anak'), false,
            'Alias pendek bukan tujuan yang dikenal runtime, jadi ia tidak boleh ditawarkan.');
    } finally {
        editor.tutup();
    }
});

test('nilai target lama yang tidak ada di daftar opsi tetap dipertahankan', () => {
    const editor = buatEditorDom();
    try {
        editor.buka([
            { type: 'phase', name: 'Awal' },
            { type: 'label', name: 'Pergi' },
            { type: 'dialogue', speaker: 'N', text: 'isi' },
            { type: 'jump', target: 'Tujuan Yang Sudah Dihapus' }
        ]);
        editor.win.updateAllJumpTargetDropdowns();

        const select = editor.win.document.querySelector('.label-jump-target');
        assert.ok(select, 'Dropdown label harus ada.');
        assert.equal(select.value, 'Tujuan Yang Sudah Dihapus',
            'Menyegarkan daftar opsi tidak boleh diam-diam mengganti tujuan yang sudah ditulis kreator.');
    } finally {
        editor.tutup();
    }
});

// --- Review R4: penyaring edge tidak boleh memutuskan dari awalan teks ---
//
// Koreksi R1 benar di layanan, tetapi dua pembentuk edge SEBELUM PASS 3 masih
// membuang target berawalan `##` dengan `startsWith`. Akibatnya tujuan yang sah
// kehilangan panahnya sama sekali, dan nama hilang berbentuk serupa kehilangan
// diagnosisnya: bukan panah yang salah, melainkan tidak ada panah untuk diperiksa.
// Dua pintu masuknya diuji terpisah, karena memperbaiki satu saja meninggalkan
// yang lain.

function naskahJumpLabel(target, deklarasi) {
    return [
        { type: 'phase', name: 'Awal' },
        { type: 'label', name: 'Pergi' },
        { type: 'dialogue', speaker: 'N', text: 'isi' },
        { type: 'jump', target },
        ...(deklarasi || [])
    ];
}

function naskahChoice(target, deklarasi) {
    return [
        { type: 'phase', name: 'Awal' },
        { type: 'label', name: 'Pergi' },
        { type: 'dialogue', speaker: 'N', text: 'isi' },
        { type: 'choice', text: 'Ke mana?', choices: [{ text: 'tujuan', jump: target }] },
        ...(deklarasi || [])
    ];
}

test('target berbentuk perintah yang punya simbol tetap digambar, lewat kedua pintu masuk', () => {
    const deklarasi = [
        { type: 'label', name: '##CUSTOM##' },
        { type: 'dialogue', speaker: 'N', text: 'tujuan benar' }
    ];

    for (const [nama, naskah] of [
        ['jump label', naskahJumpLabel('##CUSTOM##', deklarasi)],
        ['opsi choice', naskahChoice('##CUSTOM##', deklarasi)]
    ]) {
        assert.equal(nav.resolveTarget('##CUSTOM##', naskah).status, 'found', nama);
        assert.notEqual(core.resolveNavigationTarget('##CUSTOM##', naskah).index, -1, nama);

        const editor = buatEditorDom();
        try {
            const g = graph(editor, naskah);
            const lompatan = g.jumps();
            assert.equal(lompatan.length, 1, nama + ': panahnya tidak boleh hilang');
            assert.equal(lompatan[0].target.type, 'label', nama);
        } finally {
            editor.tutup();
        }
    }
});

test('nama berawalan ## tanpa penutup juga sampai ke resolver', () => {
    const deklarasi = [
        { type: 'label', name: '##Awalan' },
        { type: 'dialogue', speaker: 'N', text: 'tujuan benar' }
    ];

    for (const [nama, naskah] of [
        ['jump label', naskahJumpLabel('##Awalan', deklarasi)],
        ['opsi choice', naskahChoice('##Awalan', deklarasi)]
    ]) {
        const editor = buatEditorDom();
        try {
            assert.equal(graph(editor, naskah).jumps().length, 1, nama);
        } finally {
            editor.tutup();
        }
    }
});

test('nama berbentuk perintah yang hilang tetap didiagnosis graph', () => {
    // Tanpa edge, tidak ada yang diperiksa, dan kreator tidak melihat apa pun.
    for (const [nama, naskah] of [
        ['jump label', naskahJumpLabel('##MISSING##')],
        ['opsi choice', naskahChoice('##MISSING##')]
    ]) {
        const editor = buatEditorDom();
        try {
            const g = graph(editor, naskah);
            assert.equal(g.jumps().length, 1, nama);
            assert.equal(g.jumps()[0].target.type, 'missing', nama);
        } finally {
            editor.tutup();
        }
    }
});

test('kontrol: perintah resmi tetap digambar sebagai perintah, bukan sebagai tujuan', () => {
    for (const [nama, naskah] of [
        ['jump label', naskahJumpLabel('##EXIT_LABEL##')],
        ['opsi choice', naskahChoice('##SKIP_ALL_LABEL##')]
    ]) {
        const editor = buatEditorDom();
        try {
            const g = graph(editor, naskah);
            assert.equal(g.jumps().length, 0, nama + ': perintah bukan edge lompatan');
            assert.equal(g.ofType('missing').length, 0, nama);
            assert.ok(g.nodes.some(n => n.type === 'exit' || n.type === 'cmd'), nama);
        } finally {
            editor.tutup();
        }
    }
});
