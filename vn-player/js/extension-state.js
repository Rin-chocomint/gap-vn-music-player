/**
 * VN Player: format state extension (VN-06 B)
 *
 * Satu berkas dipakai dua sisi: dimuat player lewat <script> (global
 * `VNExtensionState`, sebelum extension-loader.js), dan di-require main
 * (`vn-engine/save-system.js`, `vn-engine/extension-state-snapshot.js`). Aturan
 * "data apa yang boleh masuk save" cuma boleh ada satu. Dua salinan yang diam-diam
 * berbeda berarti renderer meloloskan sesuatu yang main tolak saat menulis, atau
 * lebih buruk, main menerima saat menulis lalu menolak berkas yang sama saat dimuat.
 *
 * Bentuk blok di berkas save (kunci `extensionState` di tingkat atas envelope):
 *
 *   { "format": 1,
 *     "namespaces": { "<namespace>": { "version": <bulat >= 1>, "data": <JSON> } } }
 *
 * Kontraknya di KONTRAK-EXTENSION-VN.md bagian 10.
 */
(function (factory) {
    const api = factory();
    // Di renderer Electron dengan nodeIntegration, `module` juga ada di halaman,
    // jadi keberadaan `module` bukan penanda "ini Node". Yang membedakan dokumen.
    if (typeof document === 'undefined' && typeof module === 'object' && module && module.exports) {
        module.exports = api;
    } else {
        globalThis.VNExtensionState = api;
    }
})(function () {
    'use strict';

    const FORMAT = 1;

    // Batasnya sengaja kecil. Autosave ditulis sinkron di thread main pada tiap batas
    // fase dan sesudah tiap pilihan, dan daftar slot membaca seluruh isi tiap berkas
    // save. State cerita milik extension (skor, koleksi, penanda) muat dalam beberapa
    // kilobyte; yang mendekati batas ini hampir selalu kecelakaan, mis. potongan DOM,
    // cache aset, atau riwayat yang tumbuh tanpa ujung. Aset tempatnya berkas.
    // Kedalaman dibatasi supaya graf objek yang tak sengaja ikut (node, instance
    // kelas yang saling menunjuk) ditolak dengan pesan, bukan stack overflow.
    const LIMITS = Object.freeze({
        namespaceLength: 64,
        namespaces: 32,
        depth: 32,
        namespaceBytes: 64 * 1024,
        totalBytes: 256 * 1024
    });

    // Huruf kecil, angka, `-`/`_` di dalam segmen, segmen dipisah titik, diawali
    // huruf. Nama ini kunci di save, jadi harus stabil: bukan nama berkas, bukan
    // versi paket. `__proto__` dan sejenisnya tidak pernah lolos pola ini.
    const NAMESPACE_PATTERN = /^[a-z][a-z0-9]*(?:[-_][a-z0-9]+)*(?:\.[a-z][a-z0-9]*(?:[-_][a-z0-9]+)*)*$/;

    const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

    function isNamespace(value) {
        return typeof value === 'string' && value.length > 0 &&
            value.length <= LIMITS.namespaceLength && NAMESPACE_PATTERN.test(value);
    }

    function isStateVersion(value) {
        return Number.isSafeInteger(value) && value >= 1;
    }

    // Diperiksa lewat rantai prototype, bukan `=== Object.prototype`: objek bisa
    // datang dari realm lain (test memakai vm, IPC membuat objek baru), dan yang
    // dicari cuma "objek data biasa", bukan Date, Map, instance kelas, atau node.
    function isPlainObject(value) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
        const proto = Object.getPrototypeOf(value);
        return proto === null || Object.getPrototypeOf(proto) === null;
    }

    function describeValue(value) {
        if (value === null) return 'null';
        if (typeof value !== 'object') return typeof value;
        const tag = Object.prototype.toString.call(value).slice(8, -1);
        const proto = Object.getPrototypeOf(value);
        const name = proto && proto.constructor && typeof proto.constructor.name === 'string'
            ? proto.constructor.name : '';
        return name && name !== tag ? name + ' (' + tag + ')' : tag;
    }

    function utf8Length(text) {
        let bytes = 0;
        for (let i = 0; i < text.length; i++) {
            const code = text.charCodeAt(i);
            if (code < 0x80) bytes += 1;
            else if (code < 0x800) bytes += 2;
            else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length &&
                text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff) {
                bytes += 4;
                i++;
            } else bytes += 3;
        }
        return bytes;
    }

    function pathLabel(path) {
        return path.length > 120 ? path.slice(0, 117) + '...' : path;
    }

    function keyLabel(key) {
        return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? '.' + key : '[' + JSON.stringify(key) + ']';
    }

    /**
     * Salinan lepas sebuah nilai JSON, atau penolakan dengan lokasi nilainya.
     *
     * Yang ditolak justru yang JSON.stringify telan tanpa suara: undefined, fungsi,
     * symbol, NaN/Infinity (jadi null), array berlubang, properti non-enumerable
     * atau berkunci symbol, getter (kode hidup, bukan data), Date/Map/kelas (berubah
     * bentuk), dan referensi melingkar. Menyimpan "yang tersisa sesudah stringify"
     * berarti extension memulihkan data yang berbeda dari yang ia serahkan, dan
     * bedanya baru terasa jauh sesudah save dimuat.
     *
     * Kunci dipasang lewat defineProperty: `__proto__` dari data menjadi properti
     * biasa, tidak pernah mengganti prototype salinannya. -0 disimpan sebagai 0,
     * sama dengan hasil JSON.
     *
     * @param {*} value
     * @param {{maxBytes?: number, label?: string}} [options]
     * @returns {{ok: true, value: *, bytes: number}|{ok: false, reason: string}}
     */
    function copyJson(value, options) {
        const opts = options || {};
        const maxBytes = typeof opts.maxBytes === 'number' ? opts.maxBytes : LIMITS.namespaceBytes;
        const root = opts.label || 'data';
        const ancestors = [];
        let failure = null;

        function fail(path, reason) {
            if (!failure) failure = pathLabel(path) + ': ' + reason;
            return undefined;
        }

        function walk(current, path, depth) {
            if (failure) return undefined;
            if (current === null) return null;
            switch (typeof current) {
                case 'string':
                case 'boolean':
                    return current;
                case 'number':
                    if (!Number.isFinite(current)) {
                        return fail(path, 'angka ' + String(current) + ' tidak dapat ditulis ke JSON (menjadi null)');
                    }
                    return current === 0 ? 0 : current;
                case 'undefined':
                    return fail(path, 'undefined hilang saat ditulis ke JSON');
                case 'function':
                    return fail(path, 'fungsi bukan data dan tidak dapat disimpan');
                case 'symbol':
                case 'bigint':
                    return fail(path, typeof current + ' tidak dapat ditulis ke JSON');
                default:
                    break;
            }
            if (depth >= LIMITS.depth) {
                return fail(path, 'lebih dalam dari ' + LIMITS.depth + ' tingkat');
            }
            if (ancestors.indexOf(current) >= 0) return fail(path, 'referensi melingkar');
            ancestors.push(current);
            try {
                if (Array.isArray(current)) {
                    const keys = Reflect.ownKeys(current);
                    if (keys.length !== current.length + 1) {
                        return fail(path, 'array berlubang atau membawa properti tambahan');
                    }
                    const out = [];
                    for (let i = 0; i < current.length; i++) {
                        const descriptor = Object.getOwnPropertyDescriptor(current, i);
                        if (!descriptor) return fail(path, 'array berlubang di indeks ' + i);
                        if (descriptor.get || descriptor.set) return fail(path + '[' + i + ']', 'getter/setter bukan data');
                        out.push(walk(descriptor.value, path + '[' + i + ']', depth + 1));
                        if (failure) return undefined;
                    }
                    return out;
                }
                if (!isPlainObject(current)) {
                    return fail(path, describeValue(current) + ' bukan objek data biasa; ubah ke objek/array/teks/angka sendiri');
                }
                const out = {};
                for (const key of Reflect.ownKeys(current)) {
                    if (typeof key === 'symbol') return fail(path, 'kunci symbol hilang saat ditulis ke JSON');
                    const descriptor = Object.getOwnPropertyDescriptor(current, key);
                    const childPath = path + keyLabel(key);
                    if (descriptor.get || descriptor.set) return fail(childPath, 'getter/setter bukan data');
                    if (!descriptor.enumerable) return fail(childPath, 'properti non-enumerable hilang saat ditulis ke JSON');
                    const child = walk(descriptor.value, childPath, depth + 1);
                    if (failure) return undefined;
                    Object.defineProperty(out, key, { value: child, enumerable: true, writable: true, configurable: true });
                }
                return out;
            } finally {
                ancestors.pop();
            }
        }

        let copy;
        try {
            copy = walk(value, root, 0);
        } catch (error) {
            // Proxy atau objek eksotis yang melempar saat dibaca.
            return { ok: false, reason: pathLabel(root) + ': tidak dapat dibaca (' + (error && error.message ? error.message : String(error)) + ')' };
        }
        if (failure) return { ok: false, reason: failure };
        const bytes = utf8Length(JSON.stringify(copy));
        if (bytes > maxBytes) {
            return { ok: false, reason: pathLabel(root) + ': ' + bytes + ' byte, melebihi batas ' + maxBytes + ' byte' };
        }
        return { ok: true, value: copy, bytes };
    }

    /**
     * Periksa blok `extensionState` seutuhnya dan kembalikan salinan lepasnya.
     *
     * Dipakai di tiga titik yang sama ketatnya: main sebelum menulis save, main
     * sebelum mengganti sesi saat memuat, dan player sebelum memulihkan. Format yang
     * lebih baru ditandai `future` supaya pesannya menyuruh memperbarui aplikasi,
     * bukan menyebut berkasnya rusak.
     *
     * @returns {{ok: true, block: object, namespaces: string[], bytes: number}|
     *   {ok: false, reason: string, future?: boolean}}
     */
    function checkBlock(block) {
        if (!isPlainObject(block)) return { ok: false, reason: 'blok state extension bukan objek' };
        for (const key of Object.keys(block)) {
            if (key !== 'format' && key !== 'namespaces') {
                return { ok: false, reason: 'blok state extension membawa kunci tak dikenal ' + JSON.stringify(key) };
            }
        }
        const format = block.format;
        if (!Number.isSafeInteger(format) || format < 1) {
            return { ok: false, reason: 'penanda format blok state extension tidak sah (' + JSON.stringify(format) + ')' };
        }
        if (format > FORMAT) {
            return { ok: false, future: true, reason: 'blok state extension memakai format ' + format + ' yang lebih baru dari aplikasi ini (format ' + FORMAT + ')' };
        }
        const namespaces = block.namespaces;
        if (!isPlainObject(namespaces)) return { ok: false, reason: 'daftar namespace state extension bukan objek' };
        const names = Reflect.ownKeys(namespaces);
        if (names.length > LIMITS.namespaces) {
            return { ok: false, reason: names.length + ' namespace state extension, melebihi batas ' + LIMITS.namespaces };
        }
        const out = {};
        let total = 0;
        for (const name of names) {
            if (typeof name !== 'string' || !isNamespace(name)) {
                return { ok: false, reason: 'nama namespace ' + JSON.stringify(String(name)) + ' tidak sah' };
            }
            const descriptor = Object.getOwnPropertyDescriptor(namespaces, name);
            if (!descriptor.enumerable || descriptor.get || descriptor.set) {
                return { ok: false, reason: 'namespace ' + name + ' bukan data biasa' };
            }
            const entry = descriptor.value;
            if (!isPlainObject(entry)) return { ok: false, reason: 'isi namespace ' + name + ' bukan objek' };
            for (const key of Object.keys(entry)) {
                if (key !== 'version' && key !== 'data') {
                    return { ok: false, reason: 'namespace ' + name + ' membawa kunci tak dikenal ' + JSON.stringify(key) };
                }
            }
            if (!isStateVersion(entry.version)) {
                return { ok: false, reason: 'versi namespace ' + name + ' harus bilangan bulat >= 1, bukan ' + JSON.stringify(entry.version) };
            }
            if (!hasOwn(entry, 'data')) return { ok: false, reason: 'namespace ' + name + ' tidak membawa data' };
            const copy = copyJson(entry.data, { label: name });
            if (!copy.ok) return { ok: false, reason: copy.reason };
            total += copy.bytes;
            if (total > LIMITS.totalBytes) {
                return { ok: false, reason: 'total state extension melebihi batas ' + LIMITS.totalBytes + ' byte' };
            }
            Object.defineProperty(out, name, {
                value: { version: entry.version, data: copy.value },
                enumerable: true, writable: true, configurable: true
            });
        }
        return { ok: true, block: { format: FORMAT, namespaces: out }, namespaces: names.slice().sort(), bytes: total };
    }

    return Object.freeze({
        FORMAT,
        LIMITS,
        isNamespace,
        isStateVersion,
        isPlainObject,
        copyJson,
        checkBlock
    });
});
