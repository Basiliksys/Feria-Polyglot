(() => {
  // Server-supplied ICE config (STUN + TURN). Without TURN, players behind
  // symmetric NATs can never establish a direct path and stay on the relay.
  let ICE_CONFIG = {
    iceServers: [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
      { urls: 'stun:stun.cloudflare.com:3478' }
    ]
  };
  const rtcConfigPromise = (async () => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
      const res = await fetch('/api/rtc-config', { cache: 'no-store', signal: controller.signal });
      if (!res.ok) return;
      const data = await res.json();
      if (Array.isArray(data.iceServers) && data.iceServers.length) {
        ICE_CONFIG = { iceServers: data.iceServers };
      }
    } catch {
      // Keep the built-in STUN list if the endpoint is unavailable.
    } finally {
      clearTimeout(timeout);
    }
  })();

  const LS_KEYS = {
    NOISE_GATE: 'feria_noise_gate_pct',
    AI_DENOISE: 'feria_ai_denoise',
    PEER_VOLUMES: 'feria_peer_volumes_v1',
    DM_BACKUP: 'feria_dm_backup_v1'
  };

  const audioEngine = new window.PolyglotAudioEngine();
  const recordingStore = window.FeriaSessionRecorderUtils?.SessionRecordingStore
    ? new window.FeriaSessionRecorderUtils.SessionRecordingStore()
    : null;
  const sessionRecorder = window.FeriaSessionRecorder
    ? new window.FeriaSessionRecorder({
      store: recordingStore,
      onCheckpoint: ({ totalBytes }) => updateRecordSavedBadge(totalBytes)
    })
    : null;
  let pendingRecoverySessionId = null;
  let recordTimerInterval = null;
  const { t, langName, applyDom, setLang, getLang } = window.FeriaI18n;

  const state = {
    ws: null,
    clientId: null,
    role: null,
    character: null,
    activeLanguageId: 'common',
    languages: [],
    characters: [],
    peers: new Map(), // clientId -> peer object
    peerConnections: new Map(), // clientId -> RTCPeerConnection
    peerSenders: new Map(), // clientId -> RTCRtpSender
    peerConnStates: new Map(), // clientId -> 'connecting' | 'connected' | 'relay' | 'reconnecting'
    peerConnTimers: new Map(), // clientId -> timeout id (unused legacy hook)
    pendingIceCandidates: new Map(), // clientId -> RTCIceCandidateInit[]
    relayTargetIds: new Set(),
    directAudioPeers: new Set(), // peers with confirmed connected WebRTC ICE/transport
    remoteTrackPeers: new Set(), // peers whose remote WebRTC MediaStream track attached
    relaySequence: 0,
    pendingIceRestart: new Set(), // peerIds waiting for a stable signaling state
    serverBuildId: null, // changes when a new deploy takes over
    joinPayload: null,
    reconnectAttempt: 0,
    reconnectTimer: null,
    transports: new Map(), // clientId -> TransportStateMachine
    negotiators: new Map(), // clientId -> PerfectNegotiator
    pcGenerations: new Map(), // clientId -> number (guards stale async work)
    maxIceCandidates: 64,
    peerPrefs: loadPeerPrefs(), // charKey -> { volume, muted }
    messages: [],
    localStream: null,
    outgoingStream: null,
    micMuted: false,
    micEnabled: false,
    hoveredLanguageId: null,
    replyPromptLang: null,
    replyPromptTimer: null,
    replyPromptDismissed: new Map(), // clientId -> languageId whose prompt was dismissed
    whisperTargets: [], // [{ clientId, characterId, name }]
    recordReminderDismissed: false,
    latestSnapshot: null,
    pendingBackupSnapshot: null,
    dmLastRevealedTarget: 'ALL',
    activeHandoutMsgId: null,
    isBuilderPreviewing: false,
    builderPreviewPrevious: null, // self-monitor state before "Test voice"
    languageSelectionPending: null, // optimistic active-language choice awaiting server confirmation
    lobbyData: null,
    sessionStatus: 'connecting',
    sessionStatusKey: 'session_connecting',
    sessionStatusVars: null
  };

  // Lets the audio engine re-check transport state after its own async work;
  // otherwise a relay chunk in flight can land after ontrack installed WebRTC.
  audioEngine.isRelayAllowed = (clientId) => shouldPlayRelay(clientId);

  function loadPeerPrefs() {
    try {
      const raw = localStorage.getItem(LS_KEYS.PEER_VOLUMES);
      return raw ? JSON.parse(raw) : {};
    } catch {
      return {};
    }
  }

  function savePeerPrefs() {
    try {
      localStorage.setItem(LS_KEYS.PEER_VOLUMES, JSON.stringify(state.peerPrefs));
    } catch {}
  }

  function getPeerPrefKey(peer) {
    return peer?.characterId || (peer?.role === 'dm' ? 'dm' : peer?.clientId);
  }

  function getPeerAudioPref(peer) {
    const key = getPeerPrefKey(peer);
    const p = state.peerPrefs[key];
    return {
      volume: typeof p?.volume === 'number' ? p.volume : 1.0,
      muted: !!p?.muted
    };
  }

  function setPeerAudioPref(peer, patch) {
    const key = getPeerPrefKey(peer);
    const cur = getPeerAudioPref(peer);
    state.peerPrefs[key] = { ...cur, ...patch };
    savePeerPrefs();
  }

  // DOM helpers
  const $ = (id) => document.getElementById(id);

  function showToast(text, duration = 4200) {
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = text;
    $('toastContainer').appendChild(el);
    setTimeout(() => el.remove(), duration);
  }

  function wsSend(payload) {
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      state.ws.send(JSON.stringify(payload));
    }
  }

  function wsSendBinary(buffer) {
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      state.ws.send(buffer);
    }
  }

  function setSessionStatus(status, key, vars) {
    state.sessionStatus = status;
    state.sessionStatusKey = key;
    state.sessionStatusVars = vars || null;
    const el = $('sessionStatus');
    if (!el) return;
    el.dataset.state = status;
    const label = $('sessionStatusText');
    if (label) label.textContent = t(key, vars);
  }

  const DEFAULT_GLYPHS = {
    common: '◈',
    elvish: '❧',
    dwarvish: 'ᛏ',
    draconic: 'Δ',
    infernal: 'Ψ',
    abyssal: '⸸',
    druidic: 'ᛉ',
    primordial: '≈',
    deep_speech: '◉',
    celestial: '✦',
    thieves_cant: '‡',
    undercommon: '⊘',
    kiros_ancient: 'Ѫ',
    niman_cipher: '⌬',
    steppe_turs: 'ᚱ',
    amenemhet: '☽',
    adrian: '†',
    liora: 'ᛉ',
    jagatai: 'ᚱ'
  };

  function sanitizeGlyph(icon, id, fallback = '✦') {
    const str = String(icon || '').trim();
    // Server validation bounds length, but live/imported values must never be
    // able to inject markup when icons are interpolated into innerHTML.
    if (!str || str.length > 8 || /[<>&"'`{}[\]\\]/u.test(str) ||
        /[\u{1F300}-\u{1FAFF}\u2600-\u27BF]/u.test(str)) {
      return Object.prototype.hasOwnProperty.call(DEFAULT_GLYPHS, id)
        ? String(DEFAULT_GLYPHS[id])
        : fallback;
    }
    return str;
  }

  function sanitizeSnapshotIcons(snap) {
    if (!snap) return snap;
    if (Array.isArray(snap.languages)) {
      snap.languages.forEach((l) => {
        if (l) l.icon = sanitizeGlyph(l.icon, l.id, '✦');
      });
    }
    if (Array.isArray(snap.characters)) {
      snap.characters.forEach((c) => {
        if (c) c.icon = sanitizeGlyph(c.icon, c.id, '❖');
      });
    }
    if (Array.isArray(snap.messages)) {
      snap.messages.forEach((m) => {
        if (m) m.senderIcon = sanitizeGlyph(m.senderIcon, m.senderCharacterId, m.senderCharacterId ? '❖' : '♔');
      });
    }
    return snap;
  }

  function getLanguage(langId) {
    return state.languages.find((l) => l.id === langId) || null;
  }

  function clearWhisperUi() {
    state.whisperTargets = [];
    const banner = $('whisperActiveBanner');
    if (banner) banner.classList.add('hidden');
    const input = $('chatInput');
    if (input) input.placeholder = t('chat_input_placeholder');
  }

  function renderLobby(data) {
    const pinHint = $('dmPinHint');
    if (pinHint) {
      pinHint.textContent = data.defaultPin
        ? t('lobby_dm_hint_local', { pin: data.defaultPin })
        : t('lobby_dm_hint_env');
    }
    $('lobbyError').classList.add('hidden');

    const grid = $('lobbyCharacters');
    grid.innerHTML = '';

    data.characters.forEach((char) => {
      const btn = document.createElement('button');
      btn.className = 'lobby-char-card';
      btn.innerHTML = `
        <div class="char-avatar-badge" style="background:${char.avatarColor}22;border:1px solid ${char.avatarColor}">
          ${escapeHtml(char.icon)}
        </div>
        <div>
          <div class="lobby-char-name">${escapeHtml(char.name)}</div>
          <div class="lobby-char-title">${escapeHtml(char.title)}</div>
          ${char.online ? `<span class="online-pill">${escapeHtml(t('lobby_online_pill'))}</span>` : ''}
        </div>
      `;
      btn.addEventListener('click', () => connectAndJoin({ role: 'player', characterId: char.id }));
      grid.appendChild(btn);
    });
  }

  // -------------------- LOBBY --------------------
  async function loadLobby(attempt = 0) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 12000);
      let res;
      try {
        res = await fetch('/api/lobby', { signal: controller.signal });
      } finally {
        clearTimeout(timeout);
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (data.buildId) state.serverBuildId = data.buildId;
      state.lobbyData = data;
      renderLobby(data);

      const params = new URLSearchParams(window.location.search);
      const preselectChar = params.get('char');
      if (preselectChar && data.characters.some((c) => c.id === preselectChar)) {
        connectAndJoin({ role: 'player', characterId: preselectChar });
      }
    } catch (err) {
      if (attempt < 3) {
        showLobbyError(t('lobby_waking'));
        setTimeout(() => loadLobby(attempt + 1), 2500 * (attempt + 1));
      } else {
        showLobbyError(t('lobby_load_error'));
      }
    }
  }

  function showLobbyError(msg) {
    const el = $('lobbyError');
    el.textContent = msg;
    el.classList.remove('hidden');
  }

  // Render may switch traffic to a new instance up to a minute before it stops
  // the old one. Move clients immediately so they do not keep mutating a stale
  // in-memory state that would later be flushed over the new instance's data.
  function watchServerBuild() {
    setInterval(async () => {
      if (!state.clientId || !state.joinPayload || state.intentionalLeave) return;
      try {
        const res = await fetch('/api/lobby', { cache: 'no-store' });
        if (!res.ok) return;
        const data = await res.json();
        if (!state.serverBuildId) {
          state.serverBuildId = data.buildId;
        } else if (data.buildId && data.buildId !== state.serverBuildId) {
          state.serverBuildId = data.buildId;
          // A new deploy may ship new browser assets. Reconnecting the socket
          // alone would keep running the old JS, so do a full reload — the
          // campaign state comes back from the server on JOIN_SUCCESS.
          window.location.reload();
        }
      } catch {}
    }, 10000);
  }
  watchServerBuild();

  $('dmLoginForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const pin = $('dmPinInput').value.trim();
    connectAndJoin({ role: 'dm', pin });
  });

  // -------------------- WEBSOCKET CONNECTION --------------------
  async function connectAndJoin(joinPayload, attempt = 0) {
    await rtcConfigPromise;
    audioEngine.ensureInitialized().catch(() => {});
    state.intentionalLeave = false;
    state.joinPayload = joinPayload;
    if (state.reconnectTimer) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }
    if (state.ws) {
      try { state.ws.close(); } catch {}
    }
    setSessionStatus(state.clientId ? 'reconnecting' : 'connecting',
      state.clientId ? 'session_reconnecting' : 'session_connecting');

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${window.location.host}`);
    ws.binaryType = 'arraybuffer';
    state.ws = ws;

    ws.onopen = () => {
      if (state.ws !== ws) return;
      setSessionStatus('syncing', 'session_syncing');
      wsSend({ type: 'JOIN', relayProtocol: 2, ...joinPayload });
    };

    ws.onmessage = async (event) => {
      if (state.ws !== ws) return;
      if (event.data instanceof ArrayBuffer) {
        try {
          const frame = RelayProtocol.decodeRelayFrame(event.data);
          const peerState = state.peers.get(frame.senderId);
          if (!peerState) return;
          noteRelayFrame(frame.senderId);
          if (!shouldPlayRelay(frame.senderId)) return;
          await audioEngine.playRelayedAudioChunk(frame.senderId, frame, peerState);
        } catch (err) {
          console.warn('Dropped malformed relay frame:', err.message);
        }
        return;
      }
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      // handleServerMessage is async; never leave a rejected negotiation unhandled.
      handleServerMessage(msg).catch((err) => {
        console.error('[ws] message handler failed:', err);
      });
    };

    ws.onclose = () => {
      if (state.ws !== ws || state.intentionalLeave) return;
      if (!state.clientId) {
        if (attempt < 3) {
          showLobbyError(t('lobby_ws_waking'));
          state.reconnectTimer = setTimeout(() => connectAndJoin(joinPayload, attempt + 1), 2500 * (attempt + 1));
        }
        return;
      }
      state.reconnectAttempt++;
      if (state.reconnectAttempt > 8) {
        setSessionStatus('offline', 'session_offline_lost');
        showToast(t('session_lost_toast'));
        return;
      }
      const delay = Math.min(30000, 1000 * (2 ** Math.max(0, state.reconnectAttempt - 1)));
      setSessionStatus('reconnecting', 'session_reconnecting_attempt', { n: state.reconnectAttempt });
      state.reconnectTimer = setTimeout(() => connectAndJoin(joinPayload, state.reconnectAttempt), delay);
    };
  }

  function sendCleanLeave() {
    state.intentionalLeave = true;
    if (state.reconnectTimer) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }
    wsSend({ type: 'LEAVE' });
    if (state.ws) {
      try { state.ws.close(1000, 'User left'); } catch {}
    }
    setSessionStatus('offline', 'session_offline_left');
  }

  window.addEventListener('beforeunload', (e) => {
    if (sessionRecorder && sessionRecorder.isRecording()) {
      e.preventDefault();
      e.returnValue = t('dm_record_leave_warn');
    }
    if (state.clientId) sendCleanLeave();
  });

  async function handleServerMessage(msg) {
    switch (msg.type) {
      case 'JOIN_ERROR':
        showLobbyError(msg.error);
        break;

      case 'JOIN_SUCCESS':
        state.clientId = msg.clientId;
        state.role = msg.role;
        state.character = msg.character;
        state.activeLanguageId = msg.activeLanguageId || 'common';
        state.languages = msg.languages || [];
        state.characters = msg.characters || [];
        state.messages = msg.messages || [];

        // A new clientId means every existing PC was negotiated under the old
        // identity; rebuild them from the authoritative snapshot below.
        resetPeerSessions();
        // The server clears whisper state on JOIN but does not echo it back.
        clearWhisperUi();
        state.reconnectAttempt = 0;
        setSessionStatus('online', 'session_online');
        const joinedPeers = msg.peers || [];

        $('lobbyOverlay').classList.add('hidden');
        $('appShell').classList.remove('hidden');

        if (state.role === 'dm') {
          $('dmDashboard').classList.remove('hidden');
          $('dmHandoutControls').classList.remove('hidden');
          $('clearChatBtn').classList.remove('hidden');
          $('dmHearGibberishWrap').classList.remove('hidden');
          $('dmRecordWrap').classList.remove('hidden');
          checkPendingRecordingRecovery();
          updateRecordReminderBanner();
          if (msg.fullStateSnapshot) {
            state.latestSnapshot = msg.fullStateSnapshot;
            checkAndOfferDmBackup(msg.fullStateSnapshot);
          }
        }

        initNoiseGateFromStorage();

        // Install the authoritative peer list BEFORE awaiting microphone permission:
        // existing peers may send WebRTC signaling while the browser prompt is open,
        // and isFreshSignaling would otherwise drop it as "unknown sender".
        // setLocalStream() replaces the outgoing track on every existing sender.
        applyPeerSnapshot(joinedPeers);
        await initLocalAudio();

        renderIdentityHeader();
        renderLanguagePanel();
        renderPeersGrid();
        renderDmDashboard();
        renderChatMessages();
        updateActiveLanguageVisuals();
        break;

      case 'STATE_SYNC':
        state.character = msg.character;
        state.activeLanguageId = msg.activeLanguageId || state.activeLanguageId;
        state.languages = msg.languages || [];
        state.characters = msg.characters || [];
        if (Array.isArray(msg.messages)) state.messages = msg.messages;

        if (state.role === 'dm' && msg.fullStateSnapshot) {
          state.latestSnapshot = msg.fullStateSnapshot;
          saveDmBackup(msg.fullStateSnapshot);
        }

        applyPeerSnapshot(msg.peers || []);

        renderIdentityHeader();
        renderLanguagePanel();
        renderPeersGrid();
        renderDmDashboard();
        renderChatMessages();
        updateActiveLanguageVisuals();
        break;

      case 'IMPORT_SUCCESS':
        $('dmBackupRestoreBanner').classList.add('hidden');
        showToast(t('toast_import_success'));
        break;

      case 'LANGUAGE_SAVED': {
        const key = msg.action === 'deleted'
          ? 'toast_lang_deleted'
          : (msg.action === 'updated' ? 'toast_lang_updated' : 'toast_lang_created');
        const note = msg.storageMode === 'local' ? t('toast_local_cache_note') : '';
        showToast(t(key, { name: langName(msg.languageId, msg.languageName), note }));
        break;
      }

      case 'SELF_WHISPER_UPDATED': {
        const targets = Array.isArray(msg.targets) && msg.targets.length
          ? msg.targets
          : ((msg.targetClientId || msg.targetCharacterId)
            ? [{ clientId: msg.targetClientId, characterId: msg.targetCharacterId, name: msg.targetName }]
            : []);
        if (targets.length > 0) {
          state.whisperTargets = targets.map((item) => ({
            clientId: item.clientId || null,
            characterId: item.characterId || null,
            name: item.name || t('whisper_target_fallback')
          }));
          const label = msg.targetName || state.whisperTargets.map((w) => w.name).join(', ');
          $('whisperTargetLabel').textContent = label;
          $('whisperActiveBanner').classList.remove('hidden');
          $('chatInput').placeholder = t('whisper_chat_placeholder', { name: label });
        } else {
          clearWhisperUi();
        }
        renderPeersGrid();
        break;
      }

      case 'AUDIO_RELAY_CHUNK': {
        // Legacy base64 form, kept so an older server deployment still works.
        const peerState = state.peers.get(msg.fromClientId);
        if (!peerState) break;
        noteRelayFrame(msg.fromClientId);
        if (!shouldPlayRelay(msg.fromClientId)) break;
        const binary = atob(msg.pcmBase64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        await audioEngine.playRelayedAudioChunk(msg.fromClientId, {
          pcm: new Int16Array(bytes.buffer),
          sampleRate: msg.sampleRate
        }, peerState);
        break;
      }

      case 'SELF_LANGUAGE_UPDATED':
        state.activeLanguageId = msg.languageId;
        state.replyPromptDismissed.clear();
        clearReplyPrompt();
        state.languageSelectionPending = null;
        renderLanguagePanel();
        renderPeersGrid();
        updateActiveLanguageVisuals();
        break;

      case 'PEER_JOINED':
        state.peers.set(msg.peer.clientId, msg.peer);
        audioEngine.setPeerAudioPref(msg.peer.clientId, getPeerAudioPref(msg.peer));
        setupPeerConnection(msg.peer.clientId).catch((err) => {
          console.warn('[webrtc] peer setup failed:', msg.peer.clientId, err.message);
        });
        renderPeersGrid();
        break;

      case 'PEER_LEFT':
        state.peers.delete(msg.clientId);
        cleanupPeerConnection(msg.clientId);
        renderPeersGrid();
        break;

      case 'PEER_LANGUAGE_UPDATE': {
        const peer = state.peers.get(msg.clientId);
        if (peer) {
          Object.assign(peer, msg);
          audioEngine.updatePeerLanguage(msg.clientId, peer);
          renderPeersGrid();
          checkReplyPromptForPeer(peer);
        }
        break;
      }

      case 'PEER_SPEAKING_UPDATE': {
        const peer = state.peers.get(msg.clientId);
        if (peer) {
          peer.isSpeaking = msg.isSpeaking;
          peer.speakingLevel = msg.speakingLevel;
          updatePeerSpeakingDom(peer);
          if (sessionRecorder && sessionRecorder.isRecording()) {
            const peerLang = getLanguage(peer.languageId);
            const whisperTargetPeer = peer.whisperTargetId ? state.peers.get(peer.whisperTargetId) : null;
            sessionRecorder.logSpeakerEvent({
              clientId: peer.clientId,
              speaker: peer.displayName || peer.characterId || peer.clientId,
              characterId: peer.characterId || null,
              speaking: !!peer.isSpeaking,
              languageId: peer.languageId || 'common',
              languageName: peer.languageName || peerLang?.name || 'Common',
              isWhisper: !!peer.whisperTargetId,
              whisperTarget: whisperTargetPeer?.displayName || peer.whisperTargetId || null
            });
          }
          if (peer.isSpeaking) {
            audioEngine.ensureRunning?.();
            checkReplyPromptForPeer(peer);
          } else {
            state.replyPromptDismissed.delete(msg.clientId);
            if (state.replyPromptLang?.clientId === msg.clientId) clearReplyPrompt();
          }
        }
        break;
      }

      case 'FORCED_LANGUAGE_NOTICE':
        if (msg.active) {
          showToast(t('toast_dialogue_on', { lang: langName(msg.languageId, msg.languageName) }));
        } else {
          showToast(t('toast_dialogue_off'));
        }
        break;

      case 'CHAT_MESSAGE_NEW':
        state.messages.push(msg.message);
        appendChatMessage(msg.message);
        if (sessionRecorder && sessionRecorder.isRecording() && msg.message) {
          sessionRecorder.logChronicleEvent({
            speaker: msg.message.senderName || 'Unknown',
            characterId: msg.message.senderCharacterId || null,
            languageId: msg.message.originalLanguageId || msg.message.languageId || 'common',
            languageName: msg.message.originalLanguageName || msg.message.languageName || 'Common',
            text: msg.message.text || '',
            isWhisper: !!msg.message.isWhisper,
            whisperTarget: msg.message.whisperTargetName || null
          });
        }
        if (msg.message.isHandout) {
          openHandoutModal(msg.message);
        }
        break;

      case 'CHAT_MESSAGE_UPDATED': {
        const idx = state.messages.findIndex((m) => m.id === msg.message.id);
        if (idx >= 0) {
          state.messages[idx] = msg.message;
          renderChatMessages();
          if (state.activeHandoutMsgId === msg.message.id) {
            openHandoutModal(msg.message);
          }
        }
        break;
      }

      case 'CHAT_MESSAGE_DELETED':
        state.messages = state.messages.filter((m) => m.id !== msg.messageId);
        if (state.activeHandoutMsgId === msg.messageId) {
          state.activeHandoutMsgId = null;
          $('handoutModal').classList.add('hidden');
        }
        renderChatMessages();
        break;

      case 'CHAT_CLEARED':
        state.messages = [];
        state.activeHandoutMsgId = null;
        $('handoutModal').classList.add('hidden');
        renderChatMessages();
        break;

      case 'WEBRTC_OFFER':
        if (!isFreshSignaling(msg)) break;
        await handleWebRtcOffer(msg.fromClientId, msg.payload);
        break;

      case 'WEBRTC_ANSWER':
        if (!isFreshSignaling(msg)) break;
        await handleWebRtcAnswer(msg.fromClientId, msg.payload);
        break;

      case 'WEBRTC_ICE':
        if (!isFreshSignaling(msg)) break;
        await handleWebRtcIce(msg.fromClientId, msg.payload);
        break;

      case 'ERROR':
        if (state.languageSelectionPending &&
            msg.error === 'Your character cannot speak this language.') {
          // The server rejected the optimistic choice; undo it so the user can
          // retry (otherwise the early return would swallow every retry).
          state.activeLanguageId = state.languageSelectionPending.previousId;
          state.languageSelectionPending = null;
          renderLanguagePanel();
          renderPeersGrid();
          updateActiveLanguageVisuals();
        }
        showToast(msg.error);
        break;
    }
  }

  // -------------------- AUDIO & WEBRTC --------------------
  async function initLocalAudio(deviceId = null) {
    try {
      const useAi = audioEngine.aiDenoiseMode !== 'off';
      const baseAudio = {
        echoCancellation: true,
        // Avoid browser double-suppression when DeepFilterNet3 / RNNoise is active.
        noiseSuppression: !useAi,
        // AGC pumps room noise and keyboard clicks up between words.
        autoGainControl: false
      };
      const constraints = {
        audio: deviceId
          ? { deviceId: { exact: deviceId }, ...baseAudio }
          : baseAudio,
        video: false
      };

      const newStream = await navigator.mediaDevices.getUserMedia(constraints);
      if (state.localStream) {
        state.localStream.getTracks().forEach((t) => t.stop());
      }
      state.localStream = newStream;
      state.micEnabled = true;

      const track = newStream.getAudioTracks()[0];
      if (track) track.enabled = !state.micMuted;

      const gatedStream = await audioEngine.setLocalStream(newStream);
      state.outgoingStream = gatedStream || newStream;

      let lastSpeakingSent = null;
      audioEngine.onLocalSpeakingChange = (isSpeaking, level) => {
        if (!document.hidden) {
          $('micLevelBar').style.transform = `scaleX(${Math.max(0, Math.min(1, Number(level) || 0))})`;
        }
        const now = Date.now();
        if (window.PeerSession.shouldSendSpeakingUpdate(lastSpeakingSent, isSpeaking, level, now)) {
          lastSpeakingSent = { at: now, isSpeaking, level };
          wsSend({ type: 'SPEAKING_STATE', isSpeaking, level });
        }
        if (!document.hidden) {
          const selfCard = document.querySelector('.peer-card.self-card');
          if (selfCard) selfCard.classList.toggle('speaking', isSpeaking);
        }
        if (sessionRecorder && sessionRecorder.isRecording()) {
          const selfLang = getLanguage(state.activeLanguageId);
          const whisperPeer = state.whisperTargetId ? state.peers.get(state.whisperTargetId) : null;
          sessionRecorder.logSpeakerEvent({
            clientId: state.clientId || 'dm-self',
            speaker: state.character?.name || 'Game Master',
            characterId: state.character?.id || 'dm',
            speaking: !!isSpeaking,
            languageId: state.activeLanguageId || 'common',
            languageName: selfLang?.name || 'Common',
            isWhisper: !!state.whisperTargetId,
            whisperTarget: whisperPeer?.displayName || state.whisperTargetId || null
          });
        }
      };

      audioEngine.onAudioRelayChunk = (pcmInt16, sampleRate) => {
        if (state.relayTargetIds.size === 0 || !state.clientId) return;
        try {
          // One frame per batch of 8 targets, all carrying the same PCM chunk.
          // Sending only one rotating batch per chunk would drop audio for every
          // listener outside that batch in rooms larger than 8 peers.
          for (const targetIds of relayTargetBatches()) {
            const frame = RelayProtocol.encodeRelayFrame({
              senderId: state.clientId,
              targetIds,
              sampleRate,
              sequence: state.relaySequence++,
              pcm: pcmInt16
            });
            wsSendBinary(frame);
          }
        } catch (err) {
          console.warn('Dropped relay chunk:', err.message);
        }
      };

      const outgoingTrack = state.outgoingStream.getAudioTracks()[0] || track;
      // Update any existing peer connections with the gated audio track
      for (const [peerId, sender] of state.peerSenders.entries()) {
        if (outgoingTrack && sender) {
          await sender.replaceTrack(outgoingTrack);
        }
      }

      await populateMicDevices();
      updateMicButtonUi();
    } catch (err) {
      state.micEnabled = false;
      updateMicButtonUi();
      showToast(t('mic_unavailable'));
    }
  }

  async function populateMicDevices() {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const mics = devices.filter((d) => d.kind === 'audioinput');
      const select = $('micSelect');
      const prev = select.value;
      select.innerHTML = '';
      mics.forEach((m, i) => {
        const opt = document.createElement('option');
        opt.value = m.deviceId;
        opt.textContent = m.label || t('mic_label', { n: i + 1 });
        select.appendChild(opt);
      });
      if (prev && mics.some((m) => m.deviceId === prev)) {
        select.value = prev;
      }
    } catch {}
  }

  function updateMicButtonUi() {
    const btn = $('micToggleBtn');
    const icon = $('micBtnIcon');
    const label = $('micBtnLabel');
    icon.textContent = '';
    if (!state.micEnabled) {
      btn.classList.add('muted');
      label.textContent = t('mic_enable');
      return;
    }
    btn.classList.toggle('muted', state.micMuted);
    label.textContent = state.micMuted ? t('mic_muted') : t('mic_label', { n: '' }).trim();
  }

  $('micToggleBtn').addEventListener('click', async () => {
    if (!state.micEnabled) {
      await initLocalAudio($('micSelect').value || null);
      return;
    }
    state.micMuted = !state.micMuted;
    const track = state.localStream?.getAudioTracks()[0];
    if (track) track.enabled = !state.micMuted;
    audioEngine.setLocalMicMuted?.(state.micMuted);
    updateMicButtonUi();
  });

  $('micSelect').addEventListener('change', async (e) => {
    if (e.target.value) {
      await initLocalAudio(e.target.value);
    }
  });

  $('atmosphericToggle').addEventListener('change', (e) => {
    audioEngine.setAtmosphericEnabled(e.target.checked);
  });

  $('dmHearGibberishToggle').addEventListener('change', (e) => {
    audioEngine.setDmHearAsGibberish(e.target.checked);
  });

  function updateRecordSavedBadge(totalBytes) {
    const badge = $('dmRecordSavedBadge');
    if (!badge) return;
    const mb = (Math.max(0, Number(totalBytes) || 0) / (1024 * 1024)).toFixed(1);
    badge.textContent = `✓ ${mb} MB`;
  }

  function updateRecordPauseUi(isPaused) {
    const bar = $('dmRecordBar');
    const icon = $('dmRecordPauseIcon');
    const label = $('dmRecordPauseLabel');
    if (bar) bar.classList.toggle('paused', isPaused);
    if (icon) icon.textContent = isPaused ? '▶' : '‖';
    if (label) label.textContent = t(isPaused ? 'dm_record_resume' : 'dm_record_pause');
  }

  function updateRecordReminderBanner() {
    const banner = $('dmRecordReminderBanner');
    if (!banner) return;
    const active = !!(sessionRecorder && sessionRecorder.isRecording());
    const show = state.role === 'dm' && !state.recordReminderDismissed && !active;
    banner.classList.toggle('hidden', !show);
  }

  $('dmRecordReminderStartBtn')?.addEventListener('click', () => {
    $('dmRecordBtn')?.click();
  });

  $('dmRecordReminderDismissBtn')?.addEventListener('click', () => {
    state.recordReminderDismissed = true;
    updateRecordReminderBanner();
  });

  function updateRecordUi(isRecording) {
    const btn = $('dmRecordBtn');
    const label = $('dmRecordLabel');
    const timer = $('dmRecordTimer');
    const bar = $('dmRecordBar');
    if (!btn || !label || !timer) return;
    if (isRecording) state.recordReminderDismissed = true;
    updateRecordReminderBanner();
    btn.classList.toggle('recording', isRecording);
    label.textContent = t(isRecording ? 'dm_record_stop' : 'dm_record_start');
    timer.classList.toggle('hidden', !isRecording);
    if (bar) bar.classList.toggle('hidden', !isRecording);
    if (!isRecording) {
      timer.textContent = '00:00:00';
      updateRecordSavedBadge(0);
      updateRecordPauseUi(false);
      const countEl = $('dmRecordMarkerCount');
      if (countEl) countEl.textContent = '0';
    }
  }

  function pinRecordMarker(category) {
    if (!sessionRecorder || !sessionRecorder.isRecording()) return;
    const noteInput = $('dmRecordNoteInput');
    const note = noteInput ? noteInput.value.trim() : '';
    const marker = sessionRecorder.addMarker({ category, note });
    if (!marker) return;
    if (noteInput) noteInput.value = '';
    const countEl = $('dmRecordMarkerCount');
    if (countEl) countEl.textContent = String(sessionRecorder.markers.length);
    const formatClock = window.FeriaSessionRecorderUtils?.formatDurationClock || ((s) => `${s}s`);
    const catKey = `dm_marker_${category}`;
    const catLabel = t(catKey) !== catKey ? t(catKey) : category;
    showToast(t('dm_marker_pinned', { cat: catLabel, time: formatClock(marker.t) }));
  }

  function toggleRecordPause() {
    if (!sessionRecorder || !sessionRecorder.isRecording()) return;
    if (sessionRecorder.isPaused()) {
      sessionRecorder.resume();
      updateRecordPauseUi(false);
    } else {
      sessionRecorder.pause();
      updateRecordPauseUi(true);
    }
  }

  $('dmRecordPauseBtn')?.addEventListener('click', toggleRecordPause);

  document.querySelectorAll('.record-marker-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      pinRecordMarker(btn.dataset.markerCat || 'important');
    });
  });

  $('dmRecordNoteForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    pinRecordMarker('important');
  });

  document.addEventListener('keydown', (e) => {
    if (state.role !== 'dm' || !sessionRecorder || !sessionRecorder.isRecording()) return;
    if (!e.altKey || e.ctrlKey || e.metaKey) return;
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    const codeMap = {
      Digit1: 'combat',
      Digit2: 'loot',
      Digit3: 'quest',
      Digit4: 'important'
    };
    if (codeMap[e.code]) {
      e.preventDefault();
      pinRecordMarker(codeMap[e.code]);
    } else if (e.code === 'KeyP') {
      e.preventDefault();
      toggleRecordPause();
    }
  });

  let sessionSaveDirHandle = null;
  const dmRecordFolderBtn = $('dmRecordFolderBtn');
  if (dmRecordFolderBtn && typeof window.showDirectoryPicker === 'function') {
    dmRecordFolderBtn.classList.remove('hidden');
    dmRecordFolderBtn.addEventListener('click', async () => {
      try {
        const handle = await window.showDirectoryPicker({ mode: 'readwrite' });
        if (handle) {
          sessionSaveDirHandle = handle;
          const label = $('dmRecordFolderLabel');
          if (label) label.textContent = `✓ ${handle.name}`;
          showToast(t('dm_record_folder_set', { name: handle.name }));
        }
      } catch {}
    });
  }

  async function persistRecordedResult(result, { recovered = false } = {}) {
    if (!result) return;
    const saveFn = window.FeriaSessionRecorderUtils?.saveBlobToDirectory;
    if (sessionSaveDirHandle && typeof saveFn === 'function') {
      try {
        await saveFn(sessionSaveDirHandle, result.audioFilename, result.audioBlob);
        const metaBlob = new Blob([JSON.stringify(result.meta, null, 2)], { type: 'application/json' });
        await saveFn(sessionSaveDirHandle, result.metaFilename, metaBlob);
        showToast(t('dm_record_folder_saved', { dir: sessionSaveDirHandle.name, audio: result.audioFilename }));
        return;
      } catch {
        showToast(t('dm_record_folder_fallback'));
      }
    }
    window.FeriaSessionRecorder.triggerDownloads(result);
    showToast(t(recovered ? 'dm_record_recovered' : 'dm_record_saved', { audio: result.audioFilename }));
  }

  $('dmRecordBtn')?.addEventListener('click', async () => {
    if (!sessionRecorder) return;
    if (sessionRecorder.isRecording()) {
      if (recordTimerInterval) {
        clearInterval(recordTimerInterval);
        recordTimerInterval = null;
      }
      const result = await sessionRecorder.stop();
      audioEngine.stopRecordingTap();
      updateRecordUi(false);
      await persistRecordedResult(result, { recovered: false });
      return;
    }

    if (typeof MediaRecorder === 'undefined') {
      showToast(t('dm_record_unsupported'));
      return;
    }

    try {
      const stream = await audioEngine.getRecordingStream();
      const audioLayout = typeof audioEngine.getRecordingAudioLayout === 'function'
        ? audioEngine.getRecordingAudioLayout()
        : 'mono_mixed';
      const participants = [
        {
          clientId: state.clientId || 'dm-self',
          name: state.character?.name || 'Game Master',
          characterId: state.character?.id || 'dm',
          role: state.role || 'dm'
        },
        ...[...state.peers.values()].map((p) => ({
          clientId: p.clientId,
          name: p.displayName || p.characterId || p.clientId,
          characterId: p.characterId || null,
          role: p.role || 'player'
        }))
      ];
      sessionRecorder.start({ stream, participants, audioLayout });
      updateRecordUi(true);
      const formatClock = window.FeriaSessionRecorderUtils?.formatDurationClock || ((s) => `${s}s`);
      recordTimerInterval = setInterval(() => {
        const timer = $('dmRecordTimer');
        if (timer && sessionRecorder.isRecording()) {
          timer.textContent = formatClock(sessionRecorder.getElapsedSeconds());
        }
      }, 1000);
    } catch (err) {
      audioEngine.stopRecordingTap();
      updateRecordUi(false);
      showToast(err?.message || t('dm_record_unsupported'));
    }
  });

  function applyNoiseGatePct(pct) {
    const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
    $('noiseGateSlider').value = String(clamped);
    $('noiseGateLabel').textContent = `${clamped}%`;
    $('micGateMarker').style.left = `${clamped}%`;
    const threshold = clamped === 0 ? 0.0005 : 0.001 + Math.pow(clamped / 100, 1.8) * 0.119;
    audioEngine.setNoiseGateThreshold(threshold);
    try { localStorage.setItem(LS_KEYS.NOISE_GATE, String(clamped)); } catch {}
  }

  function updateDenoiseStatusUi(engine) {
    const el = $('aiDenoiseStatus');
    if (!el) return;
    const normalized = engine || 'off';
    el.dataset.engine = normalized;
    const keyMap = {
      loading: 'ai_denoise_status_loading',
      deepfilternet: 'ai_denoise_status_dfn3',
      rnnoise: 'ai_denoise_status_rnnoise',
      off: 'ai_denoise_status_off'
    };
    el.textContent = t(keyMap[normalized] || 'ai_denoise_status_off');
  }

  audioEngine.onDenoiseStatusChange = (engine, reason) => {
    updateDenoiseStatusUi(engine);
    if (reason === 'overload') {
      showToast(t('ai_denoise_overload_toast'));
    }
  };

  function normalizeStoredDenoiseMode(raw) {
    if (raw === 'deepfilternet' || raw === 'rnnoise' || raw === 'off') return raw;
    if (raw === '1') return 'deepfilternet';
    if (raw === '0') return 'off';
    return 'deepfilternet';
  }

  function initNoiseGateFromStorage() {
    let saved = 30;
    try {
      const raw = localStorage.getItem(LS_KEYS.NOISE_GATE);
      if (raw !== null) saved = Number(raw);
    } catch {}
    applyNoiseGatePct(saved);

    let mode = 'deepfilternet';
    try {
      mode = normalizeStoredDenoiseMode(localStorage.getItem(LS_KEYS.AI_DENOISE));
    } catch {}
    const selectEl = $('aiDenoiseMode');
    if (selectEl) selectEl.value = mode;
    audioEngine.setAiDenoiseMode(mode);
    updateDenoiseStatusUi(audioEngine.activeDenoiseEngine || (mode === 'off' ? 'off' : 'loading'));
  }

  $('noiseGateSlider').addEventListener('input', (e) => {
    applyNoiseGatePct(e.target.value);
  });

  $('aiDenoiseMode')?.addEventListener('change', async (e) => {
    const mode = normalizeStoredDenoiseMode(e.target.value);
    audioEngine.setAiDenoiseMode(mode);
    try { localStorage.setItem(LS_KEYS.AI_DENOISE, mode); } catch {}
    const track = state.localStream?.getAudioTracks?.()[0];
    if (track && typeof track.applyConstraints === 'function') {
      try {
        await track.applyConstraints({
          echoCancellation: true,
          autoGainControl: false,
          noiseSuppression: mode === 'off'
        });
      } catch {}
    }
  });

  $('stopWhisperBtn').addEventListener('click', () => {
    wsSend({ type: 'SET_WHISPER_TARGET', targetClientIds: [], targetCharacterIds: [] });
  });

  $('selfMonitorBtn').addEventListener('click', async () => {
    const next = !audioEngine.selfMonitorEnabled;
    if (next && !state.micEnabled) {
      await initLocalAudio($('micSelect').value || null);
    }
    await audioEngine.enableSelfMonitor(next);
    $('selfMonitorBtn').classList.toggle('btn-active', next);
    $('selfMonitorMode').classList.toggle('hidden', !next);
    if (next) {
      audioEngine.updateSelfLanguagePreset(getLanguage(state.activeLanguageId));
    }
  });

  $('selfMonitorMode').addEventListener('change', (e) => {
    audioEngine.setSelfMonitorMode(e.target.value);
  });

  $('switchCharBtn').addEventListener('click', () => {
    sendCleanLeave();
    setTimeout(() => {
      window.location.href = window.location.pathname;
    }, 80);
  });

  function formatConnStateLabel(connState) {
    if (connState === 'connected') return `<span class="conn-dot connected"></span><span>${escapeHtml(t('conn_connected'))}</span>`;
    if (connState === 'relay') return `<span class="conn-dot relay"></span><span>${escapeHtml(t('conn_relay'))}</span>`;
    if (connState === 'reconnecting') return `<span class="conn-dot reconnecting"></span><span>${escapeHtml(t('conn_reconnecting'))}</span>`;
    if (connState === 'failed') return `<span class="conn-dot failed"></span><span>${escapeHtml(t('conn_failed'))}</span>`;
    return `<span class="conn-dot connecting"></span><span>${escapeHtml(t('conn_connecting'))}</span>`;
  }

  function setPeerConnState(peerId, connState) {
    if (state.peerConnStates.get(peerId) === connState) return;
    state.peerConnStates.set(peerId, connState);
    // Keep the relay tap armed for every state except a confirmed direct
    // connection. Otherwise a peer that never establishes WebRTC (common
    // across restrictive NATs) is never a relay target, so no relay audio is
    // ever sent, relay availability is never detected, and the UI is stuck on
    // "Reconnecting..." forever.
    if (window.PeerSession.shouldSendRelay(connState)) state.relayTargetIds.add(peerId);
    else {
      state.relayTargetIds.delete(peerId);
      // Drop relay audio that was already scheduled for playback; otherwise it
      // overlaps the fresh WebRTC stream and sounds like a loop.
      audioEngine.stopRelayPlayback(peerId);
    }
    audioEngine.setRelayTargetsCount(state.relayTargetIds.size);

    const card = document.querySelector(`.peer-card[data-client-id="${peerId}"]`);
    if (card) card.dataset.connState = connState;
    const badge = document.querySelector(`.peer-card[data-client-id="${peerId}"] .peer-conn-label`);
    if (badge) {
      badge.innerHTML = formatConnStateLabel(connState);
      badge.dataset.connState = connState;
    }
  }

  function getTransport(peerId) {
    let transport = state.transports.get(peerId);
    if (!transport) {
      const polite = Boolean(state.clientId && state.clientId > peerId);
      transport = new window.PeerSession.TransportStateMachine({
        fallbackMs: 6000,
        baseBackoffMs: polite ? 15000 : 8000,
        maxBackoffMs: 120000,
        stableDirectMs: 60000
      });
      transport.reset(Date.now());
      state.transports.set(peerId, transport);
    }
    return transport;
  }

  function isPcConnected(pc) {
    return Boolean(
      pc && (pc.connectionState === 'connected' ||
        pc.iceConnectionState === 'connected' ||
        pc.iceConnectionState === 'completed')
    );
  }

  function noteRelayFrame(peerId) {
    const action = getTransport(peerId).noteRelayAvailable(Date.now());
    if (action === 'use-relay') setPeerConnState(peerId, 'relay');
  }

  /**
   * Every relay target must receive every PCM chunk. A binary frame holds at
   * most 8 ids, so larger rooms are split into several frames per chunk; peers
   * already known to be on relay go into the earliest frames.
   */
  function relayTargetBatches() {
    const ids = [...state.relayTargetIds];
    if (!ids.length) return [];
    const priority = ids.filter((id) => ['relay', 'reconnecting', 'failed']
      .includes(state.peerConnStates.get(id)));
    const prioritySet = new Set(priority);
    const rest = ids.filter((id) => !prioritySet.has(id));
    return window.RelayProtocol.chunkRelayTargets([...priority, ...rest]);
  }

  function shouldPlayRelay(peerId) {
    return window.PeerSession.shouldPlayRelay(
      peerId, state.peers, state.transports, state.directAudioPeers
    );
  }

  function isFreshSignaling(msg) {
    // The server stamps fromClientId from the authenticated socket. Sessions get
    // a new id on every join, so stale signaling drops out naturally when the
    // peer snapshot is reconciled — no client-controlled epoch comparison.
    return typeof msg.fromClientId === 'string' && state.peers.has(msg.fromClientId);
  }

  function plainDescription(value) {
    if (!value) return value;
    const plain = typeof value.toJSON === 'function' ? value.toJSON() : { ...value };
    if (plain.type === undefined && value.type !== undefined) plain.type = value.type;
    if (plain.sdp === undefined && value.sdp !== undefined) plain.sdp = value.sdp;
    if (plain.sdp && window.PeerSession?.tuneOpusSdp) {
      plain.sdp = window.PeerSession.tuneOpusSdp(plain.sdp, { maxBitrate: 32000 });
    }
    return plain;
  }

  function plainCandidate(value) {
    return value && typeof value.toJSON === 'function' ? value.toJSON() : value;
  }

  function getNegotiator(peerId) {
    let negotiator = state.negotiators.get(peerId);
    if (!negotiator) {
      const generation = state.pcGenerations.get(peerId);
      const expectedPc = state.peerConnections.get(peerId);
      negotiator = new window.PeerSession.PerfectNegotiator({
        polite: state.clientId > peerId,
        send: (description) => {
          // createOffer/createAnswer can finish after a reconnect replaced the PC.
          // Never let a description from the old generation reach the new peer.
          if (state.pcGenerations.get(peerId) !== generation ||
              state.peerConnections.get(peerId) !== expectedPc) return;
          wsSend({
            type: description.type === 'offer' ? 'WEBRTC_OFFER' : 'WEBRTC_ANSWER',
            targetClientId: peerId,
            payload: plainDescription(description)
          });
        }
      });
      state.negotiators.set(peerId, negotiator);
    }
    // clientId changes on every WS reconnect; politeness must follow it or both
    // sides can end up impolite and deadlock on glare.
    negotiator.polite = state.clientId > peerId;
    return negotiator;
  }

  /** Drops all WebRTC state built under a previous local clientId. */
  function resetPeerSessions() {
    for (const peerId of [...state.peers.keys()]) cleanupPeerConnection(peerId);
    state.peers = new Map();
    state.peerConnections.clear();
    state.peerSenders.clear();
    state.peerConnStates.clear();
    state.peerConnTimers.clear();
    state.pendingIceCandidates.clear();
    state.relayTargetIds.clear();
    state.directAudioPeers.clear();
    state.remoteTrackPeers.clear();
    state.pendingIceRestart.clear();
    state.transports.clear();
    state.negotiators.clear();
    state.pcGenerations.clear();
    audioEngine.setRelayTargetsCount(0);
  }

  function applyPeerSnapshot(snapshotPeers) {
    const snapshot = new Map((snapshotPeers || []).map((p) => [p.clientId, p]));
    const diff = window.PeerSession.reconcilePeers(state.peers, snapshot);
    for (const id of diff.removed) cleanupPeerConnection(id);
    state.peers = snapshot;
    for (const peer of state.peers.values()) {
      audioEngine.setPeerAudioPref(peer.clientId, getPeerAudioPref(peer));
    }
    for (const peer of diff.added) {
      setupPeerConnection(peer.clientId).catch((err) => {
        console.error('[webrtc] setup failed:', peer.clientId, err.message);
      });
      checkReplyPromptForPeer(peer);
    }
    for (const peer of diff.updated) {
      audioEngine.updatePeerLanguage(peer.clientId, peer);
      checkReplyPromptForPeer(peer);
    }
  }

  async function setupPeerConnection(peerId, forceInitiator = false, reuseTransport = false) {
    cleanupPeerConnection(peerId, { keepTransport: true });
    const transport = getTransport(peerId);
    // A recreated PC for the same peer must keep its relay/backoff history;
    // otherwise repeated ICE restarts restart the fallback probe window forever.
    if (!reuseTransport) transport.reset(Date.now());
    setPeerConnState(peerId, 'connecting');

    const generation = (state.pcGenerations.get(peerId) || 0) + 1;
    state.pcGenerations.set(peerId, generation);
    const isCurrent = (pc) =>
      state.pcGenerations.get(peerId) === generation &&
      state.peerConnections.get(peerId) === pc &&
      pc.signalingState !== 'closed';

    let pc;
    try {
      pc = new RTCPeerConnection(ICE_CONFIG);
    } catch (err) {
      setPeerConnState(peerId, 'failed');
      throw err;
    }
    state.peerConnections.set(peerId, pc);
    const negotiator = getNegotiator(peerId);

    const peer = state.peers.get(peerId);
    if (peer) audioEngine.setPeerAudioPref(peerId, getPeerAudioPref(peer));

    const streamForSend = state.outgoingStream || state.localStream;
    const track = streamForSend?.getAudioTracks()[0];
    let sender;
    if (track) {
      sender = pc.addTrack(track, streamForSend);
    } else {
      sender = pc.addTransceiver('audio', { direction: 'sendrecv' }).sender;
    }
    state.peerSenders.set(peerId, sender);
    if (sender && typeof sender.getParameters === 'function' && typeof sender.setParameters === 'function') {
      try {
        const params = sender.getParameters();
        if (params && Array.isArray(params.encodings) && params.encodings.length > 0) {
          params.encodings[0].maxBitrate = 32000;
          sender.setParameters(params).catch(() => {});
        }
      } catch {}
    }

    const clearDisconnectTimer = () => {
      const timer = state.peerConnTimers.get(peerId);
      if (timer) {
        clearTimeout(timer);
        state.peerConnTimers.delete(peerId);
      }
    };

    const failOverToRelay = () => {
      if (!isCurrent(pc) || isPcConnected(pc)) return;
      clearDisconnectTimer();
      state.directAudioPeers.delete(peerId);
      if (state.ws && state.ws.readyState === WebSocket.OPEN) {
        transport.relayAvailable = true;
      }
      transport.noteDirectFailure(Date.now());
      setPeerConnState(peerId, transport.canSendRelay ? 'relay' : 'reconnecting');
    };

    const checkConnection = () => {
      if (!isCurrent(pc)) return;
      const cState = pc.connectionState;
      const iState = pc.iceConnectionState;
      if (isPcConnected(pc)) {
        clearDisconnectTimer();
        audioEngine.stopRelayPlayback(peerId);
        state.directAudioPeers.add(peerId);
        transport.noteDirectConnected(Date.now());
        setPeerConnState(peerId, 'connected');
      } else if (cState === 'failed' || iState === 'failed' || cState === 'closed') {
        failOverToRelay();
      } else if (cState === 'disconnected' || iState === 'disconnected') {
        // Give ICE 4s to self-recover from transient packet loss before failing over.
        if (!state.peerConnTimers.has(peerId)) {
          state.peerConnTimers.set(peerId, setTimeout(failOverToRelay, 4000));
        }
      }
    };
    pc.onconnectionstatechange = checkConnection;
    pc.oniceconnectionstatechange = checkConnection;

    // Perfect negotiation: onnegotiationneeded is the only offer source, so the
    // answerer never auto-offers after receiving a remote offer.
    pc.onnegotiationneeded = () => {
      if (!isCurrent(pc)) return;
      negotiator.onNegotiationNeeded(pc).then((sent) => {
        if (sent) state.pendingIceRestart.delete(peerId);
      }).catch((err) => {
        console.warn('[webrtc] negotiation failed:', peerId, err.message);
      });
    };

    pc.onicecandidate = (event) => {
      if (!event.candidate || !isCurrent(pc)) return;
      const candidate = event.candidate.toJSON ? event.candidate.toJSON() : event.candidate;
      wsSend({ type: 'WEBRTC_ICE', targetClientId: peerId, payload: plainCandidate(candidate) });
    };

    pc.ontrack = async (event) => {
      if (!isCurrent(pc)) return;
      const stream = event.streams[0] || new MediaStream([event.track]);
      try {
        const attached = await audioEngine.attachPeerStream(
          peerId, stream, state.peers.get(peerId), () => isCurrent(pc)
        );
        if (!attached) return;
      } catch (err) {
        if (state.pcGenerations.get(peerId) === generation) {
          state.remoteTrackPeers.delete(peerId);
          state.directAudioPeers.delete(peerId);
        }
        console.warn('[webrtc] attach stream failed:', peerId, err.message);
        return;
      }
      if (!isCurrent(pc)) {
        // A cleanup during the await already detached this stream. Do not let a
        // stale continuation re-add the marker for a newer peer connection.
        if (state.pcGenerations.get(peerId) === generation) {
          state.remoteTrackPeers.delete(peerId);
          state.directAudioPeers.delete(peerId);
        }
        return;
      }
      state.remoteTrackPeers.add(peerId);
      // Only silence relay once ICE/transport actually connected; ontrack fires
      // as soon as SDP is applied even when ICE never establishes a direct path.
      if (isPcConnected(pc)) {
        audioEngine.stopRelayPlayback(peerId);
        state.directAudioPeers.add(peerId);
      }
      const pref = getPeerAudioPref(state.peers.get(peerId));
      audioEngine.setPeerVolume(peerId, pref.volume);
      audioEngine.setPeerMuted(peerId, pref.muted);
    };

    if (forceInitiator) {
      try {
        await negotiator.onNegotiationNeeded(pc);
      } catch (err) {
        console.warn('[webrtc] initial offer failed:', peerId, err.message);
      }
    }
  }

  async function flushPendingIce(peerId, pc) {
    const queued = state.pendingIceCandidates.get(peerId);
    state.pendingIceCandidates.delete(peerId);
    if (!queued || queued.length === 0) return;
    for (const cand of queued) {
      try { await pc.addIceCandidate(new RTCIceCandidate(cand)); } catch {}
    }
  }

  async function handleWebRtcOffer(fromPeerId, offer) {
    let pc = state.peerConnections.get(fromPeerId);
    if (!pc || pc.signalingState === 'closed') {
      await setupPeerConnection(fromPeerId, false, true);
      pc = state.peerConnections.get(fromPeerId);
    }
    if (!pc) return;
    const negotiator = getNegotiator(fromPeerId);
    if (!await negotiator.onRemoteDescription(pc, offer)) return;
    if (negotiator.shouldAcceptCandidate()) await flushPendingIce(fromPeerId, pc);
  }

  async function handleWebRtcAnswer(fromPeerId, answer) {
    const pc = state.peerConnections.get(fromPeerId);
    if (!pc || pc.signalingState === 'closed') return;
    const negotiator = getNegotiator(fromPeerId);
    if (await negotiator.onRemoteDescription(pc, answer)) {
      await flushPendingIce(fromPeerId, pc);
    }
  }

  async function handleWebRtcIce(fromPeerId, candidate) {
    const pc = state.peerConnections.get(fromPeerId);
    const negotiator = getNegotiator(fromPeerId);
    if (!negotiator.shouldAcceptCandidate()) return;
    if (!pc || pc.signalingState === 'closed' || !pc.remoteDescription || !pc.remoteDescription.type) {
      const queued = state.pendingIceCandidates.get(fromPeerId) || [];
      queued.push(candidate);
      state.pendingIceCandidates.set(fromPeerId, window.PeerSession.capIceQueue(queued, state.maxIceCandidates));
      return;
    }
    try { await pc.addIceCandidate(new RTCIceCandidate(candidate)); } catch {}
  }

  function cleanupPeerConnection(peerId, options = {}) {
    clearTimeout(state.peerConnTimers.get(peerId));
    state.peerConnTimers.delete(peerId);
    state.peerConnStates.delete(peerId);
    state.pendingIceCandidates.delete(peerId);
    state.pendingIceRestart.delete(peerId);
    state.relayTargetIds.delete(peerId);
    state.directAudioPeers.delete(peerId);
    state.remoteTrackPeers.delete(peerId);
    state.negotiators.delete(peerId);
    if (!options.keepTransport) {
      state.transports.delete(peerId);
      audioEngine.detachPeerStream(peerId);
    }
    state.pcGenerations.set(peerId, (state.pcGenerations.get(peerId) || 0) + 1);
    audioEngine.setRelayTargetsCount(state.relayTargetIds.size);

    const pc = state.peerConnections.get(peerId);
    if (pc) {
      pc.onnegotiationneeded = null;
      pc.onicecandidate = null;
      pc.ontrack = null;
      pc.onconnectionstatechange = null;
      pc.oniceconnectionstatechange = null;
      try { pc.close(); } catch {}
    }
    state.peerConnections.delete(peerId);
    state.peerSenders.delete(peerId);
  }

  async function restartIce(peerId, { force = false } = {}) {
    const pc = state.peerConnections.get(peerId);
    if (!force && pc && isPcConnected(pc)) {
      state.pendingIceRestart.delete(peerId);
      audioEngine.stopRelayPlayback(peerId);
      state.directAudioPeers.add(peerId);
      getTransport(peerId).noteDirectConnected(Date.now());
      setPeerConnState(peerId, 'connected');
      return;
    }
    state.directAudioPeers.delete(peerId);
    if (pc && pc.signalingState !== 'closed') {
      state.pendingIceRestart.add(peerId);
      try {
        pc.restartIce();
        const sent = await getNegotiator(peerId).onNegotiationNeeded(pc);
        // If an in-flight offer suppressed this attempt, the negotiationneeded
        // event (or a later tick) will retry once signaling is stable again.
        if (sent) state.pendingIceRestart.delete(peerId);
        return;
      } catch (err) {
        state.pendingIceRestart.delete(peerId);
        console.warn('[webrtc] ICE restart failed:', peerId, err.message);
      }
    }
    await setupPeerConnection(peerId, true, true);
  }

  async function reconnectPeer(peerId) {
    showToast(t('peer_reconnect_toast'));
    getTransport(peerId).manualReconnect(Date.now());
    try {
      await restartIce(peerId, { force: true });
    } catch (err) {
      console.error('[webrtc] manual reconnect failed:', err);
      setPeerConnState(peerId, 'failed');
    }
  }

  // Periodic transport ticks recover direct audio after a relay fallback.
  setInterval(() => {
    if (!state.clientId) return;
    audioEngine.ensureRunning?.();
    const now = Date.now();
    for (const [peerId, transport] of state.transports) {
      if (!state.peers.has(peerId)) continue;
      const pendingPc = state.peerConnections.get(peerId);
      if (state.pendingIceRestart.has(peerId) && pendingPc) {
        if (isPcConnected(pendingPc)) {
          state.pendingIceRestart.delete(peerId);
        } else if (pendingPc.signalingState === 'stable') {
          getNegotiator(peerId).onNegotiationNeeded(pendingPc).then((sent) => {
            if (sent) state.pendingIceRestart.delete(peerId);
          }).catch(() => {});
        }
      }
      if (state.ws && state.ws.readyState === WebSocket.OPEN) {
        transport.relayAvailable = true;
      }
      const action = transport.tick(now);
      if (action === 'use-relay') {
        setPeerConnState(peerId, 'relay');
      } else if (action === 'restart-ice') {
        // Keep sending relay audio while probing if a relay path is known.
        if (!transport.relayAvailable) setPeerConnState(peerId, 'reconnecting');
        restartIce(peerId).catch((err) => {
          console.warn('[webrtc] scheduled restart failed:', peerId, err.message);
        });
      }
    }
  }, 1000);

  // -------------------- UI RENDERING --------------------
  function renderIdentityHeader() {
    if (state.role === 'dm') {
      $('myAvatarIcon').textContent = '♔';
      $('myDisplayName').textContent = t('dm_name');
      $('myRoleTitle').textContent = t('dm_role_title');
      $('myBuffsBar').innerHTML = '';
      return;
    }
    const c = state.character;
    if (!c) return;
    $('myAvatarIcon').textContent = c.icon;
    $('myAvatarIcon').style.borderColor = c.avatarColor;
    $('myDisplayName').textContent = c.name;
    $('myRoleTitle').textContent = c.title;

    const buffs = [];
    if (c.comprehendLanguages) buffs.push('<span class="buff-badge">Comprehend Languages</span>');
    if (c.tongues) buffs.push('<span class="buff-badge">Tongues</span>');
    $('myBuffsBar').innerHTML = buffs.join('');
  }

  function selectActiveLanguage(languageId) {
    if (state.activeLanguageId === languageId) return;
    const previousId = state.activeLanguageId;
    state.languageSelectionPending = { languageId, previousId };
    wsSend({ type: 'ACTIVE_LANGUAGE_CHANGE', languageId });
    state.activeLanguageId = languageId;
    if (state.replyPromptLang && state.replyPromptLang.languageId === languageId) {
      $('replyPromptBanner').classList.add('hidden');
      state.replyPromptLang = null;
    }
    renderLanguagePanel();
    renderPeersGrid();
    updateActiveLanguageVisuals();
  }

  const ALTAR_RUNE_SAMPLES = {
    common: '',
    elvish: 'αεληθ ωλψ',
    runic: 'ᚠᚢᚦᚨ ᚱᚲᚷᚹ',
    infernal: 'ΨΩ∆ ‡ѮѲ',
    draconic: 'ΔΛΣ ᚠᚲᛉ',
    druidic: 'ᚠᚦ❧ ᛉᛟ',
    alien: '⊗⊕◈ ⌖⌗',
    ancient: 'ΑΒΓѢ ѦѮѰ',
    imperial: '⌬⌖⌸ §0F',
    steppe: 'ҚҒҢ ӨӘҖ',
    cipher: '†‡§ ◊※'
  };

  function updateActiveLanguageVisuals() {
    const lang = getLanguage(state.activeLanguageId) || { id: 'common', name: 'Common', icon: '◈', color: '#c89d54', scriptStyle: 'common' };
    const displayLangName = langName(lang);
    const shell = $('appShell');
    const isForeign = lang.id !== 'common';
    const accentColor = isForeign ? lang.color : '#c89d54';

    shell.style.setProperty('--active-lang-color', accentColor);
    shell.classList.toggle('foreign-lang-active', isForeign);

    $('altarSealIcon').textContent = lang.icon;
    $('altarLangName').textContent = displayLangName;
    $('altarRuneSample').textContent = ALTAR_RUNE_SAMPLES[lang.scriptStyle] || '';
    $('altarStatusText').textContent = isForeign
      ? t('altar_status_foreign')
      : t('altar_status_common');
    $('altarResetBtn').classList.toggle('hidden', !isForeign);

    const banner = $('activeLangBanner');
    banner.classList.toggle('hidden', !isForeign);
    $('activeLangBannerIcon').textContent = lang.icon;
    $('activeLangBannerName').textContent = displayLangName;

    $('chatWritingLangBadge').textContent = `${lang.icon} ${displayLangName}`;
    $('chatWritingLangBadge').style.borderColor = accentColor;

    if (!state.isBuilderPreviewing) {
      audioEngine.updateSelfLanguagePreset(lang);
    }
  }

  $('resetToCommonBtn').addEventListener('click', () => selectActiveLanguage('common'));
  $('altarResetBtn').addEventListener('click', () => selectActiveLanguage('common'));

  function renderLanguagePanel() {
    const container = $('languageButtonsContainer');
    container.innerHTML = '';

    const categories = [
      { key: 'standard', label: t('cat_standard') },
      { key: 'exotic', label: t('cat_exotic') },
      { key: 'feria', label: t('cat_feria') }
    ];

    categories.forEach((cat) => {
      const groupLangs = state.languages.filter((l) => l.category === cat.key);
      if (groupLangs.length === 0) return;

      const wrap = document.createElement('div');
      wrap.innerHTML = `<div class="lang-cat-label">${escapeHtml(cat.label)}</div>`;
      const grid = document.createElement('div');
      grid.className = 'lang-btn-grid';

      groupLangs.forEach((lang) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `lang-btn ${state.activeLanguageId === lang.id ? 'active' : ''}`;
        btn.style.setProperty('--lang-color', lang.color);
        btn.innerHTML = `<span class="lang-btn-icon">${escapeHtml(lang.icon)}</span><span class="lang-btn-name">${escapeHtml(langName(lang))}</span>`;

        if (state.role === 'dm' && lang.id !== 'common') {
          const editSpan = document.createElement('span');
          editSpan.className = 'lang-edit-trigger';
          editSpan.title = t('lang_edit_title');
          editSpan.textContent = '❖';
          editSpan.addEventListener('click', (e) => {
            e.stopPropagation();
            openLangBuilder(lang);
          });
          btn.appendChild(editSpan);
        }

        btn.addEventListener('click', () => selectActiveLanguage(lang.id));

        if (state.role === 'dm') {
          btn.addEventListener('mouseenter', () => highlightUnderstanders(lang.id));
          btn.addEventListener('mouseleave', () => highlightUnderstanders(null));
        }

        grid.appendChild(btn);
      });

      wrap.appendChild(grid);
      container.appendChild(wrap);
    });
  }

  function highlightUnderstanders(langId) {
    state.hoveredLanguageId = langId;
    if (!langId) {
      $('hoverUnderstandHint').textContent = '';
      document.querySelectorAll('.peer-card').forEach((el) => el.classList.remove('understand-highlight'));
      return;
    }

    const lang = getLanguage(langId);
    const matchingChars = state.characters.filter(
      (c) => langId === 'common' || c.comprehendLanguages || c.tongues || (c.languages || []).includes(langId)
    );
    const names = matchingChars.map((c) => c.name);
    const lName = langName(lang);
    $('hoverUnderstandHint').textContent = names.length
      ? t('understand_some', { lang: lName, names: names.join(', ') })
      : t('understand_none', { lang: lName });

    document.querySelectorAll('.peer-card').forEach((card) => {
      const charId = card.dataset.characterId;
      const understands = charId && matchingChars.some((c) => c.id === charId);
      card.classList.toggle('understand-highlight', !!understands);
    });
  }

  function clearReplyPrompt(dismissedClientId = null, dismissedLanguageId = null) {
    clearTimeout(state.replyPromptTimer);
    state.replyPromptTimer = null;
    if (dismissedClientId) state.replyPromptDismissed.set(dismissedClientId, dismissedLanguageId);
    state.replyPromptLang = null;
    $('replyPromptBanner').classList.add('hidden');
  }

  function checkReplyPromptForPeer(peer) {
    if (!peer) return;
    // A dismissal is sticky only for the language that was dismissed. If the
    // peer switches to another language while still speaking, prompt again.
    if (state.replyPromptDismissed.get(peer.clientId) === peer.languageId) return;
    state.replyPromptDismissed.delete(peer.clientId);
    if (peer.languageId === 'common' || !peer.understood || !peer.canReplyInLanguage) {
      state.replyPromptDismissed.delete(peer.clientId);
      if (state.replyPromptLang?.clientId === peer.clientId) clearReplyPrompt();
      return;
    }
    if (state.activeLanguageId === peer.languageId) {
      state.replyPromptDismissed.delete(peer.clientId);
      clearReplyPrompt();
      return;
    }

    state.replyPromptLang = peer;
    $('replyPromptText').innerHTML = t('reply_prompt_msg', {
      name: escapeHtml(peer.displayName),
      icon: escapeHtml(peer.languageIcon),
      lang: escapeHtml(langName(peer.languageId, peer.languageName))
    });
    $('replyPromptBanner').classList.remove('hidden');

    clearTimeout(state.replyPromptTimer);
    state.replyPromptTimer = setTimeout(() => clearReplyPrompt(), 10000);
  }

  $('replyPromptAcceptBtn').addEventListener('click', () => {
    if (state.replyPromptLang) {
      selectActiveLanguage(state.replyPromptLang.languageId);
    }
  });

  $('replyPromptDismissBtn').addEventListener('click', () => {
    // Keep a dismissal sticky until the peer stops speaking or changes language.
    clearReplyPrompt(state.replyPromptLang?.clientId || null, state.replyPromptLang?.languageId || null);
  });

  function renderPeersGrid() {
    const grid = $('peersGrid');
    const selfLang = getLanguage(state.activeLanguageId) || { id: 'common', name: 'Common', icon: '◈', color: '#e2e8f0' };

    let selfCard = grid.querySelector('.peer-card.self-card');
    if (!selfCard) {
      selfCard = document.createElement('div');
      selfCard.className = 'peer-card self-card';
      selfCard.innerHTML = `
        <div class="peer-top">
          <div class="peer-avatar"></div>
          <div>
            <div class="peer-name"></div>
            <div class="peer-title"></div>
          </div>
        </div>
        <div class="peer-lang-status"><span></span></div>
      `;
      grid.prepend(selfCard);
    }
    selfCard.dataset.characterId = state.character?.id || '';
    const selfAvatar = selfCard.querySelector('.peer-avatar');
    const selfColor = state.role === 'dm' ? '#c89d54' : (state.character?.avatarColor || '#6366f1');
    selfAvatar.style.background = `${selfColor}22`;
    selfAvatar.style.border = `1px solid ${selfColor}`;
    selfAvatar.textContent = state.role === 'dm' ? '♔' : (state.character?.icon || '❖');
    selfCard.querySelector('.peer-name').textContent = `${state.role === 'dm' ? t('dm_name') : (state.character?.name || '')} ${t('you_suffix')}`;
    selfCard.querySelector('.peer-title').textContent = state.role === 'dm' ? t('dm_short_title') : (state.character?.title || '');
    const selfStatus = selfCard.querySelector('.peer-lang-status');
    selfStatus.style.borderLeft = `3px solid ${selfLang.color}`;
    selfStatus.querySelector('span').textContent = `${selfLang.icon} ${langName(selfLang)}`;

    const existingCards = new Map();
    grid.querySelectorAll('.peer-card[data-client-id]').forEach((el) => {
      existingCards.set(el.dataset.clientId, el);
    });

    for (const peer of state.peers.values()) {
      const pref = getPeerAudioPref(peer);
      const volPct = Math.round(pref.volume * 100);
      const connState = state.peerConnStates.get(peer.clientId) || 'connecting';
      const isWhisperingToThis = state.whisperTargets.some((w) =>
        w.clientId === peer.clientId ||
          (peer.characterId && w.characterId === peer.characterId));
      const peerDisplayName = peer.role === 'dm' ? t('dm_name') : peer.displayName;
      const whisperToMeSuffix = peer.isWhisperToMe ? ` ${t('whisper_to_me_suffix')}` : '';

      let statusHtml;
      if (peer.mutedByWhisper) {
        statusHtml = `<div class="peer-lang-status unknown">
             <span>${escapeHtml(t('whisper_muted_status'))}</span>
           </div>`;
      } else if (peer.understood) {
        statusHtml = `<div class="peer-lang-status" style="border-left:3px solid ${peer.languageColor}">
             <span>${escapeHtml(peer.languageIcon)} ${escapeHtml(langName(peer.languageId, peer.languageName))}${escapeHtml(whisperToMeSuffix)}</span>
           </div>`;
      } else {
        statusHtml = `<div class="peer-lang-status unknown">
             <span>${escapeHtml(t('peer_unknown_lang'))}${escapeHtml(whisperToMeSuffix)}</span>
             <span class="mystic-runes-anim">ᚠᚦᚱ</span>
           </div>`;
      }

      let card = existingCards.get(peer.clientId);
      if (card) {
        existingCards.delete(peer.clientId);
        card._peer = peer;
        card.classList.toggle('speaking', !!peer.isSpeaking);
        card.dataset.characterId = peer.characterId || '';
        card.dataset.connState = connState;

        card.querySelector('.peer-name').textContent = peerDisplayName;
        card.querySelector('.peer-title').textContent = peer.title || '';
        const oldStatus = card.querySelector('.peer-lang-status');
        if (oldStatus) oldStatus.outerHTML = statusHtml;

        const connLabel = card.querySelector('.peer-conn-label');
        if (connLabel) connLabel.innerHTML = formatConnStateLabel(connState);

        const whisperBtn = card.querySelector('.peer-whisper-btn');
        if (whisperBtn) {
          whisperBtn.classList.toggle('btn-active', isWhisperingToThis);
          whisperBtn.setAttribute('aria-pressed', isWhisperingToThis ? 'true' : 'false');
          whisperBtn.title = t('peer_whisper_title');
          whisperBtn.setAttribute('aria-label', `${t('peer_whisper_btn')}: ${peerDisplayName}`);
          whisperBtn.textContent = t('peer_whisper_btn');
        }

        const muteBtn = card.querySelector('.peer-mute-btn');
        if (muteBtn) {
          muteBtn.setAttribute('aria-pressed', pref.muted ? 'true' : 'false');
          muteBtn.title = t('peer_sound_title');
          muteBtn.setAttribute('aria-label', `${t('peer_sound_btn')}: ${peerDisplayName}`);
          muteBtn.textContent = pref.muted ? t('peer_mute_btn') : t('peer_sound_btn');
        }

        const slider = card.querySelector('input[type="range"]');
        if (slider && document.activeElement !== slider) {
          slider.value = String(pref.volume);
        }
        const pctLabel = card.querySelector('.peer-vol-pct');
        if (pctLabel) {
          pctLabel.textContent = `${volPct}%`;
        }
        continue;
      }

      card = document.createElement('div');
      card.className = `peer-card ${peer.isSpeaking ? 'speaking' : ''}`;
      card.dataset.clientId = peer.clientId;
      card.dataset.characterId = peer.characterId || '';
      card.dataset.connState = connState;
      card._peer = peer;

      card.innerHTML = `
        <div class="peer-top">
          <div class="peer-avatar" style="background:${peer.avatarColor}22;border:1px solid ${peer.avatarColor}">
            ${peer.icon}
          </div>
          <div>
            <div class="peer-name">${escapeHtml(peerDisplayName)}</div>
            <div class="peer-title">${escapeHtml(peer.title || '')}</div>
          </div>
        </div>
        ${statusHtml}
        <div class="peer-conn-row">
          <span class="peer-conn-label">${formatConnStateLabel(connState)}</span>
          <div class="peer-actions-row">
            <button type="button" class="btn btn-sm btn-ghost peer-whisper-btn ${isWhisperingToThis ? 'btn-active' : ''}" title="${escapeHtml(t('peer_whisper_title'))}" aria-label="${escapeHtml(t('peer_whisper_btn'))}: ${escapeHtml(peerDisplayName)}" aria-pressed="${isWhisperingToThis ? 'true' : 'false'}">
              ${escapeHtml(t('peer_whisper_btn'))}
            </button>
            <button type="button" class="btn btn-sm btn-ghost peer-reconnect-btn" title="${escapeHtml(t('peer_reconnect_title'))}" aria-label="${escapeHtml(t('peer_reconnect_title'))}: ${escapeHtml(peerDisplayName)}">↻</button>
          </div>
        </div>
        <div class="peer-volume-row">
          <button type="button" class="btn btn-sm btn-ghost peer-mute-btn" title="${escapeHtml(t('peer_sound_title'))}" aria-label="${escapeHtml(t('peer_sound_btn'))}: ${escapeHtml(peerDisplayName)}" aria-pressed="${pref.muted ? 'true' : 'false'}">
            ${escapeHtml(pref.muted ? t('peer_mute_btn') : t('peer_sound_btn'))}
          </button>
          <input type="range" min="0" max="2" step="0.05" value="${pref.volume}" aria-label="${escapeHtml(peerDisplayName)}" />
          <span class="peer-vol-pct">${volPct}%</span>
        </div>
      `;

      const muteBtn = card.querySelector('.peer-mute-btn');
      muteBtn.addEventListener('click', () => {
        const p = card._peer;
        const cur = getPeerAudioPref(p);
        const nextMuted = !cur.muted;
        setPeerAudioPref(p, { muted: nextMuted });
        audioEngine.setPeerMuted(p.clientId, nextMuted);
        muteBtn.textContent = nextMuted ? t('peer_mute_btn') : t('peer_sound_btn');
        muteBtn.setAttribute('aria-pressed', nextMuted ? 'true' : 'false');
      });

      const slider = card.querySelector('input[type="range"]');
      const pctLabel = card.querySelector('.peer-vol-pct');
      slider.addEventListener('input', (e) => {
        const p = card._peer;
        const v = Number(e.target.value);
        setPeerAudioPref(p, { volume: v });
        audioEngine.setPeerVolume(p.clientId, v);
        pctLabel.textContent = `${Math.round(v * 100)}%`;
      });

      card.querySelector('.peer-reconnect-btn').addEventListener('click', () => {
        reconnectPeer(card._peer.clientId);
      });

      card.querySelector('.peer-whisper-btn').addEventListener('click', () => {
        const p = card._peer;
        const currentlyWhispering = state.whisperTargets.some((w) =>
          w.clientId === p.clientId ||
          (p.characterId && w.characterId === p.characterId)
        );
        const next = currentlyWhispering
          ? state.whisperTargets.filter((w) =>
            w.clientId !== p.clientId &&
            (!p.characterId || w.characterId !== p.characterId)
          )
          : [
            ...state.whisperTargets,
            { clientId: p.clientId, characterId: p.characterId || null }
          ];
        wsSend({
          type: 'SET_WHISPER_TARGET',
          targetClientIds: next.map((w) => w.clientId).filter(Boolean),
          targetCharacterIds: next.map((w) => w.characterId || null)
        });
      });

      grid.appendChild(card);
    }

    for (const staleCard of existingCards.values()) {
      staleCard.remove();
    }

    $('onlineCount').textContent = String(1 + state.peers.size);
  }

  function updatePeerSpeakingDom(peer) {
    if (document.hidden) return;
    const card = document.querySelector(`.peer-card[data-client-id="${peer.clientId}"]`);
    if (card) {
      card.classList.toggle('speaking', !!peer.isSpeaking);
    }
  }

  // -------------------- DM DASHBOARD --------------------
  function renderDmDashboard() {
    if (state.role !== 'dm') return;
    const container = $('dmCharactersMatrix');
    container.innerHTML = '';

    state.characters.forEach((char) => {
      const row = document.createElement('div');
      row.className = 'dm-char-row';

      const activeLang = getLanguage(state.activeLanguageId);
      const isForced = !!char.forcedLanguage;
      const forcedLangObj = isForced ? getLanguage(char.forcedLanguage) : null;
      const dialogueLabel = isForced
        ? t('dm_dialogue_active', { lang: langName(forcedLangObj || { id: char.forcedLanguage, name: '' }) })
        : t('dm_dialogue_start', { lang: langName(activeLang || 'common') });

      row.innerHTML = `
        <div class="dm-char-header">
          <div class="peer-top">
            <div class="peer-avatar" style="background:${char.avatarColor}22;border:1px solid ${char.avatarColor};width:32px;height:32px;font-size:1rem">
              ${escapeHtml(char.icon)}
            </div>
            <div>
              <div class="peer-name">${escapeHtml(char.name)}</div>
              <div class="peer-title">${escapeHtml(char.title)}</div>
            </div>
          </div>
          <div class="dm-char-actions">
            <button class="btn btn-sm ${isForced ? 'btn-active' : ''}" data-action="dialogue">
              ${escapeHtml(dialogueLabel)}
            </button>
            <button class="btn btn-sm ${char.comprehendLanguages ? 'btn-active' : ''}" data-action="comprehend">
              Comprehend Languages
            </button>
            <button class="btn btn-sm ${char.tongues ? 'btn-active' : ''}" data-action="tongues">
              Tongues
            </button>
            <button class="btn btn-sm btn-danger" data-action="delete" title="${escapeHtml(t('dm_delete_char_title'))}">${escapeHtml(t('dm_delete_char_btn'))}</button>
          </div>
        </div>
        <div class="dm-lang-chips"></div>
      `;

      row.querySelector('[data-action="dialogue"]').addEventListener('click', () => {
        wsSend({
          type: 'DM_FORCE_DIALOGUE',
          characterId: char.id,
          languageId: isForced ? null : state.activeLanguageId
        });
      });

      row.querySelector('[data-action="comprehend"]').addEventListener('click', () => {
        wsSend({
          type: 'DM_SET_MAGIC_BUFF',
          characterId: char.id,
          buff: 'comprehendLanguages',
          value: !char.comprehendLanguages
        });
      });

      row.querySelector('[data-action="tongues"]').addEventListener('click', () => {
        wsSend({
          type: 'DM_SET_MAGIC_BUFF',
          characterId: char.id,
          buff: 'tongues',
          value: !char.tongues
        });
      });

      row.querySelector('[data-action="delete"]').addEventListener('click', () => {
        if (confirm(t('dm_confirm_delete_char', { name: char.name }))) {
          wsSend({ type: 'DM_DELETE_CHARACTER', characterId: char.id });
        }
      });

      const chipsBox = row.querySelector('.dm-lang-chips');
      state.languages.forEach((lang) => {
        if (lang.id === 'common') return;
        const isKnown = (char.languages || []).includes(lang.id);
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = `dm-chip ${isKnown ? 'known' : ''}`;
        chip.style.setProperty('--chip-color', lang.color);
        chip.textContent = `${lang.icon} ${langName(lang)}`;
        chip.addEventListener('click', () => {
          wsSend({ type: 'DM_TOGGLE_CHAR_LANGUAGE', characterId: char.id, languageId: lang.id });
        });
        chipsBox.appendChild(chip);
      });

      container.appendChild(row);
    });
  }

  function saveDmBackup(snapshot) {
    if (!snapshot) return;
    try {
      localStorage.setItem(LS_KEYS.DM_BACKUP, JSON.stringify(snapshot));
    } catch {}
  }

  function checkAndOfferDmBackup(serverSnap) {
    try {
      const raw = localStorage.getItem(LS_KEYS.DM_BACKUP);
      if (!raw) {
        saveDmBackup(serverSnap);
        return;
      }
      const cached = JSON.parse(raw);
      const cachedCount = (cached.messages?.length || 0) + (cached.languages?.length || 0) + (cached.characters?.length || 0);
      const serverCount = (serverSnap.messages?.length || 0) + (serverSnap.languages?.length || 0) + (serverSnap.characters?.length || 0);

      if (cachedCount > serverCount && Array.isArray(cached.languages) && Array.isArray(cached.characters)) {
        state.pendingBackupSnapshot = sanitizeSnapshotIcons(cached);
        $('dmBackupRestoreText').textContent = t('dm_backup_found', {
          msgs: cached.messages?.length || 0,
          langs: cached.languages?.length || 0,
          chars: cached.characters?.length || 0
        });
        $('dmBackupRestoreBanner').classList.remove('hidden');
      } else {
        saveDmBackup(serverSnap);
      }
    } catch {
      saveDmBackup(serverSnap);
    }
  }

  $('restoreBackupBtn').addEventListener('click', () => {
    if (state.pendingBackupSnapshot) {
      wsSend({ type: 'DM_IMPORT_STATE', snapshot: state.pendingBackupSnapshot });
      state.pendingBackupSnapshot = null;
    }
  });

  $('dismissBackupBtn').addEventListener('click', () => {
    $('dmBackupRestoreBanner').classList.add('hidden');
    if (state.latestSnapshot) saveDmBackup(state.latestSnapshot);
  });

  async function checkPendingRecordingRecovery() {
    if (!recordingStore || !recordingStore.isAvailable()) return;
    try {
      const pending = await recordingStore.listPendingSessions();
      const target = pending.find((s) => (s.chunkCount || 0) > 0);
      if (!target) return;
      pendingRecoverySessionId = target.id;
      const started = target.startedAt
        ? new Date(target.startedAt).toLocaleString(getLang() === 'en' ? 'en-US' : 'uk-UA', {
          month: 'short',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit'
        })
        : target.id;
      const mb = ((target.totalBytes || 0) / (1024 * 1024)).toFixed(1);
      $('dmRecordRecoveryText').textContent = t('dm_record_recovery_found', { started, mb });
      $('dmRecordRecoveryBanner').classList.remove('hidden');
    } catch {}
  }

  $('recoverRecordingBtn')?.addEventListener('click', async () => {
    if (!recordingStore || !pendingRecoverySessionId || !window.FeriaSessionRecorder) return;
    const targetId = pendingRecoverySessionId;
    try {
      const result = await window.FeriaSessionRecorder.recoverSession(recordingStore, targetId);
      if (result) {
        await persistRecordedResult(result, { recovered: true });
      }
      await recordingStore.deleteSession(targetId);
    } catch {}
    pendingRecoverySessionId = null;
    $('dmRecordRecoveryBanner').classList.add('hidden');
  });

  $('discardRecordingBtn')?.addEventListener('click', async () => {
    if (recordingStore && pendingRecoverySessionId) {
      try { await recordingStore.deleteSession(pendingRecoverySessionId); } catch {}
    }
    pendingRecoverySessionId = null;
    $('dmRecordRecoveryBanner').classList.add('hidden');
  });

  $('exportStateBtn').addEventListener('click', () => {
    const snap = state.latestSnapshot || {
      version: 1,
      exportedAt: Date.now(),
      languages: state.languages,
      characters: state.characters,
      messages: state.messages
    };
    const blob = new Blob([JSON.stringify(snap, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `feria-campaign-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  });

  $('importStateBtn').addEventListener('click', () => {
    $('importStateFile').click();
  });

  $('importStateFile').addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const snapshot = sanitizeSnapshotIcons(JSON.parse(reader.result));
        wsSend({ type: 'DM_IMPORT_STATE', snapshot });
      } catch {
        showToast(t('toast_import_bad_json'));
      }
      e.target.value = '';
    };
    reader.readAsText(file, 'utf8');
  });

  $('resetAllDialoguesBtn').addEventListener('click', () => {
    wsSend({ type: 'DM_RESET_FORCED_LANGUAGES' });
  });

  $('dmAddCharForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const name = $('newCharName').value.trim();
    if (!name) return;
    wsSend({
      type: 'DM_CREATE_CHARACTER',
      character: {
        name,
        title: $('newCharTitle').value.trim() || t('dm_default_char_title'),
        icon: sanitizeGlyph($('newCharIcon').value.trim(), null, '❖'),
        avatarColor: $('newCharColor').value || '#c89d54',
        languages: ['common']
      }
    });
    $('newCharName').value = '';
    $('newCharTitle').value = '';
  });

  // -------------------- LANGUAGE BUILDER --------------------
  function readBuilderDspPreset() {
    return {
      grainSizeMs: Number($('lbGrain').value),
      pitchRatio: Number($('lbPitch').value),
      formantShiftHz: Number($('lbFormant').value),
      subOctaveMix: Number($('lbSub').value),
      ringModHz: Number($('lbRingHz').value),
      ringModMix: Number($('lbRingMix').value),
      reverbMix: Number($('lbReverb').value),
      chorusMix: Number($('lbChorus').value),
      filterType: $('lbFilterType').value,
      filterFreq: Number($('lbFilterFreq').value),
      atmosphereMix: 0.22
    };
  }

  function syncBuilderLabels() {
    $('valGrain').textContent = $('lbGrain').value;
    $('valPitch').textContent = Number($('lbPitch').value).toFixed(2);
    $('valFormant').textContent = $('lbFormant').value;
    $('valSub').textContent = Number($('lbSub').value).toFixed(2);
    $('valRingHz').textContent = $('lbRingHz').value;
    $('valRingMix').textContent = Number($('lbRingMix').value).toFixed(2);
    $('valReverb').textContent = Number($('lbReverb').value).toFixed(2);
    $('valChorus').textContent = Number($('lbChorus').value).toFixed(2);
    $('valFilterFreq').textContent = $('lbFilterFreq').value;

    if (state.isBuilderPreviewing) {
      audioEngine.updateSelfLanguagePreset({
        id: 'preview',
        dspPreset: readBuilderDspPreset()
      });
    }
  }

  ['lbGrain', 'lbPitch', 'lbFormant', 'lbSub', 'lbRingHz', 'lbRingMix', 'lbReverb', 'lbChorus', 'lbFilterType', 'lbFilterFreq'].forEach((id) => {
    $(id).addEventListener('input', syncBuilderLabels);
  });

  function renderBuilderKnownChars(langId) {
    const section = $('lbKnownCharsSection');
    const wrap = $('lbKnownCharsWrap');
    wrap.innerHTML = '';

    if (langId === 'common' || state.characters.length === 0) {
      section.classList.add('hidden');
      return;
    }
    section.classList.remove('hidden');

    state.characters.forEach((char) => {
      const known = langId ? (char.languages || []).includes(langId) : false;
      const label = document.createElement('label');
      label.className = 'lb-known-chip';
      label.innerHTML = `<input type="checkbox" value="${escapeHtml(char.id)}" ${known ? 'checked' : ''} /><span>${escapeHtml(char.icon || '❖')} ${escapeHtml(char.name)}</span>`;
      wrap.appendChild(label);
    });
  }

  function openLangBuilder(lang = null) {
    $('langBuilderModal').classList.remove('hidden');
    if (lang) {
      $('langBuilderHeading').textContent = t('lb_title_edit', { name: langName(lang) });
      $('lbId').value = lang.id;
      $('lbName').value = lang.name;
      $('lbCategory').value = lang.category || 'feria';
      $('lbIcon').value = lang.icon || '✦';
      $('lbColor').value = lang.color || '#c084fc';
      $('lbScriptStyle').value = lang.scriptStyle || 'ancient';

      const p = lang.dspPreset || {};
      $('lbGrain').value = p.grainSizeMs ?? 150;
      $('lbPitch').value = p.pitchRatio ?? 1.0;
      $('lbFormant').value = p.formantShiftHz ?? 0;
      $('lbSub').value = p.subOctaveMix ?? 0;
      $('lbRingHz').value = p.ringModHz ?? 0;
      $('lbRingMix').value = p.ringModMix ?? 0;
      $('lbReverb').value = p.reverbMix ?? 0.35;
      $('lbChorus').value = p.chorusMix ?? 0.2;
      $('lbFilterType').value = p.filterType || 'bandpass';
      $('lbFilterFreq').value = p.filterFreq ?? 1200;
      $('lbDeleteBtn').classList.toggle('hidden', lang.id === 'common');
    } else {
      $('langBuilderHeading').textContent = t('lb_title_new');
      $('lbId').value = '';
      $('lbName').value = '';
      $('lbCategory').value = 'feria';
      $('lbIcon').value = '✦';
      $('lbColor').value = '#c084fc';
      $('lbScriptStyle').value = 'ancient';
      $('lbGrain').value = 150;
      $('lbPitch').value = 0.92;
      $('lbFormant').value = -160;
      $('lbSub').value = 0.2;
      $('lbRingHz').value = 40;
      $('lbRingMix').value = 0.12;
      $('lbReverb').value = 0.45;
      $('lbChorus').value = 0.25;
      $('lbFilterType').value = 'bandpass';
      $('lbFilterFreq').value = 1100;
      $('lbDeleteBtn').classList.add('hidden');
    }
    renderBuilderKnownChars(lang ? lang.id : null);
    syncBuilderLabels();
  }

  async function restoreSelfMonitorAfterPreview() {
    const previous = state.builderPreviewPrevious;
    state.isBuilderPreviewing = false;
    $('lbTestVoiceBtn').classList.remove('btn-active');
    try {
      if (previous) {
        audioEngine.setSelfMonitorMode(previous.mode);
        await audioEngine.enableSelfMonitor(previous.enabled);
        $('selfMonitorMode').value = previous.mode;
        $('selfMonitorBtn').classList.toggle('btn-active', previous.enabled);
        $('selfMonitorMode').classList.toggle('hidden', !previous.enabled);
        state.builderPreviewPrevious = null;
      } else {
        await audioEngine.enableSelfMonitor(false);
        $('selfMonitorBtn').classList.remove('btn-active');
        $('selfMonitorMode').classList.add('hidden');
      }
    } catch {}
    audioEngine.updateSelfLanguagePreset(getLanguage(state.activeLanguageId));
  }

  async function closeLangBuilder() {
    if (state.isBuilderPreviewing) await restoreSelfMonitorAfterPreview();
    $('langBuilderModal').classList.add('hidden');
  }

  $('openLangBuilderBtn').addEventListener('click', () => openLangBuilder(null));
  $('closeLangBuilder').addEventListener('click', () => closeLangBuilder().catch(() => {}));
  $('lbCancelBtn').addEventListener('click', () => closeLangBuilder().catch(() => {}));

  $('lbTestVoiceBtn').addEventListener('click', async () => {
    state.isBuilderPreviewing = !state.isBuilderPreviewing;
    $('lbTestVoiceBtn').classList.toggle('btn-active', state.isBuilderPreviewing);

    if (state.isBuilderPreviewing) {
      if (!state.builderPreviewPrevious) {
        state.builderPreviewPrevious = {
          enabled: audioEngine.selfMonitorEnabled,
          mode: audioEngine.selfMonitorMode
        };
      }
      if (!state.micEnabled) {
        await initLocalAudio($('micSelect').value || null);
      }
      audioEngine.setSelfMonitorMode('gibberish');
      audioEngine.updateSelfLanguagePreset({ id: 'preview', dspPreset: readBuilderDspPreset() });
      await audioEngine.enableSelfMonitor(true);
    } else {
      await restoreSelfMonitorAfterPreview();
    }
  });

  $('lbDeleteBtn').addEventListener('click', () => {
    const id = $('lbId').value;
    if (id && id !== 'common' && confirm(t('lb_confirm_delete'))) {
      if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
        showToast(t('toast_no_ws'));
        return;
      }
      wsSend({ type: 'DM_DELETE_LANGUAGE', languageId: id });
      closeLangBuilder().catch(() => {});
    }
  });

  $('langBuilderForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const id = $('lbId').value.trim();
    const name = $('lbName').value.trim();
    if (!name || name.length > 80) {
      showToast(t('lb_err_name_len'));
      return;
    }
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
      showToast(t('toast_no_ws'));
      return;
    }
    const knownByCharacterIds = [...$('lbKnownCharsWrap').querySelectorAll('input[type="checkbox"]:checked')]
      .map((cb) => cb.value)
      .filter(Boolean);
    const payload = {
      id: id || undefined,
      name,
      category: $('lbCategory').value,
      icon: sanitizeGlyph($('lbIcon').value.trim(), id, '✦'),
      color: $('lbColor').value,
      scriptStyle: $('lbScriptStyle').value,
      dspPreset: readBuilderDspPreset()
    };
    wsSend({
      type: id ? 'DM_UPDATE_LANGUAGE' : 'DM_CREATE_LANGUAGE',
      language: payload,
      knownByCharacterIds
    });
    closeLangBuilder().catch(() => {});
  });

  // -------------------- RUNIC CHAT & HANDOUTS --------------------
  $('clearChatBtn').addEventListener('click', () => {
    if (confirm(t('chat_confirm_clear'))) {
      wsSend({ type: 'CLEAR_CHAT' });
    }
  });

  $('isHandoutCheck').addEventListener('change', (e) => {
    $('handoutTitleInput').classList.toggle('hidden', !e.target.checked);
  });

  $('chatForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const text = $('chatInput').value.trim();
    if (!text) return;

    const isHandout = state.role === 'dm' && $('isHandoutCheck').checked;
    const title = isHandout ? $('handoutTitleInput').value.trim() : '';

    // Omit an empty title entirely: validation treats '' as absent too, but
    // sending nothing keeps the wire format unambiguous for older servers.
    wsSend({
      type: 'CHAT_MESSAGE',
      text,
      isHandout,
      ...(title ? { title } : {}),
      languageId: state.activeLanguageId
    });

    $('chatInput').value = '';
    if (isHandout) {
      $('handoutTitleInput').value = '';
      $('isHandoutCheck').checked = false;
      $('handoutTitleInput').classList.add('hidden');
    }
  });

  $('chatInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      $('chatForm').requestSubmit();
    }
  });

  function buildChatMessageCard(msg) {
    const card = document.createElement('div');
    card.className = `chat-msg ${msg.isHandout ? 'handout' : ''}`;

    const timeStr = new Date(msg.timestamp).toLocaleTimeString(getLang() === 'en' ? 'en-US' : 'uk-UA', { hour: '2-digit', minute: '2-digit' });
    const langDisplay = state.role === 'dm' && msg.originalLanguageName && msg.languageId !== msg.originalLanguageId
      ? `${msg.languageIcon} ${langName(msg.originalLanguageId, msg.originalLanguageName)}`
      : `${msg.languageIcon} ${langName(msg.languageId, msg.languageName)}`;

    const badges = [];
    if (msg.isWhisper) {
      badges.push(`<span class="whisper-badge">${escapeHtml(t('chat_badge_telepathy'))}${msg.whisperTargetName ? ` → ${escapeHtml(msg.whisperTargetName)}` : ''}</span>`);
    }
    if (msg.partiallyDeciphered) {
      badges.push(`<span class="decipher-badge">${escapeHtml(t('chat_badge_deciphered', { pct: msg.revealPercent }))}</span>`);
    }
    if (msg.translatedForParty) {
      badges.push(`<span class="translated-badge">${escapeHtml(t('chat_badge_translated', { name: msg.translatedBy || t('player_fallback') }))}</span>`);
    }
    if (state.role === 'dm' && msg.revealMap) {
      Object.entries(msg.revealMap).forEach(([charId, pct]) => {
        if (pct > 0) {
          const label = charId === 'ALL'
            ? t('chat_all_short')
            : (state.characters.find((c) => c.id === charId)?.name || charId);
          badges.push(`<span class="decipher-badge">${escapeHtml(label)}: ${pct}%</span>`);
        }
      });
    }

    card.innerHTML = `
      <div class="chat-msg-head">
        <div class="chat-msg-sender">
          <span>${escapeHtml(msg.senderIcon)}</span>
          <span style="color:${msg.senderColor}">${escapeHtml(msg.senderName)}</span>
          <span class="sub-hint">${timeStr}</span>
        </div>
        <span class="lang-badge" style="border-color:${msg.languageColor}">
          ${escapeHtml(langDisplay)}
        </span>
      </div>
      ${msg.isHandout ? `<strong>${escapeHtml(msg.title || t('handout_scroll_default'))}</strong>` : ''}
      <div class="chat-msg-body ${msg.understood ? '' : 'runic-text'}">${escapeHtml(msg.text)}</div>
      ${badges.length ? `<div class="chat-msg-badges">${badges.join('')}</div>` : ''}
      <div class="chat-msg-controls"></div>
    `;

    const controls = card.querySelector('.chat-msg-controls');
    let hasControls = false;

    if (msg.isHandout) {
      hasControls = true;
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'btn btn-sm btn-brass';
      openBtn.textContent = t('chat_open_scroll');
      openBtn.addEventListener('click', () => openHandoutModal(msg));
      controls.appendChild(openBtn);
    }

    // Player "Translate for party" button if they understand a foreign message
    const canTranslate = msg.understood && !msg.translatedForParty && msg.languageId !== 'common';
    if (canTranslate) {
      hasControls = true;
      const transBtn = document.createElement('button');
      transBtn.type = 'button';
      transBtn.className = 'btn btn-sm btn-arcane';
      transBtn.textContent = t('chat_translate_party');
      transBtn.addEventListener('click', () => {
        wsSend({ type: 'TRANSLATE_FOR_PARTY', messageId: msg.id });
      });
      controls.appendChild(transBtn);
    }

    // DM partial/full decipher controls
    if (state.role === 'dm' && msg.originalLanguageId !== 'common') {
      hasControls = true;
      const targetSel = document.createElement('select');
      targetSel.className = 'select-compact';
      const optAll = document.createElement('option');
      optAll.value = 'ALL';
      optAll.textContent = t('chat_all_players');
      targetSel.appendChild(optAll);
      state.characters.forEach((c) => {
        const opt = document.createElement('option');
        opt.value = c.id;
        opt.textContent = c.name;
        targetSel.appendChild(opt);
      });
      targetSel.value = state.dmLastRevealedTarget;
      targetSel.addEventListener('change', (e) => {
        state.dmLastRevealedTarget = e.target.value;
      });
      controls.appendChild(targetSel);

      [0, 25, 50, 100].forEach((pct) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'btn btn-sm btn-ghost';
        b.textContent = `${pct}%`;
        b.title = t('chat_reveal_title', { pct });
        b.addEventListener('click', () => {
          wsSend({
            type: 'REVEAL_MESSAGE',
            messageId: msg.id,
            characterId: targetSel.value,
            percent: pct
          });
        });
        controls.appendChild(b);
      });
    }

    if (state.role === 'dm') {
      hasControls = true;
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn btn-sm btn-danger chat-msg-delete-btn';
      delBtn.textContent = t('chat_delete_btn');
      delBtn.title = t('chat_delete_title');
      delBtn.addEventListener('click', () => {
        wsSend({ type: 'DELETE_MESSAGE', messageId: msg.id });
      });
      controls.appendChild(delBtn);
    }

    if (!hasControls) {
      controls.remove();
    }
    return card;
  }

  function appendChatMessage(msg) {
    const box = $('chatMessages');
    const empty = box.querySelector('.chat-empty-state');
    if (empty) empty.remove();
    const wasAtBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
    box.appendChild(buildChatMessageCard(msg));
    if (wasAtBottom) {
      box.scrollTop = box.scrollHeight;
    }
  }

  function renderChatMessages() {
    const box = $('chatMessages');
    if (!state.messages.length) {
      box.innerHTML = `<div class="chat-empty-state">${escapeHtml(t('chat_empty'))}</div>`;
      return;
    }

    const wasAtBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
    box.innerHTML = '';
    const frag = document.createDocumentFragment();
    state.messages.forEach((msg) => {
      frag.appendChild(buildChatMessageCard(msg));
    });
    box.appendChild(frag);

    if (wasAtBottom) {
      box.scrollTop = box.scrollHeight;
    }
  }

  function openHandoutModal(msg) {
    state.activeHandoutMsgId = msg.id;
    $('handoutModal').classList.remove('hidden');
    $('handoutModalTitle').textContent = msg.title || t('handout_scroll_default');

    const badge = $('handoutModalLangBadge');
    badge.textContent = `${msg.languageIcon} ${langName(msg.languageId, msg.languageName)}`;
    badge.style.borderColor = msg.languageColor;

    const body = $('handoutModalBody');
    body.textContent = msg.text;
    body.classList.toggle('runic-text', !msg.understood);

    const metaParts = [];
    if (msg.partiallyDeciphered) metaParts.push(t('handout_deciphered_words', { pct: msg.revealPercent }));
    if (msg.translatedForParty) metaParts.push(t('handout_translated_by', { name: msg.translatedBy }));
    $('handoutModalMeta').textContent = metaParts.join(' • ');

    const actions = $('handoutModalActions');
    actions.innerHTML = '';
    if (msg.understood && !msg.translatedForParty && msg.languageId !== 'common') {
      const btn = document.createElement('button');
      btn.className = 'btn btn-arcane';
      btn.textContent = t('handout_share_translation');
      btn.addEventListener('click', () => {
        wsSend({ type: 'TRANSLATE_FOR_PARTY', messageId: msg.id });
      });
      actions.appendChild(btn);
    }
    if (state.role === 'dm') {
      const delBtn = document.createElement('button');
      delBtn.className = 'btn btn-danger';
      delBtn.textContent = t('handout_delete');
      delBtn.addEventListener('click', () => {
        wsSend({ type: 'DELETE_MESSAGE', messageId: msg.id });
      });
      actions.appendChild(delBtn);
    }
  }

  $('closeHandoutModal').addEventListener('click', () => {
    state.activeHandoutMsgId = null;
    $('handoutModal').classList.add('hidden');
  });

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function applyUiLanguage(lang) {
    setLang(lang);
    applyDom(document);
    if (state.lobbyData) renderLobby(state.lobbyData);
    updateMicButtonUi();
    updateDenoiseStatusUi(audioEngine.activeDenoiseEngine);
    if (state.sessionStatusKey) {
      setSessionStatus(state.sessionStatusKey, state.sessionStatusVars, state.sessionStatus);
    }
    if (state.clientId) {
      renderIdentityHeader();
      renderLanguagePanel();
      updateActiveLanguageVisuals();
      renderPeersGrid();
      renderChatMessages();
      if (state.role === 'dm') renderDmDashboard();
    }
  }

  document.querySelectorAll('.ui-lang-btn').forEach((btn) => {
    btn.addEventListener('click', () => applyUiLanguage(btn.dataset.uiLang));
  });

  document.addEventListener('click', () => {
    if (audioEngine.ctx?.state === 'suspended') {
      audioEngine.ctx.resume().catch(() => {});
    }
  }, { passive: true });
  document.addEventListener('visibilitychange', () => {
    audioEngine.setPageHidden?.(document.hidden);
    audioEngine.ensureRunning?.();
    if (!document.hidden) {
      for (const peer of state.peers.values()) {
        updatePeerSpeakingDom(peer);
      }
      const selfCard = document.querySelector('.peer-card.self-card');
      if (selfCard) selfCard.classList.toggle('speaking', !!audioEngine.lastSpeakingState);
      if (!audioEngine.lastSpeakingState) {
        const bar = $('micLevelBar');
        if (bar) bar.style.transform = 'scaleX(0)';
      }
    }
  });
  window.addEventListener('focus', () => {
    audioEngine.ensureRunning?.();
  });
  window.addEventListener('blur', () => {
    audioEngine.ensureRunning?.();
  });

  // Boot
  applyDom(document);
  loadLobby();
})();
