// The viewer gateway behind an always-up tunnel: closed while no link is open, so the tunnel leads nowhere then.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect } from 'node:net';
import { NoVncProbeGateway, noVncProbePrefix } from '../src/novnc-probe.mjs';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

class Supervisor {
  verify = true;
  async create({ probeId }) { return { ownedId: 'owned-' + probeId }; }
  async read() { return { state: 'running' }; }
  async register() { return { endpoint: { path: '/tmp/fixture.sock' }, credentials: { watch: 'watch123', control: 'admin456' } }; }
  async destroy() {}
  async verifyExited() { return this.verify; }
}

async function gateway(t, options = {}) {
  const supervisor = options.supervisor || new Supervisor();
  const gw = new NoVncProbeGateway({ supervisor, closedWhenIdle: true, endedGraceMs: 0, closeGraceMs: 100, ...options, supervisor });
  // Every request that reaches the handler or reads a file is counted.
  const seen = { handled: 0, served: 0 };
  const handle = gw.handle.bind(gw), servePublic = gw.servePublic.bind(gw);
  gw.handle = (...args) => { seen.handled++; return handle(...args); };
  gw.servePublic = (...args) => { seen.served++; return servePublic(...args); };
  await gw.start({ port: 0 });
  t.after(() => gw.close());
  return { gw, seen, supervisor, port: Number(new URL(gw.localUrl).port) };
}

// Sends raw bytes and returns what came back before the connection closed (or the time ran out).
async function raw(port, request, { keep } = {}) {
  const socket = connect({ host: '127.0.0.1', port });
  socket.on('error', () => {});
  await once(socket, 'connect');
  let reply = '', closed = false;
  socket.on('data', chunk => { reply += chunk; });
  socket.on('close', () => { closed = true; });
  socket.write(request);
  for (const deadline = Date.now() + 1000; !closed && Date.now() < deadline && !(keep && reply.includes('\r\n\r\n'));) await pause(10);
  if (!keep) socket.destroy();
  return { reply, closed, socket };
}
const get = path => `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n`;
const asset = noVncProbePrefix + 'assets/probe.css';
const requests = id => ({
  asset: get(asset),
  novnc: get(noVncProbePrefix + 'novnc/core/rfb.js'),
  page: get(noVncProbePrefix + id + '/'),
  claim: `POST ${noVncProbePrefix}${id}/claim HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}`,
  upgrade: `GET ${noVncProbePrefix}${id}/stream/0 HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`,
});

test('idle, every request is dropped unanswered before the gateway reads it', async t => {
  const { gw, seen, port } = await gateway(t);
  assert.equal(gw.gateOpen(), false);
  for (const [name, request] of Object.entries(requests('a'.repeat(32)))) {
    const result = await raw(port, request);
    assert.equal(result.reply, '', name + ' got no answer');
    assert.equal(result.closed, true, name + ' connection was closed');
  }
  assert.deepEqual(seen, { handled: 0, served: 0 }, 'no handler ran and no file was read');
});

test('a link being created or open opens the gateway; it closes once the handoff ends', async t => {
  let creating = false;
  const { gw, port } = await gateway(t, { openWhile: () => creating });
  creating = true;
  assert.match((await raw(port, get(asset))).reply, /^HTTP\/1\.1 200 /, 'open while a link is being created');
  creating = false;
  const link = await gw.createProbe({ ttlSeconds: 60, permission: 'watch' });
  assert.equal(gw.gateOpen(), true, 'open while the link is unopened');
  assert.match((await raw(port, get(asset))).reply, /^HTTP\/1\.1 200 /);
  await gw.end(gw.sessions.get(link.id), 'revoked');
  assert.equal(gw.gateOpen(), false);
  assert.equal((await raw(port, get(asset))).reply, '');
});

for (const reason of ['done', 'expired', 'abandoned', 'revoked', 'tunnel_outage', 'gateway_shutdown']) {
  test(`the gateway closes when a handoff ends: ${reason}`, async t => {
    const { gw, port } = await gateway(t);
    const link = await gw.createProbe({ ttlSeconds: 60, permission: 'watch' });
    assert.equal(gw.gateOpen(), true);
    await gw.end(gw.sessions.get(link.id), reason);
    assert.equal(gw.gateOpen(), false);
    assert.equal((await raw(port, get(asset))).reply, '');
  });
}

test('a link that expires closes the gateway through the sweep', async t => {
  let now = Date.now();
  const { gw, port } = await gateway(t, { now: () => now });
  await gw.createProbe({ ttlSeconds: 5, permission: 'watch' });
  now += 6000;
  for (let n = 0; n < 40 && gw.gateOpen(); n++) await pause(25);
  assert.equal(gw.gateOpen(), false);
  assert.equal((await raw(port, get(asset))).reply, '');
});

test('for a short grace after a handoff ends, its viewer still learns that it ended; then nothing answers', async t => {
  const { gw, port } = await gateway(t, { endedGraceMs: 400 });
  const link = await gw.createProbe({ ttlSeconds: 60, permission: 'watch' });
  await gw.end(gw.sessions.get(link.id), 'expired');
  assert.match((await raw(port, get(noVncProbePrefix + link.id + '/'))).reply, /^HTTP\/1\.1 410 /, 'ended, not a network error');
  await pause(500);
  assert.equal(gw.gateOpen(), false);
  assert.equal((await raw(port, get(noVncProbePrefix + link.id + '/'))).reply, '');
});

test('a keep-alive connection from the handoff is closed as soon as it ends, and a request on it is never served', async t => {
  const { gw, seen, port } = await gateway(t);
  const link = await gw.createProbe({ ttlSeconds: 60, permission: 'watch' });
  const first = await raw(port, get(asset), { keep: true });
  assert.match(first.reply, /^HTTP\/1\.1 200 /);
  t.after(() => first.socket.destroy());
  const handled = seen.handled;
  let closed = false;
  first.socket.on('close', () => { closed = true; });
  await gw.end(gw.sessions.get(link.id), 'revoked');
  for (const deadline = Date.now() + 100; !closed && Date.now() < deadline;) await pause(5);
  assert.equal(closed, true, 'closed without waiting for the sweep');
  assert.equal(seen.handled, handled, 'nothing more reached the handler');
});

test('connections that have not sent a whole request when the handoff ends are closed too, and Node answers nothing on them', async t => {
  const { gw, port } = await gateway(t);
  const link = await gw.createProbe({ ttlSeconds: 60, permission: 'watch' });
  const open = async () => { const socket = connect({ host: '127.0.0.1', port }); socket.on('error', () => {}); await once(socket, 'connect'); return socket; };
  const silent = await open(), partial = await open();
  partial.write('GET ' + asset + ' HTTP/1.1\r\nHost: 127.0.0.1\r\n');
  t.after(() => { silent.destroy(); partial.destroy(); });
  const state = socket => { const s = { reply: '', closed: false }; socket.on('data', chunk => { s.reply += chunk; }); socket.on('close', () => { s.closed = true; }); return s; };
  const a = state(silent), b = state(partial);
  await pause(50);
  await gw.end(gw.sessions.get(link.id), 'revoked');
  silent.write('POST /x HTTP/1.1\r\nHost: x\r\nExpect: 100-continue\r\nContent-Length: 5\r\n\r\n');
  partial.write('\x00garbage\r\n\r\n');
  for (const deadline = Date.now() + 200; !(a.closed && b.closed) && Date.now() < deadline;) await pause(5);
  assert.deepEqual([a.closed, b.closed], [true, true]);
  assert.deepEqual([a.reply, b.reply], ['', '']);
});

test('while closed, Expect and malformed requests on a fresh connection get no answer from Node either', async t => {
  const { port } = await gateway(t);
  assert.equal((await raw(port, 'POST /x HTTP/1.1\r\nHost: x\r\nExpect: 100-continue\r\nContent-Length: 5\r\n\r\n')).reply, '');
  assert.equal((await raw(port, '\x00garbage\r\n\r\n')).reply, '');
});

test('while open, Expect: 100-continue still works', async t => {
  const { gw, port } = await gateway(t);
  const link = await gw.createProbe({ ttlSeconds: 60, permission: 'watch' });
  const result = await raw(port, `POST ${noVncProbePrefix}${link.id}/claim HTTP/1.1\r\nHost: 127.0.0.1\r\nExpect: 100-continue\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n`, { keep: true });
  t.after(() => result.socket.destroy());
  assert.match(result.reply, /^HTTP\/1\.1 100 Continue/);
});

test('the grace after a handoff ends runs on the monotonic clock: a wall-clock step back does not reopen the gateway', async t => {
  let now = Date.now();
  const { gw, port } = await gateway(t, { now: () => now, endedGraceMs: 200 });
  const link = await gw.createProbe({ ttlSeconds: 60, permission: 'watch' });
  await gw.end(gw.sessions.get(link.id), 'revoked');
  await pause(300);
  now -= 300_000;
  assert.equal(gw.gateOpen(), false);
  assert.equal((await raw(port, get(asset))).reply, '');
});

test('a link that failed to be made gets no grace', async t => {
  const supervisor = new Supervisor();
  supervisor.register = async () => { throw new Error('register failed'); };
  const { gw } = await gateway(t, { supervisor, endedGraceMs: 60_000 });
  await assert.rejects(gw.createProbe({ ttlSeconds: 60, permission: 'watch' }));
  assert.equal([...gw.sessions.values()][0].mode, 'ended');
  assert.equal(gw.gateOpen(), false);
});

for (const reason of ['creation_cancelled', 'plugin_stop', 'tunnel_outage']) {
  test(`a handoff ended for ${reason} gets no grace`, async t => {
    const { gw } = await gateway(t, { endedGraceMs: 60_000 });
    const link = await gw.createProbe({ ttlSeconds: 60, permission: 'watch' });
    await gw.end(gw.sessions.get(link.id), reason);
    assert.equal(gw.gateOpen(), false);
  });
}

test('a handoff whose cleanup failed keeps the gateway closed', async t => {
  const supervisor = new Supervisor(); supervisor.verify = false;
  const { gw } = await gateway(t, { supervisor, endedGraceMs: 60_000 });
  const link = await gw.createProbe({ ttlSeconds: 60, permission: 'watch' });
  await gw.end(gw.sessions.get(link.id), 'revoked');
  assert.equal(gw.sessions.get(link.id).mode, 'cleanup_failed');
  assert.equal(gw.gateOpen(), false);
});

test('closing drops upgraded streams that are still attached', async t => {
  const { gw } = await gateway(t);
  let destroyed = false;
  gw.upgradeSockets.add({ destroy() { destroyed = true; } });
  gw.enforceGate();
  assert.equal(destroyed, true);
});

test('any doubt closes it: a failing open condition, and a closed gateway', async t => {
  const { gw } = await gateway(t, { openWhile: () => { throw new Error('state unreadable'); } });
  await gw.createProbe({ ttlSeconds: 60, permission: 'watch' });
  // A link is open now, but the open condition throws: the gateway stays closed.
  assert.equal(gw.gateOpen(), false);
  await gw.close();
  assert.equal(gw.gateOpen(), false);
});

test('without closedWhenIdle the gateway answers as before', async t => {
  const { gw, port } = await gateway(t, { closedWhenIdle: false });
  assert.equal(gw.gateOpen(), true);
  assert.match((await raw(port, get(asset))).reply, /^HTTP\/1\.1 200 /);
});
