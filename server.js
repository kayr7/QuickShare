// QuickShare: serves the two pages and relays WebRTC signaling between a host
// (the laptop on the projector) and the participants of its session.
// Everyone who shares connects to the host; the host decides whose screen is shown
// large ("live"). The video itself never passes through this process.

import http from 'node:http';
import { readdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import QRCode from 'qrcode';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const STATIC_FILES = new Set(readdirSync(PUBLIC_DIR));
const ROUTES = { '/': 'index.html', '/host': 'host.html' };
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};
const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; base-uri 'none'",
  'Permissions-Policy': 'display-capture=(self), camera=(self), microphone=()',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};

export function loadConfig(env = process.env) {
  const list = (value) => (value ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  return {
    port: Number(env.PORT ?? 3000),
    bind: env.BIND ?? '0.0.0.0',
    // Origin students reach the site at, used for the QR code. Derived from the request if unset.
    publicUrl: (env.PUBLIC_URL ?? '').replace(/\/+$/, ''),
    // If set, starting a session requires this password. Joining never does.
    hostPassword: env.HOST_PASSWORD ?? '',
    stunUrls: list(env.STUN_URLS),
    turnUrls: list(env.TURN_URLS),
    // Shared secret of the TURN server (coturn "static-auth-secret").
    turnSecret: env.TURN_SECRET ?? '',
    // Send all media through TURN, so peers never learn each other's IP address.
    forceRelay: env.FORCE_RELAY === '1',
    // Take the client address from X-Forwarded-For (set when behind a reverse proxy).
    trustProxy: env.TRUST_PROXY === '1',
    turnTtlSec: 24 * 3600,
    hostGraceMs: 10 * 60_000,
    sessionMaxAgeMs: 12 * 3600_000,
    maxSessions: 200,
    // Sessions one address can have open at once, so nobody can use up all of them alone.
    maxSessionsPerAddress: 50,
    maxParticipants: 300,
    // People sharing at the same time; each one is a live preview on the host's laptop.
    maxSharers: 40,
    maxFailsPerMinute: 30,
  };
}

export function createApp(overrides = {}) {
  const config = { ...loadConfig({}), ...overrides };
  const sessions = new Map(); // code -> session
  const fails = new Map(); // ip -> { count, resetAt }

  // ---------- HTTP ----------

  const server = http.createServer((req, res) => {
    onRequest(req, res).catch(() => reply(res, 500, 'Internal error'));
  });

  function reply(res, status, body, headers = {}) {
    if (res.headersSent) return res.end();
    res.writeHead(status, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-cache',
      ...SECURITY_HEADERS,
      ...headers,
    });
    res.end(body);
  }

  async function onRequest(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return reply(res, 405, 'Method not allowed');
    let pathname;
    try {
      pathname = new URL(req.url, 'http://localhost').pathname;
    } catch {
      return reply(res, 400, 'Bad request');
    }
    if (pathname === '/healthz') return reply(res, 200, 'ok');

    const qr = /^\/qr\/(\d{6})\.svg$/.exec(pathname);
    if (qr) {
      const svg = await QRCode.toString(`${publicOrigin(req)}/?c=${qr[1]}`, {
        type: 'svg',
        margin: 1,
        errorCorrectionLevel: 'M',
      });
      return reply(res, 200, svg, { 'Content-Type': MIME['.svg'] });
    }

    const file = ROUTES[pathname] ?? pathname.slice(1);
    if (!STATIC_FILES.has(file)) return reply(res, 404, 'Not found');
    const body = await readFile(path.join(PUBLIC_DIR, file));
    reply(res, 200, body, { 'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream' });
  }

  function publicOrigin(req) {
    if (config.publicUrl) return config.publicUrl;
    const host = /^[\w.\-[\]:]+$/.test(req.headers.host ?? '') ? req.headers.host : 'localhost';
    const https = config.trustProxy && req.headers['x-forwarded-proto'] === 'https';
    return `${https ? 'https' : 'http'}://${host}`;
  }

  function clientIp(req) {
    if (config.trustProxy) {
      // The right-most entry is the one our own proxy appended; anything before it is client-supplied.
      const hops = String(req.headers['x-forwarded-for'] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
      if (hops.length) return hops[hops.length - 1];
    }
    return req.socket.remoteAddress ?? 'unknown';
  }

  // ---------- Guessing limits ----------

  function isLimited(ip) {
    const entry = fails.get(ip);
    return !!entry && entry.resetAt > Date.now() && entry.count >= config.maxFailsPerMinute;
  }

  function countFail(ip) {
    const now = Date.now();
    let entry = fails.get(ip);
    if (!entry || entry.resetAt <= now) fails.set(ip, (entry = { count: 0, resetAt: now + 60_000 }));
    entry.count += 1;
  }

  function secretsMatch(given, expected) {
    const digest = (value) => createHash('sha256').update(String(value ?? '')).digest();
    return timingSafeEqual(digest(given), digest(expected));
  }

  // ---------- Sessions ----------

  function iceConfig() {
    const iceServers = [];
    if (config.stunUrls.length) iceServers.push({ urls: config.stunUrls });
    if (config.turnUrls.length && config.turnSecret) {
      // Time-limited credentials as understood by coturn's use-auth-secret mode.
      const username = `${Math.floor(Date.now() / 1000) + config.turnTtlSec}:quickshare`;
      const credential = createHmac('sha1', config.turnSecret).update(username).digest('base64');
      iceServers.push({ urls: config.turnUrls, username, credential });
    }
    return { iceServers, iceTransportPolicy: config.forceRelay ? 'relay' : 'all' };
  }

  function send(ws, message) {
    if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
  }

  function newCode() {
    for (;;) {
      const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
      if (!sessions.has(code)) return code;
    }
  }

  function cleanName(value) {
    const text = String(value ?? '').replace(/\p{C}/gu, '').replace(/\s+/g, ' ').trim();
    return [...text].slice(0, 40).join('').trim();
  }

  // "order" is the sequence in which people started sharing, so previews keep their place.
  const view = (p) => ({ id: p.id, name: p.name, state: p.state, order: p.order });

  function setState(session, p, state) {
    p.state = state;
    send(session.host, { type: 'participant-update', id: p.id, state, order: p.order });
  }

  // Take whoever is on the projector off it. They keep sharing, so they go back to being a preview.
  function stopLive(session) {
    const p = session.participants.get(session.live);
    session.live = null;
    if (!p) return;
    send(p.ws, { type: 'stop' });
    setState(session, p, 'ready');
  }

  function release(ws) {
    ws.role = null;
    ws.session = null;
    ws.participant = null;
  }

  function removeParticipant(session, p) {
    session.participants.delete(p.id);
    if (session.live === p.id) session.live = null;
    release(p.ws);
    send(session.host, { type: 'participant-left', id: p.id });
  }

  function endSession(session, reason) {
    clearTimeout(session.graceTimer);
    sessions.delete(session.code);
    for (const ws of [session.host, ...[...session.participants.values()].map((p) => p.ws)]) {
      if (!ws) continue;
      release(ws);
      send(ws, { type: 'ended', reason });
    }
    session.participants.clear();
  }

  const hostHandlers = {
    show(ws, session, msg) {
      const p = session.participants.get(msg.id);
      if (!p || p.state !== 'ready') return;
      stopLive(session);
      session.live = p.id;
      send(p.ws, { type: 'show' });
      setState(session, p, 'live');
    },
    stop(ws, session) {
      stopLive(session);
    },
    kick(ws, session, msg) {
      const p = session.participants.get(msg.id);
      if (!p) return;
      const target = p.ws;
      removeParticipant(session, p);
      send(target, { type: 'kicked' });
    },
    signal(ws, session, msg) {
      const p = session.participants.get(msg.to);
      if (p && p.state !== 'idle') send(p.ws, { type: 'signal', data: msg.data });
    },
    end(ws, session) {
      endSession(session, 'ended');
    },
  };

  const participantHandlers = {
    // "ready" means sharing: the host gets a preview and can put it on the projector.
    ready(ws, session) {
      const p = ws.participant;
      if (p.state !== 'idle') return;
      let sharing = 0;
      for (const other of session.participants.values()) if (other.state !== 'idle') sharing += 1;
      if (sharing >= config.maxSharers) return send(ws, { type: 'share-full' });
      p.order = session.shares += 1;
      setState(session, p, 'ready');
    },
    unready(ws, session) {
      const p = ws.participant;
      if (p.state === 'idle') return;
      if (session.live === p.id) session.live = null;
      setState(session, p, 'idle');
    },
    // Only participants who chose to share may reach the host's browser.
    signal(ws, session, msg) {
      if (ws.participant.state !== 'idle') {
        send(session.host, { type: 'signal', from: ws.participant.id, data: msg.data });
      }
    },
    leave(ws, session) {
      removeParticipant(session, ws.participant);
    },
  };

  const lobbyHandlers = {
    create(ws, msg) {
      if (isLimited(ws.ip)) return send(ws, { type: 'error', code: 'rate-limited' });
      if (config.hostPassword && !secretsMatch(msg.password, config.hostPassword)) {
        countFail(ws.ip);
        return send(ws, { type: 'error', code: 'bad-password' });
      }
      if (sessions.size >= config.maxSessions) return send(ws, { type: 'error', code: 'server-full' });
      let own = 0;
      for (const other of sessions.values()) if (other.ip === ws.ip) own += 1;
      if (own >= config.maxSessionsPerAddress) return send(ws, { type: 'error', code: 'too-many-sessions' });
      const session = {
        code: newCode(),
        token: randomBytes(24).toString('base64url'),
        ip: ws.ip,
        host: ws,
        participants: new Map(),
        live: null,
        shares: 0,
        createdAt: Date.now(),
        graceTimer: null,
      };
      sessions.set(session.code, session);
      ws.role = 'host';
      ws.session = session;
      send(ws, { type: 'created', code: session.code, token: session.token, ice: iceConfig() });
    },

    // The host page reconnecting (reload, network blip) picks its session back up.
    resume(ws, msg) {
      const session = sessions.get(String(msg.code));
      if (!session || !secretsMatch(msg.token, session.token)) {
        return send(ws, { type: 'error', code: 'session-gone' });
      }
      const previous = session.host;
      session.host = null;
      if (previous) {
        // Same session opened in a second tab: the newest one wins.
        release(previous);
        send(previous, { type: 'replaced' });
      }
      stopLive(session); // the previous page's connections are gone; participants reconnect
      clearTimeout(session.graceTimer);
      session.graceTimer = null;
      session.host = ws;
      ws.role = 'host';
      ws.session = session;
      send(ws, {
        type: 'resumed',
        code: session.code,
        token: session.token,
        ice: iceConfig(),
        participants: [...session.participants.values()].map(view),
      });
      for (const p of session.participants.values()) send(p.ws, { type: 'host-status', online: true });
    },

    join(ws, msg) {
      if (isLimited(ws.ip)) return send(ws, { type: 'error', code: 'rate-limited' });
      const session = sessions.get(String(msg.code ?? '').replace(/\D/g, ''));
      if (!session) {
        countFail(ws.ip);
        return send(ws, { type: 'error', code: 'not-found' });
      }
      const name = cleanName(msg.name);
      if (!name) return send(ws, { type: 'error', code: 'bad-name' });
      if (session.participants.size >= config.maxParticipants) {
        return send(ws, { type: 'error', code: 'session-full' });
      }
      const p = { id: randomBytes(9).toString('base64url'), name, ws, state: 'idle', order: 0 };
      session.participants.set(p.id, p);
      ws.role = 'participant';
      ws.session = session;
      ws.participant = p;
      send(ws, { type: 'joined', code: session.code, ice: iceConfig(), hostOnline: !!session.host });
      send(session.host, { type: 'participant-joined', participant: view(p) });
    },
  };

  function onMessage(ws, msg) {
    if (ws.role === 'host') return hostHandlers[msg.type]?.(ws, ws.session, msg);
    if (ws.role === 'participant') return participantHandlers[msg.type]?.(ws, ws.session, msg);
    return lobbyHandlers[msg.type]?.(ws, msg);
  }

  function onClose(ws) {
    const session = ws.session;
    if (!session) return;
    if (ws.role === 'participant') return removeParticipant(session, ws.participant);
    // Host went away: keep the session for a while so a reload or a Wi-Fi drop doesn't end it.
    session.host = null;
    stopLive(session);
    for (const p of session.participants.values()) send(p.ws, { type: 'host-status', online: false });
    session.graceTimer = setTimeout(() => endSession(session, 'host-left'), config.hostGraceMs);
    session.graceTimer.unref();
  }

  // ---------- WebSocket ----------

  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024 });

  wss.on('connection', (ws, req) => {
    ws.ip = clientIp(req);
    ws.alive = true;
    release(ws);
    ws.on('pong', () => (ws.alive = true));
    ws.on('error', () => {});
    ws.on('close', () => onClose(ws));
    ws.on('message', (raw, isBinary) => {
      if (isBinary) return;
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (msg && typeof msg === 'object' && typeof msg.type === 'string') onMessage(ws, msg);
    });
    send(ws, { type: 'hello', passwordRequired: !!config.hostPassword });
  });

  // Drop dead connections; the pings also keep idle sockets open through reverse proxies.
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.alive) {
        ws.terminate();
        continue;
      }
      ws.alive = false;
      ws.ping();
    }
  }, 30_000);

  const sweep = setInterval(() => {
    const now = Date.now();
    for (const session of sessions.values()) {
      if (now - session.createdAt > config.sessionMaxAgeMs) endSession(session, 'expired');
    }
    for (const [ip, entry] of fails) if (entry.resetAt <= now) fails.delete(ip);
  }, 60_000);

  heartbeat.unref();
  sweep.unref();

  function close() {
    clearInterval(heartbeat);
    clearInterval(sweep);
    for (const session of sessions.values()) clearTimeout(session.graceTimer);
    for (const ws of wss.clients) ws.terminate();
    return new Promise((resolve) => wss.close(() => server.close(resolve)));
  }

  return { server, sessions, config, close };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const config = loadConfig();
  const app = createApp(config);
  app.server.listen(config.port, config.bind, () => {
    console.log(`QuickShare listening on http://${config.bind}:${config.port}`);
    if (!config.turnUrls.length || !config.turnSecret) {
      console.log('No TURN server configured: sharing only works when both devices can reach each other directly.');
    }
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => app.close().then(() => process.exit(0)));
}
