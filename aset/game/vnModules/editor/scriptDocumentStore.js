// === scriptDocumentStore.js ===
// State dokumen naskah satu chapter (VN-07 B): isi, identitas pemuatan, revision,
// baseline tersimpan, dan history Undo/Redo. Murni, tanpa DOM dan tanpa IPC.
// Kanvas editor (scriptEditor.js) yang membawa isinya ke sini lewat serializer
// produk; kontraknya di KONTRAK-DOKUMEN-EDITOR-VN.md.
//
// Tiga penghitung yang gampang tertukar:
//   generation  naik tiap dokumen dibuka atau ditutup. Chapter yang sama dibuka
//               ulang tetap dokumen lain, jadi jawaban save milik pemuatan lama
//               tidak pernah menyentuh baseline pemuatan baru.
//   revision    naik tiap ISI berubah, termasuk Undo/Redo. Bukan revisi disk:
//               itu sha256 script.json (`_scriptDiskRevision`), urusan gerbang tulis.
//   history     langkah Undo. Satu langkah bisa memuat banyak revision (ketikan
//               dikelompokkan sampai closeGroup()).

(function initScriptDocumentStore(root) {
    'use strict';

    const DEFAULT_HISTORY_LIMIT = 40;
    let unhashable = 0;

    // Rumus yang sama dengan pembanding dirty, hash payload Simpan, dan tawaran
    // draft (scriptDraftRecovery.js). Mengganti rumus di sini mengubah semuanya
    // sekaligus, termasuk perbandingan draft lama dengan baseline.
    function hashScriptContent(content) {
        try {
            return JSON.stringify(content);
        } catch (error) {
            // Isi yang tidak bisa di-hash tidak boleh sama dengan apa pun: lebih baik
            // terbaca kotor daripada bersih padahal belum tersimpan.
            unhashable++;
            return '\u0000tidak-terhash:' + unhashable;
        }
    }

    const ARRAY_PROTO = Object.getPrototypeOf([]);
    const OBJECT_PROTO = Object.getPrototypeOf({});

    // Salinan dalam yang setia pada keluaran serializer. JSON.parse(JSON.stringify())
    // tidak dipakai karena mengubah NaN jadi null sebelum sampai ke gerbang tulis, dan
    // itu sudah normalisasi format baru. Kunci `__proto__` milik data dipasang lewat
    // defineProperty supaya tidak berubah jadi prototipe dan hilang dari payload.
    //
    // Prototipe salinan mengikuti sumbernya. Di aplikasi semuanya satu realm dan
    // cabang setPrototypeOf tidak pernah jalan; di test (jsdom, sandbox vm) isi
    // kanvas bisa lahir di realm lain, dan payload Simpan harus tetap objek biasa
    // dari realm yang sama dengan keluaran serializer seperti sebelum ada dokumen.
    function cloneScriptContent(value) {
        if (Array.isArray(value)) {
            const out = [];
            const proto = Object.getPrototypeOf(value);
            if (proto !== ARRAY_PROTO) Object.setPrototypeOf(out, proto);
            for (let i = 0; i < value.length; i++) out[i] = cloneScriptContent(value[i]);
            return out;
        }
        if (value !== null && typeof value === 'object') {
            const out = {};
            const proto = Object.getPrototypeOf(value);
            if (proto !== OBJECT_PROTO) Object.setPrototypeOf(out, proto);
            const keys = Object.keys(value);
            for (let i = 0; i < keys.length; i++) {
                const key = keys[i];
                if (key === '__proto__') {
                    Object.defineProperty(out, key, {
                        value: cloneScriptContent(value[key]),
                        enumerable: true, writable: true, configurable: true
                    });
                } else {
                    out[key] = cloneScriptContent(value[key]);
                }
            }
            return out;
        }
        return value;
    }

    function normalizeLimit(limit) {
        const n = Math.floor(Number(limit));
        return Number.isFinite(n) && n >= 1 ? n : DEFAULT_HISTORY_LIMIT;
    }

    function requireContent(content) {
        if (!Array.isArray(content)) throw new TypeError('Isi dokumen naskah harus array entri.');
    }

    function createScriptDocumentStore(options) {
        // Batas dihitung seperti history lama: jumlah potret termasuk isi sekarang.
        // 40 berarti 39 langkah Undo; mode chapter besar memakai 8.
        let historyLimit = normalizeLimit(options && options.historyLimit);
        let generation = 0;
        let revisionCounter = 0;
        let owner = null;
        let current = null;
        let baseline = null;
        let undoStack = [];
        let redoStack = [];
        let groupOpen = false;

        function pushBounded(stack, entry) {
            stack.push(entry);
            while (stack.length > historyLimit - 1) stack.shift();
        }

        function reset() {
            owner = null;
            current = null;
            baseline = null;
            undoStack = [];
            redoStack = [];
            groupOpen = false;
        }

        /** Dokumen baru: history kosong, baseline = isi yang dibuka. */
        function open(key, content) {
            requireContent(content);
            reset();
            generation++;
            owner = { key: String(key), generation };
            const hash = hashScriptContent(content);
            current = { content: cloneScriptContent(content), hash, revision: ++revisionCounter };
            baseline = { hash, revision: current.revision };
            return { key: owner.key, generation };
        }

        function close() {
            reset();
            generation++;
        }

        /**
         * Isi kanvas terbaru. Perubahan pertama sesudah closeGroup() membuka satu
         * langkah Undo; perubahan berikutnya masuk ke langkah yang sama. `amend`
         * menempelkan perubahan ke langkah yang sedang berjalan tanpa membuka langkah
         * baru: dipakai untuk perbedaan yang ditemukan pembacaan paksa tanpa sinyal
         * suntingan apa pun.
         *
         * Isi yang berubah selalu memotong Redo, amend juga: cabang lama dibangun di
         * atas isi yang sudah tidak ada, dan Redo ke sana membuang perubahan yang
         * barusan diakui (mis. sudah disimpan). Satu-satunya pengecualian
         * `amend` + `preserveRedo`, untuk perbedaan yang cuma bentuk ekstraksi isi
         * yang sama (kartu ringkas dibuka jadi kartu penuh); pemanggil yang menjamin.
         */
        function commit(content, commitOptions) {
            if (!owner) return false;
            requireContent(content);
            const hash = hashScriptContent(content);
            if (hash === current.hash) return false;
            const amend = !!(commitOptions && commitOptions.amend);
            if (!amend && !groupOpen) {
                pushBounded(undoStack, current);
                groupOpen = true;
            }
            if (!(amend && commitOptions.preserveRedo)) redoStack = [];
            current = { content: cloneScriptContent(content), hash, revision: ++revisionCounter };
            return true;
        }

        function closeGroup() {
            groupOpen = false;
        }

        function restore(entry) {
            current = { content: entry.content, hash: entry.hash, revision: ++revisionCounter };
            return snapshot();
        }

        function undo() {
            if (!owner) return null;
            groupOpen = false;
            if (undoStack.length === 0) return null;
            redoStack.push(current);
            return restore(undoStack.pop());
        }

        function redo() {
            if (!owner) return null;
            groupOpen = false;
            if (redoStack.length === 0) return null;
            pushBounded(undoStack, current);
            return restore(redoStack.pop());
        }

        /** Potret lepas: isinya salinan, mengubahnya tidak menyentuh dokumen atau history. */
        function snapshot() {
            if (!owner) return null;
            return Object.assign(describe(), { content: cloneScriptContent(current.content) });
        }

        /** Keadaan tanpa isi, murah untuk tombol dan penanda kotor. */
        function describe() {
            if (!owner) {
                return { open: false, generation, historyLimit, undoDepth: 0, redoDepth: 0, dirty: false };
            }
            return {
                open: true,
                key: owner.key,
                generation: owner.generation,
                revision: current.revision,
                hash: current.hash,
                dirty: current.hash !== baseline.hash,
                savedRevision: baseline.revision,
                savedHash: baseline.hash,
                undoDepth: undoStack.length,
                redoDepth: redoStack.length,
                historyLimit
            };
        }

        /**
         * Tandai potret yang BENAR-BENAR ditulis sebagai baseline. Isi sekarang boleh
         * sudah lebih baru (ketikan selama save) dan tetap kotor. Potret milik
         * generasi lain ditolak; history tidak disentuh.
         */
        function markSaved(saved) {
            if (!owner || !saved || saved.generation !== owner.generation || typeof saved.hash !== 'string') {
                return false;
            }
            baseline = {
                hash: saved.hash,
                revision: typeof saved.revision === 'number' ? saved.revision : null
            };
            return true;
        }

        function setHistoryLimit(limit) {
            historyLimit = normalizeLimit(limit);
            while (undoStack.length > historyLimit - 1) undoStack.shift();
            // Dasar tumpukan Redo adalah langkah yang paling jauh ke depan.
            while (redoStack.length > historyLimit - 1) redoStack.shift();
        }

        return Object.freeze({
            open,
            close,
            commit,
            closeGroup,
            undo,
            redo,
            snapshot,
            describe,
            markSaved,
            setHistoryLimit,
            isOpen: () => owner !== null,
            isDirty: () => !!owner && current.hash !== baseline.hash,
            baselineHash: () => (owner ? baseline.hash : null),
            generation: () => generation,
            revision: () => (owner ? current.revision : null),
            undoDepth: () => undoStack.length,
            redoDepth: () => redoStack.length
        });
    }

    root.VNScriptDocumentStore = Object.freeze({
        DEFAULT_HISTORY_LIMIT,
        createScriptDocumentStore,
        hashScriptContent,
        cloneScriptContent
    });
})(typeof window !== 'undefined' ? window : globalThis);
