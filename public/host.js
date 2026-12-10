// Host page: runs on the laptop that is connected to the projector. It opens a
// session, shows a live preview of everyone who shares, and puts the screen you
// pick on the stage.

import { $, formatCode, openSocket } from '/common.js';

const SAVE_KEY = 'quickshare-host';
const AUTO_KEY = 'quickshare-auto-show';
const SETUP_TEXT = 'Start a session to let people in the room put their screen on this display.';
const START_ERRORS = {
  'bad-password': 'Wrong password.',
  'rate-limited': 'Too many attempts. Wait a minute and try again.',
  'server-full': 'The server has too many open sessions right now.',
  'too-many-sessions': 'Too many sessions are open from your network. End one of them first.',
};

const participants = new Map(); // id -> { id, name, state: idle | ready | live, order }
const links = new Map(); // id -> { pc, stream, connected, attempt }: one connection per person who shares
const tiles = new Map(); // id -> preview elements, kept so their video keeps playing between renders
let session = null; // { code, token }
let ice = {};
let up = false;
let passwordRequired = false;
let autoStart = true; // open a session without asking, unless one just ended on this page
let liveId = null; // participant on the stage

const socket = openSocket({ onMessage, onDown });

function onMessage(msg) {
  switch (msg.type) {
    case 'hello':
      up = true;
      passwordRequired = msg.passwordRequired;
      start();
      break;
    case 'created':
    case 'resumed':
      session = { code: msg.code, token: msg.token };
      ice = msg.ice;
      sessionStorage.setItem(SAVE_KEY, JSON.stringify(session));
      reset();
      for (const p of msg.participants ?? []) participants.set(p.id, p);
      $('password').value = '';
      keepAwake();
      break;
    case 'error':
      if (msg.code === 'session-gone') {
        // The server no longer knows our session (it expired or the server restarted).
        sessionStorage.removeItem(SAVE_KEY);
        session = null;
        reset();
        start();
      } else {
        showSetup(SETUP_TEXT, START_ERRORS[msg.code] ?? 'Could not start a session.');
      }
      break;
    case 'participant-joined':
      participants.set(msg.participant.id, msg.participant);
      break;
    case 'participant-left':
      participants.delete(msg.id);
      closeLink(msg.id);
      dismissToast(msg.id);
      if (liveId === msg.id) liveId = null;
      break;
    case 'participant-update':
      onUpdate(msg);
      break;
    case 'signal':
      onSignal(msg.from, msg.data);
      return;
    case 'replaced':
      leaveRoom('This session is now open in another tab or window.');
      break;
    case 'ended':
      leaveRoom(msg.reason === 'expired' ? 'The session has expired.' : 'The session has ended.');
      break;
  }
  render();
}

function onDown() {
  up = false;
  // Participants drop their connection when the host goes away, and rebuild it when we are back.
  for (const id of [...links.keys()]) closeLink(id);
  liveId = null;
  render();
}

function reset() {
  for (const id of [...links.keys()]) closeLink(id);
  participants.clear();
  liveId = null;
}

// Pick up the session of this tab, or open a new one.
function start() {
  const saved = sessionStorage.getItem(SAVE_KEY);
  if (saved) socket.send({ type: 'resume', ...JSON.parse(saved) });
  else if (autoStart && !passwordRequired) socket.send({ type: 'create' });
  else showSetup($('setup-text').textContent || SETUP_TEXT);
}

function leaveRoom(text) {
  sessionStorage.removeItem(SAVE_KEY);
  session = null;
  autoStart = false;
  reset();
  $('toasts').replaceChildren();
  if (document.fullscreenElement) document.exitFullscreen();
  showSetup(text);
}

function showSetup(text, error = '') {
  $('setup-text').textContent = text;
  $('setup-error').textContent = error;
  $('setup-error').hidden = !error;
  $('password-field').hidden = !passwordRequired;
  $('setup').hidden = false;
}

// ---------- Participants ----------

function onUpdate({ id, state, order }) {
  const p = participants.get(id);
  if (!p) return;
  const before = p.state;
  p.state = state;
  p.order = order;
  if (state === 'live') liveId = id;
  else if (liveId === id) liveId = null;
  if (state === 'idle') closeLink(id);
  if (state !== 'ready') dismissToast(id);
  if (state === 'ready' && before === 'idle') {
    if ($('auto-show').checked && !liveId) show(id);
    else if ($('room').classList.contains('panel-hidden')) offerToast(p);
  }
}

// Everyone who shares, in the order they started. The order is what the number keys follow.
function sharers() {
  return [...participants.values()].filter((p) => p.state !== 'idle').sort((a, b) => a.order - b.order);
}

function show(id) {
  if (id !== liveId) socket.send({ type: 'show', id });
}

function step(delta) {
  const list = sharers();
  if (!list.length) return;
  const at = list.findIndex((p) => p.id === liveId);
  const next = at < 0 ? (delta > 0 ? 0 : list.length - 1) : (at + delta + list.length) % list.length;
  show(list[next].id);
}

// ---------- Connections ----------

function openLink(id, attempt) {
  const link = { pc: new RTCPeerConnection(ice), stream: null, connected: false, attempt };
  links.set(id, link);
  link.pc.ontrack = (event) => {
    link.stream = event.streams[0] ?? new MediaStream([event.track]);
    if (links.get(id) === link) render();
  };
  link.pc.onicecandidate = (event) => {
    if (event.candidate) socket.send({ type: 'signal', to: id, data: { attempt, candidate: event.candidate } });
  };
  link.pc.onconnectionstatechange = () => {
    link.connected = link.pc.connectionState === 'connected';
    if (links.get(id) === link) render();
  };
  return link;
}

function closeLink(id) {
  const link = links.get(id);
  links.delete(id);
  link?.pc.close();
}

async function onSignal(from, data) {
  if (!data || (participants.get(from)?.state ?? 'idle') === 'idle') return;
  try {
    if (data.description?.type === 'offer') {
      // Participants reconnect on their own; a new offer replaces their old connection.
      closeLink(from);
      const link = openLink(from, data.attempt);
      await link.pc.setRemoteDescription(data.description);
      await link.pc.setLocalDescription();
      if (links.get(from) !== link) return;
      socket.send({ type: 'signal', to: from, data: { attempt: link.attempt, description: link.pc.localDescription } });
    } else if (data.candidate) {
      const link = links.get(from);
      if (link?.attempt === data.attempt) await link.pc.addIceCandidate(data.candidate);
    }
  } catch (err) {
    console.warn('Signaling failed', err);
  }
}

// ---------- Toasts ----------

function offerToast(p) {
  dismissToast(p.id);
  const node = make('div', 'toast', `${p.name} is sharing`);
  node.dataset.id = p.id;
  node.append(button('Show', 'primary small', () => show(p.id)));
  $('toasts').append(node);
  setTimeout(() => node.remove(), 20_000);
}

function dismissToast(id) {
  for (const node of [...$('toasts').children]) if (node.dataset.id === id) node.remove();
}

// ---------- View ----------

function make(tag, className, text = '') {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

function button(text, className, onClick, label) {
  const node = make('button', className, text);
  node.type = 'button';
  if (label) node.title = label;
  if (label) node.setAttribute('aria-label', label);
  node.addEventListener('click', onClick);
  return node;
}

function kickButton(p) {
  return button('×', 'kick', () => socket.send({ type: 'kick', id: p.id }), `Remove ${p.name}`);
}

function addTile(p) {
  const root = make('li', 'preview');
  const tile = button('', 'tile', () => show(p.id));
  const video = document.createElement('video');
  video.autoplay = true;
  video.muted = true;
  video.playsInline = true;
  const badge = make('span', 'badge');
  tile.append(video, badge, make('span', 'on-screen', 'On screen'), make('span', 'wait', 'Connecting…'));
  const caption = make('div', 'caption');
  caption.append(make('span', 'name', p.name), kickButton(p));
  root.append(tile, caption);
  const entry = { root, tile, video, badge };
  tiles.set(p.id, entry);
  return entry;
}

function renderPreviews(sharing) {
  for (const [id, entry] of tiles) {
    if (participants.get(id)?.state === 'idle' || !participants.has(id)) {
      entry.root.remove();
      tiles.delete(id);
    }
  }
  sharing.forEach((p, index) => {
    const entry = tiles.get(p.id) ?? addTile(p);
    const link = links.get(p.id);
    const stream = link?.stream ?? null;
    if (entry.video.srcObject !== stream) entry.video.srcObject = stream;
    entry.root.classList.toggle('live', p.state === 'live');
    entry.root.classList.toggle('waiting', !link?.connected);
    entry.badge.textContent = index < 9 ? index + 1 : '';
    entry.tile.title = `Show ${p.name}${index < 9 ? ` (${index + 1})` : ''}`;
  });
  const wanted = sharing.map((p) => tiles.get(p.id).root);
  if (wanted.some((node, index) => $('previews').children[index] !== node)) $('previews').append(...wanted);
}

function personRow(p) {
  const row = make('li', 'person');
  row.append(make('span', 'name', p.name), kickButton(p));
  return row;
}

function render() {
  const inRoom = !!session;
  document.body.classList.toggle('centered', !inRoom);
  $('room').hidden = !inRoom;
  if (inRoom) $('setup').hidden = true;
  $('offline').hidden = up;
  if (!inRoom) return;

  for (const node of document.querySelectorAll('.join-url')) node.textContent = location.host;
  for (const node of document.querySelectorAll('.join-code')) node.textContent = formatCode(session.code);
  const qr = `/qr/${session.code}.svg`;
  if ($('invite-qr').getAttribute('src') !== qr) $('invite-qr').src = qr;

  const sharing = sharers();
  const others = [...participants.values()]
    .filter((p) => p.state === 'idle')
    .sort((a, b) => a.name.localeCompare(b.name));
  renderPreviews(sharing);
  $('people').replaceChildren(...others.map(personRow));
  $('sharing-title').textContent = `Sharing · ${sharing.length}`;
  $('sharing-title').hidden = !sharing.length;
  $('joined-title').textContent = `Joined · ${others.length}`;
  $('joined-title').hidden = !others.length;
  $('nobody').hidden = participants.size > 0;
  $('panel-btn').textContent = sharing.length ? `Participants · ${sharing.length} sharing` : 'Participants';

  const live = participants.get(liveId);
  const liveLink = links.get(liveId);
  const stream = liveLink?.stream ?? null;
  if ($('video').srcObject !== stream) $('video').srcObject = stream;
  $('stage').classList.toggle('live', !!live);
  $('invite').hidden = !!live;
  $('video').hidden = !live;
  $('stage-status').hidden = !live || !!liveLink?.connected;
  $('stage-status').textContent = live ? `Connecting to ${live.name}…` : '';
  $('now-showing').hidden = !live;
  $('now-name').textContent = live?.name ?? '';
  $('join-pill').hidden = !live;
  $('stop-btn').hidden = !live;
  $('prev-btn').hidden = $('next-btn').hidden = sharing.length < 2;
}

// ---------- Wiring ----------

let wakeLock = null;
async function keepAwake() {
  // Keep the projector laptop from dimming while the code is on screen.
  try {
    if (session && document.visibilityState === 'visible' && !wakeLock) {
      wakeLock = await navigator.wakeLock?.request('screen');
      wakeLock?.addEventListener('release', () => (wakeLock = null));
    }
  } catch {}
}
document.addEventListener('visibilitychange', keepAwake);

$('start-form').addEventListener('submit', (event) => {
  event.preventDefault();
  if (!up) return showSetup($('setup-text').textContent, 'Connecting to the server…');
  socket.send({ type: 'create', password: $('password').value });
});

function stopShowing() {
  socket.send({ type: 'stop' });
}
$('stop-btn').addEventListener('click', stopShowing);
$('prev-btn').addEventListener('click', () => step(-1));
$('next-btn').addEventListener('click', () => step(1));

function togglePanel() {
  $('room').classList.toggle('panel-hidden');
}
$('panel-btn').addEventListener('click', togglePanel);

function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen();
  else document.documentElement.requestFullscreen?.().catch(() => {});
}
$('fullscreen-btn').addEventListener('click', toggleFullscreen);
document.addEventListener('fullscreenchange', () => {
  $('fullscreen-btn').textContent = document.fullscreenElement ? 'Exit fullscreen' : 'Fullscreen';
});

// Arrow keys and Page Up/Down (what a presentation clicker sends) step through the
// people who share, 1-9 jump to one of them, 0 goes back to the session code.
document.addEventListener('keydown', (event) => {
  if (!session || event.metaKey || event.ctrlKey || event.altKey) return;
  if (event.target.matches?.('input:not([type="checkbox"])')) return;
  const { key } = event;
  if (key === 'f') toggleFullscreen();
  else if (key === 'p') togglePanel();
  else if (key === 'ArrowRight' || key === 'PageDown') step(1);
  else if (key === 'ArrowLeft' || key === 'PageUp') step(-1);
  else if (key === '0') stopShowing();
  else if (key >= '1' && key <= '9' && sharers()[key - 1]) show(sharers()[key - 1].id);
  else return;
  event.preventDefault();
});

// Ending needs a second click, so a slip of the hand doesn't throw everybody out.
let endArmed = 0;
$('end-btn').addEventListener('click', () => {
  if (endArmed) {
    clearTimeout(endArmed);
    endArmed = 0;
    $('end-btn').textContent = 'End session';
    return socket.send({ type: 'end' });
  }
  $('end-btn').textContent = 'Click again to end';
  endArmed = setTimeout(() => {
    endArmed = 0;
    $('end-btn').textContent = 'End session';
  }, 3000);
});

$('auto-show').checked = localStorage.getItem(AUTO_KEY) === '1';
$('auto-show').addEventListener('change', () => localStorage.setItem(AUTO_KEY, $('auto-show').checked ? '1' : '0'));

// While a screen is shown, fade the controls out until the mouse moves again.
let quietTimer = 0;
$('stage').addEventListener('mousemove', () => {
  $('stage').classList.remove('quiet');
  clearTimeout(quietTimer);
  quietTimer = setTimeout(() => $('stage').classList.add('quiet'), 2500);
});
