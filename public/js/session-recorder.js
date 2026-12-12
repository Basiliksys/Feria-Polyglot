(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.FeriaSessionRecorder = factory().FeriaSessionRecorder;
    root.FeriaSessionRecorderUtils = factory();
  }
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function pad2(n) {
    return String(Math.max(0, Math.floor(n))).padStart(2, '0');
  }

  function buildSessionFilenames(date = new Date()) {
    const d = date instanceof Date ? date : new Date(date);
    const stamp = [
      d.getFullYear(),
      pad2(d.getMonth() + 1),
      pad2(d.getDate())
    ].join('-') + '_' + [pad2(d.getHours()), pad2(d.getMinutes())].join('-');
    return {
      audioFilename: `session-${stamp}.webm`,
      metaFilename: `session-${stamp}.meta.json`
    };
  }

  function pickSupportedAudioMimeType(MediaRecorderCtor) {
    const ctor = MediaRecorderCtor || (typeof MediaRecorder !== 'undefined' ? MediaRecorder : null);
    if (!ctor || typeof ctor.isTypeSupported !== 'function') return '';
    const candidates = [
      'audio/webm;codecs=opus',
      'audio/webm',
      'audio/ogg;codecs=opus'
    ];
    for (const mime of candidates) {
      try {
        if (ctor.isTypeSupported(mime)) return mime;
      } catch {}
    }
    return '';
  }

  function formatDurationClock(totalSeconds) {
    const secs = Math.max(0, Math.floor(Number(totalSeconds) || 0));
    const h = Math.floor(secs / 3600);
    const m = Math.floor((secs % 3600) / 60);
    const s = secs % 60;
    return `${pad2(h)}:${pad2(m)}:${pad2(s)}`;
  }

  class FeriaSessionRecorder {
    constructor(options = {}) {
      this.MediaRecorderCtor = options.MediaRecorderCtor || (typeof MediaRecorder !== 'undefined' ? MediaRecorder : null);
      this.BlobCtor = options.BlobCtor || (typeof Blob !== 'undefined' ? Blob : null);
      this.now = options.now || (() => Date.now());
      this.reset();
    }

    reset() {
      this.mediaRecorder = null;
      this.chunks = [];
      this.recording = false;
      this.startedAtMs = 0;
      this.startedAt = null;
      this.mimeType = '';
      this.participants = [];
      this.speakerEvents = [];
      this.chronicle = [];
      this.lastSpeakerState = new Map();
      this.filenames = null;
    }

    isRecording() {
      return this.recording;
    }

    getElapsedSeconds() {
      if (!this.recording || !this.startedAtMs) return 0;
      return Math.max(0, Math.floor((this.now() - this.startedAtMs) / 1000));
    }

    start({ stream, participants = [], mimeType } = {}) {
      if (this.recording) {
        throw new Error('Session recording is already active');
      }
      if (!stream) {
        throw new Error('Recording stream is required');
      }
      if (!this.MediaRecorderCtor) {
        throw new Error('MediaRecorder is not supported in this browser');
      }

      this.reset();
      const chosenMime = mimeType !== undefined ? mimeType : pickSupportedAudioMimeType(this.MediaRecorderCtor);
      const recorderOpts = { audioBitsPerSecond: 48000 };
      if (chosenMime) recorderOpts.mimeType = chosenMime;

      const recorder = new this.MediaRecorderCtor(stream, recorderOpts);
      this.mediaRecorder = recorder;
      this.mimeType = recorder.mimeType || chosenMime || 'audio/webm';
      this.startedAtMs = this.now();
      this.startedAt = new Date(this.startedAtMs).toISOString();
      this.filenames = buildSessionFilenames(new Date(this.startedAtMs));
      this.participants = Array.isArray(participants) ? participants.map((p) => ({ ...p })) : [];

      recorder.ondataavailable = (event) => {
        if (event && event.data && event.data.size > 0) {
          this.chunks.push(event.data);
        }
      };

      recorder.start(10000);
      this.recording = true;
      return this.filenames;
    }

    logSpeakerEvent({
      clientId,
      speaker,
      characterId = null,
      speaking,
      languageId = 'common',
      languageName = 'Common',
      isWhisper = false,
      whisperTarget = null
    } = {}) {
      if (!this.recording) return;
      const key = clientId || speaker || 'unknown';
      const active = !!speaking;
      const prev = this.lastSpeakerState.get(key);
      if (
        prev &&
        prev.speaking === active &&
        prev.languageId === languageId &&
        prev.isWhisper === !!isWhisper &&
        prev.whisperTarget === (whisperTarget || null)
      ) {
        return;
      }
      this.lastSpeakerState.set(key, {
        speaking: active,
        languageId,
        isWhisper: !!isWhisper,
        whisperTarget: whisperTarget || null
      });
      const t = Number(Math.max(0, (this.now() - this.startedAtMs) / 1000).toFixed(2));
      this.speakerEvents.push({
        t,
        clientId: clientId || null,
        speaker: speaker || 'Unknown',
        characterId: characterId || null,
        speaking: active,
        languageId: languageId || 'common',
        languageName: languageName || 'Common',
        isWhisper: !!isWhisper,
        whisperTarget: whisperTarget || null
      });
    }

    logChronicleEvent({
      speaker,
      characterId = null,
      languageId = 'common',
      languageName = 'Common',
      text = '',
      isWhisper = false,
      whisperTarget = null
    } = {}) {
      if (!this.recording || !text) return;
      const t = Number(Math.max(0, (this.now() - this.startedAtMs) / 1000).toFixed(2));
      this.chronicle.push({
        t,
        speaker: speaker || 'Unknown',
        characterId: characterId || null,
        languageId: languageId || 'common',
        languageName: languageName || 'Common',
        text: String(text),
        isWhisper: !!isWhisper,
        whisperTarget: whisperTarget || null
      });
    }

    async stop() {
      if (!this.recording || !this.mediaRecorder) {
        return null;
      }

      const recorder = this.mediaRecorder;
      const stoppedAtMs = this.now();
      const durationSec = Number(Math.max(0, (stoppedAtMs - this.startedAtMs) / 1000).toFixed(2));
      const { audioFilename, metaFilename } = this.filenames || buildSessionFilenames(new Date(this.startedAtMs));

      await new Promise((resolve) => {
        if (recorder.state === 'inactive') {
          resolve();
          return;
        }
        const prevOnStop = recorder.onstop;
        recorder.onstop = (...args) => {
          if (typeof prevOnStop === 'function') {
            try { prevOnStop(...args); } catch {}
          }
          resolve();
        };
        try {
          recorder.stop();
        } catch {
          resolve();
        }
      });

      const BlobImpl = this.BlobCtor;
      const audioBlob = BlobImpl
        ? new BlobImpl(this.chunks, { type: this.mimeType || 'audio/webm' })
        : this.chunks;

      const meta = {
        version: 1,
        startedAt: this.startedAt,
        stoppedAt: new Date(stoppedAtMs).toISOString(),
        durationSec,
        mimeType: this.mimeType || 'audio/webm',
        participants: this.participants,
        speakerEvents: this.speakerEvents,
        chronicle: this.chronicle
      };

      this.recording = false;
      this.mediaRecorder = null;

      return { audioBlob, audioFilename, meta, metaFilename };
    }

    static triggerDownloads({ audioBlob, audioFilename, meta, metaFilename }) {
      if (typeof document === 'undefined' || typeof URL === 'undefined') return;
      const downloadBlob = (blob, filename) => {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
      };

      downloadBlob(audioBlob, audioFilename);
      setTimeout(() => {
        const metaBlob = new Blob([JSON.stringify(meta, null, 2)], { type: 'application/json' });
        downloadBlob(metaBlob, metaFilename);
      }, 250);
    }
  }

  return {
    FeriaSessionRecorder,
    buildSessionFilenames,
    pickSupportedAudioMimeType,
    formatDurationClock
  };
}));
