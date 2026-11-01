'use strict';
// =============================================
// Langkah kelanjutan cerita bersama (VN-06 C2)
// =============================================
// "Apa yang dilakukan core saat renderer maju, menjawab pilihan, mengisi teks,
// menuntaskan transisi, atau mundur" dulu tertulis di handler IPC lama lalu
// tersalin di adapter capability C1. Dua salinan berarti suatu hari keduanya
// berbeda tanpa suara. Sekarang keduanya memanggil fungsi di sini.
//
// Yang TIDAK ada di sini: penilaian pengirim dan sesi. Itu tetap milik pemanggil
// masing-masing: gerbang preview/token sesi untuk handler lama, pendaftaran dokumen
// untuk pintu capability. Cabang preview label juga tetap di ipc-handlers.js.

/**
 * @param {object} engineCore modul core.js
 */
function createStoryContinuation(engineCore) {
    // Urutan handler `vn-engine:ready` cabang non-preview.
    function ready() {
        // Sesi yang dipulihkan di jeda autoDialogue sudah menjawab pilihannya.
        // Tanpa ini panel opsi tampil lagi dan efek opsinya bisa jalan dua kali.
        const resumed = engineCore.resumeAnsweredChoice();
        if (resumed) console.log('[VN Engine] Pilihan yang sudah dijawab dilanjutkan, tidak ditawarkan ulang.');
        engineCore.processAndSendVNUpdate();
        return resumed;
    }

    // Urutan handler `vn-engine:request-next-line` cabang non-preview.
    function next() {
        const state = engineCore.getState();
        // Ada-tidaknya yang menentukan, bukan isinya: "" adalah pilihan terjawab
        // dengan kelanjutan linear, dan ia tetap harus dikomit lalu dihapus. Dibaca
        // sebagai falsy, penandanya tertinggal di state dan ikut ke save berikutnya.
        if (typeof state.currentVNState.pendingJump === 'string') {
            const target = state.currentVNState.pendingJump;
            delete state.currentVNState.pendingJump;
            engineCore.commitChoiceTarget(target);
        } else {
            engineCore.incrementIndex();
        }
        engineCore.processAndSendVNUpdate();
    }

    // `vn-engine:transition-done`: label berlatar sudah selesai ditampilkan.
    function transitionDone() {
        engineCore.incrementIndex();
        engineCore.processAndSendVNUpdate();
    }

    /** Mundur satu baris tampil; false bila riwayatnya kosong. */
    function prev() {
        return engineCore.requestPrevLine();
    }

    /**
     * Jawab pilihan dari intent minimal `{ choiceToken, optionIndex }`.
     * @param {object} intent
     * @param {object} options
     * @param {function(object): void} options.sendAutoDialogue pengirim payload dialog
     *   otomatis (opsi ber-autoDialogue) ke dokumen player pemanggil
     * @param {boolean} [options.allowLegacyCustom] cabang kompatibilitas Custom Player
     *   lama; hanya handler IPC lama yang boleh menyalakannya
     * @returns {{ok: boolean, reason?: string, autoDialogue?: boolean}}
     */
    function choose(intent, options) {
        const opts = options || {};
        const state = engineCore.getState();
        let choice;
        let originalChoiceLine;

        // Compatibility branch TERBATAS untuk Custom Player lama yang menjalankan
        // interpreter sendiri. Player global dan engine-shim tidak pernah masuk
        // cabang ini, sehingga object forged dari renderer tidak menjadi authority.
        const isLegacyCustomPayload = opts.allowLegacyCustom === true &&
            state.playerAuthorityMode === 'legacy-custom' &&
            intent && typeof intent === 'object' && !Array.isArray(intent) &&
            intent.choiceToken === undefined && intent.optionIndex === undefined;
        if (isLegacyCustomPayload) {
            console.warn('[VN Engine] Custom Player memakai payload choice legacy; migrasikan ke interpreter/API miliknya sendiri.');
            choice = intent;
            originalChoiceLine = state.currentVNScript[state.currentVNIndex];
            if (!originalChoiceLine || originalChoiceLine.type !== 'choice') return { ok: false, reason: 'baris sekarang bukan choice' };
        } else {
            const resolved = engineCore.resolveChoiceIntent(intent);
            if (!resolved.ok) {
                console.warn(`[VN Engine] Intent choice ditolak: ${resolved.reason}`);
                return { ok: false, reason: resolved.reason };
            }
            choice = resolved.choice;
            originalChoiceLine = resolved.entry;
        }

        // Batas rollback baru dibuat SETELAH intent tervalidasi. Payload forged
        // tidak boleh menghapus kemampuan pemain untuk rollback/memilih ulang.
        engineCore.clearRollbackHistory('choice dijawab');
        const choiceText = engineCore.interpolateVars(choice.text, state.currentVNState.variables || {});

        if (choice.setVariable) {
            if (!state.currentVNState.variables) state.currentVNState.variables = {};
            engineCore.applySetVar(state.currentVNState.variables, choice.setVariable.name, choice.setVariable.op, choice.setVariable.value, choice.setVariable.index);
        }

        if (originalChoiceLine.autoDialogue && choiceText) {
            const top = state.currentVNState.backgroundStack[state.currentVNState.backgroundStack.length - 1];
            const autoDialoguePayload = {
                type: 'dialogue',
                text: choiceText,
                bgm: state.currentVNState.lastBgmState?.src,
                bgmVolume: state.currentVNState.lastBgmState?.volume,
                background: top?.src,
                backgroundMode: top?.mode,
                sprite: originalChoiceLine.sprite,
                sprite2: originalChoiceLine.sprite2,
                spriteCenter: originalChoiceLine.spriteCenter,
                spriteAnim: originalChoiceLine.spriteAnim,
                sprite2Anim: originalChoiceLine.sprite2Anim,
                spriteCenterAnim: originalChoiceLine.spriteCenterAnim,
                spriteScale: originalChoiceLine.spriteScale,
                sprite2Scale: originalChoiceLine.sprite2Scale,
                spriteCenterScale: originalChoiceLine.spriteCenterScale,
                charSprites: originalChoiceLine.charSprites
            };

            if (originalChoiceLine.autoDialogue === 'character' && state.currentVNState.lastSpeaker) {
                autoDialoguePayload.speaker = state.currentVNState.lastSpeaker;
            }

            if (autoDialoguePayload.speaker) {
                state.vnDialogueHistory.push({ speaker: autoDialoguePayload.speaker, text: autoDialoguePayload.text });
            }

            if (typeof opts.sendAutoDialogue === 'function') opts.sendAutoDialogue(autoDialoguePayload);

            // Penanda "sudah dijawab" yang ikut ke save, jadi WAJIB string. Opsi
            // tanpa `jump` dulu menyimpan undefined, yang hilang di JSON, sehingga
            // save di jeda ini tidak bisa dibedakan dari pilihan yang belum dijawab.
            // "" berarti maju satu baris, sama dengan cara commitChoiceTarget()
            // menjalankan jump yang kosong atau bukan teks.
            state.currentVNState.pendingJump = typeof choice.jump === 'string' ? choice.jump : '';
            return { ok: true, autoDialogue: true };
        }

        engineCore.commitChoiceTarget(choice.jump);
        engineCore.processAndSendVNUpdate();
        return { ok: true };
    }

    // Kontrak lebih sederhana dari choice: entry ini murni linear (tulis variabel,
    // lanjut), tidak ada jump/autoDialogue. Dipakai juga preview label.
    function applyTextInput(value) {
        const state = engineCore.getState();
        const originalLine = state.currentVNScript[state.currentVNIndex];
        if (!originalLine || !originalLine.variable) {
            engineCore.incrementIndex();
            return;
        }
        let finalValue = (typeof value === 'string') ? value.trim() : '';
        if (!finalValue && originalLine.defaultValue !== undefined) {
            finalValue = originalLine.defaultValue;
        }
        // Jaring pengaman: hormati maxLength juga di main process (klien seharusnya
        // sudah membatasi, tapi jangan percaya input renderer begitu saja).
        if (typeof finalValue === 'string' && typeof originalLine.maxLength === 'number' && originalLine.maxLength > 0) {
            finalValue = finalValue.slice(0, originalLine.maxLength);
        }
        if (!state.currentVNState.variables) state.currentVNState.variables = {};
        engineCore.applySetVar(state.currentVNState.variables, originalLine.variable, '=', finalValue);
        engineCore.incrementIndex();
    }

    function submitText(value) {
        // Batas rollback: submit input teks = keputusan (setara choice dijawab).
        engineCore.clearRollbackHistory('input teks disubmit');
        applyTextInput(value);
        engineCore.processAndSendVNUpdate();
    }

    /** Hasil command (skor minigame, kata pilihan) ke variabel cerita hidup. */
    function setVariable(name, op, value) {
        if (!name) return { ok: false, reason: 'name kosong' };
        const state = engineCore.getState();
        if (!state || !state.currentVNState) return { ok: false, reason: 'tak ada state' };
        if (!state.currentVNState.variables) state.currentVNState.variables = {};
        engineCore.applySetVar(state.currentVNState.variables, name, op || '=', value);
        return { ok: true };
    }

    return Object.freeze({ ready, next, transitionDone, prev, choose, applyTextInput, submitText, setVariable });
}

module.exports = { createStoryContinuation };
