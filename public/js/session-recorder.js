(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    const exported = factory();
    root.FeriaSessionRecorder = exported.FeriaSessionRecorder;
    root.FeriaSessionRecorderUtils = exported;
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

  class SessionRecordingStore {
    constructor(options = {}) {
      this.indexedDB = options.indexedDB || (typeof indexedDB !== 'undefined' ? indexedDB : null);
      this.dbName = options.dbName || 'feria-polyglot-recordings';
      this.dbPromise = null;
    }

    isAvailable() {
      return Boolean(this.indexedDB && typeof this.indexedDB.open === 'function');
    }

    open() {
      if (!this.isAvailable()) {
        return Promise.reject(new Error('IndexedDB is not available'));
      }
      if (this.dbPromise) return this.dbPromise;
      this.dbPromise = new Promise((resolve, reject) => {
        const req = this.indexedDB.open(this.dbName, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains('sessions')) {
            db.createObjectStore('sessions', { keyPath: 'id' });
          }
          if (!db.objectStoreNames.contains('chunks')) {
            const chunks = db.createObjectStore('chunks', { keyPath: 'id' });
            chunks.createIndex('bySession', 'sessionId', { unique: false });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => {
          this.dbPromise = null;
          reject(req.error || new Error('Failed to open IndexedDB'));
        };
      });
      return this.dbPromise;
    }

    async saveSessionMeta(metaDoc) {
      const db = await this.open();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(['sessions'], 'readwrite');
        tx.objectStore('sessions').put(metaDoc);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('Failed to save session metadata'));
      });
    }

    async appendChunk(sessionId, index, blob) {
      const db = await this.open();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(['chunks'], 'readwrite');
        tx.objectStore('chunks').put({
          id: `${sessionId}:${index}`,
          sessionId,
          index,
          data: blob
        });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('Failed to append audio chunk'));
      });
    }

    async listPendingSessions() {
      const db = await this.open();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(['sessions'], 'readonly');
        const req = tx.objectStore('sessions').getAll();
        req.onsuccess = () => {
          const rows = Array.isArray(req.result) ? req.result : [];
          rows.sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')));
          resolve(rows);
        };
        req.onerror = () => reject(req.error || new Error('Failed to list pending sessions'));
      });
    }

    async loadSessionBundle(sessionId) {
      const db = await this.open();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(['sessions', 'chunks'], 'readonly');
        const sessionReq = tx.objectStore('sessions').get(sessionId);
        const chunksReq = tx.objectStore('chunks').index('bySession').getAll(sessionId);
        tx.oncomplete = () => {
          const session = sessionReq.result;
          if (!session) {
            resolve(null);
            return;
          }
          const chunks = Array.isArray(chunksReq.result) ? chunksReq.result : [];
          chunks.sort((a, b) => (a.index || 0) - (b.index || 0));
          resolve({ session, chunks });
        };
        tx.onerror = () => reject(tx.error || new Error('Failed to load session bundle'));
      });
    }

    async deleteSession(sessionId) {
      const db = await this.open();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(['sessions', 'chunks'], 'readwrite');
        tx.objectStore('sessions').delete(sessionId);
        const idxReq = tx.objectStore('chunks').index('bySession').getAllKeys(sessionId);
        idxReq.onsuccess = () => {
          const keys = Array.isArray(idxReq.result) ? idxReq.result : [];
          const store = tx.objectStore('chunks');
          for (const key of keys) {
            store.delete(key);
          }
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('Failed to delete session'));
      });
    }
  }

  class FeriaSessionRecorder {
    constructor(options = {}) {
      this.MediaRecorderCtor = options.MediaRecorderCtor || (typeof MediaRecorder !== 'undefined' ? MediaRecorder : null);
      this.BlobCtor = options.BlobCtor || (typeof Blob !== 'undefined' ? Blob : null);
      this.now = options.now || (() => Date.now());
      this.store = options.store || null;
      this.onCheckpoint = typeof options.onCheckpoint === 'function' ? options.onCheckpoint : null;
      this.checkpointIntervalMs = Number(options.checkpointIntervalMs) > 0 ? Number(options.checkpointIntervalMs) : 30000;
      this.checkpointTimer = null;
      this.checkpointInFlight = null;
      this.reset();
    }

    reset() {
      if (this.checkpointTimer) {
        clearInterval(this.checkpointTimer);
        this.checkpointTimer = null;
      }
      this.mediaRecorder = null;
      this.sessionId = null;
      this.chunks = [];
      this.flushedChunkCount = 0;
      this.totalBytes = 0;
      this.recording = false;
      this.paused = false;
      this.pausedAtMs = 0;
      this.pausedMsTotal = 0;
      this.startedAtMs = 0;
      this.startedAt = null;
      this.mimeType = '';
      this.audioLayout = 'mono_mixed';
      this.participants = [];
      this.speakerEvents = [];
      this.chronicle = [];
      this.markers = [];
      this.lastSpeakerState = new Map();
      this.filenames = null;
    }

    isRecording() {
      return this.recording;
    }

    isPaused() {
      return this.paused;
    }

    getRecordedMs() {
      if (!this.startedAtMs) return 0;
      const effectiveNow = this.paused ? this.pausedAtMs : this.now();
      return Math.max(0, effectiveNow - this.startedAtMs - this.pausedMsTotal);
    }

    getElapsedSeconds() {
      if (!this.recording || !this.startedAtMs) return 0;
      return Math.floor(this.getRecordedMs() / 1000);
    }

    pause() {
      if (!this.recording || this.paused || !this.mediaRecorder) return false;
      if (typeof this.mediaRecorder.pause === 'function') {
        try { this.mediaRecorder.pause(); } catch {}
      }
      this.paused = true;
      this.pausedAtMs = this.now();
      return true;
    }

    resume() {
      if (!this.recording || !this.paused || !this.mediaRecorder) return false;
      this.pausedMsTotal += Math.max(0, this.now() - this.pausedAtMs);
      this.pausedAtMs = 0;
      this.paused = false;
      if (typeof this.mediaRecorder.resume === 'function') {
        try { this.mediaRecorder.resume(); } catch {}
      }
      return true;
    }

    addMarker({ category = 'important', note = '' } = {}) {
      if (!this.recording) return null;
      const marker = {
        t: Number((this.getRecordedMs() / 1000).toFixed(2)),
        category: String(category || 'important'),
        note: String(note || '').trim()
      };
      this.markers.push(marker);
      return marker;
    }

    start({ stream, participants = [], mimeType, audioLayout = 'mono_mixed' } = {}) {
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
      const layout = audioLayout || 'mono_mixed';
      const audioBitsPerSecond = layout === 'stereo_gm_left_players_right' ? 64000 : 48000;
      const recorderOpts = { audioBitsPerSecond };
      if (chosenMime) recorderOpts.mimeType = chosenMime;

      const recorder = new this.MediaRecorderCtor(stream, recorderOpts);
      this.mediaRecorder = recorder;
      this.mimeType = recorder.mimeType || chosenMime || 'audio/webm';
      this.audioLayout = layout;
      this.startedAtMs = this.now();
      this.startedAt = new Date(this.startedAtMs).toISOString();
      this.sessionId = `rec-${this.startedAtMs}-${Math.random().toString(36).slice(2, 8)}`;
      this.filenames = buildSessionFilenames(new Date(this.startedAtMs));
      this.participants = Array.isArray(participants) ? participants.map((p) => ({ ...p })) : [];

      recorder.ondataavailable = (event) => {
        if (event && event.data && event.data.size > 0) {
          this.chunks.push(event.data);
        }
      };

      recorder.start(10000);
      this.recording = true;

      if (this.store && this.store.isAvailable()) {
        this.checkpointTimer = setInterval(() => {
          this.checkpointInFlight = this.flushCheckpoint().catch(() => {});
        }, this.checkpointIntervalMs);
        if (typeof this.checkpointTimer.unref === 'function') {
          this.checkpointTimer.unref();
        }
      }

      return this.filenames;
    }

    async flushCheckpoint() {
      if (!this.store || !this.store.isAvailable() || !this.sessionId || !this.filenames) {
        return false;
      }
      while (this.flushedChunkCount < this.chunks.length) {
        const idx = this.flushedChunkCount;
        const blob = this.chunks[idx];
        await this.store.appendChunk(this.sessionId, idx, blob);
        this.totalBytes += Number(blob?.size || 0);
        this.flushedChunkCount += 1;
      }
      const savedAt = new Date(this.now()).toISOString();
      await this.store.saveSessionMeta({
        id: this.sessionId,
        startedAt: this.startedAt,
        updatedAt: savedAt,
        durationSec: this.getElapsedSeconds(),
        mimeType: this.mimeType || 'audio/webm',
        audioLayout: this.audioLayout || 'mono_mixed',
        audioFilename: this.filenames.audioFilename,
        metaFilename: this.filenames.metaFilename,
        participants: this.participants,
        speakerEvents: this.speakerEvents,
        chronicle: this.chronicle,
        markers: this.markers,
        chunkCount: this.flushedChunkCount,
        totalBytes: this.totalBytes
      });
      if (this.onCheckpoint) {
        try {
          this.onCheckpoint({
            chunkCount: this.flushedChunkCount,
            totalBytes: this.totalBytes,
            savedAt
          });
        } catch {}
      }
      return true;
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
      if (!this.recording || this.paused) return;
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
      const t = Number((this.getRecordedMs() / 1000).toFixed(2));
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
      const t = Number((this.getRecordedMs() / 1000).toFixed(2));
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

      if (this.checkpointTimer) {
        clearInterval(this.checkpointTimer);
        this.checkpointTimer = null;
      }
      if (this.checkpointInFlight) {
        try { await this.checkpointInFlight; } catch {}
        this.checkpointInFlight = null;
      }

      const recorder = this.mediaRecorder;
      const stoppedAtMs = this.now();
      if (this.paused) {
        this.pausedMsTotal += Math.max(0, stoppedAtMs - this.pausedAtMs);
        this.pausedAtMs = 0;
        this.paused = false;
      }
      const durationSec = Number((this.getRecordedMs() / 1000).toFixed(2));
      const { audioFilename, metaFilename } = this.filenames || buildSessionFilenames(new Date(this.startedAtMs));
      const activeSessionId = this.sessionId;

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
        audioLayout: this.audioLayout || 'mono_mixed',
        participants: this.participants,
        speakerEvents: this.speakerEvents,
        chronicle: this.chronicle,
        markers: this.markers
      };

      this.recording = false;
      this.mediaRecorder = null;

      if (this.store && this.store.isAvailable() && activeSessionId) {
        try { await this.store.deleteSession(activeSessionId); } catch {}
      }

      return { audioBlob, audioFilename, meta, metaFilename };
    }

    static async recoverSession(store, sessionId, BlobCtor = (typeof Blob !== 'undefined' ? Blob : null)) {
      if (!store || !sessionId) return null;
      const bundle = await store.loadSessionBundle(sessionId);
      if (!bundle || !bundle.session || !Array.isArray(bundle.chunks) || bundle.chunks.length === 0) {
        return null;
      }
      const { session, chunks } = bundle;
      const parts = chunks.map((c) => c.data);
      const mimeType = session.mimeType || 'audio/webm';
      const audioBlob = BlobImplSafe(BlobCtor, parts, mimeType);
      const fallbackNames = buildSessionFilenames(session.startedAt ? new Date(session.startedAt) : new Date());

      const meta = {
        version: 1,
        recovered: true,
        startedAt: session.startedAt,
        stoppedAt: session.updatedAt || session.startedAt,
        durationSec: Number(session.durationSec || 0),
        mimeType,
        audioLayout: session.audioLayout || 'mono_mixed',
        participants: session.participants || [],
        speakerEvents: session.speakerEvents || [],
        chronicle: session.chronicle || [],
        markers: session.markers || []
      };

      return {
        audioBlob,
        audioFilename: session.audioFilename || fallbackNames.audioFilename,
        meta,
        metaFilename: session.metaFilename || fallbackNames.metaFilename
      };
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

  function BlobImplSafe(BlobCtor, parts, type) {
    if (BlobCtor) return new BlobCtor(parts, { type });
    return parts;
  }

  async function saveBlobToDirectory(dirHandle, filename, blob) {
    if (!dirHandle || typeof dirHandle.getFileHandle !== 'function') {
      throw new Error('Valid directory handle is required');
    }
    const fileHandle = await dirHandle.getFileHandle(filename, { create: true });
    const writable = await fileHandle.createWritable();
    await writable.write(blob);
    await writable.close();
    return filename;
  }

  return {
    FeriaSessionRecorder,
    SessionRecordingStore,
    buildSessionFilenames,
    pickSupportedAudioMimeType,
    formatDurationClock,
    saveBlobToDirectory
  };
}));
