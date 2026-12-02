<p align="center">
  <img src="assets/banner.svg" alt="Feria Polyglot — Голосова та рунічна система мов для D&amp;D" width="100%" />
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

**Feria Polyglot** — веб-застосунок для ведення партій у D&D (зокрема у світі Ферії), який замінює звичайний голосовий канал Discord на розумну мовну маршрутизацію:

- Гравці, які **не знають** мови мовця, чують наживо гранулярно-формантну тарабарщину (`AudioWorklet`) та бачать у хроніці детерміновані руни (`ΨΩΔ...`) — сервер узагалі не надсилає оригінальний текст чи назву невідомої мови тим, хто її не розуміє.
- Гравці, які **знають** мову, чують чистий голос із опційним **Атмосферним тембром** (кришталевий акцент для Ельфійської, глибокий резонанс для Інфернальної).

---

## Ключові можливості

1. **Миттєва DSP-тарабарщина без затримок (`AudioWorklet`)** — `PolyglotScramblerProcessor` пересинтезує невідому мову в реальному часі (рандомізовані гранули + формантний синтез), зберігаючи темп, емоції та паузи мовця, але унеможливлюючи розбирання слів.
2. **Серверне приховування мов і часткова розшифровка** — `server.js` проєктує кожне повідомлення й сувій індивідуально під слухача. Невідома мова показується як `Невідома мова`; Майстер може відкривати `0%` / `25%` / `50%` / `100%` слів окремому персонажу, а гравці зі знанням мови — ділитися перекладом кнопкою **«Перекласти групі»**.
3. **Механіки D&D 5e** — підтримка заклинань *Comprehend Languages* (розуміє все, але не говорить) і *Tongues* (розуміє та говорить усіма мовами), **Режим Діалогу** в 1 клік, **Древні Свитки (Handouts)** та живий **Конструктор мов** зі зміною DSP-параметрів на льоту.
4. **Гібридний WebRTC P2P + бінарний WebSocket-релей** — `PerfectNegotiator` (з відкатом при glare), STUN + автоматична генерація токенів **Cloudflare Realtime TURN** (`/api/rtc-config`) та бінарний 24 кГц Int16 PCM-релей у `AudioWorklet` (`PolyglotRelayTapProcessor`), що підхоплює зв’язок за 5 с за будь-якого NAT.
5. **Спільні DSP-шини й адаптивний шумодав** — `DspBusRegistry` об’єднує гравців з однаковим режимом/пресетом на одну спільну шину, а адаптивний шумодав відсікає кліки клавіатури/миші та захищений від приспання фонових вкладок у Chrome/Edge.
6. **Телепатичний шепіт** — приватний голос і текст лише обраному гравцю (Майстер чує і бачить усі шепоти), із прив’язкою історії до конкретної сесії.
7. **Хмарне збереження стану** — Upstash Redis REST (`CampaignStore` у `state-store.js`) із коалесценцією записів, блокуванням власника (`<STATE_KEY>:owner`) та коректним зливом стану при `SIGTERM`.

---

## Архітектура системи

```mermaid
flowchart LR
    Mic["Мікрофон (getUserMedia)"] --> LocalChain["Локальний ланцюг (HP/LP + Компресор + Шумодав)"]
    LocalChain -->|"Прямий канал (RTCPeerConnection)"| PeerAudio["Віддалений WebRTC-потік"]
    LocalChain -->|"Резерв (PolyglotRelayTapProcessor 24kHz)"| WSRelay["Бінарний WebSocket-релей (audio-protocol.js)"]
    WSRelay -->|"Фільтр шепоту та цілей"| Server["Node.js Сервер (server.js)"]
    Server -->|"Бінарний / Legacy PCM"| PeerRelay["AudioBufferSourceNode"]
    Server <-->|"Проекції + Руни + Сигналінг"| App["Клієнт (app.js + peer-session.js)"]
    Server <-->|"Дебаунс стану + Lock власника"| Upstash["Upstash Redis REST (state-store.js)"]
    Server -->|"GET /api/rtc-config"| CFTurn["Cloudflare Realtime TURN API"]
    PeerAudio --> DspBus["Спільна DSP-шина (DspBusRegistry + scrambler-worklet.js)"]
    PeerRelay --> DspBus
```

---

## Швидкий старт

### Вимоги
- **Node.js** `>= 18` (на Render рекомендовано Node `22`).

### 1. Локальний запуск (CLI)

```bash
git clone https://github.com/Basiliksys/Feria-Polyglot.git
cd Feria-Polyglot
npm ci
npm test
npm start
```

Відкрийте `http://localhost:3456` у браузері:
- **Гравці:** обирають картку героя (*Аменемхет-Кемі*, *Адріан Морвейн*, *Ліора*, *Джагатай Кара-Буран*) або пряме посилання `http://localhost:3456/?char=liora`.
- **Майстер (локально):** PIN `1250` із `data/campaign-state.json`.
- **Тест наодинці:** увійдіть як ГМ і натисніть **«Тест голосу»**, щоб прослухати власний голос у режимах *Тарабарщина* або *Розуміючий*.

### 2. Швидкий старт на Windows

Запустіть `start-feria-voice.bat` і оберіть:
- `[1]` Локальний запуск (`http://localhost:3456`)
- `[2]` Публічний HTTPS-тунель (`localtunnel`) для гравців через інтернет.

---

## Деплой на Render + Upstash + Cloudflare TURN

У корені репозиторію є готовий Blueprint `render.yaml`:
- **Runtime:** Node `22`, `NODE_ENV=production`
- **Build Command:** `npm ci && npm test`
- **Start Command:** `npm start`
- **Instance Count:** **1** (реєстр учасників і WebRTC-сигналінг живуть у пам’яті процесу).
- **Healthcheck Path:** `/api/health` (`200` у нормі, `503` при збої Upstash або втраті lock власника).
- **Оновлення без втрати стану:** клієнт відстежує `buildId` у `/api/lobby` та перезавантажується після деплою, а старий інстанс не перезаписує нову базу.
- **Безпека:** перевірка `Origin` для WebSocket, спільний rate-limit PIN за IP для HTTP та WS.

### Змінні оточення

| Змінна | Обов’язкова | Призначення |
| --- | --- | --- |
| `PORT` / `HOST` | Авто на Render | Порт HTTP/WS (`3456` локально) і адреса слухання. |
| `FERIA_DM_PIN` | **Так у `production`** | PIN-код Майстра (без нього сервер не стартує у production). |
| `UPSTASH_REDIS_REST_URL` | **Так на Render** | URL REST-ендпоінту Upstash Redis (бажано регіон Frankfurt). |
| `UPSTASH_REDIS_REST_TOKEN` | **Так на Render** | Токен Upstash Redis REST API. |
| `STATE_KEY` | Ні | Ключ Redis (за замовчуванням `feria:campaign-state`). |
| `STATE_DIR` / `STATE_PATH` | Ні | Шлях локального кешу (`data/runtime-state.json` у KV-режимі). |
| `CF_TURN_KEY_ID` / `CF_TURN_API_TOKEN` | Рекомендовано | Автогенерація й кешування на 6 год токенів Cloudflare Realtime TURN (1 ТБ/міс безкоштовно). |
| `TURN_URL` / `TURN_URLS` | Ні | Власні TURN-адреси (перекривають Cloudflare та OpenRelay). |
| `TURN_USERNAME` / `TURN_CREDENTIAL` | Ні | Логін/пароль для кастомного TURN. |
| `TURN_SHARED_SECRET` / `STUN_URLS` | Ні | Секрет static-auth або власні STUN-сервери. |

---

## API та WebSocket-протокол

### HTTP-ендпоінти (`Cache-Control: no-store`)

| Метод і шлях | Опис |
| --- | --- |
| `GET /api/health` | Статус (`ok` / `degraded`, HTTP `200` або `503`), `storageMode`, `lastSyncAt`, `lastSaveAt`, `pendingSaves`, `clients`, `buildId`. |
| `GET /api/lobby` | Список персонажів онлайн, `buildId` та `defaultPin` (`null`, якщо задано `FERIA_DM_PIN`). |
| `GET /api/rtc-config` | Конфігурація `iceServers` (STUN + Cloudflare TURN або OpenRelay). |
| `POST /api/export-state` | Експорт повного JSON-знімка кампанії (`{"pin":"..."}` у тілі; без PIN у відповіді). |

### WebSocket-події (`ws` JSON + бінарні кадри `v1`)
- **Сесія:** `JOIN`, `LEAVE`, `SPEAKING_STATE`, `SET_WHISPER_TARGET`
- **Мови та чат:** `ACTIVE_LANGUAGE_CHANGE`, `CHAT_MESSAGE`, `REVEAL_MESSAGE`, `TRANSLATE_FOR_PARTY`, `DELETE_MESSAGE`, `CLEAR_CHAT`
- **Керування ГМа:** `DM_FORCE_DIALOGUE`, `DM_RESET_FORCED_LANGUAGES`, `DM_TOGGLE_CHAR_LANGUAGE`, `DM_SET_MAGIC_BUFF`, `DM_CREATE_LANGUAGE`, `DM_UPDATE_LANGUAGE`, `DM_DELETE_LANGUAGE`, `DM_CREATE_CHARACTER`, `DM_DELETE_CHARACTER`, `DM_IMPORT_STATE`
- **Медіа й сигналінг:** `WEBRTC_OFFER`, `WEBRTC_ANSWER`, `WEBRTC_ICE`, `AUDIO_RELAY_CHUNK` (legacy JSON) та бінарні `0x01` PCM-фрейми

---

## Структура проєкту

```text
Feria-Voice/
├── assets/
│   └── banner.svg                # Темно-фентезійний SVG-банер
├── data/
│   └── campaign-state.json       # Seed мов і персонажів кампанії
├── public/
│   ├── index.html                # Інтерфейс гримуару та порядок скриптів
│   ├── css/styles.css            # Стилізація, індикатори та шрифти
│   └── js/
│       ├── audio-protocol.js     # Бінарний PCM-кодек релею
│       ├── dsp-bus-registry.js   # Реєстр спільних DSP-шин
│       ├── peer-session.js       # PerfectNegotiator і TransportStateMachine
│       ├── scrambler-worklet.js  # AudioWorklet скремблера та релейного тапу
│       ├── audio-engine.js       # Web Audio граф, шумодав, захист Edge
│       └── app.js                # WS-клієнт, WebRTC та UI-логіка
├── test/                         # 83 автотести (11 тестових наборів)
├── AGENTS.md                     # Детальний довідник архітектури для ШІ-агентів
├── LICENSE                       # Ліцензія MIT
├── README.md / README.uk.md      # Двомовна документація
├── dsp-presets.js                # Оновлені природні DSP-пресети
├── render.yaml                   # Конфігурація деплою Render
├── server.js                     # Сервер Express + WebSocket + TURN + проекції
├── state-store.js                # Upstash Redis REST і рунічні алфавіти
├── validation.js                 # Валідація WS і rate-лімітери
└── start-feria-voice.bat         # Лаунчер для Windows (локально / тунель)
```

---

## Тестування

Усі тести працюють на вбудованому `node --test` без зовнішніх тестових фреймворків:

```bash
npm test
```

Набір із **83 тестів** перевіряє конфігурацію деплою (`render.yaml`, `README.md`, асети), безпеку (PIN, Origin, rate-limits, `/api/rtc-config`, Upstash 503, graceful shutdown), повну інтеграцію сервера та персистентність, WebRTC glare/backoff, спільні DSP-шини, імпульсний шумодав і бінарний PCM-протокол.

---

## Ліцензія

Проєкт поширюється за ліцензією [MIT](LICENSE).
