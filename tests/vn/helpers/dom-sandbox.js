// Sandbox seadanya untuk modul editor dan player yang ditulis sebagai classic
// script. Modul-modul itu membaca puluhan global yang aslinya dibuat vnManager.html
// atau player.html: tombol, panel, dan helper lintas-berkas. Menyediakannya satu
// per satu berarti menyalin setengah halaman editor ke dalam test, dan daftarnya
// ikut berubah tiap kali ada tombol baru.
//
// Jadi sandbox-nya dibikin permisif lewat Proxy: global yang tidak dikenal dijawab
// dengan elemen tiruan, bukan ReferenceError. Yang benar-benar diuji tetap
// disuntikkan eksplisit lewat `base`, dan nama global yang sempat "diarang" bisa
// dibaca dari `globalTakDikenal` kalau suatu saat perlu tahu apa yang tersentuh.
//
// Ini BUKAN pengganti DOM sungguhan. Elemen tiruan tidak mem-parse innerHTML dan
// tidak punya tree, jadi apa pun yang menumbuhkan kartu dari HTML string harus
// diuji di tempat lain.
const vm = require('node:vm');

function elemenTiruan(tag = 'div') {
    const kelas = new Set();
    const el = {
        tagName: String(tag).toUpperCase(),
        style: {},
        dataset: {},
        children: [],
        value: '',
        textContent: '',
        innerHTML: '',
        disabled: false,
        isConnected: true,
        firstElementChild: null,
        parentElement: null,
        classList: {
            add(...v) { v.forEach(x => kelas.add(x)); },
            remove(...v) { v.forEach(x => kelas.delete(x)); },
            contains(x) { return kelas.has(x); },
            toggle(x, on) { if (on) kelas.add(x); else kelas.delete(x); }
        },
        appendChild(anak) { el.children.push(anak); return anak; },
        insertAdjacentElement() {},
        addEventListener() {},
        removeEventListener() {},
        setAttribute() {},
        getAttribute() { return null; },
        removeAttribute() {},
        hasAttribute() { return false; },
        querySelector() { return null; },
        querySelectorAll() { return []; },
        closest() { return null; },
        remove() {},
        focus() {},
        blur() {},
        click() {}
    };
    return el;
}

function dokumenTiruan() {
    return {
        body: elemenTiruan('body'),
        documentElement: elemenTiruan('html'),
        baseURI: 'file:///novel/halaman.html',
        hidden: false,
        activeElement: null,
        getElementById() { return elemenTiruan(); },
        querySelector() { return elemenTiruan(); },
        querySelectorAll() { return []; },
        createElement(tag) { return elemenTiruan(tag); },
        createTextNode(teks) { return { textContent: teks }; },
        addEventListener() {},
        removeEventListener() {}
    };
}

function buatSandboxLonggar(base = {}) {
    const globalTakDikenal = new Set();
    const isi = Object.assign({
        console: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
        document: dokumenTiruan(),
        navigator: { userAgent: 'node-test', language: 'id' },
        location: { href: 'file:///novel/halaman.html' },
        MutationObserver: class {
            observe() {}
            disconnect() {}
            takeRecords() { return []; }
        },
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        queueMicrotask,
        requestAnimationFrame(fn) { return setTimeout(() => fn(Date.now()), 0); },
        cancelAnimationFrame(id) { clearTimeout(id); },
        performance: { now: () => Date.now() },
        URL,
        JSON, Math, Date, Object, Array, String, Number, Boolean, Promise,
        Set, Map, WeakMap, WeakSet, Error, TypeError, RangeError, RegExp, Symbol,
        parseInt, parseFloat, isNaN, isFinite,
        encodeURIComponent, decodeURIComponent, encodeURI, decodeURI
    }, base);

    const sandbox = new Proxy(isi, {
        has() { return true; },
        get(target, kunci) {
            if (kunci in target) return target[kunci];
            if (typeof kunci === 'symbol') return undefined;
            globalTakDikenal.add(kunci);
            return elemenTiruan();
        },
        set(target, kunci, nilai) { target[kunci] = nilai; return true; }
    });

    // `window` dan `globalThis` harus menunjuk Proxy-nya, bukan objek dasarnya:
    // modul repo ini rajin menulis `window.namaFungsi = ...` lalu membacanya lagi
    // sebagai global telanjang.
    isi.window = sandbox;
    isi.globalThis = sandbox;
    vm.createContext(sandbox);
    return { sandbox, isi, globalTakDikenal };
}

module.exports = { elemenTiruan, dokumenTiruan, buatSandboxLonggar };
