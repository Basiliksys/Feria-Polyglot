const express = require('express');
const fs = require('fs');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { WebSocketServer, WebSocket } = require('ws');
const {
  SCRIPT_ALPHABETS,
  MAX_LANGUAGES,
  MAX_MESSAGES,
  clampNum,
  sanitizeGlyph,
  safeColor,
  safeId,
  normalizeDspPreset,
  normalizeState,
  CampaignStore
} = require('./state-store');
const { validateWsMessage, RateLimiter } = require('./validation');
const { encodeRelayFrame, decodeRelayFrame, decodeBase64Pcm } = require('./public/js/audio-protocol');

const PORT = Number(process.env.PORT) || 3456;
const HOST = process.env.HOST || undefined;
const KV_CONFIGURED = !!(process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN);
const DATA_DIR = process.env.STATE_DIR || path.join(__dirname, 'data');
// Local-only mode keeps the legacy file; KV mode uses a separate cache so the
// git-tracked seed is never overwritten.
const DEFAULT_STATE_FILE = KV_CONFIGURED ? 'runtime-state.json' : 'campaign-state.json';
const DATA_PATH = process.env.STATE_PATH || path.join(DATA_DIR, DEFAULT_STATE_FILE);
const SEED_PATH = path.join(__dirname, 'data', 'campaign-state.json');
const DM_PIN = process.env.FERIA_DM_PIN || null;
// Render exposes RENDER_GIT_COMMIT; local runs fall back to a per-boot id. The
// browser compares this value and reconnects as soon as a new instance takes over.
const BUILD_ID = process.env.RENDER_GIT_COMMIT || process.env.FERIA_BUILD_ID || crypto.randomUUID();
const INSTANCE_ID = crypto.randomUUID();
const MAX_CONNECTIONS_PER_IP = 24;
// Shortened only by local regression tests; production always gets 20 s.
const JOIN_TIMEOUT_MS = Math.max(100, Number(process.env.FERIA_JOIN_TIMEOUT_MS) || 20000);
let shuttingDown = false;

const store = new CampaignStore({
  dataPath: DATA_PATH,
  seedPath: SEED_PATH === DATA_PATH ? null : SEED_PATH,
  url: process.env.UPSTASH_REDIS_REST_URL || '',
  token: process.env.UPSTASH_REDIS_REST_TOKEN || '',
  key: process.env.STATE_KEY || 'feria:campaign-state',
  ownerId: INSTANCE_ID
});

let state = normalizeState(null);
let messages = [];
let languageIndex = new Map();
let characterIndex = new Map();
let indexesVersion = -1;
let stateVersion = 0;
const clients = new Map(); // clientId -> client record
const stats = { rejectedMessages: 0, droppedAudioChunks: 0 };

const rateLimits = {
  chat: new RateLimiter({ capacity: 5, refillPerSec: 2 }),
  mutation: new RateLimiter({ capacity: 10, refillPerSec: 5 }),
  speaking: new RateLimiter({ capacity: 20, refillPerSec: 20 }),
  relay: new RateLimiter({ capacity: 131072, refillPerSec: 131072 }),
  signaling: new RateLimiter({ capacity: 30, refillPerSec: 10 }),
  pin: new RateLimiter({ capacity: 5, refillPerSec: 1 / 60 })
};

async function initialize() {
  if (process.env.NODE_ENV === 'production' && !DM_PIN) {
    // Never fall back to the public seed PIN on a public deployment.
    throw new Error('FERIA_DM_PIN must be set in production');
  }
  // Claim ownership before loading: an older instance must not overwrite KV
  // during Render's zero-downtime overlap window.
  await store.claimOwnership();
  state = await store.load();
  messages = Array.isArray(state.messages) ? state.messages : [];
  state.messages = messages;
  indexesVersion = -1;
  stateVersion++;
  const info = store.status();
  console.log(`[state] storage=${info.storageMode} languages=${state.languages.length} characters=${state.characters.length} messages=${messages.length}`);
}

function rebuildIndexes() {
  if (indexesVersion === stateVersion) return;
  languageIndex = new Map(state.languages.map((l) => [l.id, l]));
  characterIndex = new Map(state.characters.map((c) => [c.id, c]));
  indexesVersion = stateVersion;
}

function saveState() {
  if (shuttingDown) return;
  state.messages = messages;
  stateVersion++;
  store.scheduleSave(() => state);
}

function getLanguageById(languageId) {
  rebuildIndexes();
  return languageIndex.get(languageId) || null;
}

function getCharacterById(characterId) {
  rebuildIndexes();
  return characterIndex.get(characterId) || null;
}

function generateUniqueLanguageId(name) {
  const slug = String(name || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
  const base = slug || 'lang';
  for (let attempt = 0; attempt < 16; attempt++) {
    const suffix = crypto.randomBytes(3).toString('hex');
    const candidate = `${base}_${suffix}`;
    if (safeId(candidate) && !getLanguageById(candidate) &&
        candidate !== 'common' && candidate !== 'unknown' && candidate !== 'whisper') {
      return candidate;
    }
  }
  return `lang_${crypto.randomBytes(6).toString('hex')}`;
}

function deterministicHash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * Deterministically translates text into fantasy runes/glyphs while keeping spaces,
 * punctuation, and word lengths intact. When revealPercent > 0, reveals an exact
 * percentage of words deterministically (stable across 25% -> 50% -> 100%).
 */
const RUNE_CACHE = new Map();
const RUNE_CACHE_MAX = 500;

function translateToRunes(text, scriptStyle = 'runic', revealPercent = 0, seed = 1) {
  if (!text) return '';
  const key = JSON.stringify([scriptStyle, revealPercent, seed, text]);
  if (RUNE_CACHE.has(key)) {
    const cached = RUNE_CACHE.get(key);
    RUNE_CACHE.delete(key);
    RUNE_CACHE.set(key, cached);
    return cached;
  }
  const value = computeRunes(text, scriptStyle, revealPercent, seed);
  RUNE_CACHE.set(key, value);
  if (RUNE_CACHE.size > RUNE_CACHE_MAX) {
    RUNE_CACHE.delete(RUNE_CACHE.keys().next().value);
  }
  return value;
}

function computeRunes(text, scriptStyle = 'runic', revealPercent = 0, seed = 1) {
  if (revealPercent >= 100) return text;

  const alphabetStr = Object.prototype.hasOwnProperty.call(SCRIPT_ALPHABETS, scriptStyle)
    ? SCRIPT_ALPHABETS[scriptStyle]
    : SCRIPT_ALPHABETS.runic;
  const glyphs = Array.from(alphabetStr);

  // Split text preserving words and separators
  const tokens = text.match(/[\p{L}\p{N}_'-]+|[^\p{L}\p{N}_'-]+/gu) || [text];
  const wordIndices = [];

  for (let i = 0; i < tokens.length; i++) {
    if (/^[\p{L}\p{N}_'-]+$/u.test(tokens[i])) {
      wordIndices.push(i);
    }
  }

  const revealedSet = new Set();
  if (revealPercent > 0 && wordIndices.length > 0) {
    const targetCount = Math.max(
      0,
      Math.min(wordIndices.length, Math.round((wordIndices.length * revealPercent) / 100))
    );
    const ranked = wordIndices
      .map((tokenIdx, wordOrder) => ({
        tokenIdx,
        score: deterministicHash(`${seed}:${wordOrder}:${tokens[tokenIdx]}`)
      }))
      .sort((a, b) => a.score - b.score);

    for (let i = 0; i < targetCount; i++) {
      revealedSet.add(ranked[i].tokenIdx);
    }
  }

  return tokens
    .map((token, tokenIdx) => {
      if (!/^[\p{L}\p{N}_'-]+$/u.test(token)) {
        return token;
      }
      if (revealedSet.has(tokenIdx)) {
        return token;
      }
      const chars = Array.from(token);
      return chars
        .map((ch, charIdx) => {
          if (ch === '-' || ch === "'") return ch;
          const idx = deterministicHash(`${seed}:${scriptStyle}:${tokenIdx}:${charIdx}:${ch}`) % glyphs.length;
          return glyphs[idx];
        })
        .join('');
    })
    .join('');
}

function canUnderstand(clientRole, character, languageId) {
  if (languageId === 'common') return true;
  if (clientRole === 'dm') return true;
  if (!character) return false;
  if (character.comprehendLanguages === true || character.tongues === true) return true;
  return Array.isArray(character.languages) && character.languages.includes(languageId);
}

function canSpeak(clientRole, character, languageId) {
  if (languageId === 'common') return true;
  if (clientRole === 'dm') return true;
  if (!character) return false;
  if (character.tongues === true) return true;
  return Array.isArray(character.languages) && character.languages.includes(languageId);
}

function getClientCharacter(client) {
  if (!client || client.role === 'dm' || !client.characterId) return null;
  return getCharacterById(client.characterId);
}

function getSpeakableLanguagesForClient(client) {
  if (client.role === 'dm') {
    return state.languages;
  }
  const character = getClientCharacter(client);
  return state.languages.filter((lang) => canSpeak('player', character, lang.id));
}

function buildPublicCharacter(char) {
  return {
    id: char.id,
    name: char.name,
    title: char.title,
    icon: char.icon,
    avatarColor: char.avatarColor,
    comprehendLanguages: !!char.comprehendLanguages,
    tongues: !!char.tongues,
    forcedLanguage: char.forcedLanguage || null
  };
}

function buildCharactersForClient(client) {
  if (client.role === 'dm') {
    return state.characters;
  }
  return state.characters.map((char) => {
    const pub = buildPublicCharacter(char);
    if (char.id === client.characterId) {
      pub.languages = [...(char.languages || [])];
    }
    return pub;
  });
}

function syncClientWhisperFields(client) {
  const first = Array.isArray(client.whisperTargets) && client.whisperTargets[0] ? client.whisperTargets[0] : null;
  client.whisperTargetClientId = first ? (first.clientId || null) : null;
  client.whisperTargetCharacterId = first ? (first.characterId || null) : null;
}

function buildWhisperPayload(client) {
  const targets = Array.isArray(client.whisperTargets) ? client.whisperTargets : [];
  const first = targets[0] || null;
  return {
    targetClientId: first ? (first.clientId || null) : null,
    targetCharacterId: first ? (first.characterId || null) : null,
    targetClientIds: targets.map((t) => t.clientId).filter(Boolean),
    targetCharacterIds: targets.map((t) => t.characterId).filter(Boolean),
    targets: targets.map((t) => ({
      clientId: t.clientId || null,
      characterId: t.characterId || null,
      name: t.name
    })),
    targetName: targets.length ? targets.map((t) => t.name).join(', ') : null
  };
}

function isWhisperActive(client) {
  return Array.isArray(client.whisperTargets)
    ? client.whisperTargets.length > 0
    : !!(client.whisperTargetClientId || client.whisperTargetCharacterId);
}

function isWhisperAllowed(speakerClient, listenerClient) {
  if (!isWhisperActive(speakerClient)) return true;
  // DMs already see every whisper in the chat projection; keep audio consistent.
  if (listenerClient.role === 'dm') return true;
  if (listenerClient.id === speakerClient.id) return true;
  const targets = Array.isArray(speakerClient.whisperTargets) && speakerClient.whisperTargets.length > 0
    ? speakerClient.whisperTargets
    : [{ clientId: speakerClient.whisperTargetClientId, characterId: speakerClient.whisperTargetCharacterId }];
  return targets.some((t) =>
    (t.clientId && listenerClient.id === t.clientId) ||
    (t.characterId && listenerClient.characterId === t.characterId)
  );
}

function canSeeMessage(msg, recipient) {
  if (!msg.isWhisper) return true;
  if (recipient.role === 'dm') return true;
  if (recipient.id === msg.senderClientId) return true;
  // Character ids are reusable. Granting access by senderCharacterId would let
  // a later player joining the same character read the previous session's
  // private whispers from history.
  // Bind history access to the sessions that were online when the whisper was
  // written. Character ids are reusable, so a later player taking the same
  // character must not inherit the previous session's private conversation.
  if (Array.isArray(msg.whisperTargetClientIds) && msg.whisperTargetClientIds.includes(recipient.id)) return true;
  if (msg.whisperTargetClientId && recipient.id === msg.whisperTargetClientId) return true;
  return false;
}

function buildFullStateSnapshot() {
  return {
    version: 1,
    exportedAt: Date.now(),
    languages: state.languages,
    characters: state.characters,
    messages
  };
}

/**
 * Projects a speaker's language state for a specific listener, hiding language identity
 * if the listener cannot understand it while preserving dspPreset for audio scrambling.
 * Handles Telepathy/Whisper isolation so non-target listeners are muted completely.
 */
function projectLanguageForListener(speakerClient, listenerClient) {
  const lang = getLanguageById(speakerClient.activeLanguageId) || getLanguageById('common');
  const whisperOn = isWhisperActive(speakerClient);
  const whisperAllowed = isWhisperAllowed(speakerClient, listenerClient);

  if (whisperOn && !whisperAllowed) {
    return {
      languageId: 'whisper',
      languageName: 'Secret whisper',
      languageIcon: '~',
      languageColor: '#64748b',
      scriptStyle: lang.scriptStyle,
      understood: false,
      canReplyInLanguage: false,
      isWhisperToMe: false,
      mutedByWhisper: true,
      dspPreset: lang.dspPreset
    };
  }

  const listenerChar = getClientCharacter(listenerClient);
  const understood = canUnderstand(listenerClient.role, listenerChar, lang.id);
  const canReplyInLanguage = canSpeak(listenerClient.role, listenerChar, lang.id);

  if (understood) {
    return {
      languageId: lang.id,
      languageName: lang.name,
      languageIcon: lang.icon,
      languageColor: lang.color,
      scriptStyle: lang.scriptStyle,
      understood: true,
      canReplyInLanguage,
      isWhisperToMe: whisperOn && whisperAllowed,
      mutedByWhisper: false,
      dspPreset: lang.dspPreset
    };
  }

  return {
    languageId: 'unknown',
    languageName: 'Unknown language',
    languageIcon: '?',
    languageColor: '#64748b',
    scriptStyle: lang.scriptStyle,
    understood: false,
    canReplyInLanguage: false,
    isWhisperToMe: whisperOn && whisperAllowed,
    mutedByWhisper: false,
    dspPreset: lang.dspPreset
  };
}

function buildPeerSummaryForListener(peerClient, listenerClient) {
  const char = getClientCharacter(peerClient);
  const projected = projectLanguageForListener(peerClient, listenerClient);
  return {
    clientId: peerClient.id,
    role: peerClient.role,
    characterId: peerClient.characterId || null,
    displayName: peerClient.role === 'dm' ? 'Game Master (GM)' : (char ? char.name : 'Player'),
    title: peerClient.role === 'dm' ? 'Game Master' : (char ? char.title : ''),
    icon: peerClient.role === 'dm' ? '♔' : (char ? char.icon : '❖'),
    avatarColor: peerClient.role === 'dm' ? '#c89d54' : (char ? char.avatarColor : '#6366f1'),
    isSpeaking: !!peerClient.isSpeaking,
    speakingLevel: peerClient.speakingLevel || 0,
    ...projected
  };
}

function projectMessageForListener(msg, listenerClient) {
  const listenerChar = getClientCharacter(listenerClient);
  const lang = getLanguageById(msg.languageId) || getLanguageById('common');
  const nativeUnderstood = canUnderstand(listenerClient.role, listenerChar, lang.id);

  // Check manual reveal percentage from DM (for specific character or 'ALL')
  let revealPercent = 0;
  if (nativeUnderstood || msg.translatedForParty) {
    revealPercent = 100;
  } else if (listenerChar && msg.revealMap) {
    const charPercent = msg.revealMap[listenerChar.id] || 0;
    const allPercent = msg.revealMap.ALL || 0;
    revealPercent = Math.max(charPercent, allPercent);
  }

  const isFullyRevealed = revealPercent >= 100;
  const isPartiallyRevealed = revealPercent > 0 && revealPercent < 100;
  const visibleText = isFullyRevealed
    ? msg.text
    : translateToRunes(msg.text, lang.scriptStyle, revealPercent, msg.seed);

  // Language name is hidden unless listener natively understands it, it was translated, or fully deciphered
  const showLanguageName = nativeUnderstood || msg.translatedForParty || revealPercent >= 100;

  const base = {
    id: msg.id,
    senderClientId: msg.senderClientId,
    senderCharacterId: msg.senderCharacterId,
    senderName: msg.senderName,
    senderIcon: msg.senderIcon,
    senderColor: msg.senderColor,
    isHandout: !!msg.isHandout,
    title: msg.title || null,
    timestamp: msg.timestamp,
    languageId: showLanguageName ? lang.id : 'unknown',
    languageName: showLanguageName ? lang.name : 'Unknown language',
    languageIcon: showLanguageName ? lang.icon : '?',
    languageColor: showLanguageName ? lang.color : '#64748b',
    scriptStyle: lang.scriptStyle,
    understood: isFullyRevealed,
    nativeUnderstood,
    partiallyDeciphered: isPartiallyRevealed,
    revealPercent,
    translatedForParty: !!msg.translatedForParty,
    translatedBy: msg.translatedBy || null,
    isWhisper: !!msg.isWhisper,
    whisperTargetName: msg.whisperTargetName || null,
    text: visibleText
  };

  if (listenerClient.role === 'dm') {
    base.revealMap = { ...(msg.revealMap || {}) };
    base.originalLanguageId = lang.id;
    base.originalLanguageName = lang.name;
  }

  return base;
}

function sendJson(ws, payload) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify(payload));
  } catch (err) {
    console.warn('[ws] send failed:', err.message);
  }
}

/**
 * Forwards one decoded relay frame to every allowed target. Protocol-2 clients
 * receive the original binary frame unchanged; legacy clients receive the old
 * base64 JSON envelope so a cached client bundle keeps working during rollout.
 */
function forwardRelayFrame(sender, frame, rawFrame) {
  const allowed = new Set(frame.targetIds);
  let delivered = 0;
  for (const target of clients.values()) {
    if (!allowed.has(target.id) || !target.joined || target.id === sender.id) continue;
    if (!isWhisperAllowed(sender, target)) continue;
    if (target.ws.readyState !== WebSocket.OPEN) continue;

    try {
      if (target.relayProtocol === 2) {
        target.ws.send(rawFrame, { binary: true });
      } else {
        sendJson(target.ws, {
          type: 'AUDIO_RELAY_CHUNK',
          fromClientId: sender.id,
          pcmBase64: Buffer.from(frame.pcmBytes).toString('base64'),
          sampleRate: frame.sampleRate
        });
      }
      delivered++;
    } catch (err) {
      stats.droppedAudioChunks++;
    }
  }
  return delivered;
}

function broadcastStateSync(options = {}) {
  const includeMessages = options.includeMessages !== false;
  for (const client of clients.values()) {
    if (!client.joined) continue;
    const char = getClientCharacter(client);

    // Ensure client's activeLanguageId is still speakable by them
    if (!canSpeak(client.role, char, client.activeLanguageId)) {
      client.activeLanguageId = 'common';
    }

    const peers = [];
    for (const other of clients.values()) {
      if (other.joined && other.id !== client.id) {
        peers.push(buildPeerSummaryForListener(other, client));
      }
    }

    const payload = {
      type: 'STATE_SYNC',
      character: char,
      activeLanguageId: client.activeLanguageId,
      languages: getSpeakableLanguagesForClient(client),
      characters: buildCharactersForClient(client),
      peers
    };
    if (includeMessages) {
      payload.messages = messages.filter((m) => canSeeMessage(m, client)).map((m) => projectMessageForListener(m, client));
    }
    if (client.role === 'dm') {
      payload.fullStateSnapshot = buildFullStateSnapshot();
    }
    sendJson(client.ws, payload);
  }
}

function broadcastPeerLanguageUpdate(speakerClient) {
  for (const listener of clients.values()) {
    if (!listener.joined || listener.id === speakerClient.id) continue;
    const projected = projectLanguageForListener(speakerClient, listener);
    sendJson(listener.ws, {
      type: 'PEER_LANGUAGE_UPDATE',
      clientId: speakerClient.id,
      ...projected
    });
  }
}

const DEFAULT_STUN_URLS = [
  'stun:stun.l.google.com:19302',
  'stun:stun1.l.google.com:19302',
  'stun:stun.cloudflare.com:3478'
];
// The old openrelay.metered.ca host now resolves to black-hole addresses. The
// current Open Relay endpoint uses coturn-style shared-secret auth, so generate
// short-lived browser credentials instead of shipping a fixed public password.
// Operators can still override everything with TURN_URL(S)/USERNAME/CREDENTIAL.
const DEFAULT_TURN_HOST = 'staticauth.openrelay.metered.ca';
const DEFAULT_TURN_SECRET = 'openrelayprojectsecret';
const DEFAULT_TURN_URLS = [
  `turn:${DEFAULT_TURN_HOST}:80`,
  `turn:${DEFAULT_TURN_HOST}:80?transport=tcp`,
  `turn:${DEFAULT_TURN_HOST}:443?transport=tcp`,
  `turns:${DEFAULT_TURN_HOST}:443?transport=tcp`
];

function openRelayCredentials() {
  const secret = process.env.TURN_SHARED_SECRET || DEFAULT_TURN_SECRET;
  const expiresAt = Math.floor(Date.now() / 1000) + 6 * 60 * 60;
  const username = `${expiresAt}:feria`;
  const credential = crypto.createHmac('sha1', secret).update(username).digest('base64');
  return { username, credential };
}

function parseIceUrls(value, fallback) {
  const raw = typeof value === 'string' && value.trim() ? value : fallback;
  return String(raw)
    .split(',')
    .map((url) => url.trim())
    .filter((url) => /^(stuns?|turns?):/i.test(url) && url.length <= 512)
    .slice(0, 16);
}

const CF_TURN_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const CF_TURN_TTL_SEC = 86400;
const cfTurnCache = { iceServers: null, expiresAt: 0, inFlight: null };

function normalizeCloudflareIceServers(raw) {
  const list = Array.isArray(raw) ? raw : (raw && typeof raw === 'object' ? [raw] : []);
  return list
    .filter((entry) => entry && typeof entry === 'object' && entry.urls &&
      (typeof entry.urls === 'string' || (Array.isArray(entry.urls) && entry.urls.length > 0)))
    .map((entry) => {
      const out = { urls: entry.urls };
      if (typeof entry.username === 'string' && entry.username) out.username = entry.username;
      if (typeof entry.credential === 'string' && entry.credential) out.credential = entry.credential;
      return out;
    });
}

async function fetchCloudflareTurnServers(keyId, apiToken) {
  const now = Date.now();
  if (cfTurnCache.iceServers && now < cfTurnCache.expiresAt) {
    return cfTurnCache.iceServers;
  }
  if (cfTurnCache.inFlight) {
    return cfTurnCache.inFlight;
  }

  const baseUrl = String(process.env.CF_TURN_API_URL || 'https://rtc.live.cloudflare.com/v1/turn/keys').replace(/\/+$/, '');
  const endpoint = `${baseUrl}/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`;

  cfTurnCache.inFlight = (async () => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 4000);
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ ttl: CF_TURN_TTL_SEC }),
        signal: controller.signal
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data = await res.json();
      const servers = normalizeCloudflareIceServers(data?.iceServers);
      if (!servers.length) {
        throw new Error('Empty iceServers in Cloudflare response');
      }
      cfTurnCache.iceServers = servers;
      cfTurnCache.expiresAt = Date.now() + CF_TURN_CACHE_TTL_MS;
      return servers;
    } finally {
      clearTimeout(timeout);
      cfTurnCache.inFlight = null;
    }
  })();

  return cfTurnCache.inFlight;
}

function buildRtcConfig() {
  const stunUrls = parseIceUrls(process.env.STUN_URLS, DEFAULT_STUN_URLS.join(','));
  const customTurn = process.env.TURN_URL || process.env.TURN_URLS;
  const turnUrls = parseIceUrls(customTurn, DEFAULT_TURN_URLS.join(','));
  const iceServers = stunUrls.map((urls) => ({ urls }));
  if (turnUrls.length) {
    // Default OpenRelay uses coturn static-auth and needs generated credentials.
    // A custom TURN may be no-auth, so never advertise empty username/credential
    // fields unless the operator actually provided them.
    const auth = customTurn
      ? {
          ...(process.env.TURN_USERNAME ? { username: String(process.env.TURN_USERNAME).slice(0, 256) } : {}),
          ...(process.env.TURN_CREDENTIAL ? { credential: String(process.env.TURN_CREDENTIAL).slice(0, 512) } : {})
        }
      : openRelayCredentials();
    iceServers.push({ urls: turnUrls, ...auth });
  }
  return { iceServers };
}

async function resolveRtcConfig() {
  const customTurn = process.env.TURN_URL || process.env.TURN_URLS;
  if (customTurn) {
    return buildRtcConfig();
  }

  const cfKeyId = String(process.env.CF_TURN_KEY_ID || process.env.CLOUDFLARE_TURN_KEY_ID || '').trim();
  const cfToken = String(process.env.CF_TURN_API_TOKEN || process.env.CLOUDFLARE_TURN_API_TOKEN || '').trim();
  if (!cfKeyId || !cfToken) {
    return buildRtcConfig();
  }

  const stunUrls = parseIceUrls(process.env.STUN_URLS, DEFAULT_STUN_URLS.join(','));
  try {
    const cfServers = await fetchCloudflareTurnServers(cfKeyId, cfToken);
    const presentUrls = new Set();
    for (const entry of cfServers) {
      const urls = Array.isArray(entry.urls) ? entry.urls : [entry.urls];
      for (const u of urls) presentUrls.add(u);
    }
    const extraStun = stunUrls.filter((u) => !presentUrls.has(u)).map((urls) => ({ urls }));
    return { iceServers: [...extraStun, ...cfServers] };
  } catch (err) {
    console.warn('[rtc-config] Cloudflare TURN fetch failed:', err.message);
    return buildRtcConfig();
  }
}

const app = express();
// One trusted proxy hop in front of Render; X-Forwarded-For alone is untrusted.
app.set('trust proxy', 1);
app.use(express.json({ limit: '256kb' }));
app.use('/api', (_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});
const PUBLIC_DIR = path.resolve(__dirname, 'public');
const COMPRESSIBLE_MIME = {
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8'
};
const compressedAssetCache = new Map();

app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  if (req.path.startsWith('/api/')) return next();
  const relPath = req.path === '/' ? 'index.html' : req.path.replace(/^\/+/, '');
  const ext = path.extname(relPath).toLowerCase();
  const mime = COMPRESSIBLE_MIME[ext];
  if (!mime) return next();

  const resolved = path.resolve(PUBLIC_DIR, relPath);
  if (resolved !== PUBLIC_DIR && !resolved.startsWith(PUBLIC_DIR + path.sep)) return next();

  fs.stat(resolved, (statErr, stat) => {
    if (statErr || !stat.isFile()) return next();
    const isVendor = relPath.startsWith('vendor/');
    res.set('Cache-Control', isVendor ? 'public, max-age=31536000, immutable' : 'public, max-age=0, must-revalidate');
    res.set('Vary', 'Accept-Encoding');

    const accept = String(req.headers['accept-encoding'] || '');
    const encoding = /\bbr\b/i.test(accept) ? 'br' : (/\bgzip\b/i.test(accept) ? 'gzip' : null);
    if (!encoding) return next();

    const cacheKey = `${resolved}:${stat.mtimeMs}:${encoding}`;
    const cached = compressedAssetCache.get(cacheKey);
    const sendCompressed = (buf) => {
      res.set('Content-Type', mime);
      res.set('Content-Encoding', encoding);
      res.set('Content-Length', String(buf.length));
      if (req.method === 'HEAD') return res.status(200).end();
      return res.status(200).send(buf);
    };
    if (cached) return sendCompressed(cached);

    fs.readFile(resolved, (readErr, raw) => {
      if (readErr) return next();
      const compressFn = encoding === 'br'
        ? (buf, cb) => zlib.brotliCompress(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } }, cb)
        : (buf, cb) => zlib.gzip(buf, { level: 6 }, cb);
      compressFn(raw, (compErr, compressed) => {
        if (compErr) return next();
        if (compressedAssetCache.size >= 32) {
          compressedAssetCache.delete(compressedAssetCache.keys().next().value);
        }
        compressedAssetCache.set(cacheKey, compressed);
        sendCompressed(compressed);
      });
    });
  });
});

app.use(express.static(PUBLIC_DIR));

app.get('/api/health', (_req, res) => {
  const info = store.status();
  const unhealthy = info.degraded || (info.kvConfigured && (!info.lastSyncAt || !!info.lastSaveError));
  res.status(unhealthy ? 503 : 200).json({
    status: unhealthy ? 'degraded' : 'ok',
    uptime: process.uptime(),
    clients: clients.size,
    ...info,
    buildId: BUILD_ID,
    rejectedMessages: stats.rejectedMessages,
    droppedAudioChunks: stats.droppedAudioChunks
  });
});

app.get('/api/rtc-config', async (_req, res) => {
  try {
    res.json(await resolveRtcConfig());
  } catch (err) {
    console.warn('[rtc-config] unexpected error:', err.message);
    res.json(buildRtcConfig());
  }
});

app.post('/api/export-state', (req, res) => {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  // Share one bucket with WebSocket DM joins so switching transports cannot
  // reset the brute-force budget.
  const bucket = `pin:${ip}`;
  if (!rateLimits.pin.consume(bucket)) {
    res.status(429).json({ error: 'Too many attempts' });
    return;
  }
  const expectedPin = DM_PIN || String(state.dmPin);
  if (String(req.body?.pin || '') !== String(expectedPin)) {
    res.status(403).json({ error: 'Invalid DM PIN' });
    return;
  }
  rateLimits.pin.reset(bucket);
  res.json(buildFullStateSnapshot());
});

app.get('/api/lobby', (_req, res) => {
  const onlineCharIds = new Set();
  let dmOnline = false;
  for (const c of clients.values()) {
    if (!c.joined) continue;
    if (c.role === 'dm') dmOnline = true;
    if (c.characterId) onlineCharIds.add(c.characterId);
  }

  res.json({
    dmOnline,
    buildId: BUILD_ID,
    // Never advertise the seed PIN on a deployment with a configured secret.
    defaultPin: DM_PIN ? null : String(state.dmPin || ''),
    characters: state.characters.map((c) => ({
      id: c.id,
      name: c.name,
      title: c.title,
      icon: c.icon,
      avatarColor: c.avatarColor,
      online: onlineCharIds.has(c.id)
    }))
  });
});

// Malformed JSON must not leak a development stack trace on a public service.
app.use((err, _req, res, _next) => {
  console.error('[http] request error:', err.message);
  if (!res.headersSent) res.status(400).json({ error: 'Invalid request' });
});

const server = http.createServer(app);
const wss = new WebSocketServer({
  server,
  maxPayload: 64 * 1024,
  perMessageDeflate: false,
  verifyClient: (info, done) => {
    // Non-browser clients (tests, scripts) send no Origin and stay allowed.
    const origin = info.req.headers.origin;
    if (!origin) return done(true);
    const host = info.req.headers.host;
    if (!host) return done(false);
    try {
      const url = new URL(origin);
      const forwardedProto = String(info.req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
      const expectedProto = forwardedProto || (info.req.socket.encrypted ? 'https' : 'http');
      // Tunnels may rewrite Host; browsers cannot set X-Forwarded-Host themselves.
      const forwardedHost = String(info.req.headers['x-forwarded-host'] || '').split(',')[0].trim();
      const allowedHosts = [host, forwardedHost].filter(Boolean);
      done(allowedHosts.includes(url.host) && url.protocol === `${expectedProto}:`);
    } catch {
      done(false);
    }
  }
});
wss.on('error', (err) => console.error('[ws] server error:', err.message));

function rateBucketForType(type) {
  if (type === 'CHAT_MESSAGE') return 'chat';
  if (type === 'SPEAKING_STATE') return 'speaking';
  if (type === 'AUDIO_RELAY_CHUNK') return 'relay';
  if (type === 'WEBRTC_OFFER' || type === 'WEBRTC_ANSWER' || type === 'WEBRTC_ICE') return 'signaling';
  if (type === 'REVEAL_MESSAGE' || type === 'TRANSLATE_FOR_PARTY' || type === 'DELETE_MESSAGE' ||
      type === 'CLEAR_CHAT' || type.startsWith('DM_')) return 'mutation';
  return null;
}

// Buckets are keyed on the trusted proxy IP plus the joined identity so a
// reconnect cannot refresh an abuser's budget (and one household does not share
// a single audio bucket with every other visitor).
function rateKey(client, bucket) {
  if (bucket === 'relay') return `${client.id}:relay`;
  return `${client.ip}:${client.characterId || client.role || 'anon'}:${bucket}`;
}

function disconnectClient(targetClient, closeWs = true) {
  if (!targetClient) return;
  const wasJoined = targetClient.joined;
  targetClient.joined = false;
  if (targetClient.joinTimer) {
    clearTimeout(targetClient.joinTimer);
    targetClient.joinTimer = null;
  }
  clients.delete(targetClient.id);

  if (wasJoined) {
    for (const other of clients.values()) {
      if (!other.joined) continue;
      if (Array.isArray(other.whisperTargets) && other.whisperTargets.length > 0) {
        const remaining = other.whisperTargets.filter((t) =>
          t.clientId !== targetClient.id &&
          (!targetClient.characterId || t.characterId !== targetClient.characterId)
        );
        if (remaining.length !== other.whisperTargets.length) {
          other.whisperTargets = remaining;
          syncClientWhisperFields(other);
          sendJson(other.ws, {
            type: 'SELF_WHISPER_UPDATED',
            ...buildWhisperPayload(other)
          });
          broadcastPeerLanguageUpdate(other);
        }
      }
      sendJson(other.ws, { type: 'PEER_LEFT', clientId: targetClient.id });
    }
  }

  if (closeWs && targetClient.ws) {
    try {
      if (targetClient.ws.readyState === WebSocket.OPEN || targetClient.ws.readyState === WebSocket.CONNECTING) {
        targetClient.ws.close(4000, 'Session closed or replaced');
      }
    } catch {}
  }
}

/** Drops sessions/whisper targets that no longer exist after a DM state edit. */
function pruneStaleSessions() {
  const validCharIds = new Set(state.characters.map((c) => c.id));
  for (const client of [...clients.values()]) {
    if (client.joined && client.role === 'player' && client.characterId &&
        !validCharIds.has(client.characterId)) {
      disconnectClient(client, true);
    }
  }
  const joinedIds = new Set([...clients.values()]
    .filter((c) => c.joined).map((c) => c.id));
  for (const client of clients.values()) {
    if (!client.joined || !Array.isArray(client.whisperTargets) || client.whisperTargets.length === 0) continue;
    const remaining = client.whisperTargets.filter((t) =>
      (!t.clientId || joinedIds.has(t.clientId)) &&
      (!t.characterId || validCharIds.has(t.characterId))
    );
    if (remaining.length === client.whisperTargets.length) continue;
    client.whisperTargets = remaining;
    syncClientWhisperFields(client);
    sendJson(client.ws, {
      type: 'SELF_WHISPER_UPDATED',
      ...buildWhisperPayload(client)
    });
    broadcastPeerLanguageUpdate(client);
  }
}

/** Failed JOINs must not leave unjoined sockets occupying per-IP connection slots. */
function armJoinWatchdog(client) {
  if (client.joined || client.joinTimer) return;
  client.joined = false;
  client.joinTimer = setTimeout(() => {
    if (!client.joined && !shuttingDown) {
      try { client.ws.terminate(); } catch {}
      disconnectClient(client, false);
    }
  }, JOIN_TIMEOUT_MS);
  client.joinTimer.unref?.();
}

wss.on('connection', (ws, req) => {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  let connectionsFromIp = 0;
  for (const existing of clients.values()) {
    if (existing.ip === ip) connectionsFromIp++;
  }
  if (connectionsFromIp >= MAX_CONNECTIONS_PER_IP) {
    try { ws.close(1008, 'Too many connections'); } catch {}
    return;
  }
  const clientId = crypto.randomUUID();
  const client = {
    id: clientId,
    ws,
    ip,
    isAlive: true,
    joined: false,
    role: 'player',
    characterId: null,
    activeLanguageId: 'common',
    whisperTargets: [],
    whisperTargetClientId: null,
    whisperTargetCharacterId: null,
    isSpeaking: false,
    speakingLevel: 0,
    lastSpeakingForwardAt: 0,
    relayProtocol: 1
  };
  clients.set(clientId, client);
  armJoinWatchdog(client);

  ws.on('error', (err) => {
    console.warn('[ws] connection error:', err.message);
  });

  ws.on('pong', () => {
    client.isAlive = true;
  });

  ws.on('message', (rawData, isBinary) => {
    // Binary frames are compact PCM relay packets (see public/js/audio-protocol.js).
    if (isBinary || (Buffer.isBuffer(rawData) && rawData.length > 0 && rawData[0] === 1)) {
      try {
        const frame = decodeRelayFrame(rawData);
        if (!client.joined) return;
        const cost = frame.pcmBytes.length;
        if (!rateLimits.relay.consume(rateKey(client, 'relay'), cost)) {
          stats.droppedAudioChunks++;
          return;
        }
        // The sender is authenticated from the socket, never trusted from the frame.
        // Re-encoding is only needed if a client tried to spoof the sender field.
        const outbound = frame.senderId === client.id
          ? rawData
          : Buffer.from(encodeRelayFrame({
            senderId: client.id,
            targetIds: frame.targetIds,
            sampleRate: frame.sampleRate,
            sequence: frame.sequence,
            pcm: frame.pcm
          }));
        frame.senderId = client.id;
        forwardRelayFrame(client, frame, outbound);
      } catch (err) {
        stats.rejectedMessages++;
      }
      return;
    }

    let data;
    try {
      data = JSON.parse(rawData.toString());
    } catch {
      stats.rejectedMessages++;
      return;
    }

    const error = validateWsMessage(data);
    if (error) {
      stats.rejectedMessages++;
      if (data && (data.type === 'CHAT_MESSAGE' ||
          (typeof data.type === 'string' && data.type.startsWith('DM_')))) {
        sendJson(ws, { type: 'ERROR', error });
      }
      return;
    }

    const bucket = rateBucketForType(data.type);
    if (bucket) {
      const cost = data.type === 'AUDIO_RELAY_CHUNK' ? data.pcmBase64.length : 1;
      if (!rateLimits[bucket].consume(rateKey(client, bucket), cost)) {
        stats.rejectedMessages++;
        if (bucket === 'chat' || bucket === 'mutation') {
          sendJson(ws, { type: 'ERROR', error: 'Too many actions, please wait.' });
        }
        return;
      }
    }

    try {
      handleMessage(client, data);
    } catch (err) {
      console.error('[ws] handler error:', err.message);
    }
  });

  ws.on('close', () => {
    disconnectClient(client, false);
  });
});

// 20-second heartbeat ping to purge stale/ghost WebSocket connections behind proxies
const heartbeatTimer = setInterval(() => {
  for (const client of [...clients.values()]) {
    if (client.isAlive === false) {
      try { client.ws.terminate(); } catch {}
      disconnectClient(client, false);
      continue;
    }
    client.isAlive = false;
    try {
      if (client.ws.readyState === WebSocket.OPEN) {
        client.ws.ping();
      }
    } catch {}
  }
  for (const limiter of Object.values(rateLimits)) limiter.prune();
  // Health must be able to recover after a transient KV/local write failure even
  // if no player sends another mutation. Retries remain ownership-guarded.
  if (!shuttingDown && store.status().lastSaveError) {
    store.scheduleSave(() => buildFullStateSnapshot());
  }
}, 20000);
heartbeatTimer.unref();

function handleMessage(client, data) {
  switch (data.type) {
    case 'LEAVE': {
      disconnectClient(client, true);
      break;
    }

    case 'JOIN': {
      const role = data.role === 'dm' ? 'dm' : 'player';
      // LEAVE removes the record; a same-socket JOIN must restore it or the
      // client can mutate state while being invisible to every broadcast.
      clients.set(client.id, client);
      // Only a successful JOIN disarms the watchdog. Re-arm it after LEAVE,
      // where disconnectClient() removed the original timer.
      armJoinWatchdog(client);
      client.whisperTargets = [];
      client.whisperTargetClientId = null;
      client.whisperTargetCharacterId = null;
      client.isSpeaking = false;
      client.speakingLevel = 0;
      client.relayProtocol = data.relayProtocol === 2 ? 2 : 1;
      if (role === 'dm') {
        const expectedPin = DM_PIN || String(state.dmPin);
        const pinBucket = `pin:${client.ip}`;
        if (!rateLimits.pin.consume(pinBucket)) {
          sendJson(client.ws, { type: 'JOIN_ERROR', error: 'Too many login attempts. Please try again later.' });
          return;
        }
        if (String(data.pin || '') !== String(expectedPin)) {
          sendJson(client.ws, { type: 'JOIN_ERROR', error: 'Invalid GM PIN.' });
          return;
        }
        rateLimits.pin.reset(pinBucket);
        // Evict any existing ghost/duplicate DM sessions cleanly
        for (const other of [...clients.values()]) {
          if (other.id !== client.id && other.joined && other.role === 'dm') {
            disconnectClient(other, true);
          }
        }
        client.role = 'dm';
        client.characterId = null;
      } else {
        const char = getCharacterById(data.characterId);
        if (!char) {
          sendJson(client.ws, { type: 'JOIN_ERROR', error: 'Character not found.' });
          return;
        }
        // Evict any existing ghost/duplicate sessions for the same character
        for (const other of [...clients.values()]) {
          if (other.id !== client.id && other.joined && other.characterId === char.id) {
            disconnectClient(other, true);
          }
        }
        client.role = 'player';
        client.characterId = char.id;
        client.activeLanguageId = char.forcedLanguage && canSpeak('player', char, char.forcedLanguage)
          ? char.forcedLanguage
          : 'common';
      }

      client.joined = true;
      if (client.joinTimer) {
        clearTimeout(client.joinTimer);
        client.joinTimer = null;
      }
      const myChar = getClientCharacter(client);

      const peers = [];
      for (const other of clients.values()) {
        if (other.joined && other.id !== client.id) {
          peers.push(buildPeerSummaryForListener(other, client));
          sendJson(other.ws, {
            type: 'PEER_JOINED',
            peer: buildPeerSummaryForListener(client, other)
          });
        }
      }

      const joinPayload = {
        type: 'JOIN_SUCCESS',
        clientId: client.id,
        role: client.role,
        character: myChar,
        activeLanguageId: client.activeLanguageId,
        languages: getSpeakableLanguagesForClient(client),
        characters: buildCharactersForClient(client),
        peers,
        messages: messages.filter((m) => canSeeMessage(m, client)).map((m) => projectMessageForListener(m, client))
      };
      if (client.role === 'dm') {
        joinPayload.fullStateSnapshot = buildFullStateSnapshot();
      }
      sendJson(client.ws, joinPayload);
      break;
    }

    case 'ACTIVE_LANGUAGE_CHANGE': {
      if (!client.joined) return;
      const lang = getLanguageById(data.languageId);
      if (!lang) return;
      const char = getClientCharacter(client);
      if (!canSpeak(client.role, char, lang.id)) {
        sendJson(client.ws, {
          type: 'ERROR',
          error: 'Your character cannot speak this language.'
        });
        return;
      }
      client.activeLanguageId = lang.id;
      sendJson(client.ws, {
        type: 'SELF_LANGUAGE_UPDATED',
        languageId: lang.id
      });
      broadcastPeerLanguageUpdate(client);
      break;
    }

    case 'SPEAKING_STATE': {
      if (!client.joined) return;
      const wasSpeaking = client.isSpeaking;
      client.isSpeaking = !!data.isSpeaking;
      client.speakingLevel = Math.max(0, Math.min(1, Number(data.level) || 0));
      const now = Date.now();
      if (!wasSpeaking && !client.isSpeaking) return;
      if (client.isSpeaking === wasSpeaking && now - client.lastSpeakingForwardAt < 100) return;
      client.lastSpeakingForwardAt = now;
      for (const other of clients.values()) {
        if (other.joined && other.id !== client.id && isWhisperAllowed(client, other)) {
          sendJson(other.ws, {
            type: 'PEER_SPEAKING_UPDATE',
            clientId: client.id,
            isSpeaking: client.isSpeaking,
            speakingLevel: client.speakingLevel
          });
        }
      }
      break;
    }

    case 'SET_WHISPER_TARGET': {
      if (!client.joined) return;
      const hasArrays = Array.isArray(data.targetClientIds) || Array.isArray(data.targetCharacterIds);
      const rawClientIds = hasArrays
        ? (Array.isArray(data.targetClientIds) ? data.targetClientIds : [])
        : (data.targetClientId ? [data.targetClientId] : []);
      const rawCharIds = hasArrays
        ? (Array.isArray(data.targetCharacterIds) ? data.targetCharacterIds : [])
        : (data.targetCharacterId ? [data.targetCharacterId] : []);

      const resolved = [];
      const seenKeys = new Set();
      const maxLen = Math.max(rawClientIds.length, rawCharIds.length);
      for (let i = 0; i < maxLen; i++) {
        const reqClientId = rawClientIds[i] || null;
        const reqCharId = rawCharIds[i] || null;
        if (!reqClientId && !reqCharId) continue;

        const targetPeer = reqClientId ? clients.get(reqClientId) : null;
        if (targetPeer && targetPeer.id === client.id) continue;
        const targetChar = reqCharId
          ? getCharacterById(reqCharId)
          : (targetPeer ? getClientCharacter(targetPeer) : null);

        const resolvedClientId = targetPeer ? targetPeer.id : reqClientId;
        const resolvedCharId = targetChar ? targetChar.id : reqCharId;
        const dedupeKey = resolvedClientId ? `c:${resolvedClientId}` : `ch:${resolvedCharId}`;
        if (seenKeys.has(dedupeKey)) continue;
        seenKeys.add(dedupeKey);

        const targetName = targetPeer?.role === 'dm'
          ? 'Game Master (GM)'
          : (targetChar ? targetChar.name : 'Selected player');

        resolved.push({
          clientId: resolvedClientId,
          characterId: resolvedCharId,
          name: targetName
        });
      }

      client.whisperTargets = resolved;
      syncClientWhisperFields(client);

      sendJson(client.ws, {
        type: 'SELF_WHISPER_UPDATED',
        ...buildWhisperPayload(client)
      });
      broadcastPeerLanguageUpdate(client);
      break;
    }

    case 'CHAT_MESSAGE': {
      if (!client.joined) return;
      const rawText = String(data.text || '').trim();
      if (!rawText) return;

      const char = getClientCharacter(client);
      const requestedLangId = data.languageId || client.activeLanguageId || 'common';
      const langId = canSpeak(client.role, char, requestedLangId) ? requestedLangId : 'common';

      const targets = Array.isArray(client.whisperTargets) ? client.whisperTargets : [];
      const wClientId = client.whisperTargetClientId || null;
      const wCharId = client.whisperTargetCharacterId || null;
      // Snapshot the concrete sessions allowed to read this whisper. A character
      // target is resolved to the players currently playing it, never to a
      // future player who happens to reuse the same character id.
      const wClientIds = new Set();
      for (const t of targets) {
        if (t.clientId) wClientIds.add(t.clientId);
        if (t.characterId) {
          for (const peer of clients.values()) {
            if (peer.joined && peer.characterId === t.characterId) wClientIds.add(peer.id);
          }
        }
      }
      const isWhisper = targets.length > 0;
      const whisperTargetName = isWhisper
        ? targets.map((t) => t.name || 'Recipient').join(', ')
        : null;

      const msg = {
        id: crypto.randomUUID(),
        senderClientId: client.id,
        senderCharacterId: char ? char.id : null,
        senderName: client.role === 'dm' ? 'Game Master (GM)' : (char ? char.name : 'Player'),
        senderIcon: client.role === 'dm' ? '♔' : (char ? char.icon : '❖'),
        senderColor: client.role === 'dm' ? '#c89d54' : (char ? char.avatarColor : '#6366f1'),
        languageId: langId,
        text: rawText,
        isHandout: !!data.isHandout && client.role === 'dm',
        title: data.title ? String(data.title).trim() : null,
        timestamp: Date.now(),
        seed: Math.floor(Math.random() * 1000000) + 1,
        revealMap: Object.create(null),
        translatedForParty: false,
        translatedBy: null,
        isWhisper,
        whisperTargetClientId: wClientId,
        whisperTargetClientIds: [...wClientIds],
        whisperTargetCharacterId: wCharId,
        whisperTargetName
      };

      messages.push(msg);
      if (messages.length > MAX_MESSAGES) {
        messages.shift();
      }
      saveState();

      for (const recipient of clients.values()) {
        if (recipient.joined && canSeeMessage(msg, recipient)) {
          sendJson(recipient.ws, {
            type: 'CHAT_MESSAGE_NEW',
            message: projectMessageForListener(msg, recipient)
          });
        }
      }
      break;
    }

    case 'REVEAL_MESSAGE': {
      if (!client.joined || client.role !== 'dm') return;
      const msg = messages.find((m) => m.id === data.messageId);
      if (!msg) return;

      const targetCharId = data.characterId || 'ALL';
      if (targetCharId !== 'ALL' && !getCharacterById(targetCharId)) return;
      const percent = Number(data.percent);
      msg.revealMap[targetCharId] = percent;
      saveState();

      for (const recipient of clients.values()) {
        if (recipient.joined && canSeeMessage(msg, recipient)) {
          sendJson(recipient.ws, {
            type: 'CHAT_MESSAGE_UPDATED',
            message: projectMessageForListener(msg, recipient)
          });
        }
      }
      break;
    }

    case 'TRANSLATE_FOR_PARTY': {
      if (!client.joined) return;
      const msg = messages.find((m) => m.id === data.messageId);
      if (!msg) return;

      const char = getClientCharacter(client);
      const allowed = canUnderstand(client.role, char, msg.languageId)
        || (char && (msg.revealMap[char.id] >= 100 || msg.revealMap.ALL >= 100));
      if (!allowed) return;

      msg.translatedForParty = true;
      msg.translatedBy = client.role === 'dm' ? 'Game Master (GM)' : (char ? char.name : 'Player');
      saveState();

      for (const recipient of clients.values()) {
        if (recipient.joined && canSeeMessage(msg, recipient)) {
          sendJson(recipient.ws, {
            type: 'CHAT_MESSAGE_UPDATED',
            message: projectMessageForListener(msg, recipient)
          });
        }
      }
      break;
    }

    case 'DELETE_MESSAGE': {
      if (!client.joined || client.role !== 'dm') return;
      const idx = messages.findIndex((m) => m.id === data.messageId);
      if (idx < 0) return;

      messages.splice(idx, 1);
      saveState();
      for (const recipient of clients.values()) {
        if (recipient.joined) {
          sendJson(recipient.ws, {
            type: 'CHAT_MESSAGE_DELETED',
            messageId: data.messageId
          });
        }
      }
      break;
    }

    case 'CLEAR_CHAT': {
      if (!client.joined || client.role !== 'dm') return;
      messages.length = 0;
      saveState();
      for (const recipient of clients.values()) {
        if (recipient.joined) {
          sendJson(recipient.ws, {
            type: 'CHAT_CLEARED'
          });
        }
      }
      break;
    }

    case 'DM_FORCE_DIALOGUE': {
      if (!client.joined || client.role !== 'dm') return;
      const targetChar = getCharacterById(data.characterId);
      if (!targetChar) return;

      const targetLangId = data.languageId ? data.languageId : 'common';
      const lang = getLanguageById(targetLangId);
      if (!lang) return;

      // Toggle off if already forced to this language
      const isClearing = data.languageId === null || (targetChar.forcedLanguage === targetLangId && targetLangId !== 'common');
      const finalLangId = isClearing ? 'common' : targetLangId;
      const finalLang = getLanguageById(finalLangId);

      // Switch DM to this language too so both speak it immediately
      client.activeLanguageId = finalLangId;
      sendJson(client.ws, {
        type: 'SELF_LANGUAGE_UPDATED',
        languageId: finalLangId
      });
      broadcastPeerLanguageUpdate(client);

      targetChar.forcedLanguage = isClearing ? null : finalLangId;
      saveState();

      // Switch connected client(s) playing targetChar if they can speak it (or force temporary dialogue)
      for (const peer of clients.values()) {
        if (peer.joined && peer.characterId === targetChar.id) {
          if (canSpeak('player', targetChar, finalLangId)) {
            peer.activeLanguageId = finalLangId;
            sendJson(peer.ws, {
              type: 'SELF_LANGUAGE_UPDATED',
              languageId: finalLangId
            });
            broadcastPeerLanguageUpdate(peer);
            sendJson(peer.ws, {
              type: 'FORCED_LANGUAGE_NOTICE',
              active: !isClearing,
              languageId: finalLang.id,
              languageName: finalLang.name,
              languageIcon: finalLang.icon,
              languageColor: finalLang.color
            });
          } else {
            sendJson(client.ws, {
              type: 'ERROR',
              error: `${targetChar.name} does not know "${finalLang.name}" to reply.`
            });
          }
        }
      }

      broadcastStateSync({ includeMessages: false });
      break;
    }

    case 'DM_RESET_FORCED_LANGUAGES': {
      if (!client.joined || client.role !== 'dm') return;
      state.characters.forEach((c) => {
        c.forcedLanguage = null;
      });
      saveState();
      for (const peer of clients.values()) {
        if (peer.joined) {
          peer.activeLanguageId = 'common';
          sendJson(peer.ws, { type: 'SELF_LANGUAGE_UPDATED', languageId: 'common' });
          broadcastPeerLanguageUpdate(peer);
        }
      }
      broadcastStateSync({ includeMessages: false });
      break;
    }

    case 'DM_TOGGLE_CHAR_LANGUAGE': {
      if (!client.joined || client.role !== 'dm') return;
      const char = getCharacterById(data.characterId);
      const lang = getLanguageById(data.languageId);
      if (!char || !lang || lang.id === 'common') return;

      if (!Array.isArray(char.languages)) char.languages = ['common'];
      const idx = char.languages.indexOf(lang.id);
      if (idx >= 0) {
        char.languages.splice(idx, 1);
      } else {
        char.languages.push(lang.id);
      }
      saveState();
      broadcastStateSync({ includeMessages: false });
      break;
    }

    case 'DM_SET_MAGIC_BUFF': {
      if (!client.joined || client.role !== 'dm') return;
      const char = getCharacterById(data.characterId);
      if (!char) return;
      if (data.buff !== 'comprehendLanguages' && data.buff !== 'tongues') return;

      char[data.buff] = !!data.value;
      saveState();
      broadcastStateSync({ includeMessages: false });
      break;
    }

    case 'DM_CREATE_LANGUAGE':
    case 'DM_UPDATE_LANGUAGE': {
      if (!client.joined || client.role !== 'dm') return;
      const payload = data.language || {};
      const name = String(payload.name || '').trim();
      if (!name) return;

      const sanitizedPreset = normalizeDspPreset(payload.dspPreset);
      const existing = payload.id ? getLanguageById(payload.id) : null;
      let targetLang = existing;

      if (existing) {
        existing.name = name;
        existing.category = ['standard', 'exotic', 'feria'].includes(payload.category) ? payload.category : existing.category;
        existing.color = safeColor(payload.color, existing.color);
        existing.icon = sanitizeGlyph(payload.icon, existing.id, existing.icon || '✦');
        existing.scriptStyle = Object.prototype.hasOwnProperty.call(SCRIPT_ALPHABETS, payload.scriptStyle)
          ? payload.scriptStyle
          : existing.scriptStyle;
        existing.dspPreset = sanitizedPreset;
      } else {
        if (state.languages.length >= MAX_LANGUAGES) {
          sendJson(client.ws, {
            type: 'ERROR',
            error: `Campaign language limit reached (${MAX_LANGUAGES}).`
          });
          return;
        }
        const newId = generateUniqueLanguageId(name);
        targetLang = {
          id: newId,
          name,
          category: ['standard', 'exotic', 'feria'].includes(payload.category) ? payload.category : 'feria',
          color: safeColor(payload.color, '#c084fc'),
          icon: sanitizeGlyph(payload.icon, newId, '✦'),
          scriptStyle: Object.prototype.hasOwnProperty.call(SCRIPT_ALPHABETS, payload.scriptStyle)
            ? payload.scriptStyle
            : 'ancient',
          dspPreset: sanitizedPreset
        };
        state.languages.push(targetLang);
      }

      if (Array.isArray(data.knownByCharacterIds) && targetLang.id !== 'common') {
        const knownSet = new Set(data.knownByCharacterIds);
        for (const char of state.characters) {
          if (!Array.isArray(char.languages)) char.languages = ['common'];
          const hasLang = char.languages.includes(targetLang.id);
          if (knownSet.has(char.id) && !hasLang) {
            char.languages.push(targetLang.id);
          } else if (!knownSet.has(char.id) && hasLang) {
            char.languages = char.languages.filter((id) => id !== targetLang.id);
          }
        }
      }

      saveState();
      broadcastStateSync({ includeMessages: false });
      sendJson(client.ws, {
        type: 'LANGUAGE_SAVED',
        action: existing ? 'updated' : 'created',
        languageId: targetLang.id,
        languageName: targetLang.name,
        storageMode: store.status().storageMode
      });
      break;
    }

    case 'DM_DELETE_LANGUAGE': {
      if (!client.joined || client.role !== 'dm') return;
      const langId = data.languageId;
      if (!langId || langId === 'common') return;
      const deletedName = getLanguageById(langId)?.name || langId;
      state.languages = state.languages.filter((l) => l.id !== langId);
      state.characters.forEach((c) => {
        if (Array.isArray(c.languages)) {
          c.languages = c.languages.filter((id) => id !== langId);
        }
        if (c.forcedLanguage === langId) c.forcedLanguage = null;
      });
      for (const peer of clients.values()) {
        if (peer.joined && peer.activeLanguageId === langId) {
          peer.activeLanguageId = 'common';
          sendJson(peer.ws, { type: 'SELF_LANGUAGE_UPDATED', languageId: 'common' });
        }
      }
      saveState();
      broadcastStateSync({ includeMessages: false });
      sendJson(client.ws, {
        type: 'LANGUAGE_SAVED',
        action: 'deleted',
        languageId: langId,
        languageName: deletedName,
        storageMode: store.status().storageMode
      });
      break;
    }

    case 'DM_CREATE_CHARACTER': {
      if (!client.joined || client.role !== 'dm') return;
      const payload = data.character || {};
      const name = String(payload.name || '').trim();
      if (!name) return;

      const id = `char_${Date.now().toString(36)}`;
      const knownLangs = Array.isArray(payload.languages) ? payload.languages.filter((l) => getLanguageById(l)) : [];
      if (!knownLangs.includes('common')) knownLangs.unshift('common');

      state.characters.push({
        id,
        name,
        title: String(payload.title || 'Adventurer').trim(),
        icon: sanitizeGlyph(payload.icon, id, '❖'),
        avatarColor: payload.avatarColor || '#38bdf8',
        languages: knownLangs,
        comprehendLanguages: false,
        tongues: false,
        forcedLanguage: null
      });
      saveState();
      broadcastStateSync({ includeMessages: false });
      break;
    }

    case 'DM_DELETE_CHARACTER': {
      if (!client.joined || client.role !== 'dm') return;
      const charId = data.characterId;
      state.characters = state.characters.filter((c) => c.id !== charId);
      // Refresh indexes before pruning broadcasts peer projections.
      saveState();
      pruneStaleSessions();
      broadcastStateSync({ includeMessages: false });
      break;
    }

    case 'DM_IMPORT_STATE': {
      if (!client.joined || client.role !== 'dm') return;
      const snap = data.snapshot;
      if (!snap || !Array.isArray(snap.languages) || !Array.isArray(snap.characters)) {
        sendJson(client.ws, { type: 'ERROR', error: 'Invalid backup file format.' });
        return;
      }

      if (!snap.languages.some((l) => l && l.id === 'common')) {
        sendJson(client.ws, { type: 'ERROR', error: 'Backup is missing the base Common language (common).' });
        return;
      }

      const normalized = normalizeState(snap);
      state.languages = normalized.languages;
      state.characters = normalized.characters;
      messages.length = 0;
      for (const msg of normalized.messages) messages.push(msg);
      state.messages = messages;
      // Refresh indexes before pruning broadcasts peer projections.
      saveState();
      pruneStaleSessions();
      broadcastStateSync();
      for (const peer of clients.values()) {
        if (peer.joined) broadcastPeerLanguageUpdate(peer);
      }
      sendJson(client.ws, { type: 'IMPORT_SUCCESS' });
      break;
    }

    case 'AUDIO_RELAY_CHUNK': {
      if (!client.joined) return;
      let pcm;
      try {
        pcm = decodeBase64Pcm(data.pcmBase64);
      } catch {
        stats.rejectedMessages++;
        return;
      }
      const frame = {
        senderId: client.id,
        targetIds: data.targetClientIds,
        sampleRate: Number(data.sampleRate),
        pcm,
        pcmBytes: new Uint8Array(pcm.buffer)
      };
      const outbound = encodeRelayFrame({
        senderId: client.id,
        targetIds: frame.targetIds,
        sampleRate: frame.sampleRate,
        sequence: 0,
        pcm
      });
      forwardRelayFrame(client, frame, outbound);
      break;
    }

    case 'WEBRTC_OFFER':
    case 'WEBRTC_ANSWER':
    case 'WEBRTC_ICE': {
      if (!client.joined || !data.targetClientId) return;
      const target = clients.get(data.targetClientId);
      // The server stamps the sender; clients cannot spoof fromClientId. Apply
      // the same whisper policy as relayed audio so P2P cannot bypass it.
      if (target && target.joined &&
          isWhisperAllowed(client, target) && isWhisperAllowed(target, client)) {
        sendJson(target.ws, {
          type: data.type,
          fromClientId: client.id,
          payload: data.payload
        });
      }
      break;
    }
  }
}

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[server] ${signal} received, closing connections...`);
  // Worst case is two ownership GETs plus one SET at 6 s each; leave enough
  // headroom so a slow Upstash cannot truncate the final state flush.
  const forceExit = setTimeout(() => process.exit(1), 25000);
  forceExit.unref();
  clearInterval(heartbeatTimer);
  // Stop new work before the final flush, otherwise a frame arriving during
  // shutdown can arm a debounce timer that never fires.
  for (const client of [...clients.values()]) {
    try { client.ws.close(1001, 'Server shutdown'); } catch {}
  }
  try {
    wss.close();
    await Promise.race([
      new Promise((resolve) => server.close(resolve)),
      new Promise((resolve) => setTimeout(resolve, 2000))
    ]);
    if (await store.stillOwner()) {
      await store.close();
      console.log('[server] state flushed');
    } else {
      store.discardPending();
      console.log('[server] newer instance active; stale state discarded');
    }
  } catch (err) {
    console.error('[server] shutdown error:', err.message);
  }
  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
// Inert in production (no IPC channel); lets tests exercise the exact same
// graceful-shutdown path on platforms where SIGTERM cannot be delivered.
process.on('message', (message) => {
  if (message === 'graceful-shutdown') shutdown('IPC');
});
process.on('unhandledRejection', (reason) => console.error('[server] unhandled rejection:', reason));
server.on('error', (err) => console.error('[server] error:', err.message));
server.on('clientError', (_err, socket) => {
  try { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch {}
});

if (require.main === module) {
  initialize().then(() => {
    const onListening = () => console.log(`Feria Polyglot server listening on http://localhost:${PORT}`);
    if (HOST) server.listen(PORT, HOST, onListening);
    else server.listen(PORT, onListening);
  }).catch((err) => {
    console.error('[server] failed to initialize:', err);
    process.exit(1);
  });
}

module.exports = {
  app,
  server,
  initialize,
  store,
  translateToRunes,
  canUnderstand,
  canSpeak
};
