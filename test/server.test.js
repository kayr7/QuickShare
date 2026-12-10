import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { WebSocket } from 'ws';
import { createApp } from '../server.js';

async function startApp(t, overrides) {
  const app = createApp(overrides);
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => app.close());
  const { port } = app.server.address();
  return { app, http: `http://127.0.0.1:${port}`, ws: `ws://127.0.0.1:${port}/ws` };
}

// A client whose messages can be awaited one type at a time.
async function client(url, headers) {
  const ws = new WebSocket(url, { headers });
  const inbox = [];
  const waiting = [];
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    const index = waiting.findIndex((w) => w.type === msg.type);
    if (index >= 0) waiting.splice(index, 1)[0].resolve(msg);
    else inbox.push(msg);
  });
  await new Promise((resolve, reject) => ws.once('open', resolve).once('error', reject));
  return {
    ws,
    inbox,
    send: (msg) => ws.send(JSON.stringify(msg)),
    next(type) {
      const index = inbox.findIndex((m) => m.type === type);
      if (index >= 0) return Promise.resolve(inbox.splice(index, 1)[0]);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no "${type}" message`)), 1000);
        waiting.push({ type, resolve: (msg) => (clearTimeout(timer), resolve(msg)) });
      });
    },
  };
}

async function hostWithSession(url) {
  const host = await client(url);
  await host.next('hello');
  host.send({ type: 'create' });
  const created = await host.next('created');
  return { host, ...created };
}

async function join(url, host, code, name) {
  const p = await client(url);
  await p.next('hello');
  p.send({ type: 'join', code, name });
  await p.next('joined');
  const { participant } = await host.next('participant-joined');
  return { p, id: participant.id };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

test('serves the pages and nothing outside public/', async (t) => {
  const { http } = await startApp(t);
  const home = await fetch(`${http}/`);
  assert.equal(home.status, 200);
  assert.match(await home.text(), /QuickShare/);
  assert.match(home.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal((await fetch(`${http}/host`)).status, 200);
  assert.equal((await fetch(`${http}/join.js`)).headers.get('content-type'), 'text/javascript; charset=utf-8');
  assert.equal((await fetch(`${http}/..%2fserver.js`)).status, 404);
  assert.equal((await fetch(`${http}/%2e%2e/package.json`)).status, 404);
  assert.equal((await fetch(`${http}/`, { method: 'POST' })).status, 405);
});

test('the QR code points at the public URL', async (t) => {
  const { http } = await startApp(t, { publicUrl: 'https://share.example.org' });
  const qr = await fetch(`${http}/qr/123456.svg`);
  assert.equal(qr.status, 200);
  assert.equal(qr.headers.get('content-type'), 'image/svg+xml');
  assert.match(await qr.text(), /<svg/);
  assert.equal((await fetch(`${http}/qr/12345.svg`)).status, 404);
});

test('a participant joins with the code and is announced to the host', async (t) => {
  const { ws } = await startApp(t);
  const { host, code } = await hostWithSession(ws);
  assert.match(code, /^\d{6}$/);

  const p = await client(ws);
  p.send({ type: 'join', code: `${code.slice(0, 3)} ${code.slice(3)}`, name: '  Ada \u0007 Lovelace  ' });
  assert.equal((await p.next('joined')).hostOnline, true);
  const { participant } = await host.next('participant-joined');
  assert.equal(participant.name, 'Ada Lovelace');
  assert.equal(participant.state, 'idle');

  p.ws.close();
  assert.equal((await host.next('participant-left')).id, participant.id);
});

test('joining needs a valid code and a name', async (t) => {
  const { ws } = await startApp(t);
  const { code } = await hostWithSession(ws);
  const p = await client(ws);
  p.send({ type: 'join', code: '000000x', name: 'Ada' });
  assert.equal((await p.next('error')).code, 'not-found');
  p.send({ type: 'join', code, name: '   ' });
  assert.equal((await p.next('error')).code, 'bad-name');
});

test('guessing codes is cut off', async (t) => {
  const { ws } = await startApp(t, { maxFailsPerMinute: 3 });
  const { code } = await hostWithSession(ws);
  const p = await client(ws);
  for (let i = 0; i < 3; i++) {
    p.send({ type: 'join', code: 'nope', name: 'Eve' });
    assert.equal((await p.next('error')).code, 'not-found');
  }
  p.send({ type: 'join', code, name: 'Eve' });
  assert.equal((await p.next('error')).code, 'rate-limited');
});

test('only participants who share can signal the host', async (t) => {
  const { ws } = await startApp(t);
  const { host, code } = await hostWithSession(ws);
  const a = await join(ws, host, code, 'Ada');
  const b = await join(ws, host, code, 'Bob');

  // Not sharing: nothing gets through in either direction, and the host cannot show them.
  a.p.send({ type: 'signal', data: { description: 'early' } });
  host.send({ type: 'signal', to: a.id, data: {} });
  host.send({ type: 'show', id: a.id });
  await settle();
  assert.deepEqual(host.inbox, []);
  assert.deepEqual(a.p.inbox, []);

  // Sharing: the connection for the preview can be set up before the host picks anyone.
  a.p.send({ type: 'ready' });
  assert.deepEqual(await host.next('participant-update'), {
    type: 'participant-update',
    id: a.id,
    state: 'ready',
    order: 1,
  });
  a.p.send({ type: 'signal', data: { description: 'offer' } });
  assert.deepEqual(await host.next('signal'), { type: 'signal', from: a.id, data: { description: 'offer' } });
  host.send({ type: 'signal', to: a.id, data: { description: 'answer' } });
  assert.deepEqual(await a.p.next('signal'), { type: 'signal', data: { description: 'answer' } });

  host.send({ type: 'show', id: a.id });
  await a.p.next('show');
  assert.equal((await host.next('participant-update')).state, 'live');

  // Bob still is not sharing.
  b.p.send({ type: 'signal', data: { description: 'sneaky' } });
  host.send({ type: 'signal', to: b.id, data: {} });
  await settle();
  assert.deepEqual(host.inbox, []);
  assert.deepEqual(b.p.inbox, []);

  // Once Ada stops sharing she is cut off again.
  a.p.send({ type: 'unready' });
  assert.equal((await host.next('participant-update')).state, 'idle');
  a.p.send({ type: 'signal', data: {} });
  await settle();
  assert.deepEqual(host.inbox, []);
});

test('the number of people sharing at once is limited', async (t) => {
  const { ws } = await startApp(t, { maxSharers: 1 });
  const { host, code } = await hostWithSession(ws);
  const a = await join(ws, host, code, 'Ada');
  const b = await join(ws, host, code, 'Bob');
  a.p.send({ type: 'ready' });
  await host.next('participant-update');
  b.p.send({ type: 'ready' });
  await b.p.next('share-full');
  a.p.send({ type: 'unready' });
  await host.next('participant-update');
  b.p.send({ type: 'ready' });
  assert.equal((await host.next('participant-update')).order, 2);
});

test('showing someone else takes the current participant off the screen', async (t) => {
  const { ws } = await startApp(t);
  const { host, code } = await hostWithSession(ws);
  const a = await join(ws, host, code, 'Ada');
  const b = await join(ws, host, code, 'Bob');
  for (const { p } of [a, b]) p.send({ type: 'ready' });
  await host.next('participant-update');
  await host.next('participant-update');

  host.send({ type: 'show', id: a.id });
  await a.p.next('show');
  await host.next('participant-update');

  host.send({ type: 'show', id: b.id });
  await a.p.next('stop');
  await b.p.next('show');
  assert.deepEqual(await host.next('participant-update'), { type: 'participant-update', id: a.id, state: 'ready', order: 1 });
  assert.deepEqual(await host.next('participant-update'), { type: 'participant-update', id: b.id, state: 'live', order: 2 });

  // Bob stops his capture himself: nobody is on screen, Ada keeps sharing.
  b.p.send({ type: 'unready' });
  assert.equal((await host.next('participant-update')).state, 'idle');
  host.send({ type: 'stop' });
  await settle();
  assert.deepEqual(a.p.inbox, []);
});

test('the host can remove a participant and end the session', async (t) => {
  const { app, ws } = await startApp(t);
  const { host, code } = await hostWithSession(ws);
  const a = await join(ws, host, code, 'Ada');
  const b = await join(ws, host, code, 'Bob');

  host.send({ type: 'kick', id: a.id });
  await a.p.next('kicked');
  assert.equal((await host.next('participant-left')).id, a.id);

  host.send({ type: 'end' });
  assert.equal((await b.p.next('ended')).reason, 'ended');
  await host.next('ended');
  assert.equal(app.sessions.size, 0);

  b.p.send({ type: 'join', code, name: 'Bob' });
  assert.equal((await b.p.next('error')).code, 'not-found');
});

test('the host page can reconnect to its session with the token', async (t) => {
  const { ws } = await startApp(t);
  const { host, code, token } = await hostWithSession(ws);
  const a = await join(ws, host, code, 'Ada');
  a.p.send({ type: 'ready' });
  await host.next('participant-update');
  host.send({ type: 'show', id: a.id });
  await a.p.next('show');

  host.ws.close();
  await a.p.next('stop');
  assert.equal((await a.p.next('host-status')).online, false);

  const intruder = await client(ws);
  intruder.send({ type: 'resume', code, token: 'wrong' });
  assert.equal((await intruder.next('error')).code, 'session-gone');

  const again = await client(ws);
  again.send({ type: 'resume', code, token });
  const resumed = await again.next('resumed');
  assert.deepEqual(resumed.participants, [{ id: a.id, name: 'Ada', state: 'ready', order: 1 }]);
  assert.equal((await a.p.next('host-status')).online, true);

  // A second tab resuming the same session takes it over.
  const tab = await client(ws);
  tab.send({ type: 'resume', code, token });
  await tab.next('resumed');
  await again.next('replaced');
});

test('a session without its host ends after the grace period', async (t) => {
  const { app, ws } = await startApp(t, { hostGraceMs: 30 });
  const { host, code } = await hostWithSession(ws);
  const a = await join(ws, host, code, 'Ada');
  host.ws.close();
  assert.equal((await a.p.next('ended')).reason, 'host-left');
  assert.equal(app.sessions.size, 0);
});

test('starting a session can require a password', async (t) => {
  const { ws } = await startApp(t, { hostPassword: 'hunter2' });
  const host = await client(ws);
  assert.equal((await host.next('hello')).passwordRequired, true);
  host.send({ type: 'create', password: 'nope' });
  assert.equal((await host.next('error')).code, 'bad-password');
  host.send({ type: 'create' });
  assert.equal((await host.next('error')).code, 'bad-password');
  host.send({ type: 'create', password: 'hunter2' });
  await host.next('created');
});

test('one address can only keep a limited number of sessions open', async (t) => {
  const { ws, app } = await startApp(t, { maxSessionsPerAddress: 2, trustProxy: true });
  const from = (ip) => ({ 'X-Forwarded-For': ip });
  const start = async (ip) => {
    const host = await client(ws, from(ip));
    await host.next('hello');
    host.send({ type: 'create' });
    return host;
  };

  const first = await start('203.0.113.5');
  await first.next('created');
  await (await start('203.0.113.5')).next('created');
  assert.equal((await (await start('203.0.113.5')).next('error')).code, 'too-many-sessions');
  await (await start('203.0.113.6')).next('created');

  // Ending a session makes room again.
  first.send({ type: 'end' });
  await settle();
  await (await start('203.0.113.5')).next('created');
  assert.equal(app.sessions.size, 3);
});

test('TURN credentials are time-limited and signed with the shared secret', async (t) => {
  const { ws } = await startApp(t, {
    stunUrls: ['stun:turn.example.org:3478'],
    turnUrls: ['turn:turn.example.org:3478?transport=udp'],
    turnSecret: 's3cret',
    forceRelay: true,
  });
  const { ice } = await hostWithSession(ws);
  assert.equal(ice.iceTransportPolicy, 'relay');
  assert.deepEqual(ice.iceServers[0], { urls: ['stun:turn.example.org:3478'] });
  const turn = ice.iceServers[1];
  assert.ok(Number(turn.username.split(':')[0]) > Date.now() / 1000);
  assert.equal(turn.credential, createHmac('sha1', 's3cret').update(turn.username).digest('base64'));
});
