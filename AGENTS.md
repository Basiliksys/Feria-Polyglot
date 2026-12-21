# AGENTS.md — Feria Polyglot Project Context for AI Agents

This file is the single quick-entry reference for the **Feria Polyglot** (`Feria-Voice`) repository. Before editing code, read **File Map**, **Critical Invariants**, and **Verification Protocol**.

---

## 1. Project Overview & Stack

- **Purpose:** Real-time D&D voice room and runic chronicle web app (for the world of Feria). Replaces Discord with language-aware routing: unknown languages are scrambled live via Web Audio (`AudioWorklet`) and encrypted into deterministic runes on the server; supports telepathy whispers, spells (`Comprehend Languages`, `Tongues`), Handout Scrolls, partial deciphering, and a live Language Builder.
- **Stack:**
  - **Backend:** Node.js (`>=18`, pinned to Node `22` on Render), CommonJS (`server.js`), Express `^4.21.2`, `ws` `^8.18.0`. No other npm dependencies exist and none should be added unnecessarily.
  - **Frontend:** Vanilla JS without a bundler — classic IIFE modules (`public/js/*.js`), `AudioWorklet` (`scrambler-worklet.js`), WebRTC P2P + binary WebSocket PCM relay.
  - **Persistence:** Upstash Redis REST API (in production/Render with no persistent disk) with a local fallback/cache (`data/runtime-state.json` in KV mode, `data/campaign-state.json` as seed).
  - **Tests:** Built-in `node --test` (`npm test` — 105 tests in `test/*.test.js`).

---

## 2. Complete File Map

### Root Modules (Node.js)
| File | Purpose |
| --- | --- |
| `server.js` | HTTP/Express + WebSocket server: GM auth (PIN), per-listener language & message projection, deterministic rune transliteration, whisper isolation (chat, WebRTC signaling, audio relay), `/api/health`, `/api/lobby`, `/api/rtc-config` (Cloudflare TURN + OpenRelay fallback), `POST /api/export-state`, 20s WS heartbeat, graceful `SIGTERM`/`SIGINT` flush. |
| `state-store.js` | `CampaignStore` (Upstash Redis REST with 300ms debounce, write coalescing, and distributed lock `feria:campaign-state:owner`), `normalizeState()`, `sanitizeGlyph()`, `SCRIPT_ALPHABETS`, `DEFAULT_GLYPHS`. |
| `validation.js` | `validateWsMessage()` for all 23 WS message types, payload limit checks, `RateLimiter` (token bucket for `chat`, `mutation`, `speaking`, `relay`, `signaling`, `pin`). |
| `dsp-presets.js` | `LEGACY_DSP_PRESETS` and `NATURAL_DSP_PRESETS`: automatically upgrades legacy harsh presets on load without overwriting GM customizations. |
| `render.yaml` | Render Blueprint: 1 web instance (`numInstances: 1`), `region: frankfurt`, `npm ci && npm test`, `/api/health`, env vars (`FERIA_DM_PIN`, `UPSTASH_REDIS_*`, `CF_TURN_*`). |
| `data/campaign-state.json` | Git-tracked campaign seed (16 languages, 8 characters: `amenemhet`, `adrian`, `liora`, `jagatai`, `vespera`, `roboute`, `garrett`, `dwalin`). **Never overwritten** in Upstash mode. |
| `data/runtime-state.json` | Local state cache in KV mode (in `.gitignore`). |

### Client (`public/`)
| File | Purpose |
| --- | --- |
| `public/index.html` | Markup for lobby, voice hall, Language Builder, DM dashboard, runic chronicle, handout modal, and script loading in strict order: `audio-protocol.js` -> `dsp-bus-registry.js` -> `peer-session.js` -> `deepfilternet-loader.js` -> `audio-engine.js` -> `session-recorder.js` -> `i18n.js` -> `app.js`. |
| `public/css/styles.css` | Dark-fantasy styling (grimoire, engraved plaques, uncial/small-caps typography, `.conn-dot`, `.session-status`, `.ui-lang-switch`). |
| `public/js/audio-protocol.js` | UMD module (browser + `AudioWorklet` + Node): binary relay frame `v1` (`encodeRelayFrame`, `decodeRelayFrame`), `RelayPcmEncoder` (downsampling to `24000 Hz`, 20ms chunks of `480` samples, `800 ms` hold), `chunkRelayTargets` (max 8 IDs per frame). |
| `public/js/dsp-bus-registry.js` | UMD module: ref-counted `DspBusRegistry` — shared DSP buses per `mode|preset` pair to avoid duplicating heavy `AudioWorkletNode` and `ConvolverNode` instances per peer. |
| `public/js/peer-session.js` | UMD module of pure WebRTC/session logic: `reconcilePeers`, `TransportStateMachine`, `PerfectNegotiator`, `shouldSendRelay`, `shouldPlayRelay`, `shouldSendSpeakingUpdate`, `capIceQueue`. |
| `public/vendor/rnnoise-sync.js` | Vendored `@jitsi/rnnoise-wasm` synchronous Emscripten WASM module loaded in `AudioWorkletGlobalScope` as the lightweight fallback neural denoiser (`createRNNWasmModuleSync`). |
| `public/vendor/deepfilternet/deepfilternet-worklet-processor.js` | Vendored MIT `AudioWorkletProcessor` from `@workadventure/noise-suppression@0.2.0` (`workadventure-deepfilternet`) running 48 kHz DeepFilterNet3 WASM (`df_bg.wasm` + `DeepFilterNet3_onnx.tar.gz` fetched from jsDelivr/unpkg and cached in `CacheStorage`). |
| `public/js/deepfilternet-loader.js` | Zero-dependency loader (`window.FeriaDeepFilterNet`): `CacheStorage` (`feria-dfn3-v1`), CDN fallback, gzip header check, `WebAssembly.Module` compilation cache, pause-gate/postGain/overload config. |
| `public/js/scrambler-worklet.js` | Three `AudioWorkletProcessor` classes: `PolyglotScramblerProcessor` (randomized grains, formant vowel synthesis, soft consonant breath `burstEnv = 0.4`, bypass outside gibberish), `PolyglotRelayTapProcessor` (zero-copy Int16 PCM transfer), and `PolyglotNoiseGateProcessor` (25 ms lookahead, spectral voice/click classifier, crest rejection, and optional RNNoise WASM denoiser). |
| `public/js/audio-engine.js` | `PolyglotAudioEngine`: mic chain (`HP 100Hz -> LP 12kHz -> localGateWorklet -> DynamicsCompressorNode -> 1.25x makeup -> localDest` + `relayTap`), `DspBusRegistry`, `relaySources` migration in `attachPeerStream`, anti-Edge `ensureKeepAliveAudio()` + `ensureRunning()`. |
| `public/js/i18n.js` | UMD bilingual UI module (`EN / UK`, defaults to `en`, persisted in `localStorage` `feria_ui_lang`): `DICTS`, `BUILTIN_LANG_EN`, `BUILTIN_LANG_UK` for the 16 built-in languages, `t()`, `langName()`, `applyDom()`. |
| `public/js/app.js` | UI rendering (via `FeriaI18n`), WebSocket client + auto-reconnect, `/api/rtc-config` loading before join, `watchServerBuild()` (auto-reload on new `buildId`), `RTCPeerConnection` orchestration via `TransportStateMachine` and `PerfectNegotiator`, `localStorage` persistence. |

### Tests (`test/`)
- `test/deployment-config.test.js` — checks `render.yaml`, `package.json`, required keywords in `README.md`, `.gitignore`, and `<script>` tags in `public/index.html`.
- `test/i18n.test.js` — checks `en`/`uk` key parity in `public/js/i18n.js`, `t()` interpolation, and `langName()` localization for built-in vs custom languages.
- `test/integration.test.js` — full lifecycle: runes/language hiding, whispers, oversized frame rejection, restart recovery from fake-KV, binary and legacy-JSON PCM relay.
- `test/peer-session.test.js` — `reconcilePeers`, `TransportStateMachine`, `PerfectNegotiator` (including glare + ICE recovery after `answer`).
- `test/audio-engine-bus.test.js`, `test/audio-protocol.test.js`, `test/dsp-bus-registry.test.js`, `test/relay-worklet.test.js`, `test/noise-gate-worklet.test.js` — DSP buses, pre-compressor worklet gate + RNNoise WASM, impulse/click rejection, binary codec/decoder, worklets.
- `test/state-store.test.js`, `test/validation.test.js`, `test/rules.test.js` — normalization, Upstash `kvCommand`, WS validation, and language access rules.

---

## 3. Key Architectural Flows

### A. Live Audio Stream (Outbound + Inbound)
1. **Microphone Capture (`initLocalAudio` -> `audioEngine.setLocalStream`):**
   - `getUserMedia` disables browser `noiseSuppression` when AI Denoise (`deepfilternet` or `rnnoise`) is active to avoid double-suppression (`noiseSuppression: !useAi`), and keeps `echoCancellation: true`, `autoGainControl: false`.
   - **DeepFilterNet3 (Pro) + RNNoise fallback:** `setLocalStream()` immediately arms RNNoise so there is zero un-gated gap, then asynchronously splices `localLpFilter -> workadventure-deepfilternet -> localGateWorklet` once ready, sets `localGateWorklet` `aiDenoise` to `0` (never double-denoise!), and relaxes `localCompressor` (`-14 dB`, ratio `3`, makeup `1.0`). On CDN/init error or `onOverload` (`maxLoad: 0.7`), it automatically disposes DeepFilterNet3, restores RNNoise (`aiDenoise = 1`), and notifies `#aiDenoiseStatus` (with toast on overload).
   - Chain: `MediaStreamSource -> HP (100 Hz) -> LP (12 kHz) -> PolyglotNoiseGateProcessor (25 ms lookahead + spectral voice/click + RNNoise WASM) -> DynamicsCompressor (-28 dB, ratio 3.5) -> MakeupGain (1.25) -> localDest (for WebRTC) -> relayTap (AudioWorklet 24 kHz Int16)`.
   - Noise gate runs on the real-time audio thread before compression: adaptive `noiseFloor` (capped at `0.008`), spectral voice (`140-2200 Hz`) vs click (`> 2800 Hz`) classifier, crest-factor rejection, `45 ms` sustained-voice attack, `320 ms` hold window, and optional RNNoise WASM `vadProb` gating.
2. **Transport (Direct vs Relay):**
   - Before joining, the client fetches `GET /api/rtc-config` (Google/Cloudflare STUN + Cloudflare TURN or OpenRelay fallback).
   - All `RTCPeerConnection` instances are created synchronously in `setupPeerConnection` under `PerfectNegotiator` (politeness by string comparison `state.clientId > peerId`).
   - While not `connected`, the client keeps `relayTargetIds` open (`shouldSendRelay(connState)`).
   - When WebSocket is open, `transport.relayAvailable = true`; if direct connection does not establish within `fallbackMs = 6000` ms, `TransportStateMachine` enters `RELAY` and probes `restartIce()` with staggered politeness backoff (`8s` impolite / `15s` polite, up to `120s`) without interrupting relay audio. Transient `disconnected` ICE states get a `4000 ms` grace period before failing over to relay, and `directAttempts` only resets after `stableDirectMs = 60000` ms of continuous direct connection.
3. **Playback & Receiver DSP (`PolyglotAudioEngine`):**
   - Shared DSP buses (`DspBusRegistry`) are keyed by `mode|JSON(preset)`: all peers speaking the same unknown language share one `PolyglotScramblerProcessor` and `ConvolverNode`.
   - When switching from relay to direct audio (`isPcConnected`), `stopRelayPlayback(peerId)` is called **only after** ICE connects (never on `ontrack` alone).

### B. State Persistence (`CampaignStore`)
- `CampaignStore` reads/writes via Upstash REST (`UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN`), acquires lock `feria:campaign-state:owner`, coalesces rapid mutations (`300 ms`), and flushes on `SIGTERM`/`SIGINT`.

---

## 4. Critical Invariants (Do Not Break!)

1. **`pc.ontrack` does not mean ICE is connected.**
   `ontrack` fires immediately after SDP application. `state.remoteTrackPeers` tracks track presence, while `state.directAudioPeers` and `audioEngine.stopRelayPlayback(peerId)` are called **only** when `isPcConnected(pc)` (`connected` / `completed`). Otherwise peers behind NAT without a direct path lose relay audio.
2. **Reset `ignoreOffer` after WebRTC glare.**
   In `PerfectNegotiator.onRemoteDescription`, receiving an `answer` **must** reset `this.ignoreOffer = false`. Without this, the `impolite` side rejects peer ICE candidates forever after a glare collision.
3. **`RECONNECTING` must not block relay & anti-flapping backoff.**
   In `TransportStateMachine`, `RECONNECTING` keeps `probing = false`, and when WS is open `relayAvailable` must be `true` so peers never get stuck in "Reconnecting...". `noteDirectConnected()` preserves `directAttempts` until `stableDirectMs` (60 s) elapses before a failure, transient `disconnected` states wait 4 s before failing over, and automatic `restartIce()` skips already-connected PCs (`!force && isPcConnected(pc)`).
4. **Smooth `relaySources` transfer in `attachPeerStream`.**
   Recreating `RTCPeerConnection` must not destroy active relay buffers (`cleanupPeerConnection(..., { keepTransport: true })`, preserving `relaySources` and `nextRelayTime` in `attachPeerStream`).
5. **Background Tabs & Chrome/Edge (`SilentSinkSuspender` / Foundry VTT).**
   - `AudioContext` requests `{ latencyHint: 'balanced', sampleRate: 48000 }` (falling back to `{ latencyHint: 'balanced' }`) so 48 kHz RNNoise always initializes even on 44.1 kHz Windows headsets and Chrome background tabs have headroom when Foundry VTT hogs the GPU.
   - `ensureKeepAliveAudio()` generates an infrasonic pilot (`18 Hz`, `gain = 0.00035`, `-69 dBFS`) into `MediaStreamDestination` and `ctx.destination`, attaches `<audio>` elements to `document.body`, acquires Web Lock `'feria-polyglot-audio-active'`, and re-syncs all peer chains' `sendGain` (`{ immediate: true }`) whenever `ctx.state` returns to `'running'`.
   - `PolyglotNoiseGateProcessor` runs on the audio render thread with RNNoise VAD thresholds `openVad = 0.62`, `closeVad = 0.25`, `35 ms` sustained open (`55 ms` DSP fallback), `280 ms` hold, and adaptive `noiseFloor` cap `0.025`. When `document.hidden === true`, `audioEngine.setPageHidden(true)` suppresses periodic 50 ms meter `postMessage` IPC (while still emitting `gateOpen` transitions immediately), `app.js` skips mic-bar/speaking DOM mutations until foregrounded, and the mute-sync poll runs every `1000 ms` (manual toggle calls `setLocalMicMuted()` immediately).
   - `ensureRunning()` is called on `visibilitychange`, `focus`, `blur`, `PEER_SPEAKING_UPDATE`, and in the 1-second tick.
   - **Peer volume rejoin persistence:** `applyPeerSnapshot` and `PEER_JOINED` pre-seed `audioEngine.setPeerAudioPref(...)` before any async WebRTC/relay chain setup; `createProcessingChain` initializes `sendGain.gain.value` from `options.userVolume`/`userMuted`, and `syncChainOutputGain` calls `cancelScheduledValues(now)` before `setValueAtTime` (immediate/suspended) or `setTargetAtTime` (running).
6. **Dark-fantasy aesthetic without color emoji.**
   `sanitizeGlyph()` in `state-store.js` blocks `\p{Extended_Pictographic}`. Use only monochrome runic/symbolic glyphs (`◈❧ᛏΔΨ⸸ᛉ≈◉✦‡⊘Ѫ⌬ᚱ☽†♔❖`).
7. **Upstash REST API & Render single-instance.**
   - `CampaignStore.kvCommand` sends a flat JSON array `["SET", key, value]` (not nested `[[...]]`, which returns HTTP 400 from Upstash).
   - The server is strictly designed for **1 instance** (`clients` registry and WebRTC signaling live in RAM).
8. **Test isolation under Render environment.**
   During Render builds `NODE_ENV=production`, `UPSTASH_REDIS_*`, and `CF_TURN_*` are set. Therefore `localEnv()` in `test/security-hardening.test.js` and `startServer()` in `test/integration.test.js` explicitly clear `UPSTASH_REDIS_*`, `STATE_KEY`, and `CF_TURN_*` to `''` before applying test overrides (otherwise tests hit live Upstash/Cloudflare or fail local lobby checks).
9. **Coupled config checks in tests.**
   `test/deployment-config.test.js` checks `render.yaml` structure (including `branch: render-hardening`), required keywords in `README.md`, and `<script>` tags in `public/index.html`. Update the test when changing them.
10. **Live Language Create/Update/Delete (`DM_CREATE_LANGUAGE` / `DM_UPDATE_LANGUAGE` / `DM_DELETE_LANGUAGE`).**
    - `selfMonitorChain` uses `dedicatedBus: true` and updates **in-place** via `applyBusState()`, so moving sliders in the Language Builder does not leak new `AudioWorkletNode` or `ConvolverNode` instances.
    - `generateUniqueLanguageId()` in `server.js` truncates the slug to 40 chars, guaranteeing `id.length <= 64` (otherwise `normalizeState` drops it on restart), enforces `MAX_LANGUAGES (100)`, and replies with `LANGUAGE_SAVED`.
    - `DM_DELETE_LANGUAGE` resets `activeLanguageId` to `'common'` for all active clients (including DM) and sends `SELF_LANGUAGE_UPDATED`.
11. **Windows Git push in agent shells.**
    Use `$env:GIT_TERMINAL_PROMPT='0'` before `git push origin main` in non-interactive shells (with `gh` credential helper configured).

---

## 5. Environment Variables

| Variable | Where Set | Purpose |
| --- | --- | --- |
| `PORT` / `HOST` | Render / Env | Listen port (`3456`) and host. |
| `FERIA_DM_PIN` | Render Secret | GM PIN. **Required** when `NODE_ENV=production` (server refuses to start without it). |
| `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` | Render Secret | Upstash Redis REST credentials for campaign persistence. |
| `STATE_KEY` | Render Env | Redis campaign key (defaults to `feria:campaign-state`). |
| `CF_TURN_KEY_ID` / `CF_TURN_API_TOKEN` | Render Secret | Auto-generates and caches (6h, `ttl: 86400`) Cloudflare Realtime TURN credentials. |
| `TURN_URL` / `TURN_URLS`, `TURN_USERNAME`, `TURN_CREDENTIAL` | Optional | Explicit custom TURN (highest priority over Cloudflare and OpenRelay). |
| `STUN_URLS`, `TURN_SHARED_SECRET`, `CF_TURN_API_URL` | Optional | Override STUN / default OpenRelay / Cloudflare API URL (for tests). |

---

## 6. Development & Verification Commands

```powershell
# Syntax check before running tests
node --check server.js
node --check state-store.js
node --check public/js/i18n.js
node --check public/js/app.js
node --check public/js/audio-engine.js
node --check public/js/peer-session.js
node --check public/js/scrambler-worklet.js

# Full test suite (simulating Render production environment)
$env:NODE_ENV='production'; $env:FERIA_DM_PIN='9999'; $env:UPSTASH_REDIS_REST_URL='https://fake.upstash.io'; $env:UPSTASH_REDIS_REST_TOKEN='fake-tok'; $env:CF_TURN_KEY_ID='fake-id'; $env:CF_TURN_API_TOKEN='fake-cf-tok'; npm test

# Local start
npm start
```

Expected result after changes: **all 112/112 tests** in `npm test` must pass (`fail 0`).

---

## 7. Protocol for Updating `AGENTS.md`

Any agent (or developer) after a significant change must review and update this file in the same commit:
1. New files/modules -> update **Section 2 (Complete File Map)**.
2. Changed audio/WebRTC/state invariants -> add/update an item in **Section 4 (Critical Invariants)**.
3. New env vars or test counts -> update **Section 5** and **Section 6**.
