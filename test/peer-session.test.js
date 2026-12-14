'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  TRANSPORT_STATE,
  reconcilePeers,
  capIceQueue,
  shouldSendRelay,
  shouldPlayRelay,
  shouldSendSpeakingUpdate,
  peerSignature,
  withEpoch,
  tuneOpusSdp,
  TransportStateMachine,
  PerfectNegotiator
} = require('../public/js/peer-session');

function peer(id, overrides = {}) {
  return {
    clientId: id, characterId: `char-${id}`, role: 'player', displayName: id,
    understood: true, languageId: 'common', languageName: 'Common',
    ...overrides
  };
}

test('reconcilePeers diffs Maps and arrays into adds/removes/updates', () => {
  const a = peer('a');
  const b = peer('b');
  const bChanged = peer('b', { understood: false });
  const c = peer('c');

  let result = reconcilePeers(new Map([['a', a], ['b', b]]), [c, bChanged]);
  assert.deepEqual(result.added.map((p) => p.clientId), ['c']);
  assert.deepEqual(result.removed, ['a']);
  assert.deepEqual(result.updated.map((p) => p.clientId), ['b']);
  assert.deepEqual(result.unchanged, []);

  result = reconcilePeers([a, b], [a, b]);
  assert.deepEqual(result.added, []);
  assert.deepEqual(result.removed, []);
  assert.deepEqual(result.updated, []);
  assert.deepEqual(result.unchanged, ['a', 'b']);

  result = reconcilePeers([], []);
  assert.deepEqual(result, { added: [], removed: [], updated: [], unchanged: [] });
});

test('reconcilePeers ignores unknown fields and treats null snapshots as empty', () => {
  const a = peer('a');
  const withExtra = { ...a, unrelatedTimer: 123, ephemeral: Math.random() };
  assert.deepEqual(reconcilePeers([a], [withExtra]).unchanged, ['a']);
  assert.deepEqual(reconcilePeers([a], null).removed, ['a']);
});

test('peerSignature tracks DSP/script changes but ignores object key order', () => {
  const a = peer('a', {
    scriptStyle: 'runic',
    dspPreset: { pitchRatio: 0.9, grainSizeMs: 140 },
    canReplyInLanguage: true
  });
  const reordered = peer('a', {
    scriptStyle: 'runic',
    dspPreset: { grainSizeMs: 140, pitchRatio: 0.9 },
    canReplyInLanguage: true
  });
  assert.equal(peerSignature(a), peerSignature(reordered));
  assert.notEqual(
    peerSignature(a),
    peerSignature(peer('a', { ...a, scriptStyle: 'elvish' })),
    'scriptStyle changes must refresh the peer audio bus'
  );
  assert.notEqual(
    peerSignature(a),
    peerSignature(peer('a', { ...a, dspPreset: { pitchRatio: 1.2, grainSizeMs: 140 } }))
  );
  assert.notEqual(
    peerSignature(a),
    peerSignature(peer('a', { ...a, canReplyInLanguage: false }))
  );
});

test('capIceQueue keeps only the newest candidates', () => {
  assert.deepEqual(capIceQueue([1, 2, 3, 4, 5], 3), [3, 4, 5]);
  assert.deepEqual(capIceQueue([1, 2], 5), [1, 2]);
  assert.deepEqual(capIceQueue(null, 5), []);
  assert.deepEqual(capIceQueue([1, 2, 3], 0), [], 'an explicit zero means no buffering');
  assert.equal(capIceQueue(Array.from({ length: 100 }, (_, i) => i)).length, 64,
    'the default keeps the newest 64 candidates');
});

test('relay stays armed until a direct connection is confirmed', () => {
  for (const state of ['connecting', 'reconnecting', 'relay', 'failed']) {
    assert.equal(shouldSendRelay(state), true, `${state} still needs the relay tap`);
  }
  assert.equal(shouldSendRelay('connected'), false);
});

test('inbound relay audio stops once direct audio is confirmed', () => {
  const peers = new Map([['a', peer('a')]]);
  const transports = new Map([['a', { state: TRANSPORT_STATE.CONNECTING }]]);

  assert.equal(shouldPlayRelay('a', peers, transports), true);
  assert.equal(shouldPlayRelay('old-peer', peers, transports), false, 'stale frames are dropped');

  transports.get('a').state = TRANSPORT_STATE.RELAY;
  assert.equal(shouldPlayRelay('a', peers, transports), true);
  transports.get('a').state = TRANSPORT_STATE.DIRECT;
  assert.equal(shouldPlayRelay('a', peers, transports), false, 'no duplicate audio after connect');

  transports.get('a').state = TRANSPORT_STATE.CONNECTING;
  assert.equal(shouldPlayRelay('a', peers, transports), true);
  const attached = new Set(['a']);
  assert.equal(shouldPlayRelay('a', peers, transports, attached), false,
    'ontrack alone already provides direct audio');
});

test('speaking updates are throttled instead of sent on every VAD tick', () => {
  assert.equal(shouldSendSpeakingUpdate(null, false, 0, 0), true, 'initial state is sent');
  const sent = { at: 1000, isSpeaking: true, level: 0.3 };
  assert.equal(shouldSendSpeakingUpdate(sent, true, 0.31, 1020), false, 'same state is suppressed');
  assert.equal(shouldSendSpeakingUpdate(sent, true, 0.31, 1100), false, 'tiny level change is ignored');
  assert.equal(shouldSendSpeakingUpdate(sent, true, 0.5, 1100), true, 'audible level change is sent');
  assert.equal(shouldSendSpeakingUpdate(sent, false, 0, 1010), true, 'silence change is immediate');
});

test('withEpoch preserves WebIDL description/candidate fields on the prototype', () => {
  // Some browsers expose type/sdp as prototype accessors, not own properties.
  function FakeDescription(type, sdp) {
    Object.defineProperty(this, 'type', { get: () => type, enumerable: false });
    Object.defineProperty(this, 'sdp', { get: () => sdp, enumerable: false });
  }
  const desc = new FakeDescription('offer', 'v=0...');
  assert.deepEqual(withEpoch(desc, 7), { type: 'offer', sdp: 'v=0...', epoch: 7 });

  const candidate = { candidate: 'candidate:1 1 udp 1 127.0.0.1 5000 typ host', sdpMid: '0' };
  assert.deepEqual(withEpoch(candidate, 7), { ...candidate, epoch: 7 });

  const serializable = { toJSON: () => ({ type: 'answer', sdp: 'v=0...' }) };
  assert.deepEqual(withEpoch(serializable, 3), { type: 'answer', sdp: 'v=0...', epoch: 3 });

  assert.equal(withEpoch(null, 1), null);
});

test('transport state uses an available relay immediately and re-probes with backoff', () => {
  const sm = new TransportStateMachine({ fallbackMs: 1000, baseBackoffMs: 500, maxBackoffMs: 2000 });
  sm.reset(0);
  assert.equal(sm.state, TRANSPORT_STATE.CONNECTING);

  // An inbound relay frame proves the fallback path works; do not wait for a
  // timeout that would leave the peer stuck in "reconnecting" with no audio.
  assert.equal(sm.noteRelayAvailable(100), 'use-relay');
  assert.equal(sm.state, TRANSPORT_STATE.RELAY);
  assert.equal(sm.canSendRelay, true);

  // Repeated relay frames must not reschedule the direct probe on every chunk.
  const nextAttemptAt = sm.nextAttemptAt;
  assert.equal(sm.noteRelayAvailable(200), null);
  assert.equal(sm.nextAttemptAt, nextAttemptAt);

  // First probe after 500 ms, then exponential backoff capped at 2000 ms.
  assert.equal(sm.tick(599), null);
  assert.equal(sm.tick(600), 'restart-ice');
  assert.equal(sm.state, TRANSPORT_STATE.CONNECTING);
  assert.equal(sm.probing, true);

  // Continuous relay speech during the probe must not postpone it forever.
  const probeStartedAt = sm.nextAttemptAt;
  assert.equal(sm.noteRelayAvailable(700), null);
  assert.equal(sm.nextAttemptAt, probeStartedAt);
  assert.equal(sm.state, TRANSPORT_STATE.CONNECTING);

  // The probe keeps its 1 s window; only then does relay take over again and
  // schedule the next, exponentially later attempt.
  assert.equal(sm.tick(1599), null);
  assert.equal(sm.tick(1600), 'use-relay');
  assert.equal(sm.state, TRANSPORT_STATE.RELAY);
  assert.equal(sm.probing, false);
  assert.equal(sm.nextAttemptAt, 2600);

  // With relay already available, a direct failure stays in relay.
  sm.noteDirectFailure(1600);
  assert.equal(sm.state, TRANSPORT_STATE.RELAY);
  assert.equal(sm.tick(2599), null);
  assert.equal(sm.tick(2600), 'restart-ice');

  // With no relay available, a direct failure schedules a reconnect instead.
  const sm2 = new TransportStateMachine({ baseBackoffMs: 500, maxBackoffMs: 2000 });
  sm2.reset(3000);
  sm2.noteDirectFailure(3000);
  assert.equal(sm2.state, TRANSPORT_STATE.RECONNECTING);
  assert.equal(sm2.tick(3499), null);
  assert.equal(sm2.tick(3500), 'restart-ice');
  assert.equal(sm2.manualReconnect(3600), 'restart-ice');
  assert.equal(sm2.state, TRANSPORT_STATE.RECONNECTING);
});

test('transport state restarts ICE when neither direct nor relay becomes available', () => {
  const sm = new TransportStateMachine({ fallbackMs: 1000, baseBackoffMs: 500 });
  sm.reset(0);
  assert.equal(sm.tick(999), null);
  assert.equal(sm.tick(1000), 'restart-ice');
  assert.equal(sm.state, TRANSPORT_STATE.RECONNECTING);
  assert.equal(sm.probing, false);
  assert.equal(sm.noteRelayAvailable(1100), 'use-relay');
  assert.equal(sm.state, TRANSPORT_STATE.RELAY);
});

test('transport state does not downgrade a healthy direct connection', () => {
  const sm = new TransportStateMachine({ fallbackMs: 10 });
  sm.reset(0);
  sm.noteDirectConnected(5);
  assert.equal(sm.state, TRANSPORT_STATE.DIRECT);
  assert.equal(sm.canSendRelay, false);
  assert.equal(sm.noteRelayAvailable(5000), null);
  assert.equal(sm.state, TRANSPORT_STATE.DIRECT);
  assert.equal(sm.tick(99999), null);

  // A real direct failure moves to relay because relay was observed.
  sm.noteDirectFailure(10000);
  assert.equal(sm.state, TRANSPORT_STATE.RELAY);
  assert.equal(sm.canSendRelay, true);
});

test('transport state keeps backoff growing when direct connection flaps', () => {
  const sm = new TransportStateMachine({
    fallbackMs: 1000,
    baseBackoffMs: 500,
    maxBackoffMs: 4000,
    stableDirectMs: 60000
  });
  sm.reset(0);
  sm.noteRelayAvailable(100); // directAttempts = 1 -> nextAttemptAt = 600

  // Brief direct connection (< stableDirectMs) followed by failure must NOT reset backoff.
  sm.noteDirectConnected(700);
  sm.noteDirectFailure(5000);
  assert.equal(sm.directAttempts, 2);
  assert.equal(sm.nextAttemptAt, 6000); // 5000 + 1000

  sm.noteDirectConnected(6500);
  sm.noteDirectFailure(10000);
  assert.equal(sm.directAttempts, 3);
  assert.equal(sm.nextAttemptAt, 12000); // 10000 + 2000

  // Staying connected >= stableDirectMs resets backoff back to baseBackoffMs.
  sm.noteDirectConnected(12500);
  sm.noteDirectFailure(72500);
  assert.equal(sm.directAttempts, 1);
  assert.equal(sm.nextAttemptAt, 73000); // 72500 + 500
});

// ---- Fake RTCPeerConnection for negotiation tests ----
class FakePc {
  constructor(state = 'stable') {
    this.signalingState = state;
    this.localDescription = null;
    this.remoteDescription = null;
    this.offers = 0;
    this.answers = 0;
    this.rollbacks = 0;
    this.log = [];
  }
  async createOffer() { this.offers++; return { type: 'offer', sdp: `offer-${this.offers}` }; }
  async createAnswer() { this.answers++; return { type: 'answer', sdp: `answer-${this.answers}` }; }
  async setLocalDescription(desc) {
    this.log.push(`setLocal:${desc.type}`);
    if (desc.type === 'rollback') {
      this.rollbacks++;
      this.signalingState = 'stable';
      return;
    }
    this.localDescription = desc;
    this.signalingState = desc.type === 'offer' ? 'have-local-offer' : 'stable';
  }
  async setRemoteDescription(desc) {
    this.log.push(`setRemote:${desc.type}`);
    this.remoteDescription = desc;
    this.signalingState = desc.type === 'offer' ? 'have-remote-offer' : 'stable';
  }
}

test('perfect negotiation creates an offer once and answers offers without offering', async () => {
  const sent = [];
  const polite = new PerfectNegotiator({ polite: true, send: (d) => sent.push(d) });
  const pc = new FakePc();

  assert.equal(await polite.onNegotiationNeeded(pc), true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'offer');
  // A second negotiation while waiting for an answer is ignored.
  assert.equal(await polite.onNegotiationNeeded(pc), false);
  assert.equal(sent.length, 1);

  const answerer = new PerfectNegotiator({ polite: false, send: (d) => sent.push(d) });
  const answerPc = new FakePc();
  assert.equal(await answerer.onRemoteDescription(answerPc, { type: 'offer', sdp: 'remote' }), true);
  assert.equal(answerPc.offers, 0, 'answerer never creates an offer');
  assert.equal(sent.length, 2);
  assert.equal(sent[1].type, 'answer');
});

test('glare: impolite peer ignores colliding offer, polite peer rolls back and answers', async () => {
  const sent = [];
  const impolite = new PerfectNegotiator({ polite: false, send: (d) => sent.push(d) });
  const pcA = new FakePc('have-local-offer');
  pcA.offers = 1;
  assert.equal(await impolite.onRemoteDescription(pcA, { type: 'offer', sdp: 'collision' }), false);
  assert.equal(impolite.ignoreOffer, true);
  assert.equal(impolite.shouldAcceptCandidate(), false);
  assert.equal(pcA.remoteDescription, null);

  const polite = new PerfectNegotiator({ polite: true, send: (d) => sent.push(d) });
  const pcB = new FakePc('have-local-offer');
  pcB.localDescription = { type: 'offer', sdp: 'mine' };
  assert.equal(await polite.onRemoteDescription(pcB, { type: 'offer', sdp: 'theirs' }), true);
  assert.equal(pcB.rollbacks, 1);
  assert.equal(pcB.remoteDescription.sdp, 'theirs');
  assert.equal(sent.at(-1).type, 'answer');

  // Accepting the polite peer's answer after glare must clear ignoreOffer so
  // subsequent ICE candidates from the polite peer are not dropped.
  assert.equal(await impolite.onRemoteDescription(pcA, { type: 'answer', sdp: 'polite-answer' }), true);
  assert.equal(impolite.ignoreOffer, false);
  assert.equal(impolite.shouldAcceptCandidate(), true);

  // Answer with no pending offer is ignored.
  const stale = new FakePc('stable');
  assert.equal(await polite.onRemoteDescription(stale, { type: 'answer', sdp: 'late' }), false);
});

test('a fresh negotiation clears a sticky ignoreOffer after a lost glare', async () => {
  const sent = [];
  const impolite = new PerfectNegotiator({ polite: false, send: (d) => sent.push(d) });
  const pc = new FakePc('have-local-offer');
  pc.localDescription = { type: 'offer', sdp: 'mine' };

  assert.equal(await impolite.onRemoteDescription(pc, { type: 'offer', sdp: 'collision' }), false);
  assert.equal(impolite.ignoreOffer, true);
  assert.equal(impolite.shouldAcceptCandidate(), false);

  // The colliding offer never produced an answer and its ICE never arrives.
  // A later, unrelated renegotiation must not keep suppressing all candidates.
  pc.signalingState = 'stable';
  pc.localDescription = null;
  assert.equal(await impolite.onNegotiationNeeded(pc), true);
  assert.equal(impolite.ignoreOffer, false);
  assert.equal(impolite.shouldAcceptCandidate(), true);
  assert.equal(sent.at(-1).type, 'offer');
});

test('tuneOpusSdp enables DTX, FEC, mono, and bitrate cap without duplicating fmtp params', () => {
  const sdp = [
    'v=0',
    'm=audio 9 UDP/TLS/RTP/SAVPF 111 0',
    'a=rtpmap:111 opus/48000/2',
    'a=fmtp:111 minptime=10;useinbandfec=1',
    'a=rtpmap:0 PCMU/8000'
  ].join('\r\n');

  const tuned = tuneOpusSdp(sdp, { maxBitrate: 32000 });
  assert.match(tuned, /a=fmtp:111 minptime=10;useinbandfec=1;usedtx=1;stereo=0;maxaveragebitrate=32000\r\n/);
  // Re-applying is idempotent
  assert.equal(tuneOpusSdp(tuned, { maxBitrate: 32000 }), tuned);

  // Inserts fmtp line when absent
  const noFmtp = 'm=audio 9 UDP/TLS/RTP/SAVPF 111\na=rtpmap:111 opus/48000/2\n';
  assert.match(tuneOpusSdp(noFmtp), /a=fmtp:111 minptime=10;usedtx=1;useinbandfec=1;stereo=0;maxaveragebitrate=32000/);
});
