// Participant page: join a session with its code and share a screen. While we
// share, the host gets a small preview; the picture goes out in full quality
// once the host puts us on the projector.

import { $, digits, formatCode, openSocket } from '/common.js';

const media = navigator.mediaDevices;
const canScreen = typeof media?.getDisplayMedia === 'function';
const canCamera = typeof media?.getUserMedia === 'function';

const PREVIEW = { height: 360, maxBitrate: 250_000, maxFramerate: 5 };
const LIVE_HEIGHT = 1440; // more than a projector shows; keeps huge screens from overloading the laptop
const CONNECT_TIMEOUT_MS = 15_000;
const RETRY_MS = 2000;

const JOIN_ERRORS = {
  'not-found': 'No session with this code. Check the code on the projector.',
  'bad-name': 'Please enter your name.',
  'session-full': 'This session is full.',
  'rate-limited': 'Too many attempts. Wait a minute and try again.',
};

let up = false; // signaling connection is open
let wantJoin = false; // the form was submitted and not turned down
let joined = false;
let hostOnline = true;
let me = { code: '', name: '' };
let ice = {};
let stream = null; // the capture
let phase = 'idle'; // idle | ready (the host sees a preview) | live (on the projector)
let pc = null; // carries the capture to the host for as long as we share
let linked = false; // ...and is connected
let attempt = 0; // numbers our connection attempts, so late replies to an old one are ignored
let retryTimer = 0;

const socket = openSocket({ onMessage, onDown });

function onMessage(msg) {
  switch (msg.type) {
    case 'hello':
      up = true;
      if (wantJoin) socket.send({ type: 'join', ...me });
      break;
    case 'joined':
      joined = true;
      ice = msg.ice;
      hostOnline = msg.hostOnline;
      if (stream) announce(); // rejoined after a dropped connection, still sharing
      break;
    case 'error':
      return backToForm(JOIN_ERRORS[msg.code] ?? 'Could not join the session.');
    case 'host-status':
      hostOnline = msg.online;
      connect(); // the host page is new (or gone): our old connection to it is dead
      break;
    case 'show':
      phase = 'live';
      applyQuality();
      break;
    case 'stop':
      phase = stream ? 'ready' : 'idle';
      applyQuality();
      break;
    case 'share-full':
      closePeer();
      stopCapture();
      showNote('Too many people are sharing right now. Try again in a moment.');
      break;
    case 'signal':
      onSignal(msg.data);
      return;
    case 'ended':
      return backToForm('The session has ended.');
    case 'kicked':
      return backToForm('You were removed from the session.');
  }
  render();
}

function onDown() {
  up = false;
  closePeer();
  if (stream) phase = 'ready';
  render();
}

function backToForm(message) {
  wantJoin = false;
  joined = false;
  closePeer();
  stopCapture();
  $('join-error').textContent = message;
  $('join-error').hidden = !message;
  render();
}

// ---------- Capture ----------

async function share(kind) {
  showNote('');
  let captured;
  try {
    captured =
      kind === 'screen'
        ? await media.getDisplayMedia({ video: { frameRate: { ideal: 15, max: 30 } }, audio: false })
        : await media.getUserMedia({
            video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
            audio: false,
          });
  } catch (err) {
    showNote(
      err.name === 'NotAllowedError'
        ? 'Nothing was shared. If you did not cancel, allow your browser to record the screen in your system settings and try again.'
        : `Sharing could not start (${err.name}).`,
    );
    return;
  }
  if (!joined || stream) {
    // Left the session, or started another capture, while the picker was open.
    for (const track of captured.getTracks()) track.stop();
    return;
  }
  stream = captured;
  const [track] = stream.getVideoTracks();
  if (kind === 'screen') track.contentHint = 'detail'; // favour sharp text over smooth motion
  // Fires when sharing is ended from the browser's own "Stop sharing" control.
  track.addEventListener('ended', () => stream === captured && stopSharing());
  $('preview').srcObject = stream;
  announce();
  render();
}

// Tell the host we are sharing, and open the connection its preview comes over.
function announce() {
  phase = 'ready';
  socket.send({ type: 'ready' });
  connect();
}

function stopCapture() {
  if (stream) for (const track of stream.getTracks()) track.stop();
  stream = null;
  $('preview').srcObject = null;
  phase = 'idle';
}

function stopSharing() {
  closePeer();
  stopCapture();
  socket.send({ type: 'unready' });
  render();
}

// ---------- Peer connection to the host ----------

// What we send: a small, slow picture as a preview, the real thing when on the projector.
function encoding() {
  const height = stream.getVideoTracks()[0].getSettings().height || 1080;
  if (phase === 'live') return { scaleResolutionDownBy: Math.max(1, height / LIVE_HEIGHT) };
  return {
    scaleResolutionDownBy: Math.max(1, height / PREVIEW.height),
    maxBitrate: PREVIEW.maxBitrate,
    maxFramerate: PREVIEW.maxFramerate,
  };
}

async function applyQuality() {
  const sender = pc?.getSenders()[0];
  if (!sender || !stream) return;
  try {
    const params = sender.getParameters();
    if (!params.encodings?.length) return;
    const { scaleResolutionDownBy, maxBitrate, maxFramerate, ...rest } = params.encodings[0];
    params.encodings[0] = { ...rest, ...encoding() };
    await sender.setParameters(params);
  } catch (err) {
    console.warn('Could not change the video quality', err);
  }
}

// (Re)build the connection to the host. Called again whenever it does not come up or breaks.
async function connect() {
  closePeer();
  if (!stream || !joined || !up || !hostOnline) return;
  const peer = (pc = new RTCPeerConnection(ice));
  const number = (attempt += 1);
  peer.onicecandidate = (event) => {
    if (event.candidate) socket.send({ type: 'signal', data: { attempt: number, candidate: event.candidate } });
  };
  peer.onconnectionstatechange = () => {
    if (pc !== peer) return;
    linked = peer.connectionState === 'connected';
    if (peer.connectionState === 'failed') {
      clearTimeout(retryTimer);
      retryTimer = setTimeout(connect, RETRY_MS);
    }
    render();
  };
  peer.addTransceiver(stream.getVideoTracks()[0], {
    direction: 'sendonly',
    streams: [stream],
    sendEncodings: [encoding()],
  });
  retryTimer = setTimeout(() => !linked && connect(), CONNECT_TIMEOUT_MS);
  try {
    await peer.setLocalDescription();
    if (pc === peer) socket.send({ type: 'signal', data: { attempt: number, description: peer.localDescription } });
  } catch (err) {
    console.warn('Could not create the offer', err);
  }
}

async function onSignal(data) {
  if (!pc || data?.attempt !== attempt) return;
  try {
    if (data.description) await pc.setRemoteDescription(data.description);
    else if (data.candidate) await pc.addIceCandidate(data.candidate);
  } catch (err) {
    console.warn('Signaling failed', err);
  }
}

function closePeer() {
  clearTimeout(retryTimer);
  const peer = pc;
  pc = null;
  linked = false;
  peer?.close();
}

// ---------- View ----------

function describe() {
  if (!up) return ['off', 'Connection lost. Reconnecting…', ''];
  if (stream && !hostOnline) {
    return ['off', 'The host is offline', 'Waiting for the host to reconnect. Nothing is being shown.'];
  }
  if (stream && !linked) return ['ready', 'Connecting to the host…', ''];
  if (phase === 'live') {
    return ['live', 'You are live on the projector', 'Everyone in the room can see what you are sharing.'];
  }
  if (phase === 'ready') {
    return ['ready', 'The host can see your screen', 'It shows as a small preview on the host’s display. The host decides when to show it full size.'];
  }
  const inSession = `You are in session ${formatCode(me.code)}`;
  if (!canScreen && !canCamera) {
    return ['ok', inSession, 'This browser cannot share its screen. Open QuickShare on a laptop in Chrome, Edge, Firefox or Safari.'];
  }
  if (!canScreen) {
    return ['ok', inSession, 'Phones and tablets cannot share their screen, but you can share the camera, for example to show something on paper.'];
  }
  return ['ok', inSession, 'Share your screen when you are asked to present. The host first gets a small preview and decides when to show it full size.'];
}

function render() {
  $('join-form').hidden = joined;
  $('session').hidden = !joined;
  if (!joined) return;
  const [tone, status, hint] = describe();
  $('dot').className = `dot ${tone}`;
  $('status').textContent = status;
  $('hint').textContent = hint;
  $('hint').hidden = !hint;
  $('preview').hidden = !stream;
  $('share-screen').hidden = !!stream || !canScreen;
  $('share-camera').hidden = !!stream || !canCamera;
  $('share-camera').className = canScreen ? 'secondary' : 'primary';
  $('share-camera').textContent = canScreen ? 'Share my camera instead' : 'Share my camera';
  $('stop').hidden = !stream;
}

function showNote(text) {
  $('note').textContent = text;
  $('note').hidden = !text;
}

// ---------- Wiring ----------

function remembered(key) {
  try {
    return localStorage.getItem(key) ?? '';
  } catch {
    return '';
  }
}

$('code').value = formatCode(digits(new URLSearchParams(location.search).get('c') ?? ''));
$('name').value = remembered('quickshare-name');
($('code').value ? ($('name').value ? $('join-form').querySelector('button') : $('name')) : $('code')).focus();

$('code').addEventListener('input', () => ($('code').value = formatCode(digits($('code').value))));

$('join-form').addEventListener('submit', (event) => {
  event.preventDefault();
  me = { code: digits($('code').value), name: $('name').value.trim() };
  if (me.code.length !== 6) {
    $('join-error').textContent = 'The code has six digits.';
    $('join-error').hidden = false;
    return;
  }
  $('join-error').textContent = 'Connecting to the server…';
  $('join-error').hidden = up;
  showNote('');
  try {
    localStorage.setItem('quickshare-name', me.name);
  } catch {}
  wantJoin = true;
  if (up) socket.send({ type: 'join', ...me });
});

$('share-screen').addEventListener('click', () => share('screen'));
$('share-camera').addEventListener('click', () => share('camera'));
$('stop').addEventListener('click', stopSharing);
$('leave').addEventListener('click', () => {
  socket.send({ type: 'leave' });
  backToForm('');
});
