/**
 * PolyglotScramblerProcessor — real-time vocoder-resynthesis gibberish & smart noise gate.
 * Combines:
 *  1) Smart envelope noise gate with hold/release so pauses are completely silent.
 *  2) Active-voice ring buffer with distant syllable permutation & reversal.
 *  3) Dual-band Chamberlin SVF formant vowel morpher + consonant burst synthesis
 *     driven by the speaker's cadence, pitch, and dynamics so original words are
 *     100% unintelligible while sounding like organic fantasy speech.
 */
class PolyglotScramblerProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'scrambleAmount', defaultValue: 1.0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'grainSizeMs', defaultValue: 145, minValue: 60, maxValue: 280, automationRate: 'k-rate' },
      { name: 'pitchRatio', defaultValue: 1.0, minValue: 0.5, maxValue: 1.8, automationRate: 'k-rate' },
      { name: 'subOctaveMix', defaultValue: 0.0, minValue: 0, maxValue: 1.0, automationRate: 'k-rate' },
      { name: 'ringModHz', defaultValue: 0.0, minValue: 0, maxValue: 400, automationRate: 'k-rate' },
      { name: 'ringModMix', defaultValue: 0.0, minValue: 0, maxValue: 1.0, automationRate: 'k-rate' },
      { name: 'noiseGateThreshold', defaultValue: 0.015, minValue: 0.001, maxValue: 0.15, automationRate: 'k-rate' }
    ];
  }

  constructor() {
    super();
    this.bufSize = 96000; // 2 seconds of active speech @ 48kHz
    this.ring = new Float32Array(this.bufSize);
    this.writeIdx = 0;
    this.activeWritten = 0;

    // Grain look-back is randomised per grain; a fixed offset cycle made the
    // same syllable repeat audibly every few grains ("loop" artefact).

    // Two overlapping grains staggered by 50%
    this.grainA = { active: false, pos: 0, anchor: 0, len: 6720, rate: 1.0 };
    this.grainB = { active: false, pos: 3360, anchor: 0, len: 6720, rate: 1.0 };
    this.grainCounter = 0;

    // Noise gate & syllable onset detection
    this.fastEnv = 0;
    this.slowEnv = 0;
    this.gateGain = 0;
    this.holdSamples = 0;
    this.syllableCooldown = 0;

    // Dual-band formant vowel morpher state (Chamberlin SVF)
    this.vowels = [
      [420, 1850],
      [650, 1150],
      [310, 2250],
      [520, 1400],
      [360, 1050],
      [580, 1980]
    ];
    this.targetF1 = 420;
    this.targetF2 = 1850;
    this.curF1 = 420;
    this.curF2 = 1850;
    this.svf1 = { lp: 0, bp: 0 };
    this.svf2 = { lp: 0, bp: 0 };
    this.burstEnv = 0;
    this.consLp = 0;

    // Sub-octave & ring-mod state
    this.lpSignal = 0;
    this.subSign = 1;
    this.env = 0;
    this.subLp = 0;
    this.ringPhase = 0;
    this.prngState = 1337;
  }

  nextRand() {
    this.prngState = (Math.imul(this.prngState, 1664525) + 1013904223) >>> 0;
    return this.prngState / 4294967296;
  }

  readRingLinear(floatIdx) {
    let idx = floatIdx % this.bufSize;
    if (idx < 0) idx += this.bufSize;
    const i0 = Math.floor(idx);
    const i1 = (i0 + 1) % this.bufSize;
    const frac = idx - i0;
    return this.ring[i0] * (1 - frac) + this.ring[i1] * frac;
  }

  hann(phase, len) {
    return 0.5 * (1 - Math.cos((2 * Math.PI * phase) / len));
  }

  triggerSyllableMorph(pitchRatio) {
    const idx = Math.floor(this.nextRand() * this.vowels.length);
    const pair = this.vowels[idx];
    const pScale = Math.max(0.72, Math.min(1.38, pitchRatio));
    this.targetF1 = pair[0] * pScale;
    this.targetF2 = pair[1] * pScale;
    // Keep a soft breathy onset instead of a bright click/knock. The old
    // full-scale white-noise burst dominated low-pitched presets (Dwarvish,
    // Infernal) and made every vowel sound like a percussion hit.
    this.burstEnv = 0.4;
    this.syllableCooldown = Math.round(0.12 * sampleRate);
  }

  resetGrain(grain, grainLen, pitchRatio) {
    grain.active = true;
    grain.pos = 0;
    grain.len = grainLen;
    const jitter = 0.88 + this.nextRand() * 0.24;
    grain.rate = Math.max(0.45, Math.min(1.9, pitchRatio * jitter));

    const neededBack = Math.ceil(grainLen * grain.rate) + 32;
    const maxAvail = Math.min(this.activeWritten, Math.round(sampleRate * 1.4));
    const minBack = Math.min(neededBack, maxAvail);
    const span = Math.max(1, maxAvail - minBack);
    // Pick a fresh slice of recent speech for every grain instead of replaying
    // the same anchor from a short fixed cycle.
    const offsetBack = minBack + Math.floor(this.nextRand() * span);

    grain.anchor = (this.writeIdx - offsetBack + this.bufSize) % this.bufSize;
  }

  stepSvf(svf, input, freqHz, qInv) {
    const safeFreq = Math.max(120, Math.min(sampleRate * 0.21, freqHz));
    const f = 2 * Math.sin((Math.PI * safeFreq) / (sampleRate * 2));
    for (let s = 0; s < 2; s++) {
      const hp = input - svf.lp - qInv * svf.bp;
      svf.bp += f * hp;
      svf.lp += f * svf.bp;
    }
    return svf.bp;
  }

  process(inputs, outputs, parameters) {
    const input = inputs[0];
    const output = outputs[0];
    if (!output || output.length === 0) return true;

    const outCh0 = output[0];
    const inCh0 = input && input.length > 0 ? input[0] : null;
    if (!inCh0) {
      outCh0.fill(0);
      for (let ch = 1; ch < output.length; ch++) output[ch].fill(0);
      return true;
    }

    const scrambleAmount = parameters.scrambleAmount[0];
    const grainSizeMs = parameters.grainSizeMs[0];
    const pitchRatio = parameters.pitchRatio[0];
    const subOctaveMix = parameters.subOctaveMix[0];
    const ringModHz = parameters.ringModHz[0];
    const ringModMix = parameters.ringModMix[0];
    const noiseGateThreshold = parameters.noiseGateThreshold[0];

    const grainLen = Math.max(2048, Math.min(18000, Math.round((grainSizeMs / 1000) * sampleRate)));
    const halfLen = Math.floor(grainLen / 2);
    const ringInc = (2 * Math.PI * ringModHz) / sampleRate;

    const attackAlpha = 1 - Math.exp(-1 / (0.004 * sampleRate));
    const releaseAlpha = 1 - Math.exp(-1 / (0.070 * sampleRate));
    const fastAttack = 1 - Math.exp(-1 / (0.003 * sampleRate));
    const fastRelease = 1 - Math.exp(-1 / (0.035 * sampleRate));
    const holdLimit = Math.round(0.320 * sampleRate);

    for (let i = 0; i < outCh0.length; i++) {
      const dry = inCh0[i];
      const absDry = Math.abs(dry);

      // Envelope followers for smart gate & syllable onset detection
      this.fastEnv += (absDry - this.fastEnv) * (absDry > this.fastEnv ? fastAttack : fastRelease);
      this.slowEnv = this.slowEnv * 0.99985 + absDry * 0.00015;

      if (this.fastEnv >= noiseGateThreshold) {
        this.holdSamples = holdLimit;
      } else if (this.holdSamples > 0) {
        this.holdSamples--;
      }

      const gateTarget = this.holdSamples > 0 ? 1.0 : 0.0;
      const gAlpha = gateTarget > this.gateGain ? attackAlpha : releaseAlpha;
      this.gateGain += (gateTarget - this.gateGain) * gAlpha;
      if (this.gateGain < 0.0001 && gateTarget === 0) this.gateGain = 0;

      // Only record active speech phonemes into the vocal ring buffer
      if (this.gateGain > 0.1) {
        this.ring[this.writeIdx] = dry;
        this.writeIdx = (this.writeIdx + 1) % this.bufSize;
        if (this.activeWritten < this.bufSize) this.activeWritten++;
      }

      if (this.syllableCooldown > 0) this.syllableCooldown--;
      if (this.gateGain > 0.25 && this.fastEnv > this.slowEnv * 1.45 && this.syllableCooldown === 0) {
        this.triggerSyllableMorph(pitchRatio);
      }

      // Trigger staggered overlapping grains
      if (this.grainCounter === 0) {
        this.resetGrain(this.grainA, grainLen, pitchRatio);
        if (this.syllableCooldown === 0 && this.gateGain > 0.25) {
          this.triggerSyllableMorph(pitchRatio);
        }
      } else if (this.grainCounter === halfLen) {
        this.resetGrain(this.grainB, grainLen, pitchRatio);
      }
      this.grainCounter = (this.grainCounter + 1) % grainLen;

      // Compute distant-permuted granular speech + vocoder formant resynthesis
      let scrambled = 0;
      if (scrambleAmount > 0.001 && this.gateGain > 0.001) {
        let gSum = 0;
        if (this.grainA.active) {
          const wA = this.hann(this.grainA.pos, this.grainA.len);
          const readIdxA = this.grainA.anchor - this.grainA.pos * this.grainA.rate;
          gSum += this.readRingLinear(readIdxA) * wA;
          this.grainA.pos++;
          if (this.grainA.pos >= this.grainA.len) this.grainA.active = false;
        }
        if (this.grainB.active) {
          const wB = this.hann(this.grainB.pos, this.grainB.len);
          const readIdxB = this.grainB.anchor - this.grainB.pos * this.grainB.rate;
          gSum += this.readRingLinear(readIdxB) * wB;
          this.grainB.pos++;
          if (this.grainB.pos >= this.grainB.len) this.grainB.active = false;
        }

        // Smooth formant transition (diphthong glide)
        this.curF1 += (this.targetF1 - this.curF1) * 0.008;
        this.curF2 += (this.targetF2 - this.curF2) * 0.008;

        const bp1 = this.stepSvf(this.svf1, gSum, this.curF1, 0.24);
        const bp2 = this.stepSvf(this.svf2, gSum, this.curF2, 0.26);

        // Consonant burst at start of each morphed syllable
        let cons = 0;
        if (this.burstEnv > 0.005) {
          const white = this.nextRand() * 2 - 1;
          this.consLp = this.consLp * 0.55 + white * 0.45;
          cons = (white - this.consLp) * this.burstEnv * Math.min(0.16, this.fastEnv * 1.3);
          this.burstEnv *= 0.9992;
        }

        // Full formant-morphed synthetic syllable driven by speaker cadence
        scrambled = (bp1 * 1.15 + bp2 * 0.85 + gSum * 0.14 + cons * 0.85) * 1.25;
      }

      // Base mix between unscrambled and vocoder-resynthesized speech
      let sig = dry * (1 - scrambleAmount) + scrambled * scrambleAmount;

      // Envelope follower + pitch-tracking sub-octave divider (only when gate is open)
      this.env = absDry > this.env ? this.env * 0.9 + absDry * 0.1 : this.env * 0.996 + absDry * 0.004;
      const prevLp = this.lpSignal;
      this.lpSignal = this.lpSignal * 0.92 + dry * 0.08;
      if (prevLp <= 0.0015 && this.lpSignal > 0.0015) {
        this.subSign = -this.subSign;
      }
      this.subLp = this.subLp * 0.86 + this.subSign * this.env * 0.14;

      const gateActive = scrambleAmount < 0.01 || this.gateGain > 0.01;
      if (subOctaveMix > 0.001 && gateActive) {
        sig += this.subLp * subOctaveMix * 1.45;
      }

      // Ring modulation (metallic/otherworldly voice texture)
      if (ringModHz > 1 && ringModMix > 0.001 && gateActive) {
        this.ringPhase += ringInc;
        if (this.ringPhase > Math.PI * 2) this.ringPhase -= Math.PI * 2;
        const mod = Math.sin(this.ringPhase);
        sig = sig * (1 - ringModMix) + sig * mod * ringModMix * 1.35;
      }

      // Apply noise gate cleanly only during gibberish synthesis so normal speech never gets chopped
      if (scrambleAmount >= 0.01) {
        sig *= this.gateGain;
      }

      // Soft limiter to prevent digital clipping
      if (sig > 0.95) sig = 0.95 + Math.tanh(sig - 0.95) * 0.05;
      else if (sig < -0.95) sig = -0.95 + Math.tanh(sig + 0.95) * 0.05;

      outCh0[i] = sig;
      for (let ch = 1; ch < output.length; ch++) {
        output[ch][i] = sig;
      }
    }

    return true;
  }
}

registerProcessor('polyglot-scrambler-processor', PolyglotScramblerProcessor);

/**
 * PolyglotRelayTapProcessor — replaces the deprecated ScriptProcessorNode used
 * for the WebSocket audio fallback. Encoding runs on the audio render thread,
 * and completed 20 ms Int16 chunks are transferred (zero-copy) to the main
 * thread. The node itself outputs silence; it is only tapped for capture.
 */
class PolyglotRelayTapProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    const protocol = globalThis.RelayProtocol;
    if (!protocol) {
      throw new Error('RelayProtocol must be loaded before polyglot-relay-tap-processor');
    }
    this.enabledFromPort = false;
    this.outputRate = protocol.RELAY_TARGET_RATE;
    this.encoder = new protocol.RelayPcmEncoder({
      inputRate: sampleRate,
      outputRate: this.outputRate,
      chunkSamples: protocol.RELAY_CHUNK_SAMPLES,
      gateThreshold: 0.0008,
      holdMs: 800
    });
    this.port.onmessage = (event) => {
      const data = event.data || {};
      if (typeof data.enabled === 'boolean') this.enabledFromPort = data.enabled;
      if (data.reset === true) this.encoder.reset();
    };
  }

  process(inputs, outputs) {
    const output = outputs[0];
    if (output && output[0]) {
      for (let ch = 0; ch < output.length; ch++) output[ch].fill(0);
    }

    const input = inputs[0] && inputs[0][0];
    if (this.enabledFromPort && input) {
      const chunks = this.encoder.push(input, currentTime * 1000);
      for (const chunk of chunks) {
        // Transfer the underlying buffer to the main thread (zero copy).
        const buffer = chunk.buffer;
        this.port.postMessage({ pcm: buffer, sampleRate: this.outputRate }, [buffer]);
      }
    }
    return true;
  }
}

registerProcessor('polyglot-relay-tap-processor', PolyglotRelayTapProcessor);

/**
 * PolyglotNoiseGateProcessor — real-time microphone noise gate + optional RNNoise
 * WASM denoiser running on the audio render thread (never throttled in background
 * tabs). Combines a 25 ms lookahead ring buffer, spectral voice-vs-click
 * discrimination, crest-factor impulse rejection, and adaptive noise floor.
 */
class PolyglotNoiseGateProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'threshold', defaultValue: 0.012, minValue: 0.0005, maxValue: 0.15, automationRate: 'k-rate' },
      { name: 'aiDenoise', defaultValue: 1, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'muted', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' }
    ];
  }

  constructor() {
    super();
    this.lookaheadLen = Math.max(128, Math.round(sampleRate * 0.025));
    this.lookaheadBuf = new Float32Array(this.lookaheadLen);
    this.lookaheadIdx = 0;

    // Spectral split filters: voice (140-2200 Hz) vs sharp click band (> 2800 Hz)
    this.voiceHpAlpha = Math.exp(-2 * Math.PI * 140 / sampleRate);
    this.voiceLpAlpha = 1 - Math.exp(-2 * Math.PI * 2200 / sampleRate);
    this.clickHpAlpha = Math.exp(-2 * Math.PI * 2800 / sampleRate);
    this.prevRaw = 0;
    this.voiceHp = 0;
    this.voiceBand = 0;
    this.clickHp = 0;

    this.attackCoeff = 1 - Math.exp(-1 / (sampleRate * 0.008));
    this.releaseCoeff = 1 - Math.exp(-1 / (sampleRate * 0.11));

    this.noiseFloor = 0.0015;
    this.aboveFrames = 0;
    this.holdSamplesLeft = 0;
    this.gateOpen = false;
    this.gateGain = 0;
    this.telemetrySamples = 0;
    this.telemetryInterval = Math.max(128, Math.round(sampleRate * 0.05));
    this.pageHidden = false;
    this.lastPostedGateOpen = false;

    // RNNoise WASM state (48 kHz, 480-sample frames = 10 ms)
    this.rnFrameSize = 480;
    this.rnInBuf = new Float32Array(this.rnFrameSize);
    this.rnInPos = 0;
    this.rnOutBuf = new Float32Array(this.rnFrameSize);
    this.rnOutPos = 0;
    this.lastVadProb = 0;
    this.smoothVad = 0;
    this.rnnoiseReady = false;
    this.rnnoiseInitFailed = false;
    this.rnMod = null;
    this.rnState = 0;
    this.rnInPtr = 0;
    this.rnOutPtr = 0;
    this.rnInView = null;
    this.rnOutView = null;

    this.initRnnoise();

    this.destroyed = false;
    this.port.onmessage = (event) => {
      const data = event.data || {};
      if (data.destroy === true) {
        this.destroyed = true;
        this.destroyRnnoise();
        return;
      }
      if (data.initRnnoise === true) {
        this.rnnoiseInitFailed = false;
        this.initRnnoise();
      }
      if (typeof data.hidden === 'boolean') {
        this.pageHidden = data.hidden;
      }
    };
  }

  initRnnoise() {
    if (this.rnnoiseReady || this.rnnoiseInitFailed) return false;
    if (sampleRate !== 48000 || typeof globalThis.createRNNWasmModuleSync !== 'function') {
      return false;
    }
    try {
      const mod = globalThis.createRNNWasmModuleSync();
      if (mod && typeof mod._rnnoise_create === 'function') {
        this.rnMod = mod;
        this.rnState = mod._rnnoise_create();
        this.rnInPtr = mod._malloc(this.rnFrameSize * 4);
        this.rnOutPtr = mod._malloc(this.rnFrameSize * 4);
        this.rnInView = mod.HEAPF32.subarray(this.rnInPtr >> 2, (this.rnInPtr >> 2) + this.rnFrameSize);
        this.rnOutView = mod.HEAPF32.subarray(this.rnOutPtr >> 2, (this.rnOutPtr >> 2) + this.rnFrameSize);
        this.rnnoiseReady = true;
        return true;
      }
    } catch {
      this.rnnoiseReady = false;
      this.rnnoiseInitFailed = true;
    }
    return false;
  }

  destroyRnnoise() {
    if (!this.rnnoiseReady || !this.rnMod) return;
    try {
      if (this.rnInPtr) this.rnMod._free(this.rnInPtr);
      if (this.rnOutPtr) this.rnMod._free(this.rnOutPtr);
      if (this.rnState) this.rnMod._rnnoise_destroy(this.rnState);
    } catch {}
    this.rnnoiseReady = false;
    this.rnMod = null;
    this.rnState = 0;
    this.rnInPtr = 0;
    this.rnOutPtr = 0;
    this.rnInView = null;
    this.rnOutView = null;
  }

  process(inputs, outputs, parameters) {
    if (this.destroyed) return false;
    const output = outputs[0];
    if (!output || !output[0]) return true;
    const outCh0 = output[0];
    const input = inputs[0] && inputs[0][0];

    if (!input) {
      for (let ch = 0; ch < output.length; ch++) output[ch].fill(0);
      return true;
    }

    const n = input.length;
    const threshold = parameters.threshold ? parameters.threshold[0] : 0.012;
    const aiRequested = (parameters.aiDenoise ? parameters.aiDenoise[0] : 1) >= 0.5;
    if (aiRequested && !this.rnnoiseReady && !this.rnnoiseInitFailed) {
      this.initRnnoise();
    }
    const aiActive = this.rnnoiseReady && aiRequested;
    const isMuted = (parameters.muted ? parameters.muted[0] : 0) >= 0.5;

    let rawSumSq = 0;
    let postSumSq = 0;
    let voiceSumSq = 0;
    let clickSumSq = 0;
    let peak = 0;

    for (let i = 0; i < n; i++) {
      const raw = input[i];
      const absRaw = raw < 0 ? -raw : raw;
      if (absRaw > peak) peak = absRaw;
      rawSumSq += raw * raw;

      // Classify raw signal into voice band (140-2200 Hz) and click band (> 2800 Hz)
      const diff = raw - this.prevRaw;
      this.prevRaw = raw;
      this.voiceHp = this.voiceHpAlpha * (this.voiceHp + diff);
      this.voiceBand += this.voiceLpAlpha * (this.voiceHp - this.voiceBand);
      this.clickHp = this.clickHpAlpha * (this.clickHp + diff);
      voiceSumSq += this.voiceBand * this.voiceBand;
      clickSumSq += this.clickHp * this.clickHp;

      let denoised = raw;
      if (aiActive) {
        this.rnInBuf[this.rnInPos++] = raw * 32768;
        denoised = this.rnOutBuf[this.rnOutPos++];
        if (this.rnInPos >= this.rnFrameSize) {
          this.rnInView.set(this.rnInBuf);
          const vadProb = this.rnMod._rnnoise_process_frame(this.rnState, this.rnOutPtr, this.rnInPtr);
          this.lastVadProb = Number.isFinite(vadProb) ? Math.max(0, Math.min(1, vadProb)) : 0;
          this.smoothVad = this.smoothVad * 0.65 + this.lastVadProb * 0.35;
          for (let k = 0; k < this.rnFrameSize; k++) {
            const s = this.rnOutView[k] / 32768;
            this.rnOutBuf[k] = Number.isFinite(s) ? Math.max(-1, Math.min(1, s)) : 0;
          }
          this.rnInPos = 0;
          this.rnOutPos = 0;
        }
      }
      postSumSq += denoised * denoised;

      // Push denoised sample into lookahead buffer and read delayed sample
      const delayed = this.lookaheadBuf[this.lookaheadIdx];
      this.lookaheadBuf[this.lookaheadIdx] = denoised;
      this.lookaheadIdx = (this.lookaheadIdx + 1) % this.lookaheadLen;

      outCh0[i] = delayed;
    }

    const rawRms = Math.sqrt(rawSumSq / n);
    const rms = aiActive ? Math.sqrt(postSumSq / n) : rawRms;
    const voiceRms = Math.sqrt(voiceSumSq / n);
    const clickRms = Math.sqrt(clickSumSq / n);
    const crest = peak / Math.max(rawRms, 1e-6);

    if (rms < this.noiseFloor) {
      this.noiseFloor = this.noiseFloor * 0.85 + rms * 0.15;
    } else if (!this.gateOpen) {
      this.noiseFloor = Math.min(0.025, rms, this.noiseFloor * 1.002);
    }

    const openThreshold = Math.max(threshold, this.noiseFloor * 2.8);
    const closeThreshold = Math.max(threshold * 0.5, this.noiseFloor * 1.6);
    const effectiveThresh = this.gateOpen ? closeThreshold : openThreshold;

    const isClickLike = aiActive
      ? (crest > 8.5 && clickRms > voiceRms * 1.15)
      : (crest > 7.5 || clickRms > voiceRms * 1.05);

    const isVoiceFrame = !isMuted && !isClickLike && rms >= effectiveThresh && (
      aiActive
        ? this.smoothVad >= (this.gateOpen ? 0.25 : 0.62)
        : voiceRms >= effectiveThresh * 0.7
    );

    const minSustainedFrames = aiActive
      ? Math.max(2, Math.round((sampleRate * 0.035) / n))
      : Math.max(2, Math.round((sampleRate * 0.055) / n));
    if (isVoiceFrame) {
      this.aboveFrames++;
      if (this.gateOpen || this.aboveFrames >= minSustainedFrames) {
        this.holdSamplesLeft = Math.round(sampleRate * 0.28);
      }
    } else {
      this.aboveFrames = Math.max(0, this.aboveFrames - 1);
    }

    if (isMuted) {
      this.holdSamplesLeft = 0;
      this.aboveFrames = 0;
    } else if (this.holdSamplesLeft > 0) {
      this.holdSamplesLeft = Math.max(0, this.holdSamplesLeft - n);
    }

    this.gateOpen = !isMuted && this.holdSamplesLeft > 0;
    const targetGain = this.gateOpen ? 1.0 : 0.0;
    const coeff = targetGain > this.gateGain ? this.attackCoeff : this.releaseCoeff;

    for (let i = 0; i < n; i++) {
      this.gateGain += (targetGain - this.gateGain) * coeff;
      let sample = outCh0[i] * this.gateGain;
      if (sample > 0.92) sample = 0.92 + Math.tanh(sample - 0.92) * 0.08;
      else if (sample < -0.92) sample = -0.92 + Math.tanh(sample + 0.92) * 0.08;
      outCh0[i] = sample;
      for (let ch = 1; ch < output.length; ch++) {
        output[ch][i] = sample;
      }
    }

    const gateTransition = this.gateOpen !== this.lastPostedGateOpen;
    this.telemetrySamples += n;
    if (gateTransition || (!this.pageHidden && this.telemetrySamples >= this.telemetryInterval)) {
      this.telemetrySamples = 0;
      this.lastPostedGateOpen = this.gateOpen;
      this.port.postMessage({
        gateOpen: this.gateOpen,
        level: Math.min(1, rms * 8),
        vadProb: this.lastVadProb
      });
    }

    return true;
  }
}

registerProcessor('polyglot-noise-gate-processor', PolyglotNoiseGateProcessor);

/**
 * PolyglotRelayPlayerProcessor — zero-allocation ring-buffer player for inbound
 * WebSocket PCM relay frames. Replaces per-chunk AudioBufferSourceNode creation
 * (50 nodes/sec per peer) with a persistent jitter-buffered stream.
 */
class PolyglotRelayPlayerProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.capacity = Math.max(16384, Math.round(sampleRate * 1.5));
    this.ring = new Float32Array(this.capacity);
    this.readIdx = 0;
    this.writeIdx = 0;
    this.buffered = 0;
    this.prebufferSamples = Math.round(sampleRate * 0.09); // 90 ms jitter buffer
    this.maxBufferSamples = Math.round(sampleRate * 0.45); // cap latency at 450 ms
    this.buffering = true;
    this.fadeSamples = Math.max(16, Math.round(sampleRate * 0.002)); // 2 ms ramp
    this.fadeInRemaining = 0;
    this.lastSample = 0;

    this.port.onmessage = (event) => {
      const data = event.data || {};
      if (data.clear === true) {
        this.readIdx = 0;
        this.writeIdx = 0;
        this.buffered = 0;
        this.buffering = true;
        this.fadeInRemaining = 0;
        this.lastSample = 0;
        return;
      }
      if (!data.pcm) return;
      const int16 = data.pcm instanceof Int16Array ? data.pcm : new Int16Array(data.pcm);
      if (int16.length === 0) return;

      const srcRate = Number(data.sampleRate) || 24000;
      const ratio = sampleRate / srcRate;
      const outLen = Math.max(1, Math.round(int16.length * ratio));

      // Drop oldest samples if backlog exceeds maxBufferSamples
      if (this.buffered + outLen > this.maxBufferSamples) {
        const drop = Math.min(this.buffered, (this.buffered + outLen) - this.prebufferSamples);
        this.readIdx = (this.readIdx + drop) % this.capacity;
        this.buffered -= drop;
      }

      for (let i = 0; i < outLen; i++) {
        const srcPos = i / ratio;
        const idx0 = Math.min(int16.length - 1, Math.floor(srcPos));
        const idx1 = Math.min(int16.length - 1, idx0 + 1);
        const frac = srcPos - idx0;
        const s0 = int16[idx0] / (int16[idx0] < 0 ? 32768 : 32767);
        const s1 = int16[idx1] / (int16[idx1] < 0 ? 32768 : 32767);
        this.ring[this.writeIdx] = s0 + (s1 - s0) * frac;
        this.writeIdx = (this.writeIdx + 1) % this.capacity;
      }
      this.buffered = Math.min(this.capacity, this.buffered + outLen);
    };
  }

  process(_inputs, outputs) {
    const output = outputs[0];
    if (!output || !output[0]) return true;
    const outCh0 = output[0];
    const n = outCh0.length;

    if (this.buffering) {
      if (this.buffered >= this.prebufferSamples) {
        this.buffering = false;
        this.fadeInRemaining = this.fadeSamples;
      } else {
        for (let ch = 0; ch < output.length; ch++) output[ch].fill(0);
        return true;
      }
    }

    if (this.buffered < n) {
      // Underrun: play remaining samples with short fade-out to avoid click, then re-buffer
      const avail = this.buffered;
      for (let i = 0; i < avail; i++) {
        let s = this.ring[this.readIdx];
        this.readIdx = (this.readIdx + 1) % this.capacity;
        s *= 1 - (i / Math.max(1, avail));
        outCh0[i] = s;
      }
      for (let i = avail; i < n; i++) outCh0[i] = 0;
      this.buffered = 0;
      this.buffering = true;
      this.lastSample = 0;
    } else {
      for (let i = 0; i < n; i++) {
        let s = this.ring[this.readIdx];
        this.readIdx = (this.readIdx + 1) % this.capacity;
        if (this.fadeInRemaining > 0) {
          const factor = 1 - (this.fadeInRemaining / this.fadeSamples);
          s *= factor;
          this.fadeInRemaining--;
        }
        outCh0[i] = s;
        this.lastSample = s;
      }
      this.buffered -= n;
    }

    for (let ch = 1; ch < output.length; ch++) {
      output[ch].set(outCh0);
    }
    return true;
  }
}

registerProcessor('polyglot-relay-player-processor', PolyglotRelayPlayerProcessor);
