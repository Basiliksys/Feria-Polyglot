'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const WebSocket = require('ws');
const { encodeRelayFrame, decodeRelayFrame } = require('../public/js/audio-protocol');

const ROOT = path.join(__dirname, '..');
const SEED = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'campaign-state.json'), 'utf8'));
const PIN = '9988';

async function freePort() {
  const probe = net.createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  probe.close();
  return port;
}

async function startFakeKv() {
  const kv = new Map();
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      try {
        const command = JSON.parse(body);
        const [name, key, value] = command;
        res.setHeader('content-type', 'application/json');
        if (name === 'GET') {
          res.end(JSON.stringify({ result: kv.has(key) ? kv.get(key) : null }));
        } else if (name === 'SET') {
          kv.set(key, value);
          res.end(JSON.stringify({ result: 'OK' }));
        } else {
          res.statusCode = 400;
          res.end(JSON.stringify([{ error: 'unsupported' }]));
        }
      } catch {
        res.statusCode = 400;
        res.end('{}');
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    keys: kv,
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

async function startServer(env) {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      UPSTASH_REDIS_REST_URL: '',
      UPSTASH_REDIS_REST_TOKEN: '',
      STATE_KEY: '',
      TURN_URL: '',
      TURN_URLS: '',
      TURN_USERNAME: '',
      TURN_CREDENTIAL: '',
      TURN_SHARED_SECRET: '',
      STUN_URLS: '',
      CF_TURN_KEY_ID: '',
      CF_TURN_API_TOKEN: '',
      CLOUDFLARE_TURN_KEY_ID: '',
      CLOUDFLARE_TURN_API_TOKEN: '',
      CF_TURN_API_URL: '',
      ...env
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Server start timeout:\n${output}`)), 15000);
    child.stdout.on('data', (chunk) => {
      if (String(chunk).includes('listening')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Server exited early (${code}):\n${output}`));
    });
  });
  return child;
}

async function stopServer(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  await exited;
}

async function connectClient(port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const received = [];
  ws.on('message', (raw) => {
    try { received.push(JSON.parse(raw.toString())); } catch {}
  });
  await once(ws, 'open');
  return {
    ws,
    received,
    send(payload) { ws.send(JSON.stringify(payload)); },
    async waitFor(type, timeout = 4000) {
      const started = Date.now();
      while (Date.now() - started < timeout) {
        const idx = received.findIndex((m) => m.type === type);
        if (idx >= 0) return received.splice(idx, 1)[0];
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error(`Timeout waiting for ${type}; got: ${received.map((m) => m.type).join(', ') || 'nothing'}`);
    },
    count(type) { return received.filter((m) => m.type === type).length; },
    clear() { received.length = 0; }
  };
}

async function waitUntil(predicate, timeout = 4000, label = 'condition') {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timeout waiting for ${label}`);
}

async function waitForFlush(port, after = null) {
  for (let i = 0; i < 100; i++) {
    const health = await fetch(`http://127.0.0.1:${port}/api/health`).then((r) => r.json());
    // lastSaveAt from an earlier write is not enough: the debounce timer may
    // not have fired for the mutation we are waiting on yet.
    if (health.pendingSaves === 0 && health.lastSaveAt && health.lastSaveAt !== after) return health;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('State was never flushed');
}

test('Render-style server: projection, whispers, validation and restart persistence', { timeout: 90000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feria-integration-'));
  const kv = await startFakeKv();
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const env = {
    PORT: String(port),
    HOST: '127.0.0.1',
    STATE_DIR: dir,
    STATE_KEY: `feria:test:${Date.now()}`,
    UPSTASH_REDIS_REST_URL: kv.url,
    UPSTASH_REDIS_REST_TOKEN: 'test-token',
    FERIA_DM_PIN: PIN
  };

  let server = await startServer(env);
  t.after(async () => {
    await stopServer(server);
    await kv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const health = await fetch(`${baseUrl}/api/health`).then((r) => r.json());
  assert.equal(health.status, 'ok');
  assert.equal(health.storageMode, 'upstash');

  const dm = await connectClient(port);
  const liora = await connectClient(port);
  const amenemhet = await connectClient(port);

  dm.send({ type: 'JOIN', role: 'dm', pin: PIN });
  liora.send({ type: 'JOIN', role: 'player', characterId: 'liora' });
  amenemhet.send({ type: 'JOIN', role: 'player', characterId: 'amenemhet' });
  const dmJoin = await dm.waitFor('JOIN_SUCCESS');
  const lioraJoin = await liora.waitFor('JOIN_SUCCESS');
  await amenemhet.waitFor('JOIN_SUCCESS');

  // 1. Language secrecy: Liora does not know Infernal.
  dm.clear();
  liora.clear();
  amenemhet.clear();
  dm.send({ type: 'CHAT_MESSAGE', text: 'Secret phrase for verification', languageId: 'infernal' });
  const dmMessage = (await dm.waitFor('CHAT_MESSAGE_NEW')).message;
  const lioraMessage = (await liora.waitFor('CHAT_MESSAGE_NEW')).message;
  const amenemhetKnowsInfernal = SEED.characters.find((c) => c.id === 'amenemhet').languages.includes('infernal');
  assert.equal(dmMessage.text, 'Secret phrase for verification');
  assert.equal(dmMessage.languageId, 'infernal');
  assert.notEqual(lioraMessage.text, dmMessage.text);
  assert.equal(lioraMessage.languageName, 'Unknown language');
  assert.equal(lioraMessage.languageId, 'unknown');
  if (amenemhetKnowsInfernal) {
    const amenMessage = (await amenemhet.waitFor('CHAT_MESSAGE_NEW')).message;
    assert.equal(amenMessage.text, dmMessage.text);
  }

  // 2. Whisper isolation and cleanup when the target disappears.
  dm.clear();
  liora.clear();
  amenemhet.clear();
  dm.send({ type: 'SET_WHISPER_TARGET', targetClientId: lioraJoin.clientId, targetCharacterId: null });
  await dm.waitFor('SELF_WHISPER_UPDATED');
  dm.send({ type: 'CHAT_MESSAGE', text: 'Private whisper', languageId: 'common' });
  const whisper = (await liora.waitFor('CHAT_MESSAGE_NEW')).message;
  assert.equal(whisper.isWhisper, true);
  assert.equal(amenemhet.count('CHAT_MESSAGE_NEW'), 0);

  liora.ws.terminate();
  const cleared = await dm.waitFor('SELF_WHISPER_UPDATED');
  assert.equal(cleared.targetClientId, null);
  assert.equal(cleared.targetCharacterId, null);

  // 3. Invalid and oversized frames are rejected without killing the server.
  const rejectedBefore = (await fetch(`${baseUrl}/api/health`).then((r) => r.json())).rejectedMessages;
  amenemhet.send({ type: 'CHAT_MESSAGE', text: 'x'.repeat(5000) });
  amenemhet.ws.send('y'.repeat(70000));
  await once(amenemhet.ws, 'close');
  const healthAfterAbuse = await fetch(`${baseUrl}/api/health`).then((r) => r.json());
  assert.equal(healthAfterAbuse.status, 'ok');
  assert.ok(healthAfterAbuse.rejectedMessages > rejectedBefore);

  // 4. PIN no longer travels in URLs: export is POST-only and body-authenticated.
  assert.equal((await fetch(`${baseUrl}/api/export-state?pin=${PIN}`)).status, 404);
  const exportBad = await fetch(`${baseUrl}/api/export-state`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pin: 'wrong' })
  });
  assert.equal(exportBad.status, 403);
  const exportOk = await fetch(`${baseUrl}/api/export-state`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pin: PIN })
  });
  assert.equal(exportOk.status, 200);
  const exported = await exportOk.json();
  assert.ok(Array.isArray(exported.languages));
  assert.equal(exported.dmPin, undefined); // PIN must never be part of an export
  assert.equal(exported.exportedAt > 0, true);

  // 5. Repeated bad DM PINs are throttled per IP.
  const pinProbe = await connectClient(port);
  for (let i = 0; i < 5; i++) {
    pinProbe.send({ type: 'JOIN', role: 'dm', pin: 'wrong' });
    await pinProbe.waitFor('JOIN_ERROR');
  }
  pinProbe.clear();
  pinProbe.send({ type: 'JOIN', role: 'dm', pin: PIN });
  const throttled = await pinProbe.waitFor('JOIN_ERROR');
  assert.match(throttled.error, /Too many login attempts/);
  pinProbe.ws.close();

  // 6. State survives a full process restart via Upstash.
  dm.clear();
  const beforeSave = await fetch(`http://127.0.0.1:${port}/api/health`)
    .then((r) => r.json())
    .then((h) => h.lastSaveAt);
  dm.send({ type: 'CHAT_MESSAGE', text: 'PERSISTENCE-CHECK', languageId: 'common' });
  await dm.waitFor('CHAT_MESSAGE_NEW');
  await waitForFlush(port, beforeSave);
  assert.ok(kv.keys.has(env.STATE_KEY));

  await stopServer(server);
  server = await startServer(env);
  const reconnected = await connectClient(port);
  reconnected.send({ type: 'JOIN', role: 'player', characterId: 'adrian' });
  const rejoined = await reconnected.waitFor('JOIN_SUCCESS');
  assert.ok(rejoined.messages.some((m) => m.text === 'PERSISTENCE-CHECK'));

  dm.ws.close();
  reconnected.ws.close();
});

test('Binary PCM relay routes by target, rewrites spoofed senders and keeps legacy clients working',
  { timeout: 60000 }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feria-relay-'));
    const port = await freePort();
    const server = await startServer({
      PORT: String(port),
      HOST: '127.0.0.1',
      STATE_DIR: dir,
      FERIA_DM_PIN: PIN
    });
    t.after(async () => {
      await stopServer(server);
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const alice = await connectClient(port);
    const bob = await connectClient(port);
    const carol = await connectClient(port);
    alice.send({ type: 'JOIN', role: 'player', characterId: 'liora', relayProtocol: 2 });
    bob.send({ type: 'JOIN', role: 'player', characterId: 'adrian', relayProtocol: 2 });
    carol.send({ type: 'JOIN', role: 'player', characterId: 'amenemhet', relayProtocol: 1 });
    const a = await alice.waitFor('JOIN_SUCCESS');
    const b = await bob.waitFor('JOIN_SUCCESS');
    const c = await carol.waitFor('JOIN_SUCCESS');

    const bobBinary = [];
    const carolBinary = [];
    const carolJson = [];
    bob.ws.on('message', (raw, isBinary) => { if (isBinary) bobBinary.push(Buffer.from(raw)); });
    carol.ws.on('message', (raw, isBinary) => {
      if (isBinary) {
        carolBinary.push(Buffer.from(raw));
        return;
      }
      try {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'AUDIO_RELAY_CHUNK') carolJson.push(msg);
      } catch {}
    });

    const pcm = new Int16Array(480).fill(1234);
    const targets = [b.clientId, c.clientId];
    alice.ws.send(encodeRelayFrame({
      senderId: a.clientId,
      targetIds: targets,
      sampleRate: 24000,
      sequence: 7,
      pcm
    }));

    await waitUntil(() => bobBinary.length === 1, 4000, 'bob binary frame');
    await waitUntil(() => carolJson.length === 1, 4000, 'carol legacy JSON frame');
    assert.equal(carolBinary.length, 0);

    const decoded = decodeRelayFrame(bobBinary[0]);
    assert.equal(decoded.senderId, a.clientId);
    assert.deepEqual(decoded.targetIds, targets);
    assert.equal(decoded.sequence, 7);
    assert.deepEqual(Array.from(decoded.pcm), Array.from(pcm));
    assert.equal(carolJson[0].fromClientId, a.clientId);
    assert.equal(carolJson[0].sampleRate, 24000);
    assert.equal(Buffer.from(carolJson[0].pcmBase64, 'base64').length, pcm.byteLength);

    // A spoofed sender field is replaced with the authenticated socket identity.
    bobBinary.length = 0;
    alice.ws.send(encodeRelayFrame({
      senderId: 'spoofed-id',
      targetIds: [b.clientId],
      sampleRate: 24000,
      sequence: 8,
      pcm
    }));
    await waitUntil(() => bobBinary.length === 1, 4000, 'rewritten frame');
    assert.equal(decodeRelayFrame(bobBinary[0]).senderId, a.clientId);

    // Whisper isolation also applies to the audio relay path.
    alice.send({ type: 'SET_WHISPER_TARGET', targetClientId: b.clientId, targetCharacterId: null });
    await alice.waitFor('SELF_WHISPER_UPDATED');
    bobBinary.length = 0;
    carolJson.length = 0;
    alice.ws.send(encodeRelayFrame({
      senderId: a.clientId,
      targetIds: [b.clientId, c.clientId],
      sampleRate: 24000,
      sequence: 9,
      pcm
    }));
    await waitUntil(() => bobBinary.length === 1, 4000, 'whisper relay to bob');
    assert.equal(carolJson.length, 0);

    // Malformed binary frames are counted, not fatal.
    const before = (await fetch(`http://127.0.0.1:${port}/api/health`).then((r) => r.json())).rejectedMessages;
    alice.ws.send(Buffer.from([1, 0, 0, 0, 0, 0, 1, 120]));
    await new Promise((resolve) => setTimeout(resolve, 80));
    const after = await fetch(`http://127.0.0.1:${port}/api/health`).then((r) => r.json());
    assert.ok(after.rejectedMessages > before);
    assert.equal(after.status, 'ok');

    alice.ws.close();
    bob.ws.close();
    carol.ws.close();
  });

test('Live language creation, long names, character assignment, persistence, and safe deletion',
  { timeout: 60000 }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feria-lang-live-'));
    const kv = await startFakeKv();
    const port = await freePort();
    const env = {
      PORT: String(port),
      HOST: '127.0.0.1',
      STATE_DIR: dir,
      STATE_KEY: `feria:lang-live:${Date.now()}`,
      UPSTASH_REDIS_REST_URL: kv.url,
      UPSTASH_REDIS_REST_TOKEN: 'test-token',
      FERIA_DM_PIN: PIN
    };

    let server = await startServer(env);
    t.after(async () => {
      await stopServer(server);
      await kv.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const dm = await connectClient(port);
    const liora = await connectClient(port);
    const amenemhet = await connectClient(port);
    dm.send({ type: 'JOIN', role: 'dm', pin: PIN });
    liora.send({ type: 'JOIN', role: 'player', characterId: 'liora' });
    amenemhet.send({ type: 'JOIN', role: 'player', characterId: 'amenemhet' });
    await dm.waitFor('JOIN_SUCCESS');
    await liora.waitFor('JOIN_SUCCESS');
    await amenemhet.waitFor('JOIN_SUCCESS');

    // Create a language with a 76-char name and assign it to Liora immediately.
    dm.clear();
    liora.clear();
    amenemhet.clear();
    const longName = 'Ancient_Dialect_Of_The_Shadow_Oracle_From_Northern_Peaks_And_Sunken_Temples';
    const beforeSave = await fetch(`http://127.0.0.1:${port}/api/health`).then((r) => r.json()).then((h) => h.lastSaveAt);
    dm.send({
      type: 'DM_CREATE_LANGUAGE',
      language: {
        name: longName,
        category: 'feria',
        icon: '❖',
        color: '#c89d54',
        scriptStyle: 'ancient',
        dspPreset: { pitchRatio: 0.85, filterFreq: 950, filterType: 'bandpass' }
      },
      knownByCharacterIds: ['liora']
    });

    const saved = await dm.waitFor('LANGUAGE_SAVED');
    assert.equal(saved.action, 'created');
    assert.ok(saved.languageId.length <= 64, 'generated language id must satisfy ID_RE <= 64');
    const dmSync = await dm.waitFor('STATE_SYNC');
    const createdLang = dmSync.languages.find((l) => l.id === saved.languageId);
    assert.ok(createdLang && createdLang.name === longName);

    const lioraSync = await liora.waitFor('STATE_SYNC');
    assert.ok(lioraSync.languages.some((l) => l.id === saved.languageId), 'Liora can speak the assigned language');
    const amenSync = await amenemhet.waitFor('STATE_SYNC');
    assert.ok(!amenSync.languages.some((l) => l.id === saved.languageId), 'Amenemhet cannot speak unassigned language');

    await waitForFlush(port, beforeSave);
    dm.ws.close();
    liora.ws.close();
    amenemhet.ws.close();

    // Full server restart: verify the new language and Liora's fluency survived via Upstash.
    await stopServer(server);
    server = await startServer(env);

    const dm2 = await connectClient(port);
    const liora2 = await connectClient(port);
    dm2.send({ type: 'JOIN', role: 'dm', pin: PIN });
    liora2.send({ type: 'JOIN', role: 'player', characterId: 'liora' });
    const dm2Join = await dm2.waitFor('JOIN_SUCCESS');
    const liora2Join = await liora2.waitFor('JOIN_SUCCESS');
    assert.ok(dm2Join.languages.some((l) => l.id === saved.languageId && l.name === longName));
    assert.ok(liora2Join.languages.some((l) => l.id === saved.languageId));

    // Switch Liora onto the new language, then delete it and verify clean reset to common.
    liora2.clear();
    liora2.send({ type: 'ACTIVE_LANGUAGE_CHANGE', languageId: saved.languageId });
    const activeUpdate = await liora2.waitFor('SELF_LANGUAGE_UPDATED');
    assert.equal(activeUpdate.languageId, saved.languageId);

    liora2.clear();
    dm2.clear();
    dm2.send({ type: 'DM_DELETE_LANGUAGE', languageId: saved.languageId });
    const deletedAck = await dm2.waitFor('LANGUAGE_SAVED');
    assert.equal(deletedAck.action, 'deleted');
    const resetMsg = await liora2.waitFor('SELF_LANGUAGE_UPDATED');
    assert.equal(resetMsg.languageId, 'common', 'active speaker must cleanly reset to common on delete');
    const finalSync = await liora2.waitFor('STATE_SYNC');
    assert.ok(!finalSync.languages.some((l) => l.id === saved.languageId));

    dm2.ws.close();
    liora2.ws.close();
  });

test('Multi-target telepathy whispers route audio and chat to selected peers and preserve remaining targets on disconnect',
  { timeout: 60000 }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feria-multi-whisper-'));
    const port = await freePort();
    const server = await startServer({
      PORT: String(port),
      HOST: '127.0.0.1',
      STATE_DIR: dir,
      FERIA_DM_PIN: PIN
    });
    t.after(async () => {
      await stopServer(server);
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const dm = await connectClient(port);
    const liora = await connectClient(port);
    const adrian = await connectClient(port);
    const amenemhet = await connectClient(port);

    dm.send({ type: 'JOIN', role: 'dm', pin: PIN, relayProtocol: 2 });
    liora.send({ type: 'JOIN', role: 'player', characterId: 'liora', relayProtocol: 2 });
    adrian.send({ type: 'JOIN', role: 'player', characterId: 'adrian', relayProtocol: 2 });
    amenemhet.send({ type: 'JOIN', role: 'player', characterId: 'amenemhet', relayProtocol: 2 });

    const dmJoin = await dm.waitFor('JOIN_SUCCESS');
    const lioraJoin = await liora.waitFor('JOIN_SUCCESS');
    const adrianJoin = await adrian.waitFor('JOIN_SUCCESS');
    const amenJoin = await amenemhet.waitFor('JOIN_SUCCESS');

    const lioraBinary = [];
    const adrianBinary = [];
    const amenBinary = [];
    liora.ws.on('message', (raw, isBinary) => { if (isBinary) lioraBinary.push(Buffer.from(raw)); });
    adrian.ws.on('message', (raw, isBinary) => { if (isBinary) adrianBinary.push(Buffer.from(raw)); });
    amenemhet.ws.on('message', (raw, isBinary) => { if (isBinary) amenBinary.push(Buffer.from(raw)); });

    // DM whispers to Liora + Adrian (excluding Amenemhet)
    dm.clear();
    liora.clear();
    adrian.clear();
    amenemhet.clear();
    dm.send({
      type: 'SET_WHISPER_TARGET',
      targetClientIds: [lioraJoin.clientId, adrianJoin.clientId],
      targetCharacterIds: ['liora', 'adrian']
    });
    const whisperAck = await dm.waitFor('SELF_WHISPER_UPDATED');
    assert.deepEqual(whisperAck.targetClientIds, [lioraJoin.clientId, adrianJoin.clientId]);
    assert.equal(whisperAck.targets.length, 2);

    // Chat whisper goes to Liora & Adrian, NOT Amenemhet
    dm.send({ type: 'CHAT_MESSAGE', text: 'Secret plan for two', languageId: 'common' });
    const lioraChat = (await liora.waitFor('CHAT_MESSAGE_NEW')).message;
    const adrianChat = (await adrian.waitFor('CHAT_MESSAGE_NEW')).message;
    assert.equal(lioraChat.isWhisper, true);
    assert.equal(adrianChat.isWhisper, true);
    assert.equal(amenemhet.count('CHAT_MESSAGE_NEW'), 0);

    // Binary PCM relay also reaches Liora & Adrian, NOT Amenemhet
    const pcm = new Int16Array(480).fill(777);
    dm.ws.send(encodeRelayFrame({
      senderId: dmJoin.clientId,
      targetIds: [lioraJoin.clientId, adrianJoin.clientId, amenJoin.clientId],
      sampleRate: 24000,
      sequence: 1,
      pcm
    }));
    await waitUntil(() => lioraBinary.length === 1 && adrianBinary.length === 1, 4000, 'multi-whisper relay');
    assert.equal(amenBinary.length, 0);

    // When Adrian disconnects, Liora remains in DM's whisper targets
    adrian.ws.terminate();
    const updatedAck = await dm.waitFor('SELF_WHISPER_UPDATED');
    assert.deepEqual(updatedAck.targetClientIds, [lioraJoin.clientId]);
    assert.equal(updatedAck.targets.length, 1);

    dm.ws.close();
    liora.ws.close();
    amenemhet.ws.close();
  });

