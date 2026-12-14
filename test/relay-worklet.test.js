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
  postMessage(data, transfer) {
    this.messages.push({ data, transfer });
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

function loadProcessors() {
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
    Math
  };
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox);
  return { registered, sandbox };
}

test('relay tap is registered and encodes transferable PCM only while enabled', () => {
  const { registered, sandbox } = loadProcessors();
  assert.ok(registered['polyglot-scrambler-processor']);
  assert.ok(registered['polyglot-relay-tap-processor']);

  const Tap = registered['polyglot-relay-tap-processor'];
  const tap = new Tap();
  const input = new Float32Array(4800).fill(0.5); // 100 ms of speech at 48 kHz
  const outputs = [[new Float32Array(128)]];
  const inputs = [[input]];

  // Disabled by default; output stays silent.
  assert.equal(tap.process(inputs, outputs), true);
  assert.equal(tap.port.messages.length, 0);
  assert.ok(outputs[0][0].every((v) => v === 0));

  // Port message alone enables capture (no AudioParam involved).
  tap.port.send({ enabled: true });
  sandbox.currentTime = 0.1;
  tap.process(inputs, outputs);
  assert.ok(tap.port.messages.length > 0, 'enabled tap emits PCM chunks');

  const first = tap.port.messages[0];
  assert.equal(first.data.sampleRate, 24000);
  assert.ok(first.data.pcm instanceof ArrayBuffer);
  assert.equal(first.data.pcm.byteLength, 480 * 2, '20 ms at 24 kHz as Int16');
  assert.equal(first.transfer[0], first.data.pcm, 'buffer is transferred, not copied');

  // Disabling stops capture immediately.
  tap.port.send({ enabled: false });
  const before = tap.port.messages.length;
  sandbox.currentTime = 0.3;
  tap.process(inputs, outputs);
  assert.equal(tap.port.messages.length, before);
});

test('syllable onset uses a soft breath instead of a loud click', () => {
  const { registered, sandbox } = loadProcessors();
  const Scrambler = registered['polyglot-scrambler-processor'];
  const proc = new Scrambler();

  proc.triggerSyllableMorph(1);
  assert.equal(proc.burstEnv, 0.4, 'onset burst is attenuated');
  assert.ok(proc.syllableCooldown >= 0.12 * sandbox.sampleRate, 'onsets are spaced further apart');
});

test('grain anchors are randomised instead of replaying a fixed loop', () => {
  const { registered } = loadProcessors();
  const Scrambler = registered['polyglot-scrambler-processor'];
  const proc = new Scrambler();
  proc.activeWritten = 40000;
  proc.writeIdx = 1000;

  const randoms = [0.1, 0.1, 0.9, 0.9];
  let cursor = 0;
  proc.nextRand = () => randoms[cursor++];

  const grainA = { active: false, pos: 0, len: 0, rate: 1, anchor: 0 };
  const grainB = { active: false, pos: 0, len: 0, rate: 1, anchor: 0 };
  proc.resetGrain(grainA, 9600, 0.94);
  proc.resetGrain(grainB, 9600, 0.94);

  assert.equal(grainA.active, true);
  assert.notEqual(grainA.anchor, grainB.anchor, 'two grains read different speech slices');
});

test('the built-in grain PRNG produces varied deterministic values', () => {
  const { registered } = loadProcessors();
  const Scrambler = registered['polyglot-scrambler-processor'];
  const first = new Scrambler();
  const second = new Scrambler();
  const values = Array.from({ length: 64 }, () => first.nextRand());
  assert.ok(values.every((v) => v >= 0 && v < 1));
  assert.ok(new Set(values).size > 60, 'consecutive grains must not repeat a tiny cycle');
  assert.deepEqual(Array.from({ length: 8 }, () => second.nextRand()), values.slice(0, 8),
    'the seeded PRNG is reproducible across processors');
});

test('relay tap fails fast when RelayProtocol is missing', () => {
  let captured;
  const sandbox = {
    AudioWorkletProcessor: FakeAudioWorkletProcessor,
    registerProcessor: (name, klass) => {
      if (name === 'polyglot-relay-tap-processor') captured = klass;
    },
    sampleRate: 48000,
    currentTime: 0,
    ArrayBuffer,
    Float32Array,
    Int16Array,
    Math
  };
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox);
  assert.ok(captured);
  assert.throws(() => new captured(), /RelayProtocol must be loaded/);
});

test('PolyglotRelayPlayerProcessor prebuffers, upsamples 24kHz to 48kHz, and clears cleanly', () => {
  const { registered } = loadProcessors();
  const Player = registered['polyglot-relay-player-processor'];
  assert.ok(Player, 'polyglot-relay-player-processor is registered');

  const player = new Player();
  const out = new Float32Array(128);

  // Before prebuffer threshold (90 ms = 4320 @ 48kHz), output stays silent
  const smallPcm = new Int16Array(480).fill(10000); // 20 ms @ 24kHz -> 40 ms @ 48kHz
  player.port.send({ pcm: smallPcm.buffer, sampleRate: 24000 });
  player.process([], [[out]]);
  assert.equal(out.every((v) => v === 0), true, 'waits for prebuffer before playing');

  // Feed 4 more chunks (total 100 ms @ 48kHz > 90 ms prebuffer)
  for (let c = 0; c < 4; c++) {
    const chunk = new Int16Array(480).fill(10000);
    player.port.send({ pcm: chunk.buffer, sampleRate: 24000 });
  }
  player.process([], [[out]]);
  assert.ok(out[127] > 0.1, `expected upsampled audio after prebuffer, got ${out[127]}`);

  // Clear flushes buffer and re-enters buffering state
  player.port.send({ clear: true });
  player.process([], [[out]]);
  assert.equal(out.every((v) => v === 0), true, 'clear resets ring buffer to silence');
});
