/**
 * PolyglotAudioEngine — manages Web Audio API AudioWorklet chains (vocoder gibberish +
 * smart noise gate), local mic gating for WebRTC, self-monitoring ("Self-Monitor"),
 * DM gibberish preview mode, and WebSocket PCM audio relay fallback.
 */
class PolyglotAudioEngine {
  constructor() {
    this.ctx = null;
    this.workletLoaded = false;
    this.rnnoiseLoaded = false;
    this.reverbBuffer = null;

    this.peerChains = new Map(); // clientId -> chain object
    this.peerAudioPrefs = new Map(); // clientId -> { volume, muted } (survives chain replacement)
    this.buses = new DspBusRegistry((payload) => this.createDspBus(payload.mode, payload.preset));
    this.selfMonitorChain = null;
    this.keepAliveAudioEl = null;
    this.keepAliveDest = null;
    this.recordDest = null;
    this.recordLocalConnected = false;

    this.rawLocalStream = null;
    this.gatedLocalStream = null;
    this.localSource = null;
    this.localHpFilter = null;
    this.localLpFilter = null;
    this.localGateWorklet = null;
    this.localCompressor = null;
    this.localMakeupGain = null;
    this.silentMonitorGain = null;
    this.localDest = null;
    this.localVadTimer = null;
    this.localGateOpen = false;
    this.localMicActive = false;
    this.pageHidden = false;

    // Relay capture node (AudioWorklet tap, replaces ScriptProcessorNode)
    this.relayTap = null;
    this.relayTargetsCount = 0;
    this.onAudioRelayChunk = null;
    this.isRelayAllowed = () => true; // overridden by app.js with transport state
    this.relaySequence = 0;
    this.localStreamGeneration = 0;

    this.atmosphericEnabled = true;
    this.dmHearAsGibberish = false;
    this.aiDenoiseMode = 'deepfilternet'; // 'deepfilternet' | 'rnnoise' | 'off'
    this.aiDenoiseEnabled = true;
    this.activeDenoiseEngine = 'off'; // 'loading' | 'deepfilternet' | 'rnnoise' | 'off'
    this.onDenoiseStatusChange = null;
    this.localDfnHandle = null;
    this.dfnGeneration = 0;
    this.selfMonitorEnabled = false;
    this.selfMonitorMode = 'gibberish'; // 'gibberish' | 'atmospheric'
    this.currentSelfPreset = null;
    this.currentSelfLanguageId = 'common';
    this.noiseGateThreshold = 0.011;

    this.onLocalSpeakingChange = null;
    this.lastSpeakingState = false;
    this.lastSpeakingAt = 0;

    this.demoGibberishPreset = {
      grainSizeMs: 145,
      pitchRatio: 0.88,
      formantShiftHz: -220,
      subOctaveMix: 0.15,
      ringModHz: 0,
      ringModMix: 0,
      reverbMix: 0.35,
      chorusMix: 0.25,
      filterType: 'bandpass',
      filterFreq: 1100,
      atmosphereMix: 0.22
    };
  }

  async ensureInitialized() {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      try {
        this.ctx = new AudioCtx({ latencyHint: 'balanced', sampleRate: 48000 });
      } catch {
        this.ctx = new AudioCtx({ latencyHint: 'balanced' });
      }
    }
    if (this.ctx.state === 'suspended') {
      await this.ctx.resume();
    }
    if (!this.workletLoaded) {
      await this.ctx.audioWorklet.addModule('/js/audio-protocol.js');
      await this.ctx.audioWorklet.addModule('/js/scrambler-worklet.js');
      this.workletLoaded = true;
    }
    if (!this.reverbBuffer) {
      this.reverbBuffer = this.createImpulseResponse(1.5, 3.4);
    }
    this.ensureKeepAliveAudio();
  }

  async ensureRnnoiseLoaded() {
    if (this.rnnoiseLoaded || !this.ctx?.audioWorklet) return;
    this.rnnoiseLoaded = true;
    try {
      await this.ctx.audioWorklet.addModule('/vendor/rnnoise-sync.js');
      if (this.localGateWorklet) {
        try { this.localGateWorklet.port.postMessage({ initRnnoise: true }); } catch {}
      }
    } catch (err) {
      console.warn('[audio] RNNoise WASM unavailable, falling back to DSP gate:', err?.message || err);
    }
  }

  ensureKeepAliveAudio() {
    if (!this.ctx) return;
    if (!this.ctx._polyglotStateHooked) {
      this.ctx._polyglotStateHooked = true;
      this.ctx.onstatechange = () => {
        if (!this.ctx) return;
        if (this.ctx.state !== 'running') {
          this.ctx.resume().catch(() => {});
        } else {
          for (const chain of this.peerChains.values()) {
            this.syncChainOutputGain(chain, { immediate: true });
          }
        }
      };
    }
    if (!this.wakeLockRequested &&
        typeof navigator !== 'undefined' &&
        navigator.locks &&
        typeof navigator.locks.request === 'function') {
      this.wakeLockRequested = true;
      try {
        navigator.locks.request('feria-polyglot-audio-active', () => new Promise(() => {})).catch(() => {});
      } catch {}
    }
    if (!this.keepAliveDest &&
        typeof this.ctx.createMediaStreamDestination === 'function' &&
        typeof document !== 'undefined' &&
        typeof document.createElement === 'function') {
      try {
        const dest = this.ctx.createMediaStreamDestination();
        const gain = this.ctx.createGain();
        // Micro-level infrasonic pilot (18 Hz at -69 dBFS) stops Chromium/Edge
        // SilentSinkSuspender (AreFramesZero) from suspending the background sink.
        gain.gain.value = 0.00035;
        const osc = this.ctx.createOscillator();
        osc.frequency.value = 18;
        osc.connect(gain);
        gain.connect(dest);
        gain.connect(this.ctx.destination);
        osc.start();

        const el = document.createElement('audio');
        el.srcObject = dest.stream;
        el.muted = false;
        el.playsInline = true;
        el.hidden = true;
        if (el.style) el.style.display = 'none';
        if (document.body && typeof document.body.appendChild === 'function') {
          document.body.appendChild(el);
        }
        el.play().catch(() => {});

        this.keepAliveDest = dest;
        this.keepAliveAudioEl = el;
      } catch {}
    }
  }

  ensureRunning() {
    if (this.ctx && this.ctx.state !== 'running') {
      this.ctx.resume().catch(() => {});
    }
    if (this.keepAliveAudioEl && this.keepAliveAudioEl.paused) {
      this.keepAliveAudioEl.play().catch(() => {});
    }
    for (const chain of this.peerChains.values()) {
      if (chain.audioEl && chain.audioEl.paused) {
        chain.audioEl.play().catch(() => {});
      }
    }
  }

  createImpulseResponse(durationSec, decay) {
    const rate = this.ctx.sampleRate;
    const length = Math.floor(rate * durationSec);
    const impulse = this.ctx.createBuffer(2, length, rate);
    for (let ch = 0; ch < 2; ch++) {
      const data = impulse.getChannelData(ch);
      let lp = 0;
      for (let i = 0; i < length; i++) {
        const env = Math.pow(1 - i / length, decay);
        const white = (Math.random() * 2 - 1) * env;
        // Exponential low-pass smoothing removes high-frequency hiss from reverb tail
        lp = lp * 0.78 + white * 0.22;
        data[i] = lp;
      }
    }
    return impulse;
  }

  /**
   * Builds the expensive shared DSP stage (scrambler + formant filter + chorus +
   * reverb) once per mode/preset combination. Lightweight per-peer chains feed
   * into `inputNode` through their own send gain.
   */
  createDspBus(mode, preset) {
    const ctx = this.ctx;
    const p = preset || this.demoGibberishPreset;
    const self = this;

    const inputNode = ctx.createGain();
    const outputNode = ctx.createGain();
    outputNode.connect(ctx.destination);

    // Fast path for Common/CLEAN speech: skip scrambler worklet, 1.5s stereo
    // convolver, and chorus LFO/delay completely (~50-70% Web Audio CPU savings).
    if (mode === 'CLEAN') {
      inputNode.connect(outputNode);
      return {
        inputNode,
        outputNode,
        scrambler: null,
        filter: null,
        chorusDelay: null,
        chorusLfo: null,
        chorusLfoGain: null,
        chorusWetGain: null,
        convolver: null,
        reverbWetGain: null,
        dryGain: null,
        processedGain: null,
        mode,
        preset: p,
        destroy() { self.destroyDspBus(this); }
      };
    }

    const scrambler = new AudioWorkletNode(ctx, 'polyglot-scrambler-processor');
    scrambler.parameters.get('noiseGateThreshold').value = this.noiseGateThreshold;

    const filter = ctx.createBiquadFilter();
    filter.type = 'allpass';
    filter.frequency.value = 1000;
    filter.Q.value = 1.2;

    const chorusDelay = ctx.createDelay(0.1);
    chorusDelay.delayTime.value = 0.018;
    const chorusLfo = ctx.createOscillator();
    chorusLfo.type = 'sine';
    chorusLfo.frequency.value = 0.65;
    const chorusLfoGain = ctx.createGain();
    chorusLfoGain.gain.value = 0.00045;
    chorusLfo.connect(chorusLfoGain);
    chorusLfoGain.connect(chorusDelay.delayTime);
    chorusLfo.start();

    const chorusWetGain = ctx.createGain();
    chorusWetGain.gain.value = 0;

    const convolver = ctx.createConvolver();
    convolver.buffer = this.reverbBuffer;
    const reverbWetGain = ctx.createGain();
    reverbWetGain.gain.value = 0;

    const dryGain = ctx.createGain();
    dryGain.gain.value = 1;
    const processedGain = ctx.createGain();
    processedGain.gain.value = 0;

    inputNode.connect(dryGain);
    dryGain.connect(outputNode);
    inputNode.connect(scrambler);
    scrambler.connect(filter);
    filter.connect(processedGain);
    processedGain.connect(outputNode);
    filter.connect(chorusDelay);
    chorusDelay.connect(chorusWetGain);
    chorusWetGain.connect(outputNode);
    filter.connect(convolver);
    convolver.connect(reverbWetGain);
    reverbWetGain.connect(outputNode);

    const bus = {
      inputNode,
      outputNode,
      scrambler,
      filter,
      chorusDelay,
      chorusLfo,
      chorusLfoGain,
      chorusWetGain,
      convolver,
      reverbWetGain,
      dryGain,
      processedGain,
      mode,
      preset: p,
      destroy() { self.destroyDspBus(bus); }
    };
    this.applyBusState(bus, mode, p);
    return bus;
  }

  applyBusState(bus, mode, preset) {
    if (!bus || !this.ctx || !bus.scrambler) return;
    const now = this.ctx.currentTime;
    const tau = 0.035;
    const p = preset || this.demoGibberishPreset;
    const num = (v, fb) => {
      const n = Number(v);
      return Number.isFinite(n) ? n : fb;
    };
    const setParam = (param, val) => {
      try { param?.setTargetAtTime(val, now, tau); } catch {}
    };

    bus.mode = mode;
    bus.preset = p;

    const params = bus.scrambler.parameters;
    setParam(params.get('noiseGateThreshold'), this.noiseGateThreshold);

    if (mode === 'CLEAN') {
      setParam(bus.dryGain.gain, 1.0);
      setParam(bus.processedGain.gain, 0.0);
      setParam(bus.chorusWetGain.gain, 0.0);
      setParam(bus.reverbWetGain.gain, 0.0);
      setParam(params.get('scrambleAmount'), 0.0);
      setParam(params.get('subOctaveMix'), 0.0);
      setParam(params.get('ringModMix'), 0.0);
      return;
    }

    if (mode === 'ATMOSPHERIC') {
      setParam(bus.dryGain.gain, 1.0);
      setParam(bus.processedGain.gain, 0.0);
      setParam(params.get('scrambleAmount'), 0.0);
      setParam(params.get('grainSizeMs'), num(p.grainSizeMs, 145));
      setParam(params.get('pitchRatio'), 1.0);
      setParam(params.get('subOctaveMix'), num(p.subOctaveMix, 0) >= 0.3 ? 0.12 : 0.0);
      setParam(params.get('ringModHz'), num(p.ringModHz, 0));
      setParam(params.get('ringModMix'), 0.0);
      try {
        bus.filter.type = p.filterType === 'bandpass' ? 'peaking' : (p.filterType || 'allpass');
      } catch {}
      setParam(bus.filter.frequency, Math.max(120, Math.min(8000, num(p.filterFreq, 1200))));
      setParam(bus.filter.gain, 3.0);
      setParam(bus.chorusWetGain.gain, Math.min(0.08, num(p.chorusMix, 0) * 0.18));
      setParam(bus.reverbWetGain.gain, Math.min(0.14, num(p.reverbMix, 0) * 0.25));
      return;
    }

    // GIBBERISH mode: 0% dry, 100% vocoder-resynthesized fantasy speech.
    setParam(bus.dryGain.gain, 0.0);
    setParam(bus.processedGain.gain, 1.15);
    setParam(params.get('scrambleAmount'), 1.0);
    setParam(params.get('grainSizeMs'), num(p.grainSizeMs, 145));
    setParam(params.get('pitchRatio'), Math.max(0.55, Math.min(1.65, num(p.pitchRatio, 1.0))));
    setParam(params.get('subOctaveMix'), Math.max(0, Math.min(0.8, num(p.subOctaveMix, 0))));
    setParam(params.get('ringModHz'), Math.max(0, Math.min(250, num(p.ringModHz, 0))));
    setParam(params.get('ringModMix'), Math.max(0, Math.min(0.6, num(p.ringModMix, 0))));
    const shiftedFreq = Math.max(140, Math.min(7200, num(p.filterFreq, 1200) + num(p.formantShiftHz, 0)));
    try {
      bus.filter.type = p.filterType || 'bandpass';
    } catch {}
    setParam(bus.filter.frequency, shiftedFreq);
    setParam(bus.filter.Q, p.filterType === 'bandpass' ? 1.15 : 0.9);
    setParam(bus.filter.gain, 6.0);
    setParam(bus.chorusWetGain.gain, Math.max(0, Math.min(0.85, num(p.chorusMix, 0))));
    setParam(bus.reverbWetGain.gain, Math.max(0, Math.min(0.85, num(p.reverbMix, 0))) * 0.85);
  }

  destroyDspBus(bus) {
    try { bus.chorusLfo?.stop(); } catch {}
    for (const node of [
      bus.inputNode, bus.outputNode, bus.scrambler, bus.filter, bus.chorusDelay,
      bus.chorusLfo, bus.chorusLfoGain, bus.chorusWetGain, bus.convolver, bus.reverbWetGain,
      bus.dryGain, bus.processedGain
    ]) {
      try { node?.disconnect(); } catch {}
    }
  }

  /**
   * Lightweight per-peer chain: source -> input cleanup -> send gain -> shared bus.
   * The expensive scrambler/filter/chorus/reverb stage lives once in a DspBus,
   * shared by every peer with the same mode/preset. Per-peer volume and mute are
   * applied on `sendGain` before the signal is summed into the bus.
   */
  createProcessingChain(stream, initialMode = 'CLEAN', initialPreset = null, options = {}) {
    const ctx = this.ctx;
    const inputNode = ctx.createGain();
    inputNode.gain.value = 1.0;

    let source = null;
    if (stream) {
      source = ctx.createMediaStreamSource(stream);
      source.connect(inputNode);
    }

    // Input cleanup: strip sub-bass rumble while keeping full 75Hz-12kHz vocal clarity
    const hpFilter = ctx.createBiquadFilter();
    hpFilter.type = 'highpass';
    hpFilter.frequency.value = 75;

    const lpFilter = ctx.createBiquadFilter();
    lpFilter.type = 'lowpass';
    lpFilter.frequency.value = 12000;

    // Per-peer send gain carries user volume / mute into the shared DSP bus.
    const initialUserVolume = typeof options.userVolume === 'number' ? options.userVolume : 1.0;
    const initialUserMuted = !!options.userMuted;
    const initialWhisperMuted = !!options.whisperMuted;
    const initialEffective = (initialUserMuted || initialWhisperMuted) ? 0 : initialUserVolume;

    const sendGain = ctx.createGain();
    sendGain.gain.value = initialEffective;

    inputNode.connect(hpFilter);
    hpFilter.connect(lpFilter);
    lpFilter.connect(sendGain);

    const chain = {
      source,
      inputNode,
      hpFilter,
      lpFilter,
      sendGain,
      audioEl: null,
      mode: initialMode,
      preset: initialPreset,
      dedicatedBus: !!options.dedicatedBus,
      busKey: null,
      bus: null,
      userVolume: initialUserVolume,
      userMuted: initialUserMuted,
      whisperMuted: initialWhisperMuted,
      recordTapConnected: false,
      nextRelayTime: 0,
      // Scheduled relay buffers must be cancellable when direct audio takes
      // over, otherwise the same phrase is heard twice (echo / "loop").
      relaySources: new Set()
    };

    if (this.recordDest && !options.dedicatedBus) {
      const target = this.recordingPlayersBus || this.recordDest;
      try {
        lpFilter.connect(target);
        chain.recordTapConnected = true;
        chain.recordTapTarget = target;
      } catch {}
    }

    this.applyChainState(chain, initialMode, initialPreset, { immediate: true });
    return chain;
  }

  ensureRecordDestination() {
    if (!this.recordDest && this.ctx) {
      this.recordDest = this.ctx.createMediaStreamDestination();
      if (typeof this.ctx.createChannelMerger === 'function') {
        try {
          const merger = this.ctx.createChannelMerger(2);
          const gmBus = this.ctx.createGain();
          const playersBus = this.ctx.createGain();
          gmBus.gain.value = 1.0;
          playersBus.gain.value = 1.0;
          gmBus.connect(merger, 0, 0);
          playersBus.connect(merger, 0, 1);
          merger.connect(this.recordDest);
          this.recordingMerger = merger;
          this.recordingGmBus = gmBus;
          this.recordingPlayersBus = playersBus;
          this.recordingAudioLayout = 'stereo_gm_left_players_right';
        } catch {
          this.recordingMerger = null;
          this.recordingGmBus = null;
          this.recordingPlayersBus = null;
          this.recordingAudioLayout = 'mono_mixed';
        }
      } else {
        this.recordingMerger = null;
        this.recordingGmBus = null;
        this.recordingPlayersBus = null;
        this.recordingAudioLayout = 'mono_mixed';
      }
    }
    return this.recordDest;
  }

  getRecordingAudioLayout() {
    return this.recordingAudioLayout || 'mono_mixed';
  }

  /**
   * Returns a MediaStream of local GM mic + all remote peers' pre-DSP clean audio.
   * When ChannelMergerNode is available, records stereo: Left (ch 0) = GM mic,
   * Right (ch 1) = mixed remote players so transcription avoids crosstalk.
   */
  async getRecordingStream() {
    await this.ensureInitialized();
    const dest = this.ensureRecordDestination();
    const gmTarget = this.recordingGmBus || dest;
    const playersTarget = this.recordingPlayersBus || dest;
    if (this.localMakeupGain && !this.recordLocalConnected) {
      try {
        this.localMakeupGain.connect(gmTarget);
        this.recordLocalConnected = true;
        this.recordLocalTarget = gmTarget;
      } catch {}
    }
    for (const chain of this.peerChains.values()) {
      if (!chain.dedicatedBus && chain.lpFilter && !chain.recordTapConnected) {
        try {
          chain.lpFilter.connect(playersTarget);
          chain.recordTapConnected = true;
          chain.recordTapTarget = playersTarget;
        } catch {}
      }
    }
    return dest.stream;
  }

  stopRecordingTap() {
    const dest = this.recordDest;
    if (dest) {
      const localTarget = this.recordLocalTarget || this.recordingGmBus || dest;
      if (this.localMakeupGain && this.recordLocalConnected) {
        try { this.localMakeupGain.disconnect(localTarget); } catch {}
      }
      for (const chain of this.peerChains.values()) {
        const tapTarget = chain.recordTapTarget || this.recordingPlayersBus || dest;
        if (chain.lpFilter && chain.recordTapConnected) {
          try { chain.lpFilter.disconnect(tapTarget); } catch {}
        }
        chain.recordTapConnected = false;
        chain.recordTapTarget = null;
      }
    }
    try { this.recordingGmBus?.disconnect(); } catch {}
    try { this.recordingPlayersBus?.disconnect(); } catch {}
    try { this.recordingMerger?.disconnect(); } catch {}
    this.recordingGmBus = null;
    this.recordingPlayersBus = null;
    this.recordingMerger = null;
    this.recordingAudioLayout = null;
    this.recordLocalConnected = false;
    this.recordLocalTarget = null;
    this.recordDest = null;
  }

  syncChainOutputGain(chain, { immediate = false } = {}) {
    if (!chain || !this.ctx) return;
    const effective = (chain.userMuted || chain.whisperMuted) ? 0 : chain.userVolume;
    const param = chain.sendGain.gain;
    const now = this.ctx.currentTime || 0;
    if (typeof param.cancelScheduledValues === 'function') {
      try { param.cancelScheduledValues(now); } catch {}
    }
    if (immediate || this.ctx.state !== 'running') {
      if (typeof param.setValueAtTime === 'function') {
        try { param.setValueAtTime(effective, now); } catch {}
      }
      param.value = effective;
    } else {
      param.setTargetAtTime(effective, now, 0.02);
    }
  }

  /**
   * Moves a peer chain onto the shared bus for the requested mode/preset. DSP
   * parameters are owned by the bus (set once when it is created), so switching
   * a peer only rewires one gain node instead of rebuilding the whole chain.
   * Dedicated self-monitor chains update their bus parameters in place so
   * dragging builder sliders never leaks AudioWorklet/Convolver nodes.
   */
  applyChainState(chain, mode, preset, options = {}) {
    if (!chain || !this.ctx) return;
    const effectivePreset = preset || this.demoGibberishPreset;
    chain.mode = mode;
    chain.preset = effectivePreset;

    if (chain.dedicatedBus) {
      if (!chain.bus) {
        chain.bus = this.createDspBus(mode, effectivePreset);
        try { chain.sendGain.connect(chain.bus.inputNode); } catch {}
      } else {
        this.applyBusState(chain.bus, mode, effectivePreset);
      }
      this.syncChainOutputGain(chain, options);
      return;
    }

    const key = DspBusRegistry.keyFor(mode, effectivePreset);
    if (key !== chain.busKey) {
      this.releaseChainBus(chain);
      const acquired = this.buses.acquire(key, { key, mode, preset: effectivePreset });
      chain.bus = acquired.bus;
      chain.busKey = key;
      try { chain.sendGain.connect(chain.bus.inputNode); } catch {}
    }
    this.syncChainOutputGain(chain, options);
  }

  releaseChainBus(chain) {
    if (!chain) return;
    if (chain.dedicatedBus && chain.bus) {
      try { chain.sendGain.disconnect(chain.bus.inputNode); } catch {}
      chain.bus.destroy();
      chain.bus = null;
      chain.busKey = null;
      return;
    }
    if (!chain.busKey) return;
    try { chain.sendGain.disconnect(chain.bus.inputNode); } catch {}
    this.buses.release(chain.busKey);
    chain.bus = null;
    chain.busKey = null;
  }

  resolveModeForPeer(peerState) {
    if (!peerState) return 'CLEAN';
    if (!peerState.understood) return 'GIBBERISH';
    if (peerState.languageId !== 'common' && this.dmHearAsGibberish) return 'GIBBERISH';
    if (peerState.languageId === 'common') return 'CLEAN';
    return this.atmosphericEnabled ? 'ATMOSPHERIC' : 'CLEAN';
  }

  async attachPeerStream(clientId, stream, peerState, isCurrent = () => true) {
    // The caller may tear down the peer connection while initialization is
    // pending. Never create a fresh chain for a stale ontrack callback.
    if (!isCurrent()) return false;
    await this.ensureInitialized();
    if (this.ctx?.state === 'suspended') {
      try { await this.ctx.resume(); } catch {}
    }
    if (!isCurrent()) return false;
    const prevChain = this.peerChains.get(clientId);
    const storedPref = this.peerAudioPrefs.get(clientId);
    const prevVol = storedPref?.volume ?? prevChain?.userVolume ?? 1.0;
    const prevMuted = storedPref?.muted ?? prevChain?.userMuted ?? false;
    const preservedRelaySources = prevChain?.relaySources?.size ? [...prevChain.relaySources] : [];
    const preservedNextRelayTime = prevChain?.nextRelayTime || 0;
    if (prevChain?.relaySources) prevChain.relaySources.clear();

    this.detachPeerStream(clientId);

    // Muted hidden <audio> element forces Chromium/Edge to pump remote WebRTC frames
    const audioEl = document.createElement('audio');
    audioEl.srcObject = stream;
    audioEl.muted = true;
    audioEl.playsInline = true;
    audioEl.hidden = true;
    if (audioEl.style) audioEl.style.display = 'none';
    if (typeof document !== 'undefined' && document.body && typeof document.body.appendChild === 'function') {
      document.body.appendChild(audioEl);
    }
    audioEl.play().catch(() => {});

    const mode = this.resolveModeForPeer(peerState);
    const chain = this.createProcessingChain(stream, mode, peerState?.dspPreset || null, {
      userVolume: prevVol,
      userMuted: prevMuted,
      whisperMuted: !!peerState?.mutedByWhisper
    });
    chain.audioEl = audioEl;
    chain.peerState = peerState;
    chain.nextRelayTime = preservedNextRelayTime;
    for (const src of preservedRelaySources) {
      try {
        src.disconnect();
        src.connect(chain.inputNode);
        src.onended = () => {
          chain.relaySources.delete(src);
          try { src.disconnect(); } catch {}
        };
        chain.relaySources.add(src);
      } catch {}
    }
    this.syncChainOutputGain(chain, { immediate: true });
    this.peerChains.set(clientId, chain);
    return true;
  }

  async ensureRelayChain(clientId, peerState) {
    await this.ensureInitialized();
    let chain = this.peerChains.get(clientId);
    if (!chain) {
      const mode = this.resolveModeForPeer(peerState);
      const storedPref = this.peerAudioPrefs.get(clientId);
      chain = this.createProcessingChain(null, mode, peerState?.dspPreset || null, {
        userVolume: storedPref?.volume ?? 1.0,
        userMuted: storedPref?.muted ?? false,
        whisperMuted: !!peerState?.mutedByWhisper
      });
      chain.peerState = peerState;
      this.syncChainOutputGain(chain, { immediate: true });
      this.peerChains.set(clientId, chain);
    }
    return chain;
  }

  async playRelayedAudioChunk(clientId, frame, peerState) {
    if (peerState?.mutedByWhisper) return;
    if (!this.isRelayAllowed(clientId)) return;
    const chain = await this.ensureRelayChain(clientId, peerState);
    // A direct WebRTC track may have arrived while ensureInitialized/chain setup
    // was pending. Recheck before creating any audio source.
    if (!this.isRelayAllowed(clientId)) return;
    if (this.ctx?.state === 'suspended') {
      try { await this.ctx.resume(); } catch {}
    }
    if (!this.isRelayAllowed(clientId) || chain.userMuted || chain.whisperMuted) return;

    const int16 = frame.pcm;
    if (!int16 || int16.length === 0) return;
    const sampleRate = frame.sampleRate || 24000;

    if (!chain.relayPlayer && typeof AudioWorkletNode !== 'undefined') {
      try {
        chain.relayPlayer = new AudioWorkletNode(this.ctx, 'polyglot-relay-player-processor', {
          numberOfInputs: 0,
          numberOfOutputs: 1,
          outputChannelCount: [1]
        });
        chain.relayPlayer.connect(chain.inputNode);
      } catch {
        chain.relayPlayer = null;
      }
    }

    if (chain.relayPlayer) {
      const copy = new Int16Array(int16);
      chain.relayPlayer.port.postMessage({ pcm: copy.buffer, sampleRate }, [copy.buffer]);
      return;
    }

    const audioBuf = this.ctx.createBuffer(1, int16.length, sampleRate);
    const chData = audioBuf.getChannelData(0);
    const toFloat = window.RelayProtocol.int16ToFloat32;
    const floatData = toFloat(int16);
    chData.set(floatData);

    const now = this.ctx.currentTime;
    const isFarAhead = chain.nextRelayTime > now + 0.65;
    const hasGap = chain.nextRelayTime < now || isFarAhead;
    if (isFarAhead) {
      this.stopRelayPlayback(clientId);
    }
    if (hasGap) {
      chain.nextRelayTime = now + 0.11;
      const fadeLen = Math.min(48, chData.length);
      for (let i = 0; i < fadeLen; i++) {
        chData[i] *= i / fadeLen;
      }
    }

    const src = this.ctx.createBufferSource();
    src.buffer = audioBuf;
    src.connect(chain.inputNode);
    const forget = () => {
      chain.relaySources.delete(src);
      try { src.disconnect(); } catch {}
    };
    src.onended = forget;
    chain.relaySources.add(src);
    src.start(chain.nextRelayTime);
    chain.nextRelayTime += audioBuf.duration;
  }

  /** Cancels queued relay audio for a peer that switched to direct WebRTC. */
  stopRelayPlayback(clientId) {
    const chain = this.peerChains.get(clientId);
    if (!chain) return;
    chain.nextRelayTime = 0;
    if (chain.relayPlayer) {
      try { chain.relayPlayer.port.postMessage({ clear: true }); } catch {}
    }
    for (const src of [...chain.relaySources]) {
      src.onended = null;
      try { src.stop(); } catch {}
      try { src.disconnect(); } catch {}
    }
    chain.relaySources.clear();
  }

  updatePeerLanguage(clientId, peerState) {
    const chain = this.peerChains.get(clientId);
    if (!chain) return;
    chain.peerState = peerState;
    chain.whisperMuted = !!peerState?.mutedByWhisper;
    const mode = this.resolveModeForPeer(peerState);
    this.applyChainState(chain, mode, peerState?.dspPreset || null);
  }

  /** Stores per-peer audio prefs in the engine so they survive chain replacement. */
  setPeerAudioPref(clientId, patch) {
    const prev = this.peerAudioPrefs.get(clientId) || {};
    const next = {
      volume: typeof patch?.volume === 'number'
        ? Math.max(0, Math.min(2, patch.volume))
        : (prev.volume ?? 1.0),
      muted: patch?.muted === undefined ? (prev.muted ?? false) : !!patch.muted
    };
    this.peerAudioPrefs.set(clientId, next);
    const chain = this.peerChains.get(clientId);
    if (chain) {
      chain.userVolume = next.volume;
      chain.userMuted = next.muted;
      this.syncChainOutputGain(chain);
    }
  }

  setPeerVolume(clientId, volume) {
    this.setPeerAudioPref(clientId, { volume });
  }

  setPeerMuted(clientId, muted) {
    this.setPeerAudioPref(clientId, { muted });
  }

  detachPeerStream(clientId) {
    const chain = this.peerChains.get(clientId);
    if (!chain) return;
    this.destroyChain(chain);
    this.peerChains.delete(clientId);
  }

  destroyChain(chain) {
    this.releaseChainBus(chain);
    if (chain.relayPlayer) {
      try { chain.relayPlayer.port.postMessage({ clear: true }); } catch {}
      try { chain.relayPlayer.disconnect(); } catch {}
      chain.relayPlayer = null;
    }
    for (const src of [...(chain.relaySources || [])]) {
      src.onended = null;
      try { src.stop(); } catch {}
    }
    chain.relaySources?.clear();
    try {
      chain.source?.disconnect();
      chain.inputNode.disconnect();
      chain.hpFilter.disconnect();
      chain.lpFilter.disconnect();
      chain.sendGain.disconnect();
    } catch {}
    if (chain.audioEl) {
      chain.audioEl.srcObject = null;
      chain.audioEl.remove?.();
    }
  }

  /**
   * Builds a noise-gated, filtered MediaStream for outgoing WebRTC transmission so
   * room noise / keyboard clicks are completely silenced when the user isn't speaking.
   */
  async setLocalStream(rawStream) {
    const generation = ++this.localStreamGeneration;
    await this.ensureInitialized();
    // A second microphone switch may have started while the audio context was
    // loading; let the newest call win instead of building two pipelines.
    if (generation !== this.localStreamGeneration) return this.gatedLocalStream;

    if (this.localVadTimer) {
      clearInterval(this.localVadTimer);
      this.localVadTimer = null;
    }

    this.teardownLocalPipeline();

    if (!rawStream) {
      this.rawLocalStream = null;
      if (this.selfMonitorChain) {
        this.destroyChain(this.selfMonitorChain);
        this.selfMonitorChain = null;
      }
      return null;
    }

    this.rawLocalStream = rawStream;
    const ctx = this.ctx;
    this.localSource = ctx.createMediaStreamSource(rawStream);

    this.localHpFilter = ctx.createBiquadFilter();
    this.localHpFilter.type = 'highpass';
    this.localHpFilter.frequency.value = 100;

    this.localLpFilter = ctx.createBiquadFilter();
    this.localLpFilter.type = 'lowpass';
    this.localLpFilter.frequency.value = 12000;

    const initialTrack = rawStream.getAudioTracks()[0];
    this.localMicActive = !!(initialTrack && initialTrack.enabled);
    this.localGateOpen = false;

    if (this.aiDenoiseEnabled) {
      await this.ensureRnnoiseLoaded();
      if (generation !== this.localStreamGeneration) return this.gatedLocalStream;
    }

    // Real-time noise gate + optional RNNoise WASM runs on the audio thread
    // BEFORE compression so peak/crest and spectral click detection are intact
    // and background tabs (e.g., Foundry VTT) never throttle or bypass the gate.
    this.localGateWorklet = new AudioWorkletNode(ctx, 'polyglot-noise-gate-processor', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1]
    });
    this.localGateWorklet.parameters.get('threshold').value = this.noiseGateThreshold;
    this.localGateWorklet.parameters.get('aiDenoise').value = this.aiDenoiseEnabled ? 1 : 0;
    this.localGateWorklet.parameters.get('muted').value = this.localMicActive ? 0 : 1;
    try { this.localGateWorklet.port.postMessage({ hidden: this.pageHidden }); } catch {}
    this.localGateWorklet.port.onmessage = (event) => {
      const msg = event.data || {};
      const gateOpen = !!msg.gateOpen;
      const level = Number(msg.level) || 0;
      this.localGateOpen = gateOpen;
      if (gateOpen) this.lastSpeakingAt = Date.now();
      const isSpeaking = gateOpen || (Date.now() - this.lastSpeakingAt < 250);
      if (isSpeaking !== this.lastSpeakingState || isSpeaking) {
        this.lastSpeakingState = isSpeaking;
        this.onLocalSpeakingChange?.(isSpeaking, Number(level.toFixed(2)));
      }
    };

    this.localCompressor = ctx.createDynamicsCompressor();
    this.localCompressor.threshold.value = -28;
    this.localCompressor.knee.value = 18;
    this.localCompressor.ratio.value = 3.5;
    this.localCompressor.attack.value = 0.005;
    this.localCompressor.release.value = 0.18;

    this.localMakeupGain = ctx.createGain();
    this.localMakeupGain.gain.value = 1.08;

    this.localDest = ctx.createMediaStreamDestination();

    this.localSource.connect(this.localHpFilter);
    this.localHpFilter.connect(this.localLpFilter);
    this.localLpFilter.connect(this.localGateWorklet);
    this.localGateWorklet.connect(this.localCompressor);
    this.localCompressor.connect(this.localMakeupGain);
    this.localMakeupGain.connect(this.localDest);
    if (this.recordDest) {
      const gmTarget = this.recordingGmBus || this.recordDest;
      try {
        this.localMakeupGain.connect(gmTarget);
        this.recordLocalConnected = true;
        this.recordLocalTarget = gmTarget;
      } catch {}
    }

    // Relay capture tap retained on `this` so GC never collects it while active.
    // The worklet encodes PCM off the main thread and transfers 20 ms Int16 chunks.
    this.relayTap = new AudioWorkletNode(ctx, 'polyglot-relay-tap-processor', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1]
    });
    this.relayTap.port.onmessage = (event) => {
      const data = event.data || {};
      if (!data.pcm || this.relayTargetsCount <= 0 || !this.onAudioRelayChunk) return;
      this.onAudioRelayChunk(new Int16Array(data.pcm), data.sampleRate || 24000);
    };
    this.relayTap.port.postMessage({ enabled: this.relayTargetsCount > 0 });
    this.silentMonitorGain = ctx.createGain();
    this.silentMonitorGain.gain.value = 0;
    this.localMakeupGain.connect(this.relayTap);
    this.relayTap.connect(this.silentMonitorGain);
    this.silentMonitorGain.connect(ctx.destination);

    this.gatedLocalStream = this.localDest.stream;

    // Safety-net mute-sync poll (immediate mute changes call setLocalMicMuted).
    this.localVadTimer = setInterval(() => {
      if (!this.localGateWorklet) return;
      const track = this.rawLocalStream?.getAudioTracks()[0];
      const muted = !track || !track.enabled;
      if (muted !== !this.localMicActive) {
        this.setLocalMicMuted(muted);
      }
    }, 1000);

    if (this.selfMonitorEnabled) {
      await this.enableSelfMonitor(true);
    }
    if (generation !== this.localStreamGeneration) return this.gatedLocalStream;

    // Non-blocking: arms RNNoise immediately and upgrades to DeepFilterNet3 once ready.
    this.applyAiDenoiseMode().catch(() => {});

    return this.gatedLocalStream;
  }

  teardownLocalPipeline() {
    if (this.localVadTimer) {
      clearInterval(this.localVadTimer);
      this.localVadTimer = null;
    }
    this.disposeDeepFilterNet();
    try { this.relayTap?.port.postMessage({ enabled: false }); } catch {}
    try { this.relayTap?.disconnect(); } catch {}
    try { this.silentMonitorGain?.disconnect(); } catch {}
    try { this.localSource?.disconnect(); } catch {}
    try { this.localHpFilter?.disconnect(); } catch {}
    try { this.localLpFilter?.disconnect(); } catch {}
    try { this.localGateWorklet?.port.postMessage({ destroy: true }); } catch {}
    try { this.localGateWorklet?.disconnect(); } catch {}
    try { this.localCompressor?.disconnect(); } catch {}
    try { this.localMakeupGain?.disconnect(); } catch {}
    this.relayTap = null;
    this.silentMonitorGain = null;
    this.localSource = null;
    this.localHpFilter = null;
    this.localLpFilter = null;
    this.localGateWorklet = null;
    this.localCompressor = null;
    this.localMakeupGain = null;
    this.localDest = null;
    this.recordLocalConnected = false;
    this.gatedLocalStream = null;
    this.localGateOpen = false;
  }

  setPageHidden(hidden) {
    this.pageHidden = !!hidden;
    if (this.localGateWorklet) {
      try { this.localGateWorklet.port.postMessage({ hidden: this.pageHidden }); } catch {}
    }
  }

  setLocalMicMuted(muted) {
    const isMuted = !!muted;
    this.localMicActive = !isMuted;
    if (isMuted) this.localGateOpen = false;
    if (this.localGateWorklet && this.ctx) {
      const now = this.ctx.currentTime || 0;
      const param = this.localGateWorklet.parameters.get('muted');
      if (param) {
        if (typeof param.setTargetAtTime === 'function') {
          param.setTargetAtTime(isMuted ? 1 : 0, now, 0.005);
        } else {
          param.value = isMuted ? 1 : 0;
        }
      }
    }
    if (isMuted && this.lastSpeakingState) {
      this.lastSpeakingState = false;
      this.onLocalSpeakingChange?.(false, 0);
    }
  }

  setRelayTargetsCount(count) {
    this.relayTargetsCount = Math.max(0, Number(count) || 0);
    if (this.relayTap) {
      try { this.relayTap.port.postMessage({ enabled: this.relayTargetsCount > 0 }); } catch {}
    }
  }

  setNoiseGateThreshold(threshold) {
    const parsed = Number(threshold);
    // Match the AudioWorklet parameter's range so the UI slider is honest.
    this.noiseGateThreshold = Math.max(0.0005, Math.min(0.15, Number.isFinite(parsed) ? parsed : 0.011));
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    try {
      this.localGateWorklet?.parameters.get('threshold')?.setTargetAtTime(this.noiseGateThreshold, now, 0.02);
    } catch {}
    this.buses.forEach((bus) => {
      if (!bus.scrambler) return;
      try {
        bus.scrambler.parameters.get('noiseGateThreshold').setTargetAtTime(this.noiseGateThreshold, now, 0.02);
      } catch {}
    });
  }

  notifyDenoiseStatus(engine, reason = null) {
    this.activeDenoiseEngine = engine;
    this.onDenoiseStatusChange?.(engine, reason);
  }

  disposeDeepFilterNet() {
    this.dfnGeneration++;
    const handle = this.localDfnHandle;
    this.localDfnHandle = null;
    if (handle) {
      try { this.localLpFilter?.disconnect(handle.node); } catch {}
      try { handle.dispose(); } catch {}
    }
  }

  routeLocalPreGate(useDfnNode) {
    if (!this.localLpFilter || !this.localGateWorklet) return;
    try { this.localLpFilter.disconnect(); } catch {}
    if (useDfnNode && this.localDfnHandle?.node) {
      try { this.localDfnHandle.node.disconnect(); } catch {}
      this.localLpFilter.connect(this.localDfnHandle.node);
      this.localDfnHandle.node.connect(this.localGateWorklet);
      if (this.localCompressor && this.localMakeupGain) {
        this.localCompressor.threshold.value = -14;
        this.localCompressor.ratio.value = 3;
        this.localMakeupGain.gain.value = 1.0;
      }
    } else {
      this.localLpFilter.connect(this.localGateWorklet);
      if (this.localCompressor && this.localMakeupGain) {
        this.localCompressor.threshold.value = -28;
        this.localCompressor.ratio.value = 3.5;
        this.localMakeupGain.gain.value = 1.08;
      }
    }
  }

  setGateAiDenoiseParam(enabled) {
    if (!this.localGateWorklet || !this.ctx) return;
    const param = this.localGateWorklet.parameters.get('aiDenoise');
    if (!param) return;
    const val = enabled ? 1 : 0;
    try {
      if (typeof param.setTargetAtTime === 'function') {
        param.setTargetAtTime(val, this.ctx.currentTime || 0, 0.01);
      } else {
        param.value = val;
      }
    } catch {}
  }

  async applyAiDenoiseMode() {
    if (!this.ctx || !this.localGateWorklet || !this.localLpFilter) {
      if (this.aiDenoiseMode === 'off') this.notifyDenoiseStatus('off');
      return;
    }
    const mode = this.aiDenoiseMode;
    const dfnGen = ++this.dfnGeneration;

    if (mode === 'off') {
      const handle = this.localDfnHandle;
      this.localDfnHandle = null;
      if (handle) {
        try { this.localLpFilter.disconnect(handle.node); } catch {}
        try { handle.dispose(); } catch {}
      }
      this.routeLocalPreGate(false);
      this.setGateAiDenoiseParam(false);
      this.notifyDenoiseStatus('off');
      return;
    }

    if (mode === 'rnnoise') {
      const handle = this.localDfnHandle;
      this.localDfnHandle = null;
      if (handle) {
        try { this.localLpFilter.disconnect(handle.node); } catch {}
        try { handle.dispose(); } catch {}
      }
      this.routeLocalPreGate(false);
      this.setGateAiDenoiseParam(true);
      await this.ensureRnnoiseLoaded();
      if (dfnGen !== this.dfnGeneration || !this.localGateWorklet) return;
      this.notifyDenoiseStatus('rnnoise');
      return;
    }

    // mode === 'deepfilternet'
    // Keep RNNoise active while DeepFilterNet3 downloads/initializes so there is no un-gated gap.
    this.routeLocalPreGate(false);
    this.setGateAiDenoiseParam(true);
    await this.ensureRnnoiseLoaded();
    if (dfnGen !== this.dfnGeneration || !this.localGateWorklet) return;

    const loader = typeof window !== 'undefined' ? window.FeriaDeepFilterNet : null;
    if (!loader || typeof loader.createDeepFilterNetNode !== 'function' || this.ctx.sampleRate !== 48000) {
      this.notifyDenoiseStatus('rnnoise', 'unsupported');
      return;
    }

    this.notifyDenoiseStatus('loading');
    try {
      const handle = await loader.createDeepFilterNetNode(this.ctx, {
        speechAttenuationDb: 25,
        pauseAttenuationDb: 50,
        pauseGateLookaheadFrames: 3,
        minSpeechFrames: 2,
        postGain: true,
        maxLoad: 0.7,
        onOverload: () => {
          if (this.localDfnHandle !== handle) return;
          this.disposeDeepFilterNet();
          this.routeLocalPreGate(false);
          this.setGateAiDenoiseParam(true);
          this.notifyDenoiseStatus('rnnoise', 'overload');
        }
      });
      await handle.ready;
      if (dfnGen !== this.dfnGeneration || !this.localGateWorklet || !this.localLpFilter) {
        handle.dispose();
        return;
      }
      if (this.localDfnHandle && this.localDfnHandle !== handle) {
        try { this.localDfnHandle.dispose(); } catch {}
      }
      this.localDfnHandle = handle;
      this.routeLocalPreGate(true);
      // Disable RNNoise inside the gate worklet so we never double-denoise.
      this.setGateAiDenoiseParam(false);
      this.notifyDenoiseStatus('deepfilternet');
    } catch (err) {
      console.warn('[audio] DeepFilterNet3 unavailable, falling back to RNNoise:', err?.message || err);
      if (dfnGen === this.dfnGeneration && this.localGateWorklet) {
        this.routeLocalPreGate(false);
        this.setGateAiDenoiseParam(true);
        this.notifyDenoiseStatus('rnnoise', 'fallback');
      }
    }
  }

  setAiDenoiseMode(mode) {
    const normalized = (mode === 'rnnoise' || mode === 'off') ? mode : 'deepfilternet';
    this.aiDenoiseMode = normalized;
    this.aiDenoiseEnabled = normalized !== 'off';
    this.applyAiDenoiseMode().catch(() => {});
  }

  setAiDenoiseEnabled(enabled) {
    this.setAiDenoiseMode(enabled ? 'deepfilternet' : 'off');
  }

  setAtmosphericEnabled(enabled) {
    this.atmosphericEnabled = !!enabled;
    for (const chain of this.peerChains.values()) {
      const mode = this.resolveModeForPeer(chain.peerState);
      this.applyChainState(chain, mode, chain.peerState?.dspPreset || null);
    }
    this.refreshSelfMonitor();
  }

  setDmHearAsGibberish(enabled) {
    this.dmHearAsGibberish = !!enabled;
    for (const chain of this.peerChains.values()) {
      const mode = this.resolveModeForPeer(chain.peerState);
      this.applyChainState(chain, mode, chain.peerState?.dspPreset || null);
    }
  }

  async enableSelfMonitor(enabled) {
    this.selfMonitorEnabled = !!enabled;
    if (!this.selfMonitorEnabled) {
      if (this.selfMonitorChain) {
        this.destroyChain(this.selfMonitorChain);
        this.selfMonitorChain = null;
      }
      return;
    }

    if (!this.rawLocalStream) return;
    await this.ensureInitialized();
    if (this.selfMonitorChain) {
      this.destroyChain(this.selfMonitorChain);
    }

    // Preview the same voice the other players will hear: take the tap after
    // the VAD gate, not the raw microphone, so "Self-Monitor" respects the same
    // noise gate in both gibberish and atmospheric modes.
    const monitoredStream = this.gatedLocalStream || this.rawLocalStream;
    const mode = this.resolveSelfMonitorMode();
    const preset = this.resolveSelfMonitorPreset();
    this.selfMonitorChain = this.createProcessingChain(monitoredStream, mode, preset, { dedicatedBus: true });
  }

  setSelfMonitorMode(mode) {
    this.selfMonitorMode = mode === 'atmospheric' ? 'atmospheric' : 'gibberish';
    this.refreshSelfMonitor();
  }

  updateSelfLanguagePreset(languageObj) {
    this.currentSelfPreset = languageObj?.dspPreset || null;
    this.currentSelfLanguageId = languageObj?.id || 'common';
    this.refreshSelfMonitor();
  }

  resolveSelfMonitorMode() {
    // Always demonstrate gibberish in gibberish test mode even if Common is currently selected
    if (this.selfMonitorMode === 'gibberish') return 'GIBBERISH';
    if (this.currentSelfLanguageId === 'common') return 'CLEAN';
    return 'ATMOSPHERIC';
  }

  resolveSelfMonitorPreset() {
    if (this.currentSelfLanguageId === 'common' && this.selfMonitorMode === 'gibberish') {
      return this.demoGibberishPreset;
    }
    return this.currentSelfPreset;
  }

  refreshSelfMonitor() {
    if (!this.selfMonitorChain) return;
    const mode = this.resolveSelfMonitorMode();
    const preset = this.resolveSelfMonitorPreset();
    this.applyChainState(this.selfMonitorChain, mode, preset);
  }
}

window.PolyglotAudioEngine = PolyglotAudioEngine;
