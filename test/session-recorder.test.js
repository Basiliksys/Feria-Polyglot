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
  formatDurationClock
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
