'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { keyFor } = require('../public/js/dsp-bus-registry');

const PRESET = {
  grainSizeMs: 145, pitchRatio: 0.88, formantShiftHz: -220, subOctaveMix: 0.15,
  ringModHz: 0, ringModMix: 0, reverbMix: 0.35, chorusMix: 0.25,
  filterType: 'bandpass', filterFreq: 1100, atmosphereMix: 0.22
};

class FakeParam {
  constructor(value = 0) {
    this.value = value;
    this.calls = [];
    this.canceled = [];
    this.setValues = [];
  }
  cancelScheduledValues(time) {
    this.canceled.push(time);
  }
  setValueAtTime(value, time) {
    this.value = value;
    this.setValues.push({ value, time });
  }
  setTargetAtTime(value, time, tau) {
    this.value = value;
    this.calls.push({ value, time, tau });
  }
}

class FakeNode {
  constructor(ctx, kind) {
    this.ctx = ctx;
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
  constructor(ctx, name) {
    super(ctx, `worklet:${name}`);
    ctx.workletCount = (ctx.workletCount || 0) + 1;
    this.name = name;
    const params = new Map();
    this.parameters = {
      get(key) {
        if (!params.has(key)) params.set(key, new FakeParam(0));
        return params.get(key);
      }
    };
    const posted = [];
    this.port = {
      posted,
      postMessage(msg) { posted.push(msg); },
      onmessage: null
    };
  }
}

class FakeAudioContext {
  constructor(options) {
    this.options = options || null;
    this.sampleRate = 48000;
    this.currentTime = 0;
    this.state = 'running';
    this.destination = new FakeNode(this, 'destination');
    this.audioWorklet = { addModule: async () => {} };
    this.workletCount = 0;
  }
  async resume() { this.state = 'running'; }
  createGain() {
    const node = new FakeNode(this, 'gain');
    node.gain = new FakeParam(1);
    return node;
  }
  createBiquadFilter() {
    const node = new FakeNode(this, 'biquad');
    node.type = 'allpass';
    node.frequency = new FakeParam(350);
    node.Q = new FakeParam(1);
    node.gain = new FakeParam(0);
    return node;
  }
  createDelay() {
    const node = new FakeNode(this, 'delay');
    node.delayTime = new FakeParam(0);
    return node;
  }
  createOscillator() {
    const node = new FakeNode(this, 'oscillator');
    node.type = 'sine';
    node.frequency = new FakeParam(440);
    node.start = () => {};
    node.stop = () => {};
    return node;
  }
  createConvolver() {
    const node = new FakeNode(this, 'convolver');
    node.buffer = null;
    return node;
  }
  createMediaStreamSource(stream) {
    const node = new FakeNode(this, 'source');
    node.stream = stream;
    return node;
  }
  createMediaStreamDestination() {
    const node = new FakeNode(this, 'mediaStreamDestination');
    node.stream = { getAudioTracks: () => [{ enabled: true }] };
    return node;
  }
  createDynamicsCompressor() {
    const node = new FakeNode(this, 'compressor');
    for (const key of ['threshold', 'knee', 'ratio', 'attack', 'release']) {
      node[key] = new FakeParam(0);
    }
    return node;
  }
  createAnalyser() {
    const node = new FakeNode(this, 'analyser');
    node.fftSize = 512;
    node.getFloatTimeDomainData = (array) => {
      if (typeof this.testFrame === 'function') {
        this.testFrame(array);
        return;
      }
      const sample = this.testSample || 0;
      for (let i = 0; i < array.length; i++) array[i] = sample;
    };
    return node;
  }
  createBuffer(channels, length, rate) {
    const data = new Float32Array(length);
    return { getChannelData: () => data, duration: length / rate };
  }
  createBufferSource() {
    const node = new FakeNode(this, 'bufferSource');
    node.start = () => {};
    node.stop = () => {
      node.stopped = (node.stopped || 0) + 1;
      if (node.onended) node.onended();
    };
    this.lastSource = node;
    return node;
  }
}

const ENGINE_SOURCE = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'js', 'audio-engine.js'), 'utf8'
);

function createEngine() {
  const registryApi = require('../public/js/dsp-bus-registry');
  const registry = registryApi.DspBusRegistry;
  registry.keyFor = registryApi.keyFor;
  registry.presetSignature = registryApi.presetSignature;
  const sandbox = {
    window: {
      AudioContext: FakeAudioContext,
      RelayProtocol: { int16ToFloat32: (pcm) => Float32Array.from(pcm, (v) => v / 32768) }
    },
    document: { createElement: () => ({ play: () => Promise.resolve(), srcObject: null }) },
    AudioWorkletNode: FakeAudioWorkletNode,
    DspBusRegistry: registry,
    console,
    setInterval,
    clearInterval,
    Float32Array,
    Int16Array
  };
  vm.createContext(sandbox);
  vm.runInContext(ENGINE_SOURCE, sandbox);
  return new sandbox.window.PolyglotAudioEngine();
}

const gibberishPeer = (languageId) => ({ understood: false, languageId, dspPreset: PRESET });

test('peers with the same mode/preset share one DSP bus and keep separate send gains', async () => {
  const engine = createEngine();
  await engine.ensureInitialized();

  await engine.attachPeerStream('p1', {}, gibberishPeer('ancient'));
  await engine.attachPeerStream('p2', {}, gibberishPeer('vlach'));

  assert.equal(engine.buses.size, 1, 'one bus for two identical mode/preset peers');
  assert.equal(engine.ctx.workletCount, 1, 'one scrambler worklet instead of two');
  const bus = engine.buses.get(keyFor('GIBBERISH', PRESET));
  assert.ok(bus);
  const c1 = engine.peerChains.get('p1');
  const c2 = engine.peerChains.get('p2');
  assert.equal(c1.bus, bus);
  assert.equal(c2.bus, bus);
  assert.notEqual(c1.sendGain, c2.sendGain);
  assert.ok(c1.sendGain.connections.includes(bus.inputNode));
  assert.ok(c2.sendGain.connections.includes(bus.inputNode));
});

test('switching a peer to CLEAN adds a bus; detaching the last GIBBERISH peer destroys it', async () => {
  const engine = createEngine();
  await engine.ensureInitialized();

  await engine.attachPeerStream('p1', {}, gibberishPeer('ancient'));
  await engine.attachPeerStream('p2', {}, gibberishPeer('vlach'));
  const gibberishKey = keyFor('GIBBERISH', PRESET);
  const gibberishBus = engine.buses.get(gibberishKey);

  engine.updatePeerLanguage('p1', { understood: true, languageId: 'common' });
  assert.equal(engine.buses.size, 2);
  assert.equal(engine.peerChains.get('p1').busKey, 'CLEAN');
  assert.equal(engine.peerChains.get('p2').bus, gibberishBus);

  let destroyed = 0;
  gibberishBus.destroy = () => { destroyed++; };
  engine.detachPeerStream('p2');
  assert.equal(destroyed, 1, 'last reference triggers destroy');
  assert.equal(engine.buses.size, 1);
  assert.equal(engine.peerChains.has('p2'), false);
});

test('volume/mute apply to the per-peer send gain, not the shared bus', async () => {
  const engine = createEngine();
  await engine.ensureInitialized();
  await engine.attachPeerStream('p1', {}, gibberishPeer('ancient'));

  const chain = engine.peerChains.get('p1');
  engine.setPeerVolume('p1', 0.5);
  assert.equal(chain.sendGain.gain.value, 0.5);
  engine.setPeerMuted('p1', true);
  assert.equal(chain.sendGain.gain.value, 0);
  engine.setPeerMuted('p1', false);
  assert.equal(chain.sendGain.gain.value, 0.5);
});

test('per-peer audio prefs survive chain replacement and seed relay chains', async () => {
  const engine = createEngine();
  await engine.ensureInitialized();

  // app.js seeds prefs when the peer connection is created, before any chain exists.
  engine.setPeerAudioPref('p1', { volume: 0.35, muted: true });
  assert.equal(engine.peerChains.has('p1'), false, 'seeding prefs creates no chain');

  await engine.attachPeerStream('p1', {}, gibberishPeer('ancient'));
  let chain = engine.peerChains.get('p1');
  assert.equal(chain.userVolume, 0.35);
  assert.equal(chain.userMuted, true);
  assert.equal(chain.sendGain.gain.value, 0);

  // A WebRTC reconnect destroys and recreates the chain, but the pref persists.
  await engine.attachPeerStream('p1', {}, gibberishPeer('ancient'));
  chain = engine.peerChains.get('p1');
  assert.equal(chain.userVolume, 0.35);
  assert.equal(chain.userMuted, true);

  // Relay-only peers get the same stored prefs when their chain is created.
  engine.setPeerAudioPref('p2', { volume: 0.7, muted: false });
  const relayChain = await engine.ensureRelayChain('p2', { understood: true, languageId: 'common' });
  assert.equal(relayChain.userVolume, 0.7);
  assert.equal(relayChain.userMuted, false);

  // The legacy setters keep the stored pref in sync for future chains.
  engine.setPeerVolume('p2', 1.5);
  engine.setPeerMuted('p2', true);
  await engine.attachPeerStream('p2', {}, { understood: true, languageId: 'common' });
  assert.equal(engine.peerChains.get('p2').userVolume, 1.5);
  assert.equal(engine.peerChains.get('p2').userMuted, true);
});

test('setNoiseGateThreshold updates every live bus and localGateWorklet', async () => {
  const engine = createEngine();
  await engine.ensureInitialized();
  await engine.setLocalStream({ getAudioTracks: () => [{ enabled: true }] });
  await engine.attachPeerStream('p1', {}, gibberishPeer('ancient'));
  await engine.attachPeerStream('p2', {}, { understood: true, languageId: 'common' });

  try {
    engine.setNoiseGateThreshold(0.025);
    assert.equal(engine.localGateWorklet.parameters.get('threshold').value, 0.025);
    let checkedGibberish = 0;
    let checkedClean = 0;
    engine.buses.forEach((bus) => {
      if (bus.mode === 'CLEAN') {
        assert.equal(bus.scrambler, null, 'CLEAN bus skips scrambler worklet');
        assert.equal(bus.convolver, null, 'CLEAN bus skips reverb convolver');
        checkedClean++;
      } else {
        assert.equal(bus.scrambler.parameters.get('noiseGateThreshold').value, 0.025);
        checkedGibberish++;
      }
    });
    assert.equal(checkedGibberish, 1);
    assert.equal(checkedClean, 1);
  } finally {
    engine.teardownLocalPipeline();
  }
});

test('local mic pipeline places noise gate worklet before compressor and keeps gate closed when tab is hidden', async () => {
  const engine = createEngine();
  await engine.ensureInitialized();
  const rawStream = { getAudioTracks: () => [{ enabled: true }] };
  const gatedStream = await engine.setLocalStream(rawStream);

  const prevDocument = globalThis.document;
  globalThis.document = { hidden: true };

  try {
    // Verify pre-compressor order: lpFilter -> localGateWorklet -> localCompressor -> localMakeupGain -> localDest
    assert.ok(engine.localLpFilter.connections.includes(engine.localGateWorklet));
    assert.ok(engine.localGateWorklet.connections.includes(engine.localCompressor));
    assert.ok(engine.localCompressor.connections.includes(engine.localMakeupGain));
    assert.ok(engine.localMakeupGain.connections.includes(engine.localDest));
    assert.equal(engine.localHpFilter.frequency.value, 100);

    // Background tab ensureRunning() must NOT force the noise gate open.
    engine.ensureRunning();
    assert.equal(engine.localGateOpen, false);

    // Worklet telemetry drives localGateOpen and onLocalSpeakingChange.
    const events = [];
    engine.onLocalSpeakingChange = (speaking, level) => events.push({ speaking, level });
    engine.localGateWorklet.port.onmessage({ data: { gateOpen: true, level: 0.42 } });
    assert.equal(engine.localGateOpen, true);
    assert.deepEqual(events[0], { speaking: true, level: 0.42 });

    // Voice test must preview the gated stream, not the raw microphone.
    await engine.enableSelfMonitor(true);
    assert.equal(engine.selfMonitorChain.source.stream, gatedStream);

    // AI Denoise toggle propagates to the worklet parameter.
    engine.setAiDenoiseEnabled(false);
    assert.equal(engine.localGateWorklet.parameters.get('aiDenoise').value, 0);
    engine.setAiDenoiseEnabled(true);
    assert.equal(engine.localGateWorklet.parameters.get('aiDenoise').value, 1);
  } finally {
    globalThis.document = prevDocument;
    await engine.enableSelfMonitor(false);
    engine.teardownLocalPipeline();
  }
});

test('switching to direct audio cancels queued relay playback', async () => {
  const engine = createEngine();
  await engine.ensureInitialized();
  const peer = gibberishPeer('common');
  await engine.playRelayedAudioChunk('p1', {
    pcm: new Int16Array([0, 100, 0, -100]),
    sampleRate: 24000
  }, peer);

  const chain = engine.peerChains.get('p1');
  assert.ok(chain.relayPlayer, 'uses persistent AudioWorklet relay player');
  assert.equal(chain.relayPlayer.port.posted.length, 1);
  assert.equal(chain.relayPlayer.port.posted[0].sampleRate, 24000);

  engine.stopRelayPlayback('p1');
  assert.equal(chain.nextRelayTime, 0);
  assert.equal(chain.relayPlayer.port.posted.at(-1)?.clear, true);
});

test('relay playback rechecks transport after async chain setup', async () => {
  const engine = createEngine();
  await engine.ensureInitialized();
  let allowed = true;
  engine.isRelayAllowed = () => allowed;
  const original = engine.ensureRelayChain.bind(engine);
  engine.ensureRelayChain = async (...args) => {
    const chain = await original(...args);
    // A direct WebRTC track arrived while the chain was being created.
    allowed = false;
    return chain;
  };

  await engine.playRelayedAudioChunk('p1', {
    pcm: new Int16Array([0, 100, 0, -100]),
    sampleRate: 24000
  }, gibberishPeer('ancient'));

  assert.equal(engine.ctx.lastSource, undefined, 'no relay source is scheduled after direct audio wins');
  assert.equal(engine.peerChains.get('p1').relaySources.size, 0);
});

test('a stale peer attach cannot recreate a chain after cleanup', async () => {
  const engine = createEngine();
  await engine.ensureInitialized();
  let current = true;
  const resolvers = [];
  engine.ensureInitialized = () => new Promise((resolve) => resolvers.push(resolve));

  const attached = engine.attachPeerStream(
    'p1',
    { id: 'stale', getAudioTracks: () => [{ id: 'stale', enabled: true }] },
    gibberishPeer('ancient'),
    () => current
  );
  current = false; // cleanup ran while ensureInitialized was pending
  resolvers[0]();

  assert.equal(await attached, false);
  assert.equal(engine.peerChains.has('p1'), false, 'no chain is built for a superseded peer connection');
});

test('the newest microphone switch wins when initialization overlaps', async () => {
  const engine = createEngine();
  await engine.ensureInitialized();
  const realEnsureInitialized = engine.ensureInitialized.bind(engine);
  const resolvers = [];
  engine.ensureInitialized = () => new Promise((resolve) => resolvers.push(resolve));

  const stream = (id) => ({
    id,
    getAudioTracks: () => [{ id, enabled: true }]
  });
  const first = engine.setLocalStream(stream('first'));
  const second = engine.setLocalStream(stream('second'));
  resolvers[0]();
  resolvers[1]();
  await Promise.all([first, second]);
  engine.ensureInitialized = realEnsureInitialized;

  try {
    assert.equal(engine.rawLocalStream.id, 'second');
    assert.equal(engine.localSource.stream.id, 'second');
  } finally {
    engine.teardownLocalPipeline();
  }
});

test('teardownLocalPipeline disconnects localGateWorklet and clears gatedLocalStream', async () => {
  const engine = createEngine();
  await engine.ensureInitialized();
  await engine.setLocalStream({ getAudioTracks: () => [{ enabled: true }] });
  assert.ok(engine.localGateWorklet);
  engine.teardownLocalPipeline();
  assert.equal(engine.localGateWorklet, null);
  assert.equal(engine.gatedLocalStream, null);
  assert.equal(engine.localGateOpen, false);
});

test('self-monitor builder preview updates DSP params in place without leaking worklets', async () => {
  const engine = createEngine();
  await engine.ensureInitialized();
  engine.rawLocalStream = { getAudioTracks: () => [{ enabled: true }] };

  await engine.enableSelfMonitor(true);
  const initialWorklets = engine.ctx.workletCount;
  assert.equal(initialWorklets, 1);
  assert.equal(engine.selfMonitorChain.dedicatedBus, true);

  // Simulate dragging sliders rapidly across dozens of preset variations.
  for (let i = 0; i < 25; i++) {
    engine.updateSelfLanguagePreset({
      id: 'preview',
      dspPreset: { ...PRESET, pitchRatio: 0.7 + i * 0.02, filterFreq: 800 + i * 50 }
    });
  }

  assert.equal(engine.ctx.workletCount, initialWorklets, 'no extra AudioWorkletNodes created while dragging sliders');
  assert.equal(engine.buses.size, 0, 'dedicated preview bus does not pollute shared DspBusRegistry');
  const pitchVal = engine.selfMonitorChain.bus.scrambler.parameters.get('pitchRatio').value;
  assert.ok(Math.abs(pitchVal - (0.7 + 24 * 0.02)) < 0.001);

  await engine.enableSelfMonitor(false);
  assert.equal(engine.selfMonitorChain, null);
});

test('attachPeerStream and ensureRelayChain apply pre-seeded peerAudioPrefs immediately', async () => {
  const engine = createEngine();
  await engine.ensureInitialized();
  engine.ctx.state = 'suspended';

  engine.setPeerAudioPref('p1', { volume: 0.35, muted: false });
  engine.setPeerAudioPref('p2', { volume: 1.4, muted: false });

  await engine.attachPeerStream('p1', { id: 's1' }, { languageId: 'common', understood: true });
  const c1 = engine.peerChains.get('p1');
  assert.equal(c1.sendGain.gain.value, 0.35);
  assert.ok(c1.sendGain.gain.canceled.length >= 1, 'cancelScheduledValues called before setting gain');
  assert.ok(c1.sendGain.gain.setValues.length >= 1, 'setValueAtTime called for immediate gain');

  const c2 = await engine.ensureRelayChain('p2', { languageId: 'common', understood: true });
  assert.equal(c2.sendGain.gain.value, 1.4);
  assert.ok(c2.sendGain.gain.setValues.length >= 1);

  // When ctx transitions to running, all chains re-sync immediately.
  c1.sendGain.gain.setValues.length = 0;
  c2.sendGain.gain.setValues.length = 0;
  engine.ctx.state = 'running';
  engine.ctx.onstatechange();
  assert.equal(c1.sendGain.gain.value, 0.35);
  assert.equal(c2.sendGain.gain.value, 1.4);
  assert.ok(c1.sendGain.gain.setValues.length >= 1);
  assert.ok(c2.sendGain.gain.setValues.length >= 1);
});

test('AudioContext requests balanced latency and 48 kHz sampleRate, and setPageHidden notifies gate worklet', async () => {
  const engine = createEngine();
  await engine.ensureInitialized();
  assert.deepEqual({ ...engine.ctx.options }, { latencyHint: 'balanced', sampleRate: 48000 });

  await engine.setLocalStream({ getAudioTracks: () => [{ enabled: true }] });
  try {
    engine.setPageHidden(true);
    assert.equal(engine.pageHidden, true);
    const lastMsg = engine.localGateWorklet.port.posted[engine.localGateWorklet.port.posted.length - 1];
    assert.deepEqual({ ...lastMsg }, { hidden: true });
  } finally {
    engine.teardownLocalPipeline();
  }
});

test('DeepFilterNet3 splices in before localGateWorklet, disables double RNNoise, and falls back on overload', async () => {
  let dfnDisposed = 0;
  let capturedOnOverload = null;
  let dfnNode = null;
  const registryApi = require('../public/js/dsp-bus-registry');
  const registry = registryApi.DspBusRegistry;
  registry.keyFor = registryApi.keyFor;
  registry.presetSignature = registryApi.presetSignature;
  const win = {
    AudioContext: FakeAudioContext,
    RelayProtocol: { int16ToFloat32: (pcm) => Float32Array.from(pcm, (v) => v / 32768) },
    FeriaDeepFilterNet: {
      createDeepFilterNetNode: async (_ctx, opts) => {
        capturedOnOverload = opts.onOverload;
        dfnNode = new FakeNode(_ctx, 'dfn3');
        dfnNode.port = { postMessage() {}, addEventListener() {}, removeEventListener() {}, start() {} };
        return {
          node: dfnNode,
          ready: Promise.resolve({ frameSize: 480 }),
          dispose() {
            dfnDisposed++;
            dfnNode.disconnect();
          }
        };
      }
    }
  };
  const sandbox = {
    window: win,
    document: { createElement: () => ({ play: () => Promise.resolve(), srcObject: null }) },
    AudioWorkletNode: FakeAudioWorkletNode,
    DspBusRegistry: registry,
    console: { ...console, warn: () => {} },
    setInterval,
    clearInterval,
    Float32Array,
    Int16Array
  };
  vm.createContext(sandbox);
  vm.runInContext(ENGINE_SOURCE, sandbox, { filename: 'audio-engine.js' });
  const eng = new sandbox.window.PolyglotAudioEngine();
  const seen = [];
  eng.onDenoiseStatusChange = (e, r) => seen.push(`${e}:${r || ''}`);

  await eng.setLocalStream({ getAudioTracks: () => [{ enabled: true }] });
  // Allow async DeepFilterNet3 splice to settle.
  await new Promise((r) => setTimeout(r, 15));

  try {
    assert.equal(eng.activeDenoiseEngine, 'deepfilternet');
    assert.ok(eng.localLpFilter.connections.includes(dfnNode), 'localLpFilter connects to DeepFilterNet3 node');
    assert.ok(dfnNode.connections.includes(eng.localGateWorklet), 'DeepFilterNet3 node connects to gate worklet');
    assert.equal(eng.localGateWorklet.parameters.get('aiDenoise').value, 0, 'RNNoise inside gate disabled to prevent double denoising');
    assert.equal(eng.localCompressor.threshold.value, -14);
    assert.ok(seen.includes('loading:'));
    assert.ok(seen.includes('deepfilternet:'));

    // Trigger CPU overload -> automatic fallback to RNNoise
    capturedOnOverload(0.85);
    assert.equal(dfnDisposed, 1);
    assert.equal(eng.activeDenoiseEngine, 'rnnoise');
    assert.ok(eng.localLpFilter.connections.includes(eng.localGateWorklet), 'fallback routes directly to gate worklet');
    assert.equal(eng.localGateWorklet.parameters.get('aiDenoise').value, 1, 'RNNoise re-enabled on fallback');
    assert.ok(seen.includes('rnnoise:overload'));

    // Switch to off
    eng.setAiDenoiseMode('off');
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(eng.activeDenoiseEngine, 'off');
    assert.equal(eng.localGateWorklet.parameters.get('aiDenoise').value, 0);
  } finally {
    eng.teardownLocalPipeline();
  }
});

test('DeepFilterNet3 falls back cleanly to RNNoise on load failure', async () => {
  const registryApi = require('../public/js/dsp-bus-registry');
  const registry = registryApi.DspBusRegistry;
  registry.keyFor = registryApi.keyFor;
  registry.presetSignature = registryApi.presetSignature;
  const win = {
    AudioContext: FakeAudioContext,
    RelayProtocol: { int16ToFloat32: (pcm) => Float32Array.from(pcm, (v) => v / 32768) },
    FeriaDeepFilterNet: {
      createDeepFilterNetNode: async () => { throw new Error('CDN blocked'); }
    }
  };
  const sandbox = {
    window: win,
    document: { createElement: () => ({ play: () => Promise.resolve(), srcObject: null }) },
    AudioWorkletNode: FakeAudioWorkletNode,
    DspBusRegistry: registry,
    console: { ...console, warn: () => {} },
    setInterval,
    clearInterval,
    Float32Array,
    Int16Array
  };
  vm.createContext(sandbox);
  vm.runInContext(ENGINE_SOURCE, sandbox, { filename: 'audio-engine.js' });
  const eng = new sandbox.window.PolyglotAudioEngine();
  let lastReason = null;
  eng.onDenoiseStatusChange = (_e, r) => { lastReason = r; };

  await eng.setLocalStream({ getAudioTracks: () => [{ enabled: true }] });
  await new Promise((r) => setTimeout(r, 15));

  try {
    assert.equal(eng.activeDenoiseEngine, 'rnnoise');
    assert.equal(lastReason, 'fallback');
    assert.equal(eng.localGateWorklet.parameters.get('aiDenoise').value, 1);
    assert.ok(eng.localLpFilter.connections.includes(eng.localGateWorklet));
  } finally {
    eng.teardownLocalPipeline();
  }
});

test('FeriaDeepFilterNet loader caches fetched assets, falls back to secondary URL, and preserves gzip header', async () => {
  const loader = require('../public/js/deepfilternet-loader');
  const gz = new Uint8Array([0x1f, 0x8b, 0x08, 0x00]).buffer;
  const kept = await loader.ensureGzippedModel(gz);
  assert.equal(kept, gz, 'already-gzipped buffer returned untouched');

  const store = new Map();
  const fakeCaches = {
    async open() {
      return {
        async match(url) { return store.get(url) || null; },
        async put(url, res) { store.set(url, res); }
      };
    }
  };
  const fetched = [];
  const fakeFetch = async (url) => {
    fetched.push(url);
    if (url.includes('primary')) return { ok: false, status: 503 };
    const payload = new Uint8Array([1, 2, 3, 4]).buffer;
    return {
      ok: true,
      status: 200,
      arrayBuffer: async () => payload,
      clone: () => ({ ok: true, arrayBuffer: async () => payload })
    };
  };

  const b1 = await loader.fetchCachedArrayBuffer(['https://primary.invalid/a', 'https://secondary.invalid/a'], {
    fetchImpl: fakeFetch,
    cachesImpl: fakeCaches
  });
  assert.equal(b1.byteLength, 4);
  assert.deepEqual(fetched, ['https://primary.invalid/a', 'https://secondary.invalid/a']);

  // Second call must hit CacheStorage without fetching.
  fetched.length = 0;
  const b2 = await loader.fetchCachedArrayBuffer(['https://primary.invalid/a', 'https://secondary.invalid/a'], {
    fetchImpl: fakeFetch,
    cachesImpl: fakeCaches
  });
  assert.equal(b2.byteLength, 4);
  assert.equal(fetched.length, 0, 'second read must be served from CacheStorage');
});
