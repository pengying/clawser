import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import os, { tmpdir } from 'node:os';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { execFileSync } from 'node:child_process';
import { CloudflareTransport, httpsProbe } from '../src/cloudflare-transport.mjs';

class Child extends EventEmitter {
  pid = 12345; exitCode = null; signalCode = null; stdout = new PassThrough(); stderr = new PassThrough();
  kill(signal) { this.signalCode = signal; queueMicrotask(() => this.emit('exit', null, signal)); return true; }
}
async function setup(t, spawnImpl, options = {}) {
  const stateDir = await mkdtemp(join(tmpdir(), 'handoff-cloudflare-test-'));
  const transport = new CloudflareTransport({ binaryPath: '/fixture/cloudflared', stateDir, spawnImpl, probeImpl: async () => true, dnsProbeImpl: async () => true, ...options });
  t.after(async () => { await transport.close(); await rm(stateDir, { recursive: true, force: true }); });
  transport.stateDir = stateDir;
  return transport;
}
test('public URL requires both allocated hostname and registered connection; target stays loopback', async t => {
  let child, args;
  const transport = await setup(t, (_binary, argv) => { args = argv; child = new Child(); setImmediate(() => child.stderr.write('https://fixture.trycloudflare.com\n')); return child; });
  let resolved = false; const ready = transport.ensure(19410).then(value => { resolved = true; return value; });
  while (!child) await new Promise(setImmediate);
  await new Promise(setImmediate); assert.equal(resolved, false);
  child.stderr.write('Registered tunnel connection\n');
  assert.equal(await ready, 'https://fixture.trycloudflare.com');
  assert.equal(args.at(-1), 'http://127.0.0.1:19410');
  assert.equal(await transport.ensure(19410), 'https://fixture.trycloudflare.com');
  await assert.rejects(transport.ensure(19411), /target cannot change/);
  const failed = new Promise(resolve => transport.once('failure', resolve)); child.exitCode = 1; child.emit('exit', 1);
  assert.match((await failed).message, /stopped/);
});
test('unready transport times out and terminates only its owned child', async t => {
  let child;
  const transport = await setup(t, () => { child = new Child(); return child; }, { startupTimeoutMs: 20 });
  await assert.rejects(transport.ensure(19410), /Cloudflare startup failed \(connection: TIMEOUT\)/); assert.equal(child.signalCode, 'SIGTERM');
});
test('intentional close does not report a tunnel failure', async t => {
  let failures = 0;
  const transport = await setup(t, () => { const child = new Child(); setImmediate(() => child.stdout.write('https://fixture.trycloudflare.com\nRegistered tunnel connection\n')); return child; });
  transport.on('failure', () => failures++);
  await transport.ensure(19410); await transport.close(); assert.equal(failures, 0);
  await assert.rejects(transport.ensure(19410), /closed/);
});

test('registered tunnel waits for public DNS/HTTP readiness before returning a link', async t => {
  let checks = 0;
  const transport = await setup(t, () => { const child = new Child(); setImmediate(() => child.stdout.write('https://fixture.trycloudflare.com\nRegistered tunnel connection\n')); return child; }, {
    probeImpl: async () => { checks++; if (checks === 1) throw new Error('DNS pending'); return checks >= 3; },
  });
  assert.equal(await transport.ensure(19410), 'https://fixture.trycloudflare.com');
  assert.equal(checks, 3);
});

test('native HTTP lookup is deferred until public DNS has a usable answer', async t => {
  let dnsChecks = 0, httpChecks = 0;
  const transport = await setup(t, () => { const child = new Child(); setImmediate(() => child.stdout.write('https://fixture.trycloudflare.com\nRegistered tunnel connection\n')); return child; }, {
    dnsProbeImpl: async () => ++dnsChecks >= 2,
    probeImpl: async () => { assert.equal(dnsChecks, 2); httpChecks++; return true; },
  });
  await transport.ensure(19410); assert.equal(httpChecks, 1);
});

function hasOpenssl() { try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); return true; } catch { return false; } }
function hasIPv6Loopback() { return os.networkInterfaces().lo?.some(address => address.family === 'IPv6' && address.address === '::1') === true; }
function registeredChild() {
  const child = new Child();
  setImmediate(() => child.stdout.write('https://fixture.trycloudflare.com\nRegistered tunnel connection\n'));
  return child;
}

test('DNS publication timeout identifies the stage without probing HTTPS', async t => {
  let httpChecks = 0;
  const transport = await setup(t, registeredChild, {
    startupTimeoutMs: 20,
    dnsProbeImpl: async () => false,
    probeImpl: async () => { httpChecks++; return true; },
  });
  await assert.rejects(transport.ensure(19410), /Cloudflare startup failed \(dns: DNS_NOT_READY\)/);
  assert.equal(httpChecks, 0);
});

test('HTTPS timeout preserves a sanitized nested lookup cause after public DNS is ready', async t => {
  const transport = await setup(t, registeredChild, {
    startupTimeoutMs: 20,
    probeImpl: async () => { throw new Error('secret https://private.trycloudflare.com/?bearer=secret', { cause: Object.assign(new Error('private hostname'), { code: 'ENOTFOUND' }) }); },
  });
  await assert.rejects(transport.ensure(19410), error => {
    assert.equal(error.message, 'Cloudflare startup failed (https: ENOTFOUND)');
    assert.equal(error.cause, undefined);
    return true;
  });
});

test('receipt write failure identifies the filesystem stage and safe error code', async t => {
  const transport = await setup(t, registeredChild);
  await mkdir(join(transport.stateDir, 'transport.json'));
  await assert.rejects(transport.ensure(19410), /Cloudflare startup failed \(receipt: EISDIR\)/);
});

test('unexpected process exit during a health probe identifies process failure', async t => {
  const child = registeredChild();
  const transport = await setup(t, () => child, {
    probeImpl: async () => { child.exitCode = 7; child.emit('exit', 7); return false; },
  });
  await assert.rejects(transport.ensure(19410), /Cloudflare startup failed \(process: EXIT_7\)/);
});

test('default HTTPS probe retains a failing HTTP status', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ Status: 0, Answer: [{ type: 1, data: '198.51.100.7' }] }));
  fakeHttps(t, 503);
  const transport = await setup(t, registeredChild, { startupTimeoutMs: 20, probeImpl: undefined });
  await assert.rejects(transport.ensure(19410), /Cloudflare startup failed \(https: HTTP_503\)/);
});

// A stand-in for https.request: it resolves the hostname with the request's own lookup and answers `status`.
function fakeHttps(t, status = 200) {
  const requests = [];
  t.mock.method(https, 'request', (options, onResponse) => {
    const request = new EventEmitter();
    request.end = () => options.lookup(options.hostname, { all: true }, (error, addresses) => {
      requests.push({ options, addresses });
      if (error) { request.emit('error', error); return; }
      const response = new PassThrough(); response.statusCode = status; onResponse(response); response.end();
    });
    request.destroy = () => {};
    return request;
  });
  return requests;
}

test('HTTPS readiness connects to the address Cloudflare DNS gives while the system resolver still caches NXDOMAIN', async t => {
  t.mock.method(globalThis, 'fetch', async url => {
    if (/^https:\/\/cloudflare-dns\.com\/dns-query\?name=fixture\.trycloudflare\.com&type=A$/.test(url))
      return Response.json({ Status: 0, Answer: [{ type: 5, data: 'edge.example.' }, { type: 1, data: '198.51.100.7' }] });
    // The system resolver was asked before Cloudflare published the hostname, and keeps answering NXDOMAIN.
    throw new TypeError('fetch failed', { cause: Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }) });
  });
  const requests = fakeHttps(t);
  const transport = await setup(t, registeredChild, { startupTimeoutMs: 1000, probeImpl: undefined, dnsProbeImpl: undefined });
  assert.equal(await transport.ensure(19410), 'https://fixture.trycloudflare.com');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].options.hostname, 'fixture.trycloudflare.com');
  assert.equal(requests[0].options.path, '/browser/assets/probe.css');
  assert.deepEqual(requests[0].addresses, [{ address: '198.51.100.7', family: 4 }]);
  assert.notEqual(requests[0].options.rejectUnauthorized, false);
});

// A throwaway CA and a certificate it signed for fixture.trycloudflare.com, made with openssl.
async function tlsFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'handoff-cloudflare-tls-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const openssl = (...args) => execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });
  openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=Clawser test CA', '-keyout', 'ca.key', '-out', 'ca.pem');
  openssl('req', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=fixture.trycloudflare.com', '-keyout', 'leaf.key', '-out', 'leaf.csr');
  await writeFile(join(dir, 'san.ext'), 'subjectAltName=DNS:fixture.trycloudflare.com\n');
  openssl('x509', '-req', '-in', 'leaf.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-days', '2', '-extfile', 'san.ext', '-out', 'leaf.pem');
  const [ca, key, cert] = await Promise.all(['ca.pem', 'leaf.key', 'leaf.pem'].map(name => readFile(join(dir, name))));
  return { ca, key, cert };
}

test('HTTPS probe dials the resolved address but keeps the hostname for SNI, Host and certificate checks', { skip: !hasOpenssl() && 'openssl is not installed' }, async t => {
  const { ca, key, cert } = await tlsFixture(t);
  const seen = [];
  const server = https.createServer({ key, cert }, (request, response) => {
    seen.push({ host: request.headers.host, servername: request.socket.servername, path: request.url });
    response.writeHead(request.url === '/browser/assets/probe.css' ? 200 : 404).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port, names = [];
  const resolve = async name => { names.push(name); return ['127.0.0.1']; };
  const signal = () => AbortSignal.timeout(5000);

  assert.equal(await httpsProbe(`https://fixture.trycloudflare.com:${port}/browser/assets/probe.css`, { signal: signal(), resolve, ca }), true);
  assert.deepEqual(names, ['fixture.trycloudflare.com']);
  assert.deepEqual(seen, [{ host: `fixture.trycloudflare.com:${port}`, servername: 'fixture.trycloudflare.com', path: '/browser/assets/probe.css' }]);
  // Without family autoselection, Node asks the lookup for one address instead of all of them.
  const autoSelect = net.getDefaultAutoSelectFamily();
  net.setDefaultAutoSelectFamily(false);
  try { assert.equal(await httpsProbe(`https://fixture.trycloudflare.com:${port}/browser/assets/probe.css`, { signal: signal(), resolve, ca }), true); }
  finally { net.setDefaultAutoSelectFamily(autoSelect); }
  seen.pop(); names.pop();
  await assert.rejects(httpsProbe(`https://fixture.trycloudflare.com:${port}/missing`, { signal: signal(), resolve, ca }), { code: 'HTTP_404' });
  // The certificate is still verified: against the system CAs by default, and against the requested hostname.
  await assert.rejects(httpsProbe(`https://fixture.trycloudflare.com:${port}/browser/assets/probe.css`, { signal: signal(), resolve }), { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' });
  await assert.rejects(httpsProbe(`https://other.trycloudflare.com:${port}/browser/assets/probe.css`, { signal: signal(), resolve, ca }), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
  await assert.rejects(httpsProbe(`https://fixture.trycloudflare.com:${port}/browser/assets/probe.css`, { signal: signal(), resolve: async () => [], ca }), { code: 'ENODATA' });
  assert.equal(seen.length, 2);
});

test('a stalled HTTPS probe fails as a timeout, not an abort', async t => {
  // Accepts the connection and never answers the TLS handshake.
  const sockets = new Set(), server = net.createServer(socket => sockets.add(socket));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { for (const socket of sockets) socket.destroy(); return new Promise(resolve => server.close(resolve)); });
  const started = Date.now();
  await assert.rejects(httpsProbe(`https://fixture.trycloudflare.com:${server.address().port}/browser/assets/probe.css`, { signal: AbortSignal.timeout(200), resolve: async () => ['127.0.0.1'] }),
    error => { assert.equal(error.name, 'TimeoutError'); return true; });
  assert.ok(Date.now() - started < 2000);
  await assert.rejects(httpsProbe('https://fixture.trycloudflare.com/browser/assets/probe.css', { signal: AbortSignal.abort(), resolve: async () => assert.fail('no lookup after an abort') }), { name: 'AbortError' });
});

test('an HTTPS probe answered with a protocol switch fails instead of waiting forever', { skip: !hasOpenssl() && 'openssl is not installed' }, async t => {
  const { ca, key, cert } = await tlsFixture(t);
  const server = tls.createServer({ key, cert }, socket => socket.once('data', () => socket.end('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  await assert.rejects(httpsProbe(`https://fixture.trycloudflare.com:${server.address().port}/browser/assets/probe.css`, { signal: AbortSignal.timeout(3000), resolve: async () => ['127.0.0.1'], ca }), { code: 'ECONNRESET' });
});

test('an HTTPS probe reaches a tunnel Cloudflare DNS gives only an IPv6 address for', { skip: (!hasOpenssl() || !hasIPv6Loopback()) && 'needs openssl and IPv6 loopback' }, async t => {
  const { ca, key, cert } = await tlsFixture(t);
  const server = https.createServer({ key, cert }, (_request, response) => response.writeHead(200).end());
  await new Promise(resolve => server.listen(0, '::1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  t.mock.method(globalThis, 'fetch', async url => Response.json(/type=AAAA$/.test(url) ? { Status: 0, Answer: [{ type: 28, data: '::1' }] } : { Status: 0, Answer: [] }));
  assert.equal(await httpsProbe(`https://fixture.trycloudflare.com:${server.address().port}/browser/assets/probe.css`, { signal: AbortSignal.timeout(3000), ca }), true);
});

test('default HTTPS probe reports NXDOMAIN from Cloudflare DNS', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ Status: 3 }));
  await assert.rejects(httpsProbe('https://fixture.trycloudflare.com/browser/assets/probe.css', { signal: AbortSignal.timeout(1000) }), { code: 'DNS_STATUS_3' });
});

test('default DNS probe retains NXDOMAIN and never starts HTTPS', async t => {
  let checks = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    assert.match(url, /^https:\/\/cloudflare-dns\.com\/dns-query\?/);
    checks++;
    return Response.json({ Status: 3 });
  });
  const transport = await setup(t, registeredChild, { startupTimeoutMs: 20, dnsProbeImpl: undefined });
  await assert.rejects(transport.ensure(19410), /Cloudflare startup failed \(dns: DNS_STATUS_3\)/);
  assert.ok(checks > 0);
});

test('configured 90-second startup survives a 60-second negative TTL after allocation without replacing the tunnel', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  let spawns = 0, dnsChecks = 0, httpChecks = 0, resolved = false;
  const origins = new Set();
  const transport = await setup(t, () => { spawns++; return registeredChild(); }, {
    startupTimeoutMs: 90_000,
    dnsProbeImpl: async origin => { origins.add(origin); dnsChecks++; return Date.now() >= 64_000; },
    probeImpl: async origin => { origins.add(origin); httpChecks++; return true; },
  });
  const ready = transport.ensure(19410).then(origin => { resolved = true; return origin; });
  while (!dnsChecks) await new Promise(setImmediate);
  for (let second = 0; second < 60; second++) { t.mock.timers.tick(1000); await new Promise(setImmediate); }
  assert.equal(resolved, false);
  assert.equal(httpChecks, 0);
  for (let second = 0; second < 4; second++) { t.mock.timers.tick(1000); await new Promise(setImmediate); }
  assert.equal(await ready, 'https://fixture.trycloudflare.com');
  assert.equal(spawns, 1);
  assert.equal(origins.size, 1);
  assert.equal(httpChecks, 1);
});

test('readiness keeps desktop default and supports only the harmless existing-browser asset', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ Status: 0, Answer: [{ type: 1, data: '198.51.100.7' }] }));
  const requests = fakeHttps(t);
  const options = { binaryPath: '/fixture/cloudflared', stateDir: '/fixture/state' };
  await new CloudflareTransport(options).probe('https://fixture.trycloudflare.com', AbortSignal.timeout(1000));
  await new CloudflareTransport({ ...options, probePath: '/assets/style.css' }).probe('https://fixture.trycloudflare.com', AbortSignal.timeout(1000));
  assert.deepEqual(requests.map(request => request.options.path), ['/browser/assets/probe.css', '/assets/style.css']);
  for (const probePath of ['/json/version', '//evil.example/', '/s/token/']) assert.throws(() => new CloudflareTransport({ ...options, probePath }), /readiness/);
});

// A fake /proc: one folder per pid with a NUL-separated cmdline. killImpl removes it, as an exit would.
async function fakeProc(t) {
  const root = await mkdtemp(join(tmpdir(), 'handoff-cloudflare-proc-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const signals = [];
  return {
    root, signals,
    async add(pid, argv) { await mkdir(join(root, String(pid)), { recursive: true }); await writeFile(join(root, String(pid), 'cmdline'), argv.join('\0') + '\0'); },
    kill: (stubborn = new Set()) => (pid, signal) => {
      signals.push([pid, signal]);
      if (!stubborn.has(pid) || signal === 'SIGKILL') return rm(join(root, String(pid)), { recursive: true, force: true });
    },
  };
}
const tunnelArgs = (stateDir, binary = '/fixture/cloudflared') => [binary, 'tunnel', '--config', join(stateDir, 'quick-tunnel.yml'), '--no-autoupdate', '--metrics', '127.0.0.1:0', '--url', 'http://127.0.0.1:19410'];
const readyChild = () => { const child = new Child(); setImmediate(() => child.stdout.write('https://fixture.trycloudflare.com\nRegistered tunnel connection\n')); return child; };

test('a cloudflared left by a killed parent is stopped before a new tunnel starts, and only that one', async t => {
  const proc = await fakeProc(t);
  let spawned = 0;
  const transport = await setup(t, () => { spawned++; assert.deepEqual([...new Set(proc.signals.map(([pid]) => pid))], [4001, 4003], 'reaped before the spawn'); return readyChild(); }, { procRoot: proc.root, killImpl: proc.kill(new Set([4003])) });
  const { stateDir } = transport;
  await mkdir(stateDir, { recursive: true });
  // 4001: our orphan from the pid record. 4002: the pid was reused by an unrelated program.
  // 4003: our orphan from the old receipt, which ignores SIGTERM. 4004: another state folder's tunnel.
  await proc.add(4001, tunnelArgs(stateDir));
  await proc.add(4002, ['/usr/bin/vim', 'notes.txt']);
  await proc.add(4003, tunnelArgs(stateDir));
  await proc.add(4004, tunnelArgs('/elsewhere'));
  await writeFile(join(stateDir, 'cloudflared.pid'), JSON.stringify({ pid: 4001 }));
  await writeFile(join(stateDir, 'transport.json'), JSON.stringify({ pid: 4003, origin: 'https://old.trycloudflare.com', port: 19410 }));
  assert.equal(await transport.ensure(19410), 'https://fixture.trycloudflare.com');
  assert.equal(spawned, 1);
  assert.deepEqual(proc.signals, [[4001, 'SIGTERM'], [4003, 'SIGTERM'], [4003, 'SIGKILL']]);
  for (const pid of [4002, 4004]) assert.ok(existsSync(join(proc.root, String(pid))), pid + ' must keep running');
  for (const [pid, stateFolder, binary] of [[4005, stateDir, '/other/cloudflared'], [4006, '/elsewhere', '/fixture/cloudflared']]) {
    await proc.add(pid, tunnelArgs(stateFolder, binary));
    await writeFile(join(stateDir, 'cloudflared.pid'), JSON.stringify({ pid }));
    await transport.reapOrphans();
    assert.ok(existsSync(join(proc.root, String(pid))), 'a different binary or state folder is not ours');
  }
});

test('the child pid is recorded at spawn and forgotten once it exits', async t => {
  let child;
  const transport = await setup(t, () => { child = readyChild(); child.pid = 4100; return child; }, { procRoot: (await fakeProc(t)).root });
  await transport.ensure(19410);
  const recorded = JSON.parse(await readFile(join(transport.stateDir, 'cloudflared.pid'), 'utf8'));
  assert.equal(recorded.pid, 4100);
  await transport.close();
  for (let attempt = 0; attempt < 100 && existsSync(join(transport.stateDir, 'cloudflared.pid')); attempt++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(existsSync(join(transport.stateDir, 'cloudflared.pid')), false);
});

// Cloudflare limits how often anonymous quick tunnels can be created. A refused cloudflared prints the status and exits
// before any connection registers.
function refusedChild(status = 429) {
  const child = new Child();
  setImmediate(() => {
    child.stderr.write(`2026-12-04T20:00:00Z ERR quick tunnel provisioning failed with status ${status}: [10000] Tunnelstore request failed\n`);
    setImmediate(() => { child.exitCode = 1; child.emit('exit', 1, null); child.emit('close', 1, null); });
  });
  return child;
}
function registeringChild() {
  const child = new Child();
  setImmediate(() => child.stdout.write('https://fixture.trycloudflare.com\nRegistered tunnel connection\n'));
  return child;
}
test('a quick tunnel Cloudflare refuses is retried until one registers', async t => {
  let spawned = 0;
  const transport = await setup(t, () => (++spawned <= 2 ? refusedChild() : registeringChild()), { retryDelaysMs: [5, 5, 5] });
  assert.equal(await transport.ensure(19410), 'https://fixture.trycloudflare.com');
  assert.equal(spawned, 3);
});
test('when every attempt is refused, the error names the provisioning status', async t => {
  let spawned = 0;
  const transport = await setup(t, () => { spawned++; return refusedChild(429); }, { retryDelaysMs: [5, 5] });
  await assert.rejects(transport.ensure(19410), /Cloudflare startup failed \(provision: HTTP_429\)/);
  assert.equal(spawned, 3, 'the first try and both retries');
});
test('a cloudflared that exits before connecting without saying why reports its exit code', async t => {
  const transport = await setup(t, () => { const child = new Child(); setImmediate(() => { child.exitCode = 1; child.emit('exit', 1, null); child.emit('close', 1, null); }); return child; }, { retryDelaysMs: [] });
  await assert.rejects(transport.ensure(19410), /Cloudflare startup failed \(process: EXIT_1\)/);
});
for (const how of ['stop', 'close']) {
  test(`${how}() during the pause before a retry ends it at once and starts no further cloudflared`, async t => {
    let spawned = 0;
    const transport = await setup(t, () => { spawned++; return refusedChild(); }, { retryDelaysMs: [5000] });
    const ready = transport.ensure(19410);
    while (spawned < 1) await new Promise(setImmediate);
    await new Promise(resolve => setTimeout(resolve, 50));
    const started = Date.now();
    await transport[how]();
    await assert.rejects(ready, how === 'stop' ? /Cloudflare startup failed \(closed: ABORTED\)/ : /closed/);
    assert.ok(Date.now() - started < 500, `the pause ended at once (${Date.now() - started} ms)`);
    assert.equal(spawned, 1);
  });
}
test('a retry that would end after the startup deadline is not tried', async t => {
  let spawned = 0;
  const transport = await setup(t, () => { spawned++; return refusedChild(); }, { startupTimeoutMs: 100, retryDelaysMs: [500] });
  await assert.rejects(transport.ensure(19410), /Cloudflare startup failed \(provision: HTTP_429\)/);
  assert.equal(spawned, 1);
});
test('a retry needs time left to run, not only to start', async t => {
  let spawned = 0;
  const transport = await setup(t, () => { spawned++; return refusedChild(); }, { startupTimeoutMs: 1000, retryDelaysMs: [5], minAttemptMs: 2000 });
  await assert.rejects(transport.ensure(19410), /Cloudflare startup failed \(provision: HTTP_429\)/);
  assert.equal(spawned, 1);
});
test('a refused start that exits just before the deadline still says why', async t => {
  const transport = await setup(t, () => {
    const child = new Child();
    setImmediate(() => child.stderr.write('ERR quick tunnel provisioning failed with status 429: [10000] Tunnelstore request failed\n'));
    // No close event: its output is read after the fallback wait, past the 200 ms deadline.
    setTimeout(() => { child.exitCode = 1; child.emit('exit', 1, null); }, 100);
    return child;
  }, { startupTimeoutMs: 200, retryDelaysMs: [] });
  await assert.rejects(transport.ensure(19410), /Cloudflare startup failed \(provision: HTTP_429\)/);
});
test('a retried start keeps the pid record of the cloudflared that is running', async t => {
  let spawned = 0;
  const transport = await setup(t, () => { const child = ++spawned === 1 ? refusedChild() : registeringChild(); child.pid = 5000 + spawned; return child; },
    { retryDelaysMs: [0], minAttemptMs: 0, procRoot: await mkdtemp(join(tmpdir(), 'handoff-cloudflare-proc-')) });
  await transport.ensure(19410);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(JSON.parse(await readFile(join(transport.stateDir, 'cloudflared.pid'), 'utf8')).pid, 5002);
});
test('a start that times out or cannot spawn is not retried', async t => {
  let spawned = 0;
  const transport = await setup(t, () => { spawned++; return new Child(); }, { startupTimeoutMs: 50, retryDelaysMs: [5], minAttemptMs: 0 });
  await assert.rejects(transport.ensure(19410), /Cloudflare startup failed \(connection: TIMEOUT\)/);
  assert.equal(spawned, 1);
  let tries = 0;
  const broken = await setup(t, () => { tries++; const child = new Child(); setImmediate(() => child.emit('error', Object.assign(new Error('spawn failed'), { code: 'ENOENT' }))); return child; }, { retryDelaysMs: [5], minAttemptMs: 0 });
  await assert.rejects(broken.ensure(19410), /Cloudflare startup failed \(connection: ENOENT\)/);
  assert.equal(tries, 1);
});
test('a dns readiness check never fetches the readiness asset', async t => {
  let probes = 0;
  const transport = await setup(t, () => registeringChild(), { probeImpl: async () => { probes++; return true; } });
  assert.equal(await transport.ensure(19410, { verify: 'dns' }), 'https://fixture.trycloudflare.com');
  assert.equal(probes, 0);
  await assert.rejects(transport.ensure(19410, { verify: 'nope' }), /Invalid public transport readiness check/);
});
test('a link on a tunnel warmed through DNS only still waits for the readiness asset, once', async t => {
  let probes = 0, answers = false;
  const transport = await setup(t, () => registeringChild(), { startupTimeoutMs: 2000, probeImpl: async () => { probes++; return answers; } });
  const origin = await transport.ensure(19410, { verify: 'dns' });
  assert.equal(probes, 0);
  setTimeout(() => { answers = true; }, 300);
  assert.equal(await transport.ensure(19410), origin);
  assert.ok(probes >= 2, 'probed until the asset answered');
  const after = probes;
  assert.equal(await transport.ensure(19410), origin);
  assert.equal(probes, after, 'a checked tunnel is not checked again');
});

test('a link that joins a DNS-only warm-up in flight waits for the readiness asset', async t => {
  let probes = 0;
  const transport = await setup(t, () => registeringChild(), { probeImpl: async () => { probes++; return true; } });
  const [warm, link] = await Promise.all([transport.ensure(19410, { verify: 'dns' }), transport.ensure(19410)]);
  assert.equal(link, warm);
  assert.equal(probes, 1);
});

test('a link on a DNS-only tunnel whose asset never answers fails with the HTTPS stage', async t => {
  const transport = await setup(t, () => registeringChild(), { startupTimeoutMs: 300, probeImpl: async () => false });
  await transport.ensure(19410, { verify: 'dns' });
  await assert.rejects(transport.ensure(19410), /Cloudflare startup failed \(https: HTTP_NOT_READY\)/);
});

// Cloudflare can drop a quick tunnel while its cloudflared keeps running (seen 2026-12-19: hostname NXDOMAIN,
// /ready 503 with readyConnections 0, tens of thousands of failed re-registrations, process still alive).
function numberedChild(spawned, metrics = '127.0.0.1:4000' + spawned) {
  const child = new Child(); child.pid = 6000 + spawned;
  setImmediate(() => child.stderr.write('INF Starting metrics server on ' + metrics + '/metrics\nhttps://fixture-' + spawned + '.trycloudflare.com\nRegistered tunnel connection\n'));
  return child;
}
test('a warm tunnel whose cloudflared lost every connection is replaced before its address is handed out', async t => {
  const children = [], asked = [];
  const transport = await setup(t, () => { const child = numberedChild(children.length + 1); children.push(child); return child; }, {
    readyGraceMs: 50, readyImpl: async address => { asked.push(address); return address !== '127.0.0.1:40001'; },
  });
  const failures = []; transport.on('failure', error => failures.push(error.message));
  assert.equal(await transport.ensure(19410, { verify: 'dns' }), 'https://fixture-1.trycloudflare.com');
  assert.equal(await transport.ensure(19410), 'https://fixture-2.trycloudflare.com');
  assert.equal(children.length, 2);
  assert.equal(children[0].signalCode, 'SIGTERM');
  assert.ok(asked.includes('127.0.0.1:40001'), 'asked the old cloudflared on its own metrics address');
  assert.deepEqual(failures, ['Cloudflare tunnel stopped'], 'the outage is reported like any stopped tunnel');
  assert.equal(await transport.ensure(19410), 'https://fixture-2.trycloudflare.com', 'a ready replacement is kept');
  assert.equal(children.length, 2);
});
test('a warm tunnel that is briefly reconnecting is kept', async t => {
  let spawned = 0, checks = 0;
  const transport = await setup(t, () => numberedChild(++spawned), { readyGraceMs: 2000, readyImpl: async () => ++checks > 2 });
  const origin = await transport.ensure(19410);
  assert.equal(await transport.ensure(19410), origin);
  assert.equal(spawned, 1);
  assert.equal(checks, 3);
});
test('a warm tunnel whose readiness cannot be read is kept', async t => {
  let spawned = 0;
  const transport = await setup(t, () => numberedChild(++spawned), { readyGraceMs: 50, readyImpl: async () => undefined });
  const origin = await transport.ensure(19410);
  assert.equal(await transport.ensure(19410), origin);
  assert.equal(spawned, 1);
});
test('a warm tunnel whose public hostname Cloudflare deleted is replaced once it is past the negative-cache window', async t => {
  let spawned = 0, now = 1_000_000;
  const dead = new Set();
  const transport = await setup(t, () => numberedChild(++spawned), {
    readyImpl: async () => true, staleDnsAfterMs: 120_000, now: () => now,
    dnsProbeImpl: async origin => { if (dead.has(origin)) throw Object.assign(new Error('gone'), { code: 'DNS_STATUS_3' }); return true; },
  });
  const first = await transport.ensure(19410);
  dead.add(first);
  assert.equal(await transport.ensure(19410), first, 'a just-published hostname may still be negatively cached somewhere');
  now += 120_000;
  assert.equal(await transport.ensure(19410), 'https://fixture-2.trycloudflare.com');
  assert.equal(spawned, 2);
});
test('default readiness check reads cloudflared /ready: 200 ready, 503 not ready, anything else unknown', async t => {
  const { createServer } = await import('node:http');
  let status = 200;
  const server = createServer((request, response) => { response.statusCode = request.url === '/ready' ? status : 404; response.end('{}'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const transport = await setup(t, () => new Child());
  const address = '127.0.0.1:' + server.address().port;
  assert.equal(await transport.readyCheck(address, AbortSignal.timeout(2000)), true);
  status = 503; assert.equal(await transport.readyCheck(address, AbortSignal.timeout(2000)), false);
  status = 404; assert.equal(await transport.readyCheck(address, AbortSignal.timeout(2000)), undefined);
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  assert.equal(await transport.readyCheck(address, AbortSignal.timeout(2000)), undefined);
});
test('a stop() while a warm tunnel is being checked starts no new tunnel', async t => {
  let spawned = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  const transport = await setup(t, () => numberedChild(++spawned), { readyGraceMs: 50, readyImpl: async () => { await gate; return false; } });
  await transport.ensure(19410, { verify: 'dns' });
  const pending = transport.ensure(19410, { verify: 'dns' });
  await new Promise(setImmediate);
  await transport.stop();
  release();
  await assert.rejects(pending, /Cloudflare startup failed \(closed: ABORTED\)/);
  assert.equal(spawned, 1);
  assert.equal(transport.running, false);
});
test('a close() while a warm tunnel is being checked fails as closed', async t => {
  let spawned = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  const transport = await setup(t, () => {
    const child = numberedChild(++spawned);
    child.kill = function (signal) { setTimeout(() => { this.signalCode = signal; this.emit('exit', null, signal); }, 300); return true; };
    return child;
  }, { readyGraceMs: 50, readyImpl: async () => { await gate; return false; } });
  await transport.ensure(19410, { verify: 'dns' });
  const pending = transport.ensure(19410, { verify: 'dns' });
  await new Promise(setImmediate);
  const closing = transport.close();
  release();
  await assert.rejects(pending, /Cloudflare transport is closed/);
  await closing;
  assert.equal(spawned, 1);
});
test('concurrent links on a lost tunnel check it once and start one replacement', async t => {
  let spawned = 0, checks = 0;
  const transport = await setup(t, () => numberedChild(++spawned), { readyGraceMs: 0, readyImpl: async address => { checks++; return address !== '127.0.0.1:40001'; } });
  await transport.ensure(19410, { verify: 'dns' });
  const [a, b] = await Promise.all([transport.ensure(19410), transport.ensure(19410)]);
  assert.equal(a, 'https://fixture-2.trycloudflare.com'); assert.equal(b, a);
  assert.equal(spawned, 2);
  assert.equal(checks, 1);
});
test('readiness grace and DNS age must be whole milliseconds', async () => {
  for (const options of [{ readyGraceMs: NaN }, { readyGraceMs: -1 }, { staleDnsAfterMs: 1.5 }]) {
    assert.throws(() => new CloudflareTransport({ binaryPath: '/fixture/cloudflared', stateDir: '/tmp/x', ...options }), /Invalid Cloudflare readiness timing/);
  }
});
