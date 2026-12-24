/* 우리들의 디코방 보이스 — app.js
 * 서버 없는 P2P 음성·텍스트 방 (Trystero Nostr 시그널링 + WebRTC 메시)
 * - 음성: getUserMedia(AEC/NS/AGC) → Trystero addStream → 피어별 Web Audio GainNode/ AnalyserNode
 * - 채팅: Trystero 데이터 채널 (최근 100개, 렌더링은 전부 textContent — innerHTML 미사용)
 */
import { joinRoom, selfId, getRelaySockets } from './trystero-nostr.mjs';

const APP_VERSION = '1.0.0';
const APP_ID = 'sihwanP/Discode-voice/v1';
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const COLORS = ['#5865f2', '#eb459e', '#57f287', '#fee75c', '#ed4245', '#00b0f4', '#faa61a', '#a78bfa', '#34d399', '#f472b6'];
const COLOR_NAMES = ['블러플', '후시아', '그린', '옐로', '레드', '시안', '오렌지', '라벤더', '민트', '핑크'];
const MAX_MESSAGES = 100;
const MAX_CHAT_LEN = 500;

const STUN_GOOGLE = 'stun:stun.l.google.com:19302';
const STUN_CLOUDFLARE = 'stun:stun.cloudflare.com:3478';
const PUBLIC_TURN_URLS = ['turn:eu-0.turn.peerjs.com:3478', 'turn:us-0.turn.peerjs.com:3478'];
const PUBLIC_TURN_USER = 'peerjs';
const PUBLIC_TURN_CRED = 'peerjsp';

const STORAGE_KEYS = { profile: 'dvp.profile.v1', turn: 'dvp.turn.v1', activeRoom: 'dvp.activeRoom.v1' };

const SVG_NS = 'http://www.w3.org/2000/svg';
const VOICE_ON = 0.024;
const VOICE_HOLD_MS = 380;

/* ---------------- 상태 ---------------- */
const S = {
  phase: 'lobby',            // 'lobby' | 'joined'
  room: null,
  actions: null,
  roomCode: '',
  roomPwd: '',
  profile: { name: '', color: COLORS[0] },
  localStream: null,
  listenOnly: false,
  audioCtx: null,
  localNodes: null,
  localSpeaking: false,
  localLastVoice: 0,
  micOn: true,
  deafened: false,
  pttMode: false,
  pttHeld: false,
  peers: new Map(),          // peerId -> peer
  messages: [],
  unread: 0,
  joining: false,
  wakeWanted: false,
  wakeLock: null,
  deferredPrompt: null,
  selfDom: null,
  timers: { voice: null, conn: null },
  pip: { active: false, timer: null, stream: null },
  iceTest: { seq: 0, done: false },
};

/* ---------------- 작은 유틸 ---------------- */
const $ = (id) => document.getElementById(id);

function make(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined && text !== null) el.textContent = text;
  return el;
}

function svgIcon(symbolId, cls = 'ico') {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', cls);
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', '#' + symbolId);
  svg.appendChild(use);
  return svg;
}

function toast(msg, isErr = false) {
  const box = $('toasts');
  if (!box) return;
  const t = make('div', 'toast' + (isErr ? ' err' : ''), String(msg));
  box.appendChild(t);
  while (box.children.length > 3) box.firstElementChild.remove();
  setTimeout(() => { try { t.remove(); } catch { /* ignore */ } }, isErr ? 5200 : 3200);
}

function normalizeCode(v) {
  return String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
}

function randomCode(n = 6) {
  const buf = new Uint8Array(n);
  try {
    crypto.getRandomValues(buf);
  } catch {
    for (let i = 0; i < n; i++) buf[i] = Math.floor(Math.random() * 256);
  }
  let out = '';
  for (let i = 0; i < n; i++) out += CODE_CHARS[buf[i] % CODE_CHARS.length];
  return out;
}

function randId() {
  try {
    const b = new Uint8Array(8);
    crypto.getRandomValues(b);
    return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  } catch {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }
}

function sanitizeName(v) {
  if (typeof v !== 'string') return '';
  return v.replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 20);
}

function initialOf(name) {
  const n = String(name || '?').trim();
  if (!n) return '?';
  try { return Array.from(n)[0].toUpperCase(); } catch { return '?'; }
}

function fmtTime(ts) {
  try {
    const d = new Date(ts);
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  } catch { return ''; }
}

function hashCode(str) {
  let h = 0;
  for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) | 0;
  return Math.abs(h);
}

function isTypingTarget(t) {
  if (!t || !(t instanceof Element)) return false;
  const tag = t.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || t.isContentEditable;
}

function safeSettled(res) {
  try {
    if (Array.isArray(res)) res.forEach((p) => { if (p && typeof p.catch === 'function') p.catch(() => {}); });
    else if (res && typeof res.catch === 'function') res.catch(() => {});
  } catch { /* ignore */ }
}

/* ---------------- 프로필 저장 ---------------- */
function loadProfile() {
  try {
    const p = JSON.parse(localStorage.getItem(STORAGE_KEYS.profile) || 'null');
    if (p && typeof p.name === 'string') S.profile.name = sanitizeName(p.name);
    if (p && COLORS.includes(p.color)) S.profile.color = p.color;
  } catch { /* ignore */ }
}

function saveProfile() {
  try {
    localStorage.setItem(STORAGE_KEYS.profile, JSON.stringify({ name: S.profile.name, color: S.profile.color }));
  } catch { /* ignore */ }
}

/* ---------------- ICE / TURN 설정 ---------------- */
function parseTurnUrls(text) {
  return String(text || '')
    .split(/[\s,]+/)
    .map((x) => x.trim())
    .filter((x) => /^turns?:/i.test(x));
}

function getCustomTurn() {
  try {
    const c = JSON.parse(localStorage.getItem(STORAGE_KEYS.turn) || 'null');
    if (c && typeof c.urls === 'string') {
      const urls = parseTurnUrls(c.urls);
      if (urls.length) {
        return {
          urls,
          username: typeof c.username === 'string' ? c.username : '',
          credential: typeof c.credential === 'string' ? c.credential : '',
        };
      }
    }
  } catch { /* ignore */ }
  return null;
}

function buildIceServers(customOverride) {
  const list = [{ urls: [STUN_GOOGLE, STUN_CLOUDFLARE] }];
  const custom = customOverride !== undefined ? customOverride : getCustomTurn();
  if (custom && custom.urls && custom.urls.length) {
    const turn = { urls: custom.urls.slice() };
    if (custom.username) turn.username = custom.username;
    if (custom.credential) turn.credential = custom.credential;
    list.push(turn);
  } else {
    list.push({ urls: PUBLIC_TURN_URLS.slice(), username: PUBLIC_TURN_USER, credential: PUBLIC_TURN_CRED });
  }
  return list;
}

/* ---------------- 로비 ---------------- */
function buildColorPicker() {
  const picker = $('colorPicker');
  picker.textContent = '';
  COLORS.forEach((color, i) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'color-swatch';
    btn.style.setProperty('--c', color);
    btn.setAttribute('role', 'radio');
    btn.setAttribute('aria-label', COLOR_NAMES[i] || color);
    btn.setAttribute('aria-checked', String(color === S.profile.color));
    btn.dataset.color = color;
    btn.addEventListener('click', () => {
      S.profile.color = color;
      picker.querySelectorAll('.color-swatch').forEach((b) => {
        b.setAttribute('aria-checked', String(b.dataset.color === S.profile.color));
      });
      saveProfile();
    });
    picker.appendChild(btn);
  });
}

function parseHash() {
  const params = new URLSearchParams(location.hash.replace(/^#/, ''));
  return {
    room: normalizeCode(params.get('room') || ''),
    pwd: (params.get('pwd') || '').slice(0, 32),
  };
}

function refreshJoinLabel() {
  if (S.joining) return;
  const code = normalizeCode($('codeInput').value);
  $('btnJoinLabel').textContent = code.length >= 4 ? `‘${code}’ 방 만들기 / 입장하기` : '방 만들기 / 입장하기';
}

function saveActiveRoom(code, pwd) {
  try {
    localStorage.setItem(STORAGE_KEYS.activeRoom, JSON.stringify({
      code: normalizeCode(code),
      pwd: (pwd || '').slice(0, 32),
      joinedAt: Date.now(),
    }));
  } catch { /* ignore */ }
}

function loadActiveRoom() {
  try {
    const r = JSON.parse(localStorage.getItem(STORAGE_KEYS.activeRoom) || 'null');
    if (r && typeof r.code === 'string') {
      const code = normalizeCode(r.code);
      if (code.length >= 4) return { code, pwd: String(r.pwd || '').slice(0, 32) };
    }
  } catch { /* ignore */ }
  return null;
}

function clearActiveRoom() {
  try { localStorage.removeItem(STORAGE_KEYS.activeRoom); } catch { /* ignore */ }
}

function applyHashToLobby() {
  const { room, pwd } = parseHash();
  if (room.length >= 4) {
    $('codeInput').value = room;
    if (pwd) $('pwdInput').value = pwd;
    $('inviteBanner').hidden = false;
    $('inviteCode').textContent = room;
  } else {
    const saved = loadActiveRoom();
    if (saved) {
      $('codeInput').value = saved.code;
      if (saved.pwd) $('pwdInput').value = saved.pwd;
    }
  }
  if (S.profile.name && !$('nameInput').value) $('nameInput').value = S.profile.name;
  refreshJoinLabel();
}

function setJoinBusy(busy) {
  S.joining = busy;
  $('btnJoin').disabled = busy;
  if (busy) {
    $('btnJoinLabel').textContent = '연결 중…';
  } else {
    refreshJoinLabel();
  }
}

async function handleJoinSubmit(listenOnly = false) {
  if (S.joining || S.phase === 'joined') return;
  const code = normalizeCode($('codeInput').value);
  const pwd = $('pwdInput').value.slice(0, 32);
  const name = sanitizeName($('nameInput').value);
  if (code.length < 4) {
    toast('방 코드는 4–8자 영문·숫자로 입력해 주세요.', true);
    $('codeInput').focus();
    return;
  }
  if (!name) {
    toast('닉네임을 1–20자로 입력해 주세요.', true);
    $('nameInput').focus();
    return;
  }
  S.profile.name = name;
  saveProfile();
  S.roomCode = code;
  S.roomPwd = pwd;
  await enterRoom({ listenOnly });
}

/* ---------------- 마이크 획득 & 방 입장 ---------------- */
async function acquireMic() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    const e = new Error('이 환경에서는 마이크를 쓸 수 없어요 (HTTPS 필요)');
    e.name = 'NotSupportedError';
    throw e;
  }
  const constraints = {
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    video: false,
  };
  try {
    return await navigator.mediaDevices.getUserMedia(constraints);
  } catch (err) {
    if (err && (err.name === 'OverconstrainedError' || err.name === 'TypeError')) {
      return await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    }
    throw err;
  }
}

function micErrorMessage(err) {
  const n = err && err.name;
  if (n === 'NotAllowedError' || n === 'SecurityError') return '마이크 권한이 거부됐어요. 브라우저·운영체제 설정에서 이 사이트의 마이크를 허용해 주세요.';
  if (n === 'NotFoundError' || n === 'DevicesNotFoundError') return '이 기기에서 마이크를 찾지 못했어요.';
  if (n === 'NotReadableError' || n === 'TrackStartError') return '마이크가 다른 앱에서 쓰이고 있거나 읽을 수 없어요.';
  if (n === 'NotSupportedError') return '이 환경에서는 마이크를 지원하지 않아요. HTTPS 연결인지 확인해 주세요.';
  if (n === 'OverconstrainedError') return '마이크 설정을 맞추지 못했어요.';
  return '마이크를 시작하지 못했어요' + (err && err.message ? ` (${err.message})` : '') + '.';
}

function showMicError(err) {
  $('micErrText').textContent = micErrorMessage(err);
  $('modalMic').hidden = false;
}

async function enterRoom({ listenOnly = false, autoRejoin = false } = {}) {
  if (S.joining) return;
  setJoinBusy(true);
  let stream = null;
  if (!listenOnly) {
    try {
      stream = await acquireMic();
    } catch (err) {
      console.warn('getUserMedia failed', err);
      if (autoRejoin) {
        // 자동 재입장 시 마이크 권한/제스처가 막히면 듣기 전용으로 먼저 방을 유지한다.
        toast('이전 방으로 자동 재입장했어요! (마이크는 필요할 때 다시 눌러 주세요)');
        stream = null;
      } else {
        setJoinBusy(false);
        showMicError(err);
        return;
      }
    }
  }
  try {
    await startRoom(stream);
  } catch (err) {
    console.error('startRoom failed', err);
    if (stream) { try { stream.getTracks().forEach((t) => t.stop()); } catch { /* ignore */ } }
    setJoinBusy(false);
    toast('방에 연결하지 못했어요: ' + ((err && err.message) || '알 수 없는 오류'), true);
  }
}

async function startRoom(stream) {
  const code = S.roomCode;
  const pwd = S.roomPwd;
  S.localStream = stream || null;
  S.listenOnly = !stream;
  S.micOn = true;
  S.deafened = false;
  S.pttMode = false;
  S.pttHeld = false;
  S.localSpeaking = false;
  S.localLastVoice = 0;
  S.peers = new Map();

  ensureAudioContext();
  if (stream) setupLocalAnalyser(stream);

  const config = {
    appId: APP_ID,
    rtcConfig: { iceServers: buildIceServers() },
  };
  if (pwd) config.password = pwd;

  const room = joinRoom(config, 'dvp-' + code, { onJoinError });
  S.room = room;

  const actions = {
    profile: room.makeAction('profile'),
    state: room.makeAction('state'),
    chat: room.makeAction('chat'),
  };
  actions.profile.onMessage = (data, ctx) => { if (ctx && ctx.peerId) onProfileMessage(data, ctx.peerId); };
  actions.state.onMessage = (data, ctx) => { if (ctx && ctx.peerId) onStateMessage(data, ctx.peerId); };
  actions.chat.onMessage = (data, ctx) => { if (ctx && ctx.peerId) onChatMessage(data, ctx.peerId); };
  S.actions = actions;

  room.onPeerJoin = (peerId) => onPeerJoin(peerId);
  room.onPeerLeave = (peerId) => onPeerLeave(peerId);
  room.onPeerStream = (remoteStream, peerId) => onPeerStream(remoteStream, peerId);

  // 이미 방에 있던 참가자들에게 내 마이크 스트림 전송
  if (stream) addStreamSafe(stream, null);

  // UI 전환
  S.phase = 'joined';
  saveActiveRoom(code, pwd);
  setJoinBusy(false);
  $('lobby').hidden = true;
  $('room').hidden = false;
  $('room').dataset.tab = 'people';
  $('roomCodeLabel').textContent = code;
  $('pwdChip').hidden = !pwd;
  $('selfShort').textContent = '#' + String(selfId).slice(0, 4);
  S.messages = [];
  $('chatList').textContent = '';
  $('chatCount').textContent = '최근 0개 보관';
  S.unread = 0;
  updateUnread();
  addSystemMessage(`‘${code}’ 방에 들어왔어요. 초대 링크를 복사해서 친구를 불러보세요.`);
  updateHash();
  applyMicState();
  updateDock();
  renderPeople();
  startLoops();
  if (S.wakeWanted) requestWakeLock();
}

function addStreamSafe(stream, target) {
  if (!S.room || !stream) return;
  try {
    const res = target ? S.room.addStream(stream, { target }) : S.room.addStream(stream);
    safeSettled(res);
  } catch (e) {
    console.warn('addStream failed', e);
  }
}

function updateHash() {
  if (S.phase !== 'joined') return;
  const p = new URLSearchParams();
  p.set('room', S.roomCode);
  if (S.roomPwd) p.set('pwd', S.roomPwd);
  try { history.replaceState(null, '', '#' + p.toString()); } catch { /* ignore */ }
}

function onJoinError(details) {
  console.warn('[Trystero join error]', details);
  const err = details && details.error ? String(details.error) : '연결 실패';
  toast('연결 오류: ' + err, true);
  addSystemMessage('연결 오류: ' + err + ' — 비밀번호가 다르거나 방화벽/NAT 때문에 서로 못 닿을 수 있어요. [연결 테스트]에서 릴레이(TURN)를 확인해 보세요.');
}

/* ---------------- Trystero 피어/액션 이벤트 ---------------- */
function ensurePeer(peerId) {
  let peer = S.peers.get(peerId);
  if (peer) return peer;
  peer = {
    id: peerId,
    name: '',
    color: COLORS[hashCode(peerId) % COLORS.length],
    muted: false,
    deafened: false,
    ptt: false,
    volume: 100,
    stream: null,
    nodes: null,
    audioEl: null,
    speaking: false,
    lastVoice: 0,
    conn: '연결중',
    joinedAt: Date.now(),
    dom: null,
  };
  S.peers.set(peerId, peer);
  return peer;
}

function onPeerJoin(peerId) {
  ensurePeer(peerId);
  sendProfileTo(peerId);
  sendStateTo(peerId);
  if (S.localStream) addStreamSafe(S.localStream, peerId);
  renderPeople();
  updateConnSummary();
}

function onPeerLeave(peerId) {
  const peer = S.peers.get(peerId);
  if (peer) {
    if (peer.name) addSystemMessage(`${peer.name}님이 나갔어요.`);
    cleanupPeerAudio(peer);
    S.peers.delete(peerId);
  }
  renderPeople();
  updateConnSummary();
}

function sendProfileTo(peerId) {
  if (!S.actions) return;
  const payload = { name: S.profile.name || '참가자', color: S.profile.color };
  try {
    safeSettled(peerId ? S.actions.profile.send(payload, { target: peerId }) : S.actions.profile.send(payload));
  } catch { /* ignore */ }
}

function sendStateTo(peerId) {
  if (!S.actions) return;
  const payload = { muted: !effectiveMic(), deafened: S.deafened, ptt: S.pttMode };
  try {
    safeSettled(peerId ? S.actions.state.send(payload, { target: peerId }) : S.actions.state.send(payload));
  } catch { /* ignore */ }
}

function onProfileMessage(data, peerId) {
  const peer = ensurePeer(peerId);
  const first = !peer.name;
  const name = sanitizeName(data && data.name) || peer.name || '참가자';
  const color = data && COLORS.includes(data.color) ? data.color : peer.color;
  peer.name = name;
  peer.color = color;
  if (first) addSystemMessage(`${name}님이 입장했어요.`);
  renderPeople();
}

function onStateMessage(data, peerId) {
  const peer = ensurePeer(peerId);
  peer.muted = !!(data && data.muted);
  peer.deafened = !!(data && data.deafened);
  peer.ptt = !!(data && data.ptt);
  updatePeerDom(peer);
}

function onPeerStream(remoteStream, peerId) {
  const peer = ensurePeer(peerId);
  if (peer.stream === remoteStream && peer.nodes) return;
  setupPeerAudio(peer, remoteStream);
  renderPeople();
  updateConnSummary();
}

/* ---------------- Web Audio (원격 볼륨·발화 감지) ---------------- */
function ensureAudioContext() {
  if (S.audioCtx) {
    if (S.audioCtx.state === 'suspended') S.audioCtx.resume().catch(() => {});
    return S.audioCtx;
  }
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return null;
  try {
    S.audioCtx = new AC();
    if (S.audioCtx.state === 'suspended') S.audioCtx.resume().catch(() => {});
  } catch {
    S.audioCtx = null;
  }
  return S.audioCtx;
}

function setupLocalAnalyser(stream) {
  const ctx = ensureAudioContext();
  if (!ctx) return;
  try {
    const src = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    analyser.smoothingTimeConstant = 0.55;
    src.connect(analyser); // 스피커로는 연결하지 않음(에코 방지)
    S.localNodes = { src, analyser, buf: new Uint8Array(analyser.fftSize) };
  } catch (e) {
    console.warn('local analyser failed', e);
    S.localNodes = null;
  }
}

function cleanupLocalAnalyser() {
  if (S.localNodes) {
    try { S.localNodes.src.disconnect(); S.localNodes.analyser.disconnect(); } catch { /* ignore */ }
    S.localNodes = null;
  }
  S.localSpeaking = false;
  S.localLastVoice = 0;
}

function setupPeerAudio(peer, stream) {
  cleanupPeerAudio(peer);
  peer.stream = stream;

  // 1) 항상 <audio autoplay playsinline>을 DOM에 붙여 직접 재생한다.
  //    (Chromium Bug #933677: WebRTC 원격 스트림을 AudioContext로만 연결하면 Chrome에서 무음이 됨!)
  const audio = document.createElement('audio');
  audio.autoplay = true;
  audio.playsInline = true;
  audio.setAttribute('playsinline', '');
  audio.setAttribute('autoplay', '');
  audio.style.cssText = 'position:fixed;left:-9999px;top:-9999px;width:0;height:0;opacity:0;pointer-events:none;';
  audio.srcObject = stream;
  audio.muted = S.deafened;
  audio.volume = Math.min(1, Math.max(0, peer.volume / 100));
  document.body.appendChild(audio);
  peer.audioEl = audio;
  audio.play().catch(() => {
    // 자동재생 정책으로 막힌 경우 다음 사용자 터치/클릭 시 다시 재생
    const retryPlay = () => {
      if (peer.audioEl && peer.stream === stream) {
        peer.audioEl.play().catch(() => {});
      }
      document.removeEventListener('pointerdown', retryPlay, true);
      document.removeEventListener('keydown', retryPlay, true);
    };
    document.addEventListener('pointerdown', retryPlay, { capture: true, once: true });
    document.addEventListener('keydown', retryPlay, { capture: true, once: true });
  });

  // 2) Web Audio는 발화 감지(AnalyserNode) + 100% 초과 볼륨 부스트에만 보조로 사용한다.
  //    AudioContext가 suspended여도 <audio> 기본 0~100% 재생은 100% 정상 작동한다.
  const ctx = ensureAudioContext();
  if (ctx) {
    try {
      const src = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      analyser.smoothingTimeConstant = 0.55;
      const gain = ctx.createGain();
      const extra = !S.deafened && peer.volume > 100 ? (peer.volume - 100) / 100 : 0;
      gain.gain.value = extra;
      src.connect(analyser);
      analyser.connect(gain);
      gain.connect(ctx.destination);
      peer.nodes = { src, analyser, gain, buf: new Uint8Array(analyser.fftSize) };
    } catch (e) {
      console.warn('WebAudio remote analyser failed (<audio> continues playing)', e);
    }
  }
}

function cleanupPeerAudio(peer) {
  if (peer.nodes) {
    try { peer.nodes.src.disconnect(); peer.nodes.analyser.disconnect(); peer.nodes.gain.disconnect(); } catch { /* ignore */ }
    peer.nodes = null;
  }
  if (peer.audioEl) {
    try {
      peer.audioEl.pause();
      peer.audioEl.srcObject = null;
      if (peer.audioEl.parentNode) peer.audioEl.parentNode.removeChild(peer.audioEl);
    } catch { /* ignore */ }
    peer.audioEl = null;
  }
  peer.stream = null;
  peer.speaking = false;
}

function applyPeerGain(peer) {
  if (peer.audioEl) {
    peer.audioEl.muted = S.deafened;
    peer.audioEl.volume = Math.min(1, Math.max(0, peer.volume / 100));
    if (!S.deafened) peer.audioEl.play().catch(() => {});
  }
  const extra = !S.deafened && peer.volume > 100 ? (peer.volume - 100) / 100 : 0;
  if (peer.nodes && S.audioCtx) {
    try { peer.nodes.gain.gain.setTargetAtTime(extra, S.audioCtx.currentTime, 0.02); }
    catch { peer.nodes.gain.gain.value = extra; }
  }
}

/* ---------------- 발화 감지 루프 ---------------- */
function rmsFrom(analyser, buf) {
  analyser.getByteTimeDomainData(buf);
  let sum = 0;
  for (let i = 0; i < buf.length; i++) {
    const v = (buf[i] - 128) / 128;
    sum += v * v;
  }
  return Math.sqrt(sum / buf.length);
}

function voiceTick() {
  const now = performance.now();
  let localSpeak = false;
  if (S.localNodes && effectiveMic()) {
    const rms = rmsFrom(S.localNodes.analyser, S.localNodes.buf);
    if (rms > VOICE_ON) S.localLastVoice = now;
    localSpeak = (now - S.localLastVoice) < VOICE_HOLD_MS;
  }
  if (localSpeak !== S.localSpeaking) {
    S.localSpeaking = localSpeak;
    if (S.selfDom && S.selfDom.root) S.selfDom.root.classList.toggle('speaking', localSpeak);
    updateSelfCard();
  }
  for (const peer of S.peers.values()) {
    let speak = false;
    if (peer.nodes && !peer.muted) {
      const rms = rmsFrom(peer.nodes.analyser, peer.nodes.buf);
      if (rms > VOICE_ON) peer.lastVoice = now;
      speak = (now - (peer.lastVoice || 0)) < VOICE_HOLD_MS;
    }
    if (speak !== peer.speaking) {
      peer.speaking = speak;
      if (peer.dom && peer.dom.root) peer.dom.root.classList.toggle('speaking', speak);
    }
  }
}

function startLoops() {
  stopLoops();
  S.timers.voice = setInterval(voiceTick, 120);
  S.timers.conn = setInterval(pollConnections, 1500);
  pollConnections();
}

function stopLoops() {
  if (S.timers.voice) clearInterval(S.timers.voice);
  if (S.timers.conn) clearInterval(S.timers.conn);
  S.timers.voice = null;
  S.timers.conn = null;
}

/* ---------------- 연결 상태(직결/STUN/릴레이) ---------------- */
function kindFromLabel(label) {
  if (label === '직결') return 'direct';
  if (label === 'STUN') return 'stun';
  if (label === '릴레이') return 'relay';
  return 'connecting';
}

function setPeerConn(peer, label) {
  if (peer.conn === label) return;
  peer.conn = label;
  if (peer.dom && peer.dom.conn) {
    peer.dom.conn.textContent = label;
    peer.dom.conn.dataset.kind = kindFromLabel(label);
  }
  updateConnSummary();
}

async function pollConnections() {
  if (!S.room || !S.peers.size) { updateConnSummary(); return; }
  let pcs = {};
  try { pcs = S.room.getPeers() || {}; } catch { pcs = {}; }
  for (const peer of S.peers.values()) {
    const pc = pcs[peer.id];
    if (!pc) { setPeerConn(peer, '연결중'); continue; }
    const cs = pc.connectionState || pc.iceConnectionState;
    if (cs && cs !== 'connected' && cs !== 'completed') { setPeerConn(peer, '연결중'); continue; }
    try {
      const stats = await pc.getStats();
      let pair = null;
      let selectedId = null;
      stats.forEach((r) => {
        if (r.type === 'transport' && r.selectedCandidatePairId) selectedId = r.selectedCandidatePairId;
      });
      if (selectedId && typeof stats.get === 'function') pair = stats.get(selectedId) || null;
      if (!pair) {
        let bestScore = -1;
        stats.forEach((r) => {
          if (r.type === 'candidate-pair' && r.state === 'succeeded' && (r.nominated || r.selected)) {
            const score = (r.bytesSent || 0) + (r.bytesReceived || 0);
            if (score > bestScore) { bestScore = score; pair = r; }
          }
        });
      }
      if (!pair) { setPeerConn(peer, '연결중'); continue; }
      const lc = typeof stats.get === 'function' ? stats.get(pair.localCandidateId) : null;
      const rc = typeof stats.get === 'function' ? stats.get(pair.remoteCandidateId) : null;
      const types = [lc && lc.candidateType, rc && rc.candidateType].filter(Boolean);
      let kind = '연결중';
      if (types.includes('relay')) kind = '릴레이';
      else if (types.some((t) => t === 'srflx' || t === 'prflx')) kind = 'STUN';
      else if (types.length) kind = '직결';
      setPeerConn(peer, kind);
    } catch (e) {
      /* getStats 실패는 무시하고 다음 폴링에서 재시도 */
    }
  }
  updateConnSummary();
}

function updateConnSummary() {
  const pill = $('connSummary');
  if (!pill || S.phase !== 'joined') return;
  const peers = [...S.peers.values()];
  if (!peers.length) {
    pill.textContent = '혼자 있음';
    pill.dataset.kind = 'solo';
    return;
  }
  const counts = { direct: 0, stun: 0, relay: 0, connecting: 0 };
  for (const p of peers) counts[kindFromLabel(p.conn)] += 1;
  const parts = [];
  if (counts.direct) parts.push('직결 ' + counts.direct);
  if (counts.stun) parts.push('STUN ' + counts.stun);
  if (counts.relay) parts.push('릴레이 ' + counts.relay);
  if (counts.connecting) parts.push('연결중 ' + counts.connecting);
  pill.textContent = `${peers.length + 1}명 · ` + parts.join(' · ');
  pill.dataset.kind = counts.relay ? 'relay' : counts.connecting ? 'connecting' : (counts.stun ? 'stun' : 'direct');
}

/* ---------------- 참가자 목록 렌더 ---------------- */
function buildPersonEl({ id, name, color, isSelf, peer }) {
  const root = make('div', 'person' + (isSelf ? ' self' : ''));
  root.setAttribute('role', 'listitem');
  root.dataset.peer = isSelf ? 'self' : id;

  const wrap = make('div', 'avatar-wrap');
  const av = make('div', 'avatar', initialOf(name));
  av.style.setProperty('--c', color);
  wrap.appendChild(av);

  const info = make('div', 'person-info');
  const nameRow = make('div', 'person-name');
  const nm = make('span', 'nm', name);
  nameRow.appendChild(nm);
  if (isSelf) {
    const tag = make('span', 'tag', '나');
    nameRow.appendChild(tag);
  }
  const mute = make('span', 'mute-mark');
  mute.appendChild(svgIcon('i-mic', 'ico'));
  mute.title = '음소거됨';
  mute.hidden = true;
  nameRow.appendChild(mute);

  const sub = make('div', 'person-sub');

  if (isSelf) {
    info.append(nameRow, sub);
    root.append(wrap, info);
    return { root, sub, conn: null, mute, name: nm, slider: null, volLabel: null };
  }

  const conn = make('span', 'conn-pill', '연결중');
  conn.dataset.kind = 'connecting';
  sub.appendChild(conn);

  const volWrap = make('div', 'person-vol');
  const slider = document.createElement('input');
  slider.type = 'range';
  slider.min = '0';
  slider.max = '200';
  slider.step = '5';
  slider.value = String(peer.volume);
  slider.setAttribute('aria-label', `${name || '참가자'} 볼륨`);
  const volLabel = make('span', 'vol-val', `${peer.volume}%`);
  slider.addEventListener('input', () => {
    const v = Math.max(0, Math.min(200, Number(slider.value) || 0));
    peer.volume = v;
    volLabel.textContent = `${v}%`;
    applyPeerGain(peer);
  });
  volWrap.append(slider, volLabel);

  info.append(nameRow, sub);
  root.append(wrap, info, volWrap);
  return { root, sub, conn, mute, name: nm, slider, volLabel };
}

function renderPeople() {
  const list = $('peopleList');
  if (!list) return;
  list.textContent = '';

  const selfBuilt = buildPersonEl({
    id: selfId,
    name: S.profile.name || '나',
    color: S.profile.color,
    isSelf: true,
  });
  S.selfDom = { root: selfBuilt.root, sub: selfBuilt.sub, mute: selfBuilt.mute, name: selfBuilt.name };
  list.appendChild(selfBuilt.root);

  const peers = [...S.peers.values()].sort((a, b) => a.joinedAt - b.joinedAt);
  if (!peers.length) {
    list.appendChild(make('div', 'empty-note', '아직 혼자예요. 상단의 [초대 링크]를 복사해서 친구에게 보내면 바로 들어올 수 있어요.'));
  }
  for (const peer of peers) {
    const built = buildPersonEl({
      id: peer.id,
      name: peer.name || '참가자',
      color: peer.color,
      isSelf: false,
      peer,
    });
    peer.dom = {
      root: built.root,
      sub: built.sub,
      conn: built.conn,
      mute: built.mute,
      name: built.name,
      slider: built.slider,
      volLabel: built.volLabel,
    };
    built.root.classList.toggle('speaking', !!peer.speaking);
    list.appendChild(built.root);
    updatePeerDom(peer);
  }
  $('peopleCount').textContent = String(1 + peers.length);
  updateSelfCard();
  updateConnSummary();
}

function updatePeerDom(peer) {
  const d = peer.dom;
  if (!d) return;
  d.name.textContent = peer.name || '참가자';
  if (d.conn) {
    d.conn.textContent = peer.conn;
    d.conn.dataset.kind = kindFromLabel(peer.conn);
  }
  d.mute.hidden = !peer.muted;
  if (d.slider) d.slider.setAttribute('aria-label', `${peer.name || '참가자'} 볼륨`);
}

function updateSelfCard() {
  const d = S.selfDom;
  if (!d) return;
  let micTxt;
  if (S.listenOnly) micTxt = '마이크 없음';
  else if (!S.micOn) micTxt = '음소거';
  else if (S.pttMode) micTxt = S.pttHeld ? '말하는 중' : 'PTT 대기';
  else micTxt = '마이크 켜짐';
  const parts = [micTxt];
  if (S.deafened) parts.push('듣기 끔');
  if (S.listenOnly) parts.push('듣기만');
  d.sub.textContent = parts.join(' · ');
  d.mute.hidden = !((!effectiveMic() && !S.listenOnly));
  d.root.classList.toggle('speaking', !!S.localSpeaking);
}

/* ---------------- 채팅 ---------------- */
function buildMessageEl(m) {
  if (m.type === 'sys') {
    const row = make('div', 'msg sys');
    row.appendChild(make('span', 'sys-text', m.text));
    return row;
  }
  const row = make('div', 'msg' + (m.pid === selfId ? ' mine' : ''));
  const av = make('div', 'avatar', initialOf(m.name));
  av.style.setProperty('--c', m.color);
  av.setAttribute('aria-hidden', 'true');

  const body = make('div', 'msg-body');
  const head = make('div', 'msg-head');
  const nm = make('span', 'msg-name', m.name);
  nm.style.setProperty('--nc', m.color);
  const tm = make('span', 'msg-time', fmtTime(m.ts));
  head.append(nm, tm);
  const tx = make('div', 'msg-text', m.text);
  body.append(head, tx);
  row.append(av, body);
  return row;
}

function isChatVisible() {
  if (!window.matchMedia('(max-width: 980px)').matches) return true;
  return $('room').dataset.tab === 'chat';
}

function updateUnread() {
  const b = $('unreadBadge');
  if (!b) return;
  if (S.unread > 0) {
    b.hidden = false;
    b.textContent = S.unread > 99 ? '99+' : String(S.unread);
  } else {
    b.hidden = true;
    b.textContent = '0';
  }
}

function addChatMessage(m, { incoming = false } = {}) {
  const list = $('chatList');
  const nearBottom = (list.scrollHeight - list.scrollTop - list.clientHeight) < 80;
  S.messages.push(m);
  if (S.messages.length > MAX_MESSAGES) {
    S.messages.shift();
    if (list.firstElementChild) list.firstElementChild.remove();
  }
  list.appendChild(buildMessageEl(m));
  if (nearBottom || (m.type === 'msg' && m.pid === selfId)) list.scrollTop = list.scrollHeight;
  if (incoming && m.type === 'msg' && !isChatVisible()) {
    S.unread += 1;
    updateUnread();
  }
  $('chatCount').textContent = `최근 ${S.messages.length}개 보관`;
}

function addSystemMessage(text) {
  addChatMessage({ type: 'sys', id: randId(), ts: Date.now(), text: String(text) });
}

function onChatMessage(data, peerId) {
  if (!data || typeof data.t !== 'string') return;
  const text = data.t.replace(/\r/g, '').trim().slice(0, MAX_CHAT_LEN);
  if (!text) return;
  const peer = S.peers.get(peerId);
  const name = (peer && peer.name) || sanitizeName(data.n) || '참가자';
  const color = (peer && peer.name) ? peer.color : (COLORS.includes(data.c) ? data.c : (peer ? peer.color : COLORS[0]));
  let ts = Date.now();
  const rawTs = Number(data.ts);
  if (Number.isFinite(rawTs)) ts = Math.min(Date.now() + 5000, Math.max(0, rawTs));
  addChatMessage({
    type: 'msg',
    id: typeof data.id === 'string' ? data.id.slice(0, 40) : '',
    ts,
    pid: peerId,
    name,
    color,
    text,
  }, { incoming: true });
}

function handleChatSubmit(e) {
  e.preventDefault();
  if (S.phase !== 'joined') return;
  const input = $('chatInput');
  const text = input.value.replace(/\r/g, '').trim().slice(0, MAX_CHAT_LEN);
  if (!text) return;
  input.value = '';
  const id = randId();
  const ts = Date.now();
  addChatMessage({ type: 'msg', id, ts, pid: selfId, name: S.profile.name, color: S.profile.color, text }, { incoming: false });
  if (S.actions) {
    try {
      safeSettled(S.actions.chat.send({ t: text, ts, id, n: S.profile.name, c: S.profile.color }));
    } catch { /* ignore */ }
  }
  input.focus();
}

function setTab(tab) {
  const room = $('room');
  room.dataset.tab = tab;
  const tp = $('tabPeople');
  const tc = $('tabChat');
  tp.classList.toggle('active', tab === 'people');
  tc.classList.toggle('active', tab === 'chat');
  tp.setAttribute('aria-selected', String(tab === 'people'));
  tc.setAttribute('aria-selected', String(tab === 'chat'));
  if (tab === 'chat') {
    S.unread = 0;
    updateUnread();
    const list = $('chatList');
    requestAnimationFrame(() => { list.scrollTop = list.scrollHeight; $('chatInput').focus(); });
  }
}

/* ---------------- 음성 컨트롤 ---------------- */
function effectiveMic() {
  return !S.listenOnly && S.micOn && (!S.pttMode || S.pttHeld);
}

function applyMicState() {
  const eff = effectiveMic();
  if (S.localStream) {
    for (const track of S.localStream.getAudioTracks()) {
      try { track.enabled = eff; } catch { /* ignore */ }
    }
  }
}

function toggleMic() {
  if (S.listenOnly) return;
  S.micOn = !S.micOn;
  applyMicState();
  updateDock();
  sendStateTo(null);
  toast(S.micOn ? '마이크 켜짐' : '마이크 음소거');
}

function toggleDeafen() {
  S.deafened = !S.deafened;
  for (const p of S.peers.values()) applyPeerGain(p);
  updateDock();
  sendStateTo(null);
  toast(S.deafened ? '듣기 꺼짐 — 상대 목소리가 안 들려요' : '듣기 켜짐');
}

function togglePttMode() {
  if (S.listenOnly) { toast('마이크 없이 입장해서 푸시투토크를 쓸 수 없어요'); return; }
  S.pttMode = !S.pttMode;
  if (!S.pttMode) S.pttHeld = false;
  applyMicState();
  updateDock();
  sendStateTo(null);
  toast(S.pttMode ? '푸시투토크 켜짐 — 누르는 동안만 말해요' : '푸시투토크 꺼짐');
}

function setPttHeld(held) {
  if (!S.pttMode || S.listenOnly) held = false;
  if (S.pttHeld === held) return;
  S.pttHeld = held;
  applyMicState();
  updateDock();
  sendStateTo(null);
}

function updateDock() {
  const micBtn = $('btnMic');
  micBtn.classList.toggle('warn', !S.micOn && !S.listenOnly);
  micBtn.setAttribute('aria-pressed', String(S.micOn && !S.listenOnly));
  micBtn.disabled = S.listenOnly;
  $('micSub').textContent = S.listenOnly ? '없음' : (S.micOn ? '켜짐' : '음소거');

  const deafBtn = $('btnDeafen');
  deafBtn.classList.toggle('warn', S.deafened);
  deafBtn.setAttribute('aria-pressed', String(S.deafened));
  $('deafenSub').textContent = S.deafened ? '꺼짐' : '켜짐';

  const pttBtn = $('btnPttMode');
  pttBtn.classList.toggle('active', S.pttMode);
  pttBtn.setAttribute('aria-pressed', String(S.pttMode));
  pttBtn.disabled = S.listenOnly;
  $('pttSub').textContent = S.pttMode ? '켜짐' : '꺼짐';

  const holdBtn = $('btnPTT');
  holdBtn.hidden = !S.pttMode || S.listenOnly;
  holdBtn.classList.toggle('holding', S.pttHeld);
  $('pttHint').hidden = !S.pttMode || S.listenOnly;

  const wakeBtn = $('btnWake');
  wakeBtn.classList.toggle('active', !!S.wakeLock);
  wakeBtn.setAttribute('aria-pressed', String(!!S.wakeLock));
  $('wakeSub').textContent = S.wakeLock ? '켜짐' : '꺼짐';

  const pipBtn = $('btnPip');
  pipBtn.classList.toggle('active', !!S.pip.active);
  pipBtn.setAttribute('aria-pressed', String(!!S.pip.active));
  $('pipSub').textContent = S.pip.active ? '켜짐' : '꺼짐';

  updateSelfCard();
}

/* ---------------- Wake Lock ---------------- */
async function toggleWake() {
  if (!('wakeLock' in navigator)) {
    toast('이 브라우저는 화면 켜짐 유지를 지원하지 않아요', true);
    return;
  }
  if (S.wakeWanted) {
    S.wakeWanted = false;
    try { if (S.wakeLock) await S.wakeLock.release(); } catch { /* ignore */ }
    S.wakeLock = null;
    updateDock();
    toast('화면 켜짐 유지 꺼짐');
    return;
  }
  S.wakeWanted = true;
  const ok = await requestWakeLock();
  if (ok) toast('화면 켜짐 유지 켜짐 — 이 탭이 보이는 동안 화면이 안 꺼져요');
}

async function requestWakeLock() {
  if (!S.wakeWanted || !('wakeLock' in navigator)) return false;
  try {
    const sentinel = await navigator.wakeLock.request('screen');
    S.wakeLock = sentinel;
    sentinel.addEventListener('release', () => {
      S.wakeLock = null;
      if (S.wakeWanted && document.visibilityState === 'visible') {
        setTimeout(() => { if (S.wakeWanted) requestWakeLock(); }, 300);
      }
      updateDock();
    });
    updateDock();
    return true;
  } catch (e) {
    S.wakeWanted = false;
    S.wakeLock = null;
    updateDock();
    toast('화면 켜짐 유지 실패: ' + ((e && e.message) || '권한/배터리 상태'), true);
    return false;
  }
}

/* ---------------- PiP 미니 창 ---------------- */
function roundRectPath(ctx, x, y, w, h, r) {
  if (typeof ctx.roundRect === 'function') {
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, r);
    return;
  }
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

function clipText(ctx, text, maxWidth) {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let s = text;
  while (s.length > 1 && ctx.measureText(s + '…').width > maxWidth) s = s.slice(0, -1);
  return s + '…';
}

function drawPipCanvas() {
  const c = $('pipCanvas');
  if (!c) return;
  const ctx = c.getContext('2d');
  if (!ctx) return;
  const W = c.width;
  const H = c.height;
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = '#1e1f22';
  ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = '#5865f2';
  ctx.fillRect(0, 0, W, 5);

  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#949ba4';
  ctx.font = '600 15px system-ui, "Noto Sans KR", sans-serif';
  ctx.fillText('우리들의 디코방 보이스', 18, 26);
  ctx.fillStyle = '#ffffff';
  ctx.font = '800 22px system-ui, "Noto Sans KR", sans-serif';
  ctx.fillText(`방 코드 ${S.roomCode || '----'}`, 18, 54);

  const items = [{ name: S.profile.name || '나', color: S.profile.color, speaking: S.localSpeaking, muted: !effectiveMic() || S.listenOnly, self: true }];
  for (const p of S.peers.values()) {
    items.push({ name: p.name || '참가자', color: p.color, speaking: p.speaking, muted: p.muted, self: false });
  }
  const shown = items.slice(0, 5);
  let y = 92;
  for (const it of shown) {
    if (it.speaking) {
      ctx.fillStyle = 'rgba(35,165,90,.22)';
      roundRectPath(ctx, 12, y - 21, W - 24, 44, 10);
      ctx.fill();
    }
    ctx.fillStyle = it.color;
    ctx.beginPath();
    ctx.arc(42, y + 1, 15, 0, Math.PI * 2);
    ctx.fill();
    if (it.speaking) {
      ctx.strokeStyle = '#3ba55d';
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(42, y + 1, 19, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.fillStyle = '#fff';
    ctx.font = '800 15px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(initialOf(it.name), 42, y + 2);
    ctx.textAlign = 'left';
    ctx.fillStyle = '#f2f3f5';
    ctx.font = '700 18px system-ui, "Noto Sans KR", sans-serif';
    ctx.fillText(clipText(ctx, it.name + (it.self ? ' (나)' : ''), 320), 68, y + 1);
    if (it.speaking) {
      ctx.fillStyle = '#3ba55d';
      ctx.font = '800 14px system-ui, "Noto Sans KR", sans-serif';
      ctx.textAlign = 'right';
      ctx.fillText('● 말하는 중', W - 20, y + 1);
      ctx.textAlign = 'left';
    } else if (it.muted) {
      ctx.fillStyle = '#949ba4';
      ctx.font = '600 13px system-ui, "Noto Sans KR", sans-serif';
      ctx.textAlign = 'right';
      ctx.fillText('음소거', W - 20, y + 1);
      ctx.textAlign = 'left';
    }
    y += 47;
  }
  if (items.length > shown.length) {
    ctx.fillStyle = '#949ba4';
    ctx.font = '600 14px system-ui, "Noto Sans KR", sans-serif';
    ctx.fillText(`외 ${items.length - shown.length}명`, 68, y);
  }

  ctx.fillStyle = '#313338';
  roundRectPath(ctx, 12, H - 40, W - 24, 30, 8);
  ctx.fill();
  ctx.fillStyle = effectiveMic() ? '#3ba55d' : '#f23f43';
  ctx.beginPath();
  ctx.arc(28, H - 25, 5.5, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#cfd3d8';
  ctx.font = '600 13.5px system-ui, "Noto Sans KR", sans-serif';
  const micState = S.listenOnly ? '마이크 없음' : (!S.micOn ? '내 마이크 음소거' : (S.pttMode ? (S.pttHeld ? '말하는 중' : 'PTT 대기 · 꾹 눌러 말하기') : '내 마이크 켜짐'));
  ctx.fillText(`${micState} · ${S.deafened ? '듣기 끔' : '듣기 켜짐'} · ${items.length}명`, 42, H - 24);
}

function waitForEvent(el, name, ms) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(t);
      el.removeEventListener(name, finish);
      resolve();
    };
    const t = setTimeout(finish, ms);
    el.addEventListener(name, finish, { once: true });
  });
}

function stopPipLoop() {
  if (S.pip.timer) { clearInterval(S.pip.timer); S.pip.timer = null; }
  const wasActive = S.pip.active;
  S.pip.active = false;
  const video = $('pipVideo');
  try { if (video) video.srcObject = null; } catch { /* ignore */ }
  if (wasActive || S.phase === 'joined') updateDock();
}

async function togglePip() {
  const video = $('pipVideo');
  if (S.pip.active) {
    try { await document.exitPictureInPicture(); } catch { /* ignore */ }
    stopPipLoop();
    return;
  }
  const supported = ('pictureInPictureEnabled' in document) && document.pictureInPictureEnabled &&
    typeof video.requestPictureInPicture === 'function';
  if (!supported) {
    toast('이 브라우저에서는 PiP 창을 지원하지 않아요. 분할화면을 써 보세요.', true);
    return;
  }
  try {
    drawPipCanvas();
    if (!S.pip.stream) {
      const canvas = $('pipCanvas');
      if (typeof canvas.captureStream !== 'function') throw new Error('canvas.captureStream 미지원');
      S.pip.stream = canvas.captureStream(4);
    }
    video.srcObject = S.pip.stream;
    video.muted = true;
    video.playsInline = true;
    try { await video.play(); } catch { /* ignore */ }
    if (video.readyState < 2) await waitForEvent(video, 'loadeddata', 1500);
    await video.requestPictureInPicture();
    S.pip.active = true;
    S.pip.timer = setInterval(drawPipCanvas, 450);
    updateDock();
    toast('PiP 창을 띄웠어요. 게임 위에 두고 마이크가 유지되는지 확인해 보세요');
  } catch (e) {
    console.warn('PiP failed', e);
    stopPipLoop();
    toast('PiP 창을 열지 못했어요: ' + ((e && e.message) || '이 환경에서 지원 안 됨'), true);
  }
}

/* ---------------- 나가기 ---------------- */
async function leaveRoom(silent = false) {
  if (S.phase !== 'joined') return;
  stopLoops();
  if (S.pip.active) {
    try { await document.exitPictureInPicture(); } catch { /* ignore */ }
    stopPipLoop();
  }
  S.wakeWanted = false;
  try { if (S.wakeLock) await S.wakeLock.release(); } catch { /* ignore */ }
  S.wakeLock = null;
  const room = S.room;
  S.room = null;
  S.actions = null;
  if (room) { try { await room.leave(); } catch { /* ignore */ } }
  for (const p of S.peers.values()) cleanupPeerAudio(p);
  S.peers.clear();
  cleanupLocalAnalyser();
  if (S.localStream) { try { S.localStream.getTracks().forEach((t) => t.stop()); } catch { /* ignore */ } S.localStream = null; }
  S.listenOnly = false;
  S.micOn = true;
  S.deafened = false;
  S.pttMode = false;
  S.pttHeld = false;
  S.messages = [];
  S.unread = 0;
  $('chatList').textContent = '';
  $('chatCount').textContent = '최근 100개 보관';
  updateUnread();
  S.selfDom = null;
  S.phase = 'lobby';
  clearActiveRoom();
  $('room').hidden = true;
  $('lobby').hidden = false;
  try { history.replaceState(null, '', location.pathname + location.search); } catch { /* ignore */ }
  $('inviteBanner').hidden = true;
  refreshJoinLabel();
  updateDock();
  if (!silent) toast('방에서 나왔어요');
}

/* ---------------- 초대 링크 복사 ---------------- */
function getInviteUrl() {
  const base = location.origin + location.pathname;
  const p = new URLSearchParams();
  p.set('room', S.roomCode);
  if (S.roomPwd) p.set('pwd', S.roomPwd);
  return base + '#' + p.toString();
}

async function copyInviteLink() {
  const url = getInviteUrl();
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(url);
      toast('초대 링크를 복사했어요! 친구에게 보내면 바로 들어와요' + (S.roomPwd ? ' (비밀번호도 링크에 포함)' : ''));
      return;
    }
  } catch { /* fallback */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = url;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    if (ok) toast('초대 링크를 복사했어요!');
    else toast('링크: ' + url, true);
  } catch {
    toast('링크: ' + url, true);
  }
}

/* ---------------- PWA 설치 ---------------- */
function bindInstall() {
  const btn = $('btnInstall');
  const standalone = (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true;
  if (standalone) btn.hidden = true;
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    S.deferredPrompt = e;
    if (!standalone) btn.hidden = false;
  });
  window.addEventListener('appinstalled', () => {
    S.deferredPrompt = null;
    btn.hidden = true;
    toast('설치 완료! 홈 화면/앱 목록에서 열 수 있어요');
  });
  btn.addEventListener('click', async () => {
    if (!S.deferredPrompt) {
      toast('이미 설치됐거나, 브라우저 메뉴의 “앱 설치 / 홈 화면에 추가”를 써 주세요');
      return;
    }
    const p = S.deferredPrompt;
    S.deferredPrompt = null;
    try {
      await p.prompt();
      const choice = await p.userChoice;
      if (choice && choice.outcome === 'accepted') toast('설치를 시작했어요');
      btn.hidden = true;
    } catch {
      toast('설치 창을 열지 못했어요', true);
    }
  });
}

/* ---------------- 연결 테스트 & TURN 모달 ---------------- */
function renderIceNow() {
  const list = $('iceNowList');
  if (!list) return;
  list.textContent = '';

  const stunLi = make('li');
  stunLi.appendChild(make('span', 'k stun', 'STUN'));
  const stunCode = make('code', '', `${STUN_GOOGLE}  ·  ${STUN_CLOUDFLARE}`);
  stunLi.appendChild(stunCode);
  list.appendChild(stunLi);

  const custom = getCustomTurn();
  const turnLi = make('li');
  if (custom) {
    turnLi.appendChild(make('span', 'k turn', 'TURN · 내 서버'));
    turnLi.appendChild(make('code', '', custom.urls.join('  ·  ')));
    list.appendChild(turnLi);
  } else {
    turnLi.appendChild(make('span', 'k turn', 'TURN · 임시 공용 릴레이'));
    turnLi.appendChild(make('code', '', PUBLIC_TURN_URLS.join('  ·  ')));
    const note = make('div', 'muted small', 'PeerJS 공개 TURN (공유·속도 제한·EU/US 경유 · TLS 없음) — 연결이 안 되면 아래에 내 TURN을 넣어 주세요.');
    note.style.width = '100%';
    turnLi.appendChild(note);
    list.appendChild(turnLi);
  }
}

function openTurnModal() {
  const custom = getCustomTurn();
  $('turnUrls').value = custom ? custom.urls.join('\n') : '';
  $('turnUser').value = custom ? custom.username : '';
  $('turnCred').value = custom ? custom.credential : '';
  $('iceTestStatus').textContent = '아직 검사 전';
  $('iceResultList').textContent = '';
  renderIceNow();
  $('modalTurn').hidden = false;
}

function closeTurnModal() {
  $('modalTurn').hidden = true;
}

function saveTurn() {
  const urls = parseTurnUrls($('turnUrls').value);
  if (!urls.length) {
    toast('TURN URL은 turn: 또는 turns: 로 시작해야 해요', true);
    return;
  }
  const data = { urls: urls.join('\n'), username: $('turnUser').value.trim(), credential: $('turnCred').value };
  try {
    localStorage.setItem(STORAGE_KEYS.turn, JSON.stringify(data));
  } catch {
    toast('저장에 실패했어요 (저장 공간 부족)', true);
    return;
  }
  renderIceNow();
  toast(S.phase === 'joined' ? '저장했어요 — 방을 나갔다 다시 들어오면 적용돼요' : '저장했어요 — 다음 입장부터 적용돼요');
}

function clearTurn() {
  try { localStorage.removeItem(STORAGE_KEYS.turn); } catch { /* ignore */ }
  $('turnUrls').value = '';
  $('turnUser').value = '';
  $('turnCred').value = '';
  renderIceNow();
  toast('기본 설정(임시 공용 릴레이 포함)으로 되돌렸어요');
}

function renderIceReport(found, secs) {
  const out = $('iceResultList');
  out.textContent = '';
  const hostOk = found.host.length > 0;
  const srflxOk = found.srflx.length > 0;
  const relayOk = found.relay.length > 0;

  const addRow = (cls, title, desc, sample) => {
    const li = make('li', cls);
    li.appendChild(make('b', '', title));
    li.appendChild(document.createTextNode(' — ' + desc));
    if (sample) {
      const s = make('small', '', sample.length > 150 ? sample.slice(0, 150) + '…' : sample);
      li.appendChild(s);
    }
    out.appendChild(li);
  };

  addRow(
    hostOk ? 'ok' : 'warn',
    'host (로컬 주소)',
    hostOk ? `확인됨 · 후보 ${found.host.length}개` : '후보 없음 (브라우저가 mDNS로 숨겼거나 WebRTC가 막혀 있을 수 있어요)',
    hostOk ? found.host[0].text : ''
  );
  addRow(
    srflxOk ? 'ok' : 'bad',
    'srflx (STUN)',
    srflxOk ? `확인됨 · 공인 주소 후보 ${found.srflx.length}개` : 'STUN 응답 없음 — UDP 19302/3478이 차단됐거나 네트워크가 막혀 있을 수 있어요',
    srflxOk ? found.srflx[0].text : ''
  );
  addRow(
    relayOk ? 'ok' : 'warn',
    'relay (TURN)',
    relayOk ? `확인됨 · 릴레이 후보 ${found.relay.length}개` : '릴레이 후보 없음 — 공용 TURN이 막혔거나 자격증명이 틀렸어요. 내 TURN(Cloudflare/Metered)을 넣어 보세요',
    relayOk ? found.relay[0].text : ''
  );

  let verdict;
  let vcls;
  if (srflxOk && relayOk) {
    verdict = 'STUN·TURN 모두 OK — 직결이 안 되는 상대와는 자동으로 릴레이로 붙을 수 있어요.';
    vcls = 'ok';
  } else if (srflxOk && !relayOk) {
    verdict = 'STUN은 되니 대부분 직결로 연결돼요. 다만 대칭 NAT·5G 상대와는 릴레이(TURN)가 필요할 수 있어요.';
    vcls = 'warn';
  } else if (!srflxOk && relayOk) {
    verdict = 'STUN은 막혔지만 TURN 릴레이는 돼요 — 통화는 릴레이로 이어질 수 있어요.';
    vcls = 'warn';
  } else {
    verdict = 'STUN·TURN 둘 다 응답이 없어요 — 다른 Wi-Fi로 바꾸거나, TURN을 TLS(turns:…:443)로 넣어 보세요.';
    vcls = 'bad';
  }
  addRow(vcls, `판정 (${secs}초)`, verdict, '※ 이 검사는 내 네트워크의 ICE 후보 수집만 확인해요. 실제 상대와의 연결은 상대 네트워크·NAT에 따라 달라요.');
}

async function runIceTest() {
  const btn = $('btnIceTest');
  const status = $('iceTestStatus');
  const out = $('iceResultList');
  out.textContent = '';
  if (typeof RTCPeerConnection !== 'function') {
    status.textContent = '이 브라우저는 WebRTC를 지원하지 않아요';
    return;
  }
  const seq = ++S.iceTest.seq;
  S.iceTest.done = false;
  btn.disabled = true;
  status.textContent = 'ICE 후보 수집 중… (최대 10초)';

  const fieldUrls = parseTurnUrls($('turnUrls').value);
  const custom = fieldUrls.length
    ? { urls: fieldUrls, username: $('turnUser').value.trim(), credential: $('turnCred').value }
    : null;
  const iceServers = buildIceServers(custom);
  const found = { host: [], srflx: [], relay: [] };
  const started = performance.now();
  let pc;
  let timer = null;

  const finish = () => {
    if (seq !== S.iceTest.seq || S.iceTest.done) return;
    S.iceTest.done = true;
    if (timer) clearTimeout(timer);
    try { pc.close(); } catch { /* ignore */ }
    const secs = Math.max(0.1, (performance.now() - started) / 1000).toFixed(1);
    renderIceReport(found, secs);
    status.textContent = `검사 완료 (${secs}초)`;
    btn.disabled = false;
  };

  try {
    pc = new RTCPeerConnection({ iceServers });
    pc.createDataChannel('probe');
    pc.onicecandidate = (ev) => {
      if (seq !== S.iceTest.seq || S.iceTest.done) return;
      const cand = ev.candidate;
      if (!cand) { finish(); return; }
      const s = cand.candidate || '';
      const m = / typ (\w+)/.exec(s);
      const rawType = m ? m[1] : 'unknown';
      const key = rawType === 'prflx' ? 'srflx' : rawType;
      if (found[key]) found[key].push({ text: s, proto: cand.protocol || '' });
      status.textContent = `후보 수집 중… host ${found.host.length} · srflx ${found.srflx.length} · relay ${found.relay.length}`;
    };
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    timer = setTimeout(finish, 10000);
  } catch (e) {
    console.warn('ICE test failed', e);
    if (seq === S.iceTest.seq) {
      S.iceTest.done = true;
      btn.disabled = false;
      status.textContent = '검사 실패: ' + ((e && e.message) || e);
      try { if (pc) pc.close(); } catch { /* ignore */ }
    }
  }
}

/* ---------------- 이벤트 바인딩 ---------------- */
function bindLobby() {
  const codeInput = $('codeInput');
  codeInput.addEventListener('input', () => {
    const norm = normalizeCode(codeInput.value);
    if (norm !== codeInput.value) codeInput.value = norm;
    refreshJoinLabel();
  });
  $('btnRandomCode').addEventListener('click', () => {
    codeInput.value = randomCode(6);
    refreshJoinLabel();
    codeInput.focus();
    codeInput.select();
  });
  $('lobbyForm').addEventListener('submit', (e) => {
    e.preventDefault();
    handleJoinSubmit(false);
  });
}

function bindRoom() {
  $('btnMic').addEventListener('click', toggleMic);
  $('btnDeafen').addEventListener('click', toggleDeafen);
  $('btnPttMode').addEventListener('click', togglePttMode);
  $('btnWake').addEventListener('click', toggleWake);
  $('btnPip').addEventListener('click', togglePip);

  const leave = () => leaveRoom(false);
  $('btnLeave').addEventListener('click', leave);
  $('btnLeaveTop').addEventListener('click', leave);

  $('btnCopyLink').addEventListener('click', copyInviteLink);
  $('btnNetModal').addEventListener('click', openTurnModal);
  $('btnNoteClose').addEventListener('click', () => { $('netBanner').hidden = true; });

  $('tabPeople').addEventListener('click', () => setTab('people'));
  $('tabChat').addEventListener('click', () => setTab('chat'));

  $('chatForm').addEventListener('submit', handleChatSubmit);

  // 푸시투토크: 꾹 누르는 동안만 전송 (모바일/마우스)
  const holdBtn = $('btnPTT');
  const press = (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault();
    try { holdBtn.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    setPttHeld(true);
  };
  const release = () => setPttHeld(false);
  holdBtn.addEventListener('pointerdown', press);
  holdBtn.addEventListener('pointerup', release);
  holdBtn.addEventListener('pointercancel', release);
  holdBtn.addEventListener('lostpointercapture', release);
  holdBtn.addEventListener('contextmenu', (e) => e.preventDefault());

  // PiP 종료(사용자가 창을 닫은 경우)
  $('pipVideo').addEventListener('leavepictureinpicture', () => stopPipLoop());

  $('chatInput').addEventListener('focus', () => {
    if (S.phase === 'joined') {
      requestAnimationFrame(() => { const l = $('chatList'); l.scrollTop = l.scrollHeight; });
    }
  });
}

function bindModals() {
  $('btnTurnClose').addEventListener('click', closeTurnModal);
  $('modalTurn').addEventListener('click', (e) => { if (e.target === $('modalTurn')) closeTurnModal(); });
  $('btnIceTest').addEventListener('click', runIceTest);
  $('btnTurnSave').addEventListener('click', saveTurn);
  $('btnTurnClear').addEventListener('click', clearTurn);

  const closeMic = () => { $('modalMic').hidden = true; };
  $('btnMicClose').addEventListener('click', closeMic);
  $('btnMicCancel').addEventListener('click', closeMic);
  $('modalMic').addEventListener('click', (e) => { if (e.target === $('modalMic')) closeMic(); });
  $('btnMicRetry').addEventListener('click', () => { closeMic(); enterRoom({ listenOnly: false }); });
  $('btnMicListen').addEventListener('click', () => { closeMic(); enterRoom({ listenOnly: true }); });
}

function bindKeys() {
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' || e.code === 'Escape') {
      if (!$('modalTurn').hidden) { closeTurnModal(); return; }
      if (!$('modalMic').hidden) { $('modalMic').hidden = true; return; }
      if (isTypingTarget(e.target)) { e.target.blur(); return; }
    }
    const isSpace = e.code === 'Space' || e.key === ' ';
    if (!isSpace) return;
    if (S.phase !== 'joined' || !S.pttMode || S.listenOnly) return;
    if (isTypingTarget(e.target)) return;
    e.preventDefault();
    if (!e.repeat) setPttHeld(true);
  });

  window.addEventListener('keyup', (e) => {
    const isSpace = e.code === 'Space' || e.key === ' ';
    if (!isSpace) return;
    if (S.phase !== 'joined' || !S.pttMode) return;
    if (isTypingTarget(e.target)) return;
    e.preventDefault();
    setPttHeld(false);
  });

  window.addEventListener('blur', () => { if (S.pttHeld) setPttHeld(false); });
}

function bindLifecycle() {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      if (S.audioCtx && S.audioCtx.state === 'suspended') S.audioCtx.resume().catch(() => {});
      if (S.wakeWanted) requestWakeLock();
    } else {
      if (S.pttHeld) setPttHeld(false);
    }
  });

  const resume = () => { if (S.audioCtx && S.audioCtx.state === 'suspended') S.audioCtx.resume().catch(() => {}); };
  document.addEventListener('pointerdown', resume, { passive: true });
  document.addEventListener('keydown', resume);

  window.addEventListener('pagehide', () => {
    try { if (S.localStream) S.localStream.getTracks().forEach((t) => t.stop()); } catch { /* ignore */ }
    try { if (S.room) S.room.leave(); } catch { /* ignore */ }
  });
}

function registerSW() {
  if (!('serviceWorker' in navigator)) return;
  const doRegister = () => {
    navigator.serviceWorker.register('./sw.js', { scope: './' }).catch((e) => console.warn('SW register failed', e));
  };
  if (document.readyState === 'complete') doRegister();
  else window.addEventListener('load', doRegister, { once: true });
}

/* ---------------- 디버그/검증용 상태(비밀번호 제외) ---------------- */
function publicState() {
  let relayCount = -1;
  try { relayCount = Object.keys(getRelaySockets() || {}).length; } catch { /* ignore */ }
  return {
    version: APP_VERSION,
    phase: S.phase,
    room: S.roomCode,
    selfId: String(selfId).slice(0, 6),
    listenOnly: S.listenOnly,
    micOn: S.micOn,
    deafened: S.deafened,
    pttMode: S.pttMode,
    wake: !!S.wakeLock,
    pip: S.pip.active,
    relayCount,
    peers: [...S.peers.values()].map((p) => ({
      id: String(p.id).slice(0, 6),
      name: p.name,
      conn: p.conn,
      muted: p.muted,
      hasStream: !!p.stream,
      speaking: !!p.speaking,
      volume: p.volume,
    })),
    messages: S.messages.length,
  };
}

/* ---------------- 시작 ---------------- */
function init() {
  loadProfile();
  buildColorPicker();
  applyHashToLobby();
  bindLobby();
  bindRoom();
  bindModals();
  bindKeys();
  bindLifecycle();
  bindInstall();
  registerSW();
  updateDock();
  window.__dvp = { version: APP_VERSION, state: publicState };
  document.documentElement.dataset.dvpReady = '1';

  // 나가기 누르기 전까지는 앱을 다시 열거나 새로고침해도 방을 자동으로 유지한다.
  const hash = parseHash();
  const saved = loadActiveRoom();
  if (saved && (!hash.room || hash.room === saved.code)) {
    S.roomCode = saved.code;
    S.roomPwd = hash.pwd || saved.pwd;
    if (!S.profile.name) {
      S.profile.name = '익명';
      saveProfile();
    }
    setTimeout(() => {
      if (S.phase === 'lobby' && !S.joining) {
        enterRoom({ listenOnly: false, autoRejoin: true });
      }
    }, 120);
  }
}

init();
