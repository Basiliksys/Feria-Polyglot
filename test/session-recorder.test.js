'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const {
  FeriaSessionRecorder,
  buildSessionFilenames,
  pickSupportedAudioMimeType,
  formatDurationClock,
  saveBlobToDirectory
} = require('../public/js/session-recorder');
const dspMod = require('../public/js/dsp-bus-registry');
const DspBusRegistry = dspMod.DspBusRegistry;
DspBusRegistry.keyFor = dspMod.keyFor;

test('buildSessionFilenames formats local timestamp cleanly', () => {
  const dt = new Date(2026, 11, 12, 20, 47, 5);
  const { audioFilename, metaFilename } = buildSessionFilenames(dt);
  assert.equal(audioFilename, 'session-2026-12-12_20-47.webm');
  assert.equal(metaFilename, 'session-2026-12-12_20-47.meta.json');
});

test('formatDurationClock formats HH:MM:SS', () => {
  assert.equal(formatDurationClock(0), '00:00:00');
  assert.equal(formatDurationClock(65), '00:01:05');
  assert.equal(formatDurationClock(3661), '01:01:01');
});

test('pickSupportedAudioMimeType selects best supported opus/webm format', () => {
  const MockRecorder = {
    isTypeSupported: (mime) => mime === 'audio/webm'
  };
  assert.equal(pickSupportedAudioMimeType(MockRecorder), 'audio/webm');
  assert.equal(pickSupportedAudioMimeType({ isTypeSupported: () => false }), '');
});

test('FeriaSessionRecorder records chunks, deduplicates speaker events, and builds metadata', async () => {
  let clock = 1000000;

  class MockMediaRecorder {
    static isTypeSupported(mime) {
      return mime === 'audio/webm;codecs=opus';
    }
    constructor(stream, opts) {
      this.stream = stream;
      this.mimeType = opts.mimeType || 'audio/webm';
      this.state = 'inactive';
      this.ondataavailable = null;
      this.onstop = null;
    }
    start() {
      this.state = 'recording';
    }
    stop() {
      this.state = 'inactive';
      if (this.ondataavailable) {
        this.ondataavailable({ data: { size: 4, bytes: 'abcd' } });
      }
      if (this.onstop) this.onstop();
    }
  }

  class MockBlob {
    constructor(parts, opts) {
      this.parts = parts;
      this.type = opts?.type || '';
    }
  }

  const recorder = new FeriaSessionRecorder({
    MediaRecorderCtor: MockMediaRecorder,
    BlobCtor: MockBlob,
    now: () => clock
  });

  const filenames = recorder.start({
    stream: { id: 'fake-stream' },
    participants: [{ clientId: 'p1', name: 'Liora', role: 'player' }]
  });
  assert.match(filenames.audioFilename, /^session-.*\.webm$/);
  assert.equal(recorder.isRecording(), true);

  clock += 2500;
  recorder.logSpeakerEvent({ clientId: 'p1', speaker: 'Liora', speaking: true, languageId: 'elvish', languageName: 'Elvish' });
  // Duplicate speaking=true tick should be ignored
  clock += 300;
  recorder.logSpeakerEvent({ clientId: 'p1', speaker: 'Liora', speaking: true, languageId: 'elvish', languageName: 'Elvish' });
  // Speaking=false should be recorded
  clock += 1200;
  recorder.logSpeakerEvent({ clientId: 'p1', speaker: 'Liora', speaking: false, languageId: 'elvish', languageName: 'Elvish' });

  clock += 1000;
  recorder.logChronicleEvent({
    speaker: 'Liora',
    languageId: 'elvish',
    languageName: 'Elvish',
    text: 'Watch the northern gate.'
  });

  clock += 5000;
  const result = await recorder.stop();
  assert.equal(recorder.isRecording(), false);
  assert.equal(result.audioBlob.parts.length, 1);
  assert.equal(result.meta.version, 1);
  assert.equal(result.meta.durationSec, 10);
  assert.equal(result.meta.speakerEvents.length, 2);
  assert.equal(result.meta.speakerEvents[0].t, 2.5);
  assert.equal(result.meta.speakerEvents[1].speaking, false);
  assert.equal(result.meta.chronicle.length, 1);
  assert.equal(result.meta.chronicle[0].text, 'Watch the northern gate.');
});

test('PolyglotAudioEngine getRecordingStream taps pre-DSP peer lpFilter and skips dedicatedBus chains', async () => {
  class FakeParam {
    constructor(value = 0) { this.value = value; }
    setTargetAtTime(v) { this.value = v; }
  }
  class FakeNode {
    constructor(kind) {
      this.kind = kind;
      this.connections = [];
    }
    connect(target) {
      this.connections.push(target);
      return target;
    }
    disconnect(target) {
      if (target === undefined) this.connections = [];
      else this.connections = this.connections.filter((c) => c !== target);
    }
  }
  class FakeAudioWorkletNode extends FakeNode {
    constructor(_ctx, name) {
      super(`worklet:${name}`);
      const params = new Map();
      this.parameters = {
        get: (k) => {
          if (!params.has(k)) params.set(k, new FakeParam(0));
          return params.get(k);
        }
      };
      this.port = { postMessage() {}, onmessage: null };
    }
  }
  class FakeAudioContext {
    constructor() {
      this.state = 'running';
      this.sampleRate = 48000;
      this.currentTime = 0;
      this.destination = new FakeNode('dest');
      this.audioWorklet = { async addModule() {} };
    }
    async resume() {}
    createGain() { const n = new FakeNode('gain'); n.gain = new FakeParam(1); return n; }
    createBiquadFilter() { const n = new FakeNode('biquad'); n.frequency = new FakeParam(1000); n.Q = new FakeParam(1); n.gain = new FakeParam(0); return n; }
    createConvolver() { return new FakeNode('convolver'); }
    createDelay() { const n = new FakeNode('delay'); n.delayTime = new FakeParam(0); return n; }
    createOscillator() { const n = new FakeNode('osc'); n.frequency = new FakeParam(18); n.start = () => {}; return n; }
    createBuffer(_ch, len) { return { getChannelData: () => new Float32Array(len) }; }
    createMediaStreamSource() { return new FakeNode('media-src'); }
    createMediaStreamDestination() { const n = new FakeNode('media-dest'); n.stream = { id: 'record-mix-stream' }; return n; }
  }

  const sandbox = {
    console,
    Date,
    Math,
    window: {
      AudioContext: FakeAudioContext,
      AudioWorkletNode: FakeAudioWorkletNode
    },
    DspBusRegistry,
    AudioContext: FakeAudioContext,
    AudioWorkletNode: FakeAudioWorkletNode,
    document: { createElement: () => ({ play: () => Promise.resolve() }), body: null },
    navigator: {}
  };
  const code = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'audio-engine.js'), 'utf8');
  vm.runInNewContext(`${code}\nthis.PolyglotAudioEngine = PolyglotAudioEngine;`, sandbox);

  const engine = new sandbox.PolyglotAudioEngine();
  await engine.ensureInitialized();

  const peerChain = engine.createProcessingChain(null, 'GIBBERISH', null);
  engine.peerChains.set('peer-1', peerChain);
  const selfChain = engine.createProcessingChain(null, 'GIBBERISH', null, { dedicatedBus: true });
  engine.selfMonitorChain = selfChain;

  const stream = await engine.getRecordingStream();
  assert.equal(stream.id, 'record-mix-stream');
  assert.equal(peerChain.recordTapConnected, true);
  assert.ok(peerChain.lpFilter.connections.includes(engine.recordDest));
  assert.equal(selfChain.recordTapConnected, false);

  // Mid-session peer joins after recording started
  const latePeerChain = engine.createProcessingChain(null, 'CLEAN', null);
  assert.equal(latePeerChain.recordTapConnected, true);
  assert.ok(latePeerChain.lpFilter.connections.includes(engine.recordDest));

  engine.stopRecordingTap();
  assert.equal(engine.recordDest, null);
  assert.equal(peerChain.recordTapConnected, false);
});

function createInMemoryRecordingStore() {
  const sessions = new Map();
  const chunks = new Map();
  return {
    isAvailable: () => true,
    async saveSessionMeta(doc) {
      sessions.set(doc.id, JSON.parse(JSON.stringify(doc)));
    },
    async appendChunk(sessionId, index, blob) {
      chunks.set(`${sessionId}:${index}`, { id: `${sessionId}:${index}`, sessionId, index, data: blob });
    },
    async listPendingSessions() {
      return [...sessions.values()].sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
    },
    async loadSessionBundle(sessionId) {
      const session = sessions.get(sessionId);
      if (!session) return null;
      const list = [...chunks.values()]
        .filter((c) => c.sessionId === sessionId)
        .sort((a, b) => a.index - b.index);
      return { session, chunks: list };
    },
    async deleteSession(sessionId) {
      sessions.delete(sessionId);
      for (const [key, val] of chunks.entries()) {
        if (val.sessionId === sessionId) chunks.delete(key);
      }
    }
  };
}

test('FeriaSessionRecorder flushes checkpoints to store and clears them on clean stop()', async () => {
  const store = createInMemoryRecordingStore();
  let clock = 2000000;

  class MockMediaRecorder {
    static isTypeSupported() { return true; }
    constructor(_stream, opts) {
      this.mimeType = opts.mimeType || 'audio/webm';
      this.state = 'inactive';
      this.ondataavailable = null;
      this.onstop = null;
    }
    start() { this.state = 'recording'; }
    emitChunk(size) {
      if (this.ondataavailable) this.ondataavailable({ data: { size, part: size } });
    }
    stop() {
      this.state = 'inactive';
      if (this.onstop) this.onstop();
    }
  }
  class MockBlob {
    constructor(parts, opts) { this.parts = parts; this.type = opts?.type || ''; }
  }

  const recorder = new FeriaSessionRecorder({
    MediaRecorderCtor: MockMediaRecorder,
    BlobCtor: MockBlob,
    store,
    checkpointIntervalMs: 60000,
    now: () => clock
  });

  recorder.start({ stream: { id: 's' }, participants: [{ name: 'Гаррет' }] });
  recorder.mediaRecorder.emitChunk(1024);
  clock += 30000;
  await recorder.flushCheckpoint();

  const pendingBeforeStop = await store.listPendingSessions();
  assert.equal(pendingBeforeStop.length, 1);
  assert.equal(pendingBeforeStop[0].chunkCount, 1);
  assert.equal(pendingBeforeStop[0].totalBytes, 1024);

  await recorder.stop();
  const pendingAfterStop = await store.listPendingSessions();
  assert.equal(pendingAfterStop.length, 0);
});

test('FeriaSessionRecorder.recoverSession rebuilds audioBlob and metadata after a crash', async () => {
  const store = createInMemoryRecordingStore();
  let clock = 3000000;

  class MockMediaRecorder {
    static isTypeSupported() { return true; }
    constructor(_stream, opts) {
      this.mimeType = opts.mimeType || 'audio/webm';
      this.state = 'inactive';
      this.ondataavailable = null;
      this.onstop = null;
    }
    start() { this.state = 'recording'; }
    emitChunk(bytes) {
      if (this.ondataavailable) this.ondataavailable({ data: { size: bytes.length, bytes } });
    }
    stop() { this.state = 'inactive'; if (this.onstop) this.onstop(); }
  }
  class MockBlob {
    constructor(parts, opts) { this.parts = parts; this.type = opts?.type || ''; }
  }

  const recorder = new FeriaSessionRecorder({
    MediaRecorderCtor: MockMediaRecorder,
    BlobCtor: MockBlob,
    store,
    checkpointIntervalMs: 60000,
    now: () => clock
  });

  recorder.start({ stream: { id: 's' }, participants: [{ name: 'Веспера' }] });
  clock += 5000;
  recorder.logSpeakerEvent({ clientId: 'p1', speaker: 'Веспера', speaking: true });
  recorder.logChronicleEvent({ speaker: 'Веспера', text: 'Таверна Чорна Митниця' });
  recorder.mediaRecorder.emitChunk('chunk-1');
  recorder.mediaRecorder.emitChunk('chunk-2');
  await recorder.flushCheckpoint();

  // Simulate tab crash (no stop() called)
  const pending = await store.listPendingSessions();
  assert.equal(pending.length, 1);

  const recovered = await FeriaSessionRecorder.recoverSession(store, pending[0].id, MockBlob);
  assert.ok(recovered);
  assert.equal(recovered.audioBlob.parts.length, 2);
  assert.equal(recovered.meta.recovered, true);
  assert.equal(recovered.meta.speakerEvents.length, 1);
  assert.equal(recovered.meta.chronicle.length, 1);
  assert.equal(recovered.meta.chronicle[0].text, 'Таверна Чорна Митниця');
});

test('FeriaSessionRecorder pause/resume excludes paused time and persists GM markers', async () => {
  const store = createInMemoryRecordingStore();
  let clock = 5000000;
  const checkpoints = [];

  class MockMediaRecorder {
    static isTypeSupported() { return true; }
    constructor(_stream, opts) {
      this.mimeType = opts.mimeType || 'audio/webm';
      this.state = 'inactive';
      this.ondataavailable = null;
      this.onstop = null;
      this.pauseCalls = 0;
      this.resumeCalls = 0;
    }
    start() { this.state = 'recording'; }
    pause() { this.state = 'paused'; this.pauseCalls += 1; }
    resume() { this.state = 'recording'; this.resumeCalls += 1; }
    emitChunk(bytes) {
      if (this.ondataavailable) this.ondataavailable({ data: { size: bytes.length, bytes } });
    }
    stop() { this.state = 'inactive'; if (this.onstop) this.onstop(); }
  }
  class MockBlob {
    constructor(parts, opts) { this.parts = parts; this.type = opts?.type || ''; }
  }

  const recorder = new FeriaSessionRecorder({
    MediaRecorderCtor: MockMediaRecorder,
    BlobCtor: MockBlob,
    store,
    onCheckpoint: (info) => checkpoints.push(info),
    checkpointIntervalMs: 60000,
    now: () => clock
  });

  recorder.start({ stream: { id: 's' }, participants: [{ name: 'Двалин' }] });
  clock += 10000;
  const m1 = recorder.addMarker({ category: 'combat', note: 'Скелети біля урвища' });
  assert.equal(m1.t, 10);

  assert.equal(recorder.pause(), true);
  assert.equal(recorder.isPaused(), true);
  clock += 60000; // 60s break should not count
  assert.equal(recorder.getElapsedSeconds(), 10);
  // Speaker events while paused are ignored
  recorder.logSpeakerEvent({ clientId: 'p1', speaker: 'Двалин', speaking: true });

  assert.equal(recorder.resume(), true);
  assert.equal(recorder.isPaused(), false);
  clock += 5000; // total active = 15s
  assert.equal(recorder.getElapsedSeconds(), 15);
  const m2 = recorder.addMarker({ category: 'loot', note: 'Релікварій Наякес' });
  assert.equal(m2.t, 15);

  recorder.mediaRecorder.emitChunk('abc');
  await recorder.flushCheckpoint();
  assert.equal(checkpoints.length, 1);
  assert.equal(checkpoints[0].totalBytes, 3);

  const pending = await store.listPendingSessions();
  const recovered = await FeriaSessionRecorder.recoverSession(store, pending[0].id, MockBlob);
  assert.equal(recovered.meta.markers.length, 2);

  const result = await recorder.stop();
  assert.equal(result.meta.durationSec, 15);
  assert.equal(result.meta.speakerEvents.length, 0);
  assert.equal(result.meta.markers.length, 2);
  assert.equal(result.meta.markers[0].category, 'combat');
  assert.equal(result.meta.markers[1].note, 'Релікварій Наякес');
});

test('PolyglotAudioEngine stereo split routes GM to channel 0 and remote peers to channel 1', async () => {
  class FakeParam {
    constructor(v = 0) { this.value = v; }
    setTargetAtTime(v) { this.value = v; }
    setValueAtTime(v) { this.value = v; }
    cancelScheduledValues() {}
  }
  class FakeNode {
    constructor(kind) { this.kind = kind; this.connections = []; }
    connect(target, outputIdx = 0, inputIdx = 0) {
      this.connections.push({ target, outputIdx, inputIdx });
      return target;
    }
    disconnect() { this.connections = []; }
  }
  class FakeAudioWorkletNode extends FakeNode {
    constructor() {
      super('worklet');
      this.port = { postMessage() {}, onmessage: null };
      this.parameters = new Map([['noiseGateThreshold', new FakeParam(0)]]);
    }
  }
  class FakeAudioContext {
    constructor() {
      this.state = 'running';
      this.currentTime = 0;
      this.sampleRate = 48000;
      this.destination = new FakeNode('dest');
      this.audioWorklet = { addModule: async () => {} };
    }
    async resume() {}
    createGain() { const n = new FakeNode('gain'); n.gain = new FakeParam(1); return n; }
    createBiquadFilter() { const n = new FakeNode('biquad'); n.frequency = new FakeParam(1000); n.Q = new FakeParam(1); n.gain = new FakeParam(0); return n; }
    createConvolver() { return new FakeNode('convolver'); }
    createDelay() { const n = new FakeNode('delay'); n.delayTime = new FakeParam(0); return n; }
    createOscillator() { const n = new FakeNode('osc'); n.frequency = new FakeParam(18); n.start = () => {}; return n; }
    createChannelMerger(ch) { const n = new FakeNode('merger'); n.numberOfInputs = ch; return n; }
    createBuffer(_ch, len) { return { getChannelData: () => new Float32Array(len) }; }
    createMediaStreamSource() { return new FakeNode('media-src'); }
    createMediaStreamDestination() { const n = new FakeNode('media-dest'); n.stream = { id: 'stereo-stream' }; return n; }
  }

  const sandbox = {
    console, Date, Math,
    window: { AudioContext: FakeAudioContext, AudioWorkletNode: FakeAudioWorkletNode },
    DspBusRegistry,
    AudioContext: FakeAudioContext,
    AudioWorkletNode: FakeAudioWorkletNode,
    document: { createElement: () => ({ play: () => Promise.resolve() }), body: null },
    navigator: {}
  };
  const code = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'audio-engine.js'), 'utf8');
  vm.runInNewContext(`${code}\nthis.PolyglotAudioEngine = PolyglotAudioEngine;`, sandbox);

  const engine = new sandbox.PolyglotAudioEngine();
  await engine.ensureInitialized();
  engine.localMakeupGain = engine.ctx.createGain();

  const peerChain = engine.createProcessingChain(null, 'GIBBERISH', null);
  engine.peerChains.set('peer-1', peerChain);
  const selfChain = engine.createProcessingChain(null, 'GIBBERISH', null, { dedicatedBus: true });
  engine.selfMonitorChain = selfChain;

  const stream = await engine.getRecordingStream();
  assert.equal(stream.id, 'stereo-stream');
  assert.equal(engine.getRecordingAudioLayout(), 'stereo_gm_left_players_right');
  assert.ok(engine.recordingGmBus.connections.some((c) => c.target === engine.recordingMerger && c.inputIdx === 0));
  assert.ok(engine.recordingPlayersBus.connections.some((c) => c.target === engine.recordingMerger && c.inputIdx === 1));
  assert.ok(engine.localMakeupGain.connections.some((c) => c.target === engine.recordingGmBus));
  assert.ok(peerChain.lpFilter.connections.some((c) => c.target === engine.recordingPlayersBus));
  assert.equal(selfChain.recordTapConnected, false);

  engine.stopRecordingTap();
  assert.equal(engine.recordingMerger, null);
  assert.equal(engine.recordingGmBus, null);
  assert.equal(engine.recordingPlayersBus, null);
  assert.equal(engine.getRecordingAudioLayout(), 'mono_mixed');
});

test('FeriaSessionRecorder stores stereo audioLayout and uses 64 kbps for stereo', async () => {
  let capturedOpts = null;
  class MockMediaRecorder {
    static isTypeSupported() { return true; }
    constructor(_stream, opts) {
      capturedOpts = opts;
      this.mimeType = opts.mimeType || 'audio/webm';
      this.state = 'inactive';
      this.ondataavailable = null;
      this.onstop = null;
    }
    start() { this.state = 'recording'; }
    stop() { this.state = 'inactive'; if (this.onstop) this.onstop(); }
  }
  class MockBlob {
    constructor(parts, opts) { this.parts = parts; this.type = opts?.type || ''; }
  }
  const recorder = new FeriaSessionRecorder({
    MediaRecorderCtor: MockMediaRecorder,
    BlobCtor: MockBlob,
    now: () => 4000000
  });
  recorder.start({ stream: { id: 'stereo' }, participants: [], audioLayout: 'stereo_gm_left_players_right' });
  assert.equal(capturedOpts.audioBitsPerSecond, 64000);
  const res = await recorder.stop();
  assert.equal(res.meta.audioLayout, 'stereo_gm_left_players_right');
});

test('saveBlobToDirectory writes via FileSystemDirectoryHandle mock', async () => {
  const written = new Map();
  const dirHandle = {
    async getFileHandle(name, opts) {
      assert.equal(opts.create, true);
      return {
        async createWritable() {
          return {
            async write(blob) { written.set(name, blob); },
            async close() {}
          };
        }
      };
    }
  };
  await saveBlobToDirectory(dirHandle, 'session.webm', 'fake-audio');
  assert.equal(written.get('session.webm'), 'fake-audio');
});

test('i18n en and uk dictionaries maintain exact key parity for dm_record_* keys', () => {
  const i18nSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'i18n.js'), 'utf8');
  const enKeys = new Set([...i18nSrc.matchAll(/^\s*(dm_record_\w+)\s*:/gm)].map((m) => m[1]));
  assert.ok(enKeys.has('dm_record_folder_btn'));
  assert.ok(enKeys.has('dm_record_folder_saved'));
  assert.ok(enKeys.has('dm_record_folder_fallback'));
  for (const key of enKeys) {
    const count = (i18nSrc.match(new RegExp(`^\\s*${key}\\s*:`, 'gm')) || []).length;
    assert.equal(count, 2, `Expected 2 occurrences (en + uk) of i18n key ${key}, got ${count}`);
  }
});
