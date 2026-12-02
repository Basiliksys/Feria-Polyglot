<p align="center">
  <img src="assets/banner.svg" alt="Feria Polyglot — Real-Time D&amp;D Voice Scrambler, Runic Chronicle &amp; Language Engine" width="100%" />
</p>

<p align="center">
  <a href="README.md">English</a> · <a href="README.uk.md">Українська</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Node.js-18%2B%20%2F%2022-339933?style=for-the-badge&logo=node.js&logoColor=white" alt="Node.js 18+ / 22" />
  <img src="https://img.shields.io/badge/Express%20%2B%20ws-Realtime-000000?style=for-the-badge&logo=express&logoColor=white" alt="Express + ws" />
  <img src="https://img.shields.io/badge/AudioWorklet-WebRTC%20%2B%20PCM-8b5cf6?style=for-the-badge" alt="WebRTC + AudioWorklet" />
  <img src="https://img.shields.io/badge/Tests-83%20Passing-22c55e?style=for-the-badge" alt="83 Tests Passing" />
  <img src="https://img.shields.io/badge/License-MIT-c89d54?style=for-the-badge" alt="MIT License" />
</p>

**Feria Polyglot** is a real-time D&D voice room and runic chronicle web app built for tabletop campaigns. Instead of sharing one flat Discord channel where everyone understands every word, Feria Polyglot routes speech and text per listener:

- Players who **do not know** the active language hear live granular/vocoder gibberish (`AudioWorklet`) and see deterministic fantasy runes (`ΨΩΔ...`) instead of plaintext — the server never leaks hidden text or language names to unauthorized clients.
- Players who **know** the language hear crystal-clear speech with optional subtle **Atmospheric Timbre** (e.g., crystalline high-shelf for Elvish, deep resonance for Infernal).

---

## Key Features

1. **Zero-Latency Live Vocoder Scrambling (`AudioWorklet`)** — `PolyglotScramblerProcessor` resynthesizes unknown languages in real time using randomized lookback grains and formant-shifted vowel synthesis while preserving speaker cadence, emotion, and pauses.
2. **Server-Side Runic Secrecy & Partial Deciphering** — `server.js` projects every chat message and handout per listener. Unknown languages appear as `Невідома мова` (`Unknown Language`) with deterministic rune substitution; the DM can reveal `0%` / `25%` / `50%` / `100%` of words per character or let fluent players click **Translate for Party**.
3. **D&D 5e Language Mechanics** — Built-in support for *Comprehend Languages* (understand all, cannot speak) and *Tongues* (understand & speak all), 1-click **Dialogue Mode** (`DM_FORCE_DIALOGUE`), Ancient Handout Scrolls, and a live **Language Builder** with real-time DSP sliders.
4. **Hybrid WebRTC P2P + Binary WebSocket Relay** — Uses `PerfectNegotiator` (with glare rollback), STUN + automatic **Cloudflare Realtime TURN** credentials (`/api/rtc-config`), and an `AudioWorklet`-based 24 kHz Int16 binary PCM fallback (`PolyglotRelayTapProcessor`) that takes over automatically within 5 seconds behind restrictive NATs.
5. **Shared DSP Buses & Adaptive Noise Gate** — `DspBusRegistry` shares expensive scrambler/convolver chains across peers using the same mode/preset, while an adaptive noise gate with crest-factor impulse rejection suppresses keyboard/mouse clicks and preserves background-tab audio on Chromium/Edge.
6. **Telepathy Whispers** — Private voice + text whispers (`SET_WHISPER_TARGET`) enforced at the server across chat, WebRTC signaling, and binary PCM relay, with session-bound history isolation.
7. **Single-Instance Cloud Persistence** — Upstash Redis REST (`CampaignStore` in `state-store.js`) with write coalescing, distributed instance ownership locking (`<STATE_KEY>:owner`), and graceful `SIGTERM` flushing.

---

## Architecture Diagram

```mermaid
flowchart LR
    Mic["Microphone (getUserMedia)"] --> LocalChain["Local Chain (HP/LP + Compressor + Adaptive Gate)"]
    LocalChain -->|"Direct Path (RTCPeerConnection)"| PeerAudio["Remote WebRTC Stream"]
    LocalChain -->|"Fallback (PolyglotRelayTapProcessor 24kHz)"| WSRelay["Binary WebSocket Relay (audio-protocol.js)"]
    WSRelay -->|"Whisper & Target Filter"| Server["Node.js Server (server.js)"]
    Server -->|"Binary / Legacy PCM"| PeerRelay["AudioBufferSourceNode"]
    Server <-->|"Projection + Runes + Signaling"| App["Client UI (app.js + peer-session.js)"]
    Server <-->|"Debounced State + Owner Lock"| Upstash["Upstash Redis REST (state-store.js)"]
    Server -->|"GET /api/rtc-config"| CFTurn["Cloudflare Realtime TURN API"]
    PeerAudio --> DspBus["Shared DSP Bus (DspBusRegistry + scrambler-worklet.js)"]
    PeerRelay --> DspBus
```

---

## Quick Start

### Prerequisites
- **Node.js** `>= 18` (Node `22` recommended, matching Render).

### 1. Local Setup (CLI)

```bash
git clone https://github.com/Basiliksys/Feria-Polyglot.git
cd Feria-Polyglot
npm ci
npm test
npm start
```

Open `http://localhost:3456` in your browser.
- **Players:** click a character card (e.g., *Amenemhet-Kemi*, *Adrian Morvain*, *Liora*, *Jagatai Kara-Buran*) or open `http://localhost:3456/?char=liora`.
- **DM (local passwordless mode):** use the seed PIN `1250` from `data/campaign-state.json`.
- **Self-Test Solo:** join as DM and click **«Тест голосу»** (`Self-Monitor`) to preview both *Gibberish* and *Atmospheric* modes in your own headphones.

### 2. Windows 1-Click Launcher

Run `start-feria-voice.bat` and choose:
- `[1]` Local launch (`http://localhost:3456`)
- `[2]` Public HTTPS tunnel (`localtunnel`) for remote players requiring HTTPS microphone access.

---

## Deployment on Render + Upstash + Cloudflare TURN

The repository ships a ready-to-use `render.yaml` Blueprint:
- **Runtime:** Node `22`, `NODE_ENV=production`
- **Build Command:** `npm ci && npm test`
- **Start Command:** `npm start`
- **Instance Count:** `1` (participant registry and WebRTC signaling are held in process memory; scaling beyond 1 instance requires external pub/sub)
- **Healthcheck Path:** `/api/health` (returns HTTP `200` when healthy, or HTTP `503` if Upstash Redis is unreachable or ownership is lost)
- **Zero-Downtime Updates:** `/api/lobby` exposes `buildId`; connected clients detect a new `buildId` and reload automatically once traffic switches, while the old instance discards stale writes if superseded.
- **WebSocket Security:** cross-origin browser WebSocket connections are rejected via `Origin` header validation; DM PIN brute-force buckets are shared across HTTP and WS.

### Environment Variables

| Variable | Required | Purpose |
| --- | --- | --- |
| `PORT` / `HOST` | Auto on Render | HTTP/WS port (`3456` locally) and optional bind host. |
| `FERIA_DM_PIN` | **Yes in `production`** | DM login PIN. Server refuses to start in production without it. |
| `UPSTASH_REDIS_REST_URL` | **Yes on Render** | Upstash Redis REST endpoint URL (Frankfurt region recommended). |
| `UPSTASH_REDIS_REST_TOKEN` | **Yes on Render** | Upstash Redis REST Bearer token. |
| `STATE_KEY` | No | Redis key for campaign state (default: `feria:campaign-state`). |
| `STATE_DIR` / `STATE_PATH` | No | Local cache path (`data/runtime-state.json` in KV mode; `data/campaign-state.json` locally). |
| `CF_TURN_KEY_ID` / `CF_TURN_API_TOKEN` | Recommended | Enables automatic generation & 6-hour caching of Cloudflare Realtime TURN credentials (1 TB/mo free egress). |
| `TURN_URL` / `TURN_URLS` | No | Explicit comma-separated TURN URLs (overrides Cloudflare & default OpenRelay). |
| `TURN_USERNAME` / `TURN_CREDENTIAL` | No | Explicit credentials for custom `TURN_URL`. |
| `TURN_SHARED_SECRET` / `STUN_URLS` | No | Override OpenRelay static-auth secret or STUN server list. |

---

## API & WebSocket Reference

### HTTP Endpoints (`Cache-Control: no-store`)

| Method & Path | Description |
| --- | --- |
| `GET /api/health` | Returns `status` (`ok` / `degraded`, HTTP `200` or `503`), `storageMode`, `lastSyncAt`, `lastSaveAt`, `pendingSaves`, `clients`, `buildId`, and counters. |
| `GET /api/lobby` | Returns online character occupancy, `buildId`, and `defaultPin` (`null` when `FERIA_DM_PIN` is set). |
| `GET /api/rtc-config` | Returns `{ iceServers }` (Google/Cloudflare STUN + Cloudflare TURN or fallback OpenRelay). |
| `POST /api/export-state` | Exports full campaign JSON snapshot (`{"pin":"..."}` in body; rate-limited per IP, strips PIN). |

### WebSocket Messages (`ws` JSON + Binary `v1`)
- **Session & Presence:** `JOIN`, `LEAVE`, `SPEAKING_STATE`, `SET_WHISPER_TARGET`
- **Languages & Chat:** `ACTIVE_LANGUAGE_CHANGE`, `CHAT_MESSAGE`, `REVEAL_MESSAGE`, `TRANSLATE_FOR_PARTY`, `DELETE_MESSAGE`, `CLEAR_CHAT`
- **DM Controls:** `DM_FORCE_DIALOGUE`, `DM_RESET_FORCED_LANGUAGES`, `DM_TOGGLE_CHAR_LANGUAGE`, `DM_SET_MAGIC_BUFF`, `DM_CREATE_LANGUAGE`, `DM_UPDATE_LANGUAGE`, `DM_DELETE_LANGUAGE`, `DM_CREATE_CHARACTER`, `DM_DELETE_CHARACTER`, `DM_IMPORT_STATE`
- **Media & Signaling:** `WEBRTC_OFFER`, `WEBRTC_ANSWER`, `WEBRTC_ICE`, `AUDIO_RELAY_CHUNK` (legacy JSON) & binary `0x01` PCM relay frames

---

## Project Structure

```text
Feria-Voice/
├── assets/
│   └── banner.svg                # Dark-fantasy SVG showcase banner
├── data/
│   └── campaign-state.json       # Tracked seed languages & characters
├── public/
│   ├── index.html                # Grimoire UI shell & script order
│   ├── css/styles.css            # Dark-fantasy typography & status UI
│   └── js/
│       ├── audio-protocol.js     # Binary PCM relay codec & encoder
│       ├── dsp-bus-registry.js   # Ref-counted shared DSP bus registry
│       ├── peer-session.js       # PerfectNegotiator & TransportStateMachine
│       ├── scrambler-worklet.js  # Vocoder scrambler & relay tap AudioWorklets
│       ├── audio-engine.js       # Web Audio graph, gate, Edge keep-alive
│       └── app.js                # WS client, WebRTC wiring & UI controller
├── test/                         # 83 automated Node tests (11 suites)
├── AGENTS.md                     # Architecture & invariants guide for AI agents
├── LICENSE                       # MIT License
├── README.md / README.uk.md      # Bilingual documentation
├── dsp-presets.js                # Naturalized DSP preset definitions
├── render.yaml                   # Render single-instance Blueprint
├── server.js                     # Express + WebSocket + TURN + projection server
├── state-store.js                # Upstash Redis REST store & rune alphabets
├── validation.js                 # WS schema validation & token-bucket limiters
└── start-feria-voice.bat         # Windows local / HTTPS tunnel launcher
```

---

## Testing

The suite uses Node's built-in test runner (`node --test`) with zero external test dependencies:

```bash
npm test
```

All **83 tests** across 11 suites cover:
- Render deployment config, `.gitignore`, and browser asset presence (`test/deployment-config.test.js`)
- Production PIN enforcement, rate limits, `Origin` checks, `/api/rtc-config` (OpenRelay & Cloudflare TURN caching), `/api/health` 503 degradation, and graceful shutdown (`test/security-hardening.test.js`)
- End-to-end server projection, whispers, binary PCM relay, and Upstash restart persistence (`test/integration.test.js`)
- WebRTC `PerfectNegotiator` glare recovery and `TransportStateMachine` backoff (`test/peer-session.test.js`)
- Shared DSP buses, noise-gate impulse rejection, and `AudioWorklet` processors (`test/audio-engine-bus.test.js`, `test/dsp-bus-registry.test.js`, `test/audio-protocol.test.js`, `test/relay-worklet.test.js`)
- Upstash `CampaignStore`, WS validation, and language permission rules (`test/state-store.test.js`, `test/validation.test.js`, `test/rules.test.js`)

---

## License

Released under the [MIT License](LICENSE).
