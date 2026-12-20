'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const protocol = require('../public/js/audio-protocol');
const SOURCE = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'js', 'scrambler-worklet.js'), 'utf8'
);

class FakePort {
  constructor() {
    this.messages = [];
    this.onmessage = null;
  }
  postMessage(data) {
    this.messages.push(data);
  }
  send(data) {
    if (this.onmessage) this.onmessage({ data });
  }
}

class FakeAudioWorkletProcessor {
  constructor() {
    this.port = new FakePort();
  }
}

function loadNoiseGateProcessor(extraGlobals = {}) {
  const registered = Object.create(null);
  const sandbox = {
    AudioWorkletProcessor: FakeAudioWorkletProcessor,
    registerProcessor: (name, klass) => { registered[name] = klass; },
    RelayProtocol: protocol,
    sampleRate: 48000,
    currentTime: 0,
    ArrayBuffer,
    Float32Array,
    Int16Array,
    Math,
    globalThis: {},
    ...extraGlobals
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(SOURCE, sandbox, { filename: 'scrambler-worklet.js' });
  return registered['polyglot-noise-gate-processor'];
}

function runQuanta(proc, totalSamples, generator, params = {}) {
  const threshold = new Float32Array([params.threshold ?? 0.012]);
  const aiDenoise = new Float32Array([params.aiDenoise ?? 0]);
  const muted = new Float32Array([params.muted ?? 0]);
  let maxOut = 0;
  const outputs = [];
  for (let offset = 0; offset < totalSamples; offset += 128) {
    const inp = new Float32Array(128);
    for (let i = 0; i < 128; i++) inp[i] = generator(offset + i);
    const out = new Float32Array(128);
    proc.process([[inp]], [[out]], { threshold, aiDenoise, muted });
    for (let i = 0; i < 128; i++) {
      const a = Math.abs(out[i]);
      if (a > maxOut) maxOut = a;
    }
    outputs.push(out);
  }
  return { maxOut, outputs };
}

test('PolyglotNoiseGateProcessor rejects sharp clicks and rapid keyboard typing impulses', () => {
  const NoiseGate = loadNoiseGateProcessor();
  const proc = new NoiseGate();

  // Rapid 5 ms mechanical keystrokes every 120 ms (even loud 0.45 peak > 3x threshold).
  const { maxOut } = runQuanta(proc, 48000, (idx) => {
    const posInCycle = idx % 5760;
    if (posInCycle < 240) {
      return (posInCycle % 2 === 0 ? 0.45 : -0.45) * Math.exp(-posInCycle / 80);
    }
    return 0.0005 * Math.sin(idx * 0.1);
  }, { threshold: 0.012, aiDenoise: 0 });

  assert.equal(proc.gateOpen, false, 'typing impulses must never open the gate');
  assert.ok(maxOut < 1e-4, `expected zero click leakage, got ${maxOut}`);
});

test('PolyglotNoiseGateProcessor rejects high-frequency mouse clicks', () => {
  const NoiseGate = loadNoiseGateProcessor();
  const proc = new NoiseGate();

  // Sustained 4.5 kHz click burst (50 ms) has dominant HF energy over vocal band.
  const { maxOut } = runQuanta(proc, 4800, (idx) => {
    return 0.08 * Math.sin((2 * Math.PI * 4500 * idx) / 48000);
  }, { threshold: 0.012, aiDenoise: 0 });

  assert.equal(proc.gateOpen, false, 'high-frequency click energy must not open the gate');
  assert.ok(maxOut < 1e-4, `expected HF click to stay muted, got ${maxOut}`);
});

test('PolyglotNoiseGateProcessor opens on sustained vocal speech and closes after hold window', () => {
  const NoiseGate = loadNoiseGateProcessor();
  const proc = new NoiseGate();

  // 150 ms of sustained 300 Hz + 700 Hz vocal harmonics
  const speech = runQuanta(proc, 7200, (idx) => {
    const t = idx / 48000;
    return 0.06 * Math.sin(2 * Math.PI * 300 * t) + 0.04 * Math.sin(2 * Math.PI * 700 * t);
  }, { threshold: 0.012, aiDenoise: 0 });

  assert.equal(proc.gateOpen, true, 'sustained speech must open the gate');
  assert.ok(speech.maxOut > 0.03, `expected speech to pass cleanly, got ${speech.maxOut}`);

  // 450 ms of silence (> 320 ms hold + 110 ms release) closes the gate cleanly
  const silence = runQuanta(proc, 21600, () => 0, { threshold: 0.012, aiDenoise: 0 });
  assert.equal(proc.gateOpen, false, 'gate must close after hold expires');
  const tail = silence.outputs[silence.outputs.length - 1];
  const tailPeak = Math.max(...tail.map((v) => Math.abs(v)));
  assert.ok(tailPeak < 1e-4, `expected silent tail after release, got ${tailPeak}`);
});

test('PolyglotNoiseGateProcessor integrates RNNoise WASM vadProb gating when available', () => {
  let fakeVadProb = 0.05;
  let freed = 0;
  let destroyed = 0;
  const heap = new Float32Array(2048);
  const fakeMod = {
    HEAPF32: heap,
    _rnnoise_create: () => 42,
    _malloc: (bytes) => (bytes === 1920 ? 0 : 0) + (freed++ === -1 ? 0 : (fakeMod._nextPtr = (fakeMod._nextPtr || 0) + 1920) - 1920),
    _free: () => { freed++; },
    _rnnoise_destroy: () => { destroyed++; },
    _rnnoise_process_frame: (_st, outPtr, inPtr) => {
      const inOff = inPtr >> 2;
      const outOff = outPtr >> 2;
      for (let i = 0; i < 480; i++) heap[outOff + i] = heap[inOff + i];
      return fakeVadProb;
    }
  };

  const NoiseGate = loadNoiseGateProcessor({ createRNNWasmModuleSync: () => fakeMod });
  const proc = new NoiseGate();
  assert.equal(proc.rnnoiseReady, true);

  // Low vadProb (keyboard typing under noise) stays closed even with voice-like amplitude
  runQuanta(proc, 4800, (idx) => 0.05 * Math.sin((2 * Math.PI * 300 * idx) / 48000), {
    threshold: 0.012,
    aiDenoise: 1
  });
  assert.equal(proc.gateOpen, false, 'low RNNoise vadProb must keep gate closed');

  // High vadProb (real speech) opens the gate
  fakeVadProb = 0.92;
  runQuanta(proc, 4800, (idx) => 0.05 * Math.sin((2 * Math.PI * 300 * idx) / 48000), {
    threshold: 0.012,
    aiDenoise: 1
  });
  assert.equal(proc.gateOpen, true, 'high RNNoise vadProb must open the gate');

  proc.port.send({ destroy: true });
  assert.equal(destroyed, 1);
  assert.ok(freed >= 2);
});

test('vendored rnnoise-sync.js initializes WebAssembly and processes a 480-sample frame', async () => {
  const modFactory = (await import('../public/vendor/rnnoise-sync.js')).default;
  const mod = modFactory();
  const state = mod._rnnoise_create();
  const inPtr = mod._malloc(480 * 4);
  const outPtr = mod._malloc(480 * 4);
  try {
    const inView = mod.HEAPF32.subarray(inPtr >> 2, (inPtr >> 2) + 480);
    for (let i = 0; i < 480; i++) {
      inView[i] = Math.sin((2 * Math.PI * 220 * i) / 48000) * 1500;
    }
    const vadProb = mod._rnnoise_process_frame(state, outPtr, inPtr);
    assert.ok(Number.isFinite(vadProb) && vadProb >= 0 && vadProb <= 1, `unexpected vadProb: ${vadProb}`);
  } finally {
    mod._free(inPtr);
    mod._free(outPtr);
    mod._rnnoise_destroy(state);
  }
});

test('PolyglotNoiseGateProcessor requires vadProb >= 0.62 and sustained frames under RNNoise', () => {
  let fakeVadProb = 0.45;
  const heap = new Float32Array(2048);
  const fakeMod = {
    HEAPF32: heap,
    _rnnoise_create: () => 42,
    _malloc: (bytes) => {
      fakeMod._nextPtr = (fakeMod._nextPtr || 0) + bytes;
      return fakeMod._nextPtr - bytes;
    },
    _free: () => {},
    _rnnoise_destroy: () => {},
    _rnnoise_process_frame: (_st, outPtr, inPtr) => {
      const inOff = inPtr >> 2;
      const outOff = outPtr >> 2;
      for (let i = 0; i < 480; i++) heap[outOff + i] = heap[inOff + i];
      return fakeVadProb;
    }
  };

  const NoiseGate = loadNoiseGateProcessor({ createRNNWasmModuleSync: () => fakeMod });
  const proc = new NoiseGate();

  // Mid-level vadProb (0.45: typical keyboard click / distant background voice) stays closed
  runQuanta(proc, 4800, (idx) => 0.05 * Math.sin((2 * Math.PI * 300 * idx) / 48000), {
    threshold: 0.012,
    aiDenoise: 1
  });
  assert.equal(proc.gateOpen, false, 'vadProb 0.45 must keep gate closed');

  // Strong speech vadProb (0.9) opens cleanly
  fakeVadProb = 0.9;
  runQuanta(proc, 4800, (idx) => 0.05 * Math.sin((2 * Math.PI * 300 * idx) / 48000), {
    threshold: 0.012,
    aiDenoise: 1
  });
  assert.equal(proc.gateOpen, true, 'vadProb 0.9 must open the gate');
});

test('PolyglotNoiseGateProcessor suppresses periodic telemetry when hidden and supports lazy initRnnoise', () => {
  let factoryCalls = 0;
  const heap = new Float32Array(2048);
  const fakeMod = {
    HEAPF32: heap,
    _rnnoise_create: () => 7,
    _malloc: (bytes) => {
      fakeMod._nextPtr = (fakeMod._nextPtr || 0) + bytes;
      return fakeMod._nextPtr - bytes;
    },
    _free: () => {},
    _rnnoise_destroy: () => {},
    _rnnoise_process_frame: (_st, outPtr, inPtr) => {
      const inOff = inPtr >> 2;
      const outOff = outPtr >> 2;
      for (let i = 0; i < 480; i++) heap[outOff + i] = heap[inOff + i];
      return 0.95;
    }
  };

  const registered = Object.create(null);
  const sandbox = {
    AudioWorkletProcessor: FakeAudioWorkletProcessor,
    registerProcessor: (name, klass) => { registered[name] = klass; },
    RelayProtocol: protocol,
    sampleRate: 48000,
    currentTime: 0,
    ArrayBuffer,
    Float32Array,
    Int16Array,
    Math,
    globalThis: {}
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(SOURCE, sandbox, { filename: 'scrambler-worklet.js' });
  const NoiseGate = registered['polyglot-noise-gate-processor'];
  const proc = new NoiseGate();

  assert.equal(proc.rnnoiseReady, false);
  sandbox.createRNNWasmModuleSync = () => {
    factoryCalls++;
    return fakeMod;
  };
  proc.port.send({ initRnnoise: true });
  assert.equal(proc.rnnoiseReady, true);
  assert.equal(factoryCalls, 1);

  // When hidden, silence must emit zero periodic meter messages
  proc.port.send({ hidden: true });
  runQuanta(proc, 48000, () => 0, { threshold: 0.012, aiDenoise: 1 });
  assert.equal(proc.port.messages.length, 0, 'hidden silence must emit zero telemetry messages');

  // Gate-open transition MUST still post immediately while hidden
  runQuanta(proc, 7200, (idx) => {
    const t = idx / 48000;
    return 0.06 * Math.sin(2 * Math.PI * 300 * t) + 0.04 * Math.sin(2 * Math.PI * 700 * t);
  }, { threshold: 0.012, aiDenoise: 1 });
  assert.equal(proc.gateOpen, true);
  assert.equal(proc.port.messages.length, 1, 'only the gateOpen transition should post while hidden');
  assert.equal(proc.port.messages[0].gateOpen, true);
});
