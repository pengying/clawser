import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { connect as connectSocket, isIPv4 } from 'node:net';
import { readFile } from 'node:fs/promises';
import { isAbsolute, resolve, sep } from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { closeServer, refuseSocket } from './sockets.mjs';

const PREFIX = '/probe/novnc/';
const PUBLIC = new URL('../public/', import.meta.url);
const MAX_BODY = 4096;
const MAX_BUFFERED = 1024 * 1024;
// Handoffs ended this way get no grace after they end: their link never reached anyone (the controller withdrew it
// before handing it out), the tunnel it named is gone, or the gateway itself is shutting down.
const NO_VIEWER_GRACE = new Set(['creation_cancelled', 'plugin_stop', 'tunnel_outage', 'gateway_shutdown']);
const token = () => randomBytes(32).toString('base64url');
const digest = (value) => createHash('sha256').update(String(value)).digest();
const matches = (value, expected) => {
  if (typeof value !== 'string' || value.length > 128 || !Buffer.isBuffer(expected)) return false;
  const actual = digest(value);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
};
const problem = (message, status = 400) => Object.assign(new Error(message), { status });

// noVNC 1.7.0 awaits a test H.264 decode at module load, with no deadline.
// Some Android hardware decoders never finish that flush, so the viewer never loads.
// A probe that hasn't answered in 2 s counts as no H.264, and noVNC uses its other encodings.
const H264_PROBE = 'supportsWebCodecsH264Decode = await _checkWebCodecsH264DecodeSupport();';
const BOUNDED_H264_PROBE = 'supportsWebCodecsH264Decode = await Promise.race([_checkWebCodecsH264DecodeSupport().catch(() => false), new Promise(resolve => setTimeout(resolve, 2000, false))]);';
export function boundH264Probe(source) {
  if (source.split(H264_PROBE).length !== 2) throw new Error('Pinned noVNC browser.js does not match the expected H.264 probe');
  return source.replace(H264_PROBE, BOUNDED_H264_PROBE);
}

function security(res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
}

// Per handoff, per minute. The cookie and invitation are 256-bit secrets, so guessing is hopeless at any rate;
// the guess limit only bounds the work a flood can cause. The request limit stops a runaway viewer.
const GUESS_LIMIT = 30;
const REQUEST_LIMIT = 240;

const FOCUS_MODES = new Set(['text', 'decimal', 'numeric', 'tel', 'search', 'email', 'url']);
// Only these fields reach the viewer, whatever the focus reader returns.
function focusAnswer(state) {
  // Selection is a strict yes, so Copy can be offered. Nothing about the selected text passes.
  const selected = state?.selected === true ? { selected: true } : {};
  if (state?.kind === 'editable' && FOCUS_MODES.has(state.inputMode)) return { kind: 'editable', inputMode: state.inputMode, multiline: state.multiline === true, ...selected };
  if (state?.kind === 'none') return { kind: 'none', ...selected };
  if (state?.kind === 'browser-ui') return { kind: 'browser-ui' };
  return { kind: 'unknown' };
}

function sendJson(res, status, value, headers = {}) {
  if (res.writableEnded) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
  res.end(JSON.stringify(value));
}

function rejectUpgrade(socket, status, label) {
  const text = `${status} ${label}`;
  refuseSocket(socket, `HTTP/1.1 ${text}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(label)}\r\n\r\n${label}`);
}

async function jsonBody(req, maximum = MAX_BODY) {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) throw problem('JSON required', 415);
  if (Number(req.headers['content-length']) > maximum) { req.resume(); throw problem('Payload too large', 413); }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maximum) throw problem('Payload too large', 413);
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString()); }
  catch { throw problem('Invalid JSON'); }
}

function cookieValue(req) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const [name, ...value] = part.trim().split('=');
    if (name === 'novnc_probe') return value.join('=');
  }
  return undefined;
}

function privateIpv4(host) {
  if (!isIPv4(host)) return false;
  const [first, second] = host.split('.').map(Number);
  return first === 10 || first === 172 && second >= 16 && second <= 31 || first === 192 && second === 168;
}

function validateOrigin(value, allowLanHttp) {
  const url = new URL(value);
  const loopback = url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  // Check the supplied literal too: URL parsing normalizes hex, octal and
  // shortened numeric hostnames into dotted IPv4 addresses.
  const literal = typeof value === 'string' ? /^http:\/\/([0-9.]+)(?::[0-9]+)?\/?$/i.exec(value)?.[1] : undefined;
  const lan = allowLanHttp === true && literal === url.hostname && privateIpv4(literal) && url.port !== '0';
  if ((!loopback && !lan && url.protocol !== 'https:') || url.pathname !== '/' || url.search || url.hash || url.username || url.password)
    throw new Error('Probe public base must be an HTTPS origin, loopback HTTP, or explicitly enabled private IPv4 HTTP origin');
  return url.origin;
}

function rttSummary(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const percentile = (fraction) => sorted.length ? sorted[Math.ceil(sorted.length * fraction) - 1] : null;
  return { sampleCount: samples.length, latest: samples.at(-1) ?? null, p50: percentile(0.5), p95: percentile(0.95) };
}

function defaultUpstreamConnect({ path, signal }) {
  return new Promise((resolvePromise, reject) => {
    const socket = connectSocket({ path });
    const cleanup = () => signal?.removeEventListener('abort', abort);
    const abort = () => { socket.destroy(); cleanup(); reject(signal.reason || new Error('VNC connection cancelled')); };
    if (signal?.aborted) { abort(); return; }
    signal?.addEventListener('abort', abort, { once: true });
    socket.once('connect', () => { cleanup(); resolvePromise(socket); });
    socket.once('error', (error) => { cleanup(); reject(error); });
  });
}

function validRegistration(registration) {
  const endpoint = registration?.endpoint;
  const credentials = registration?.credentials;
  const path = endpoint?.path;
  if (typeof endpoint !== 'object' || endpoint === null || 'host' in endpoint || 'port' in endpoint || typeof path !== 'string' || !isAbsolute(path) || /[\x00-\x1f\x7f]/.test(path) || Buffer.byteLength(path) > 107)
    throw new Error('Supervisor must register a private VNC socket');
  if (typeof credentials?.watch !== 'string' || typeof credentials?.control !== 'string')
    throw new Error('Supervisor did not register both VNC credentials');
  const watch = Buffer.from(credentials.watch).subarray(0, 8);
  const control = Buffer.from(credentials.control).subarray(0, 8);
  if (watch.length !== 8 || control.length !== 8 || timingSafeEqual(watch, control))
    throw new Error('VNC credentials need distinct effective eight-byte values');
  return { endpoint: { path }, credentials: { watch: credentials.watch, control: credentials.control } };
}

export class NoVncProbeGateway {
  sessions = new Map();
  creations = new Set();
  upgradeSockets = new Set();
  constructor({ supervisor, publicBaseUrl, allowLanHttp = false, noVncAssetsDir, upstreamConnect = defaultUpstreamConnect, now = Date.now, monotonicNow = () => performance.now(), promotionMs = 10_000, heartbeatMs = 10_000, upstreamConnectMs = 5_000, maxProbes = 8, prefix = PREFIX, completionDisposition, capabilities = {}, onEnded, closeGraceMs = 2000, abandonMs = 600_000, endedRetentionMs = 600_000, closedWhenIdle = false, openWhile, endedGraceMs = 20_000 } = {}) {
    for (const method of ['create', 'read', 'register', 'destroy', 'verifyExited']) {
      if (typeof supervisor?.[method] !== 'function') throw new Error(`Probe supervisor requires ${method}()`);
    }
    if (noVncAssetsDir !== undefined && (!isAbsolute(noVncAssetsDir) || !noVncAssetsDir))
      throw new Error('Pinned noVNC assets directory must be absolute');
    this.supervisor = supervisor;
    if (!/^\/[a-z][a-z0-9/-]*\/$/.test(prefix) || prefix.includes('//')) throw new Error('Invalid viewer route prefix');
    if (completionDisposition !== undefined && completionDisposition !== 'retained') throw new Error('Invalid completion disposition');
    this.prefix = prefix;
    this.completionDisposition = completionDisposition;
    this.capabilities = { ...(capabilities.clipboard === 'utf8' ? { clipboard: 'utf8' } : {}),
      ...(typeof supervisor?.focusRead === 'function' ? { focus: true } : {}) };
    this.onEnded = onEnded;
    this.allowLanHttp = allowLanHttp;
    this.publicBaseUrl = publicBaseUrl ? validateOrigin(publicBaseUrl, allowLanHttp) : undefined;
    const origin = this.publicBaseUrl ? new URL(this.publicBaseUrl) : undefined;
    this.lanHttpOrigin = allowLanHttp === true && origin?.protocol === 'http:' && privateIpv4(origin.hostname) ? origin : undefined;
    this.noVncAssetsDir = noVncAssetsDir ? resolve(noVncAssetsDir) : undefined;
    this.upstreamConnect = upstreamConnect;
    this.now = now;
    this.monotonicNow = monotonicNow;
    this.promotionMs = promotionMs;
    this.heartbeatMs = heartbeatMs ?? 10_000;
    this.upstreamConnectMs = upstreamConnectMs;
    this.maxProbes = maxProbes;
    this.closeGraceMs = closeGraceMs;
    if (!Number.isInteger(abandonMs) || abandonMs < 1000 || abandonMs > 3_600_000) throw new Error('Invalid abandoned viewer timeout');
    this.abandonMs = abandonMs;
    if (!Number.isInteger(endedRetentionMs) || endedRetentionMs < 0) throw new Error('Invalid ended session retention');
    this.endedRetentionMs = endedRetentionMs;
    if (!Number.isInteger(endedGraceMs) || endedGraceMs < 0 || endedGraceMs > 120_000) throw new Error('Invalid ended viewer grace');
    if (openWhile !== undefined && typeof openWhile !== 'function') throw new Error('Invalid gateway open condition');
    this.closedWhenIdle = closedWhenIdle === true;
    this.openWhile = openWhile;
    this.endedGraceMs = endedGraceMs;
    this.wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: MAX_BUFFERED });
    // Every open connection, with how many of its requests are still being answered.
    this.connections = new Map();
    const admit = (req, res) => {
      // A request on a connection that outlived the handoff (keep-alive) is never read.
      if (!this.gateOpen()) { req.socket.destroy(); return false; }
      const socket = req.socket;
      if (this.connections.has(socket)) this.connections.set(socket, this.connections.get(socket) + 1);
      res.once('close', () => {
        if (this.connections.has(socket)) this.connections.set(socket, Math.max(0, this.connections.get(socket) - 1));
        if (!this.gateOpen()) socket.destroy();
      });
      return true;
    };
    this.server = createServer((req, res) => { if (admit(req, res)) void this.handle(req, res); });
    // While idle the gateway is closed: a connection is dropped before any byte of it is parsed. The tunnel can then
    // stay up between handoffs without exposing the viewer, its assets or its parsers to the internet.
    this.server.on('connection', socket => {
      if (!this.gateOpen()) { socket.destroy(); return; }
      this.connections.set(socket, 0);
      socket.once('close', () => this.connections.delete(socket));
    });
    // Node answers these itself, before any request handler runs; closed, the connection is dropped instead.
    this.server.on('checkContinue', (req, res) => { if (admit(req, res)) { res.writeContinue(); void this.handle(req, res); } });
    this.server.on('checkExpectation', (req, res) => { if (admit(req, res)) res.writeHead(417, { Connection: 'close' }).end(); });
    this.server.on('clientError', (error, socket) => {
      if (!this.gateOpen() || error.code === 'ECONNRESET' || !socket.writable) { socket.destroy(); return; }
      const status = error.code === 'HPE_HEADER_OVERFLOW' ? '431 Request Header Fields Too Large' : error.code === 'ERR_HTTP_REQUEST_TIMEOUT' ? '408 Request Timeout' : '400 Bad Request';
      socket.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\n\r\n');
    });
    this.server.headersTimeout = 10_000;
    this.server.requestTimeout = 15_000;
    this.server.maxConnections = 64;
    this.server.on('upgrade', (req, socket, head) => {
      if (!this.gateOpen()) { socket.destroy(); return; }
      // An upgraded socket leaves the HTTP server's own connection list, so close() tracks it here.
      this.upgradeSockets.add(socket);
      socket.once('close', () => this.upgradeSockets.delete(socket));
      void this.upgrade(req, socket, head);
    });
  }

  // Open while a link is being created (openWhile), while any handoff has not ended, and for endedGraceMs after the
  // last one ended, so its viewer can still learn that it ended instead of retrying. The grace is measured on the
  // monotonic clock, and only a handoff whose link may have reached someone gets it (see NO_VIEWER_GRACE). A handoff
  // whose cleanup failed keeps it closed: that needs the operator, not the viewer. Derived afresh on every use; any
  // doubt closes it.
  gateOpen() {
    if (!this.closedWhenIdle) return true;
    if (this.closed) return false;
    try {
      if (this.openWhile?.() === true || this.creations.size) return true;
      const now = this.monotonicNow();
      for (const session of this.sessions.values()) {
        if (!['ended', 'cleanup_failed'].includes(session.mode)) return true;
        if (session.mode === 'ended' && Number.isFinite(session.graceUntil) && now < session.graceUntil) return true;
      }
    } catch { return false; }
    return false;
  }

  // Once closed, connections still open from the handoff go too: idle keep-alive ones, ones that have not sent a
  // whole request yet, and every upgraded stream. A request already in flight finishes, and its connection is
  // dropped when its response is done.
  enforceGate() {
    if (this.gateOpen()) return;
    for (const [socket, answering] of this.connections) if (answering === 0) socket.destroy();
    for (const ws of this.wss.clients) ws.terminate();
    for (const socket of this.upgradeSockets) socket.destroy();
  }

  async start({ port = 19400, host = '127.0.0.1' } = {}) {
    if (this.closed) throw new Error('Probe gateway is closed');
    if (this.lanHttpOrigin
      ? host !== this.lanHttpOrigin.hostname || port !== Number(this.lanHttpOrigin.port || 80)
      : host !== '127.0.0.1') throw new Error('Probe listener must bind loopback or the exact opted-in LAN HTTP origin address and port');
    if (this.server.listening) return this.localUrl;
    await new Promise((resolvePromise, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, host, resolvePromise);
    });
    this.localUrl = 'http://' + host + ':' + this.server.address().port;
    this.expiryTimer = setInterval(() => { void this.sweep(); }, 250);
    this.expiryTimer.unref();
    this.heartbeatTimer = setInterval(() => this.heartbeat(), this.heartbeatMs);
    this.heartbeatTimer.unref();
    return this.localUrl;
  }

  get origin() { return this.publicBaseUrl || this.localUrl; }

  setPublicBase(value) {
    const origin = validateOrigin(value, false);
    if (!origin.startsWith('https:')) throw new Error('Published browser handoff requires HTTPS');
    if (this.lanHttpOrigin) throw new Error('Cannot replace a LAN listener origin');
    if ([...this.sessions.values()].some(session => !['ended', 'cleanup_failed'].includes(session.mode)))
      throw new Error('Cannot change origin while a viewer lease is active');
    this.publicBaseUrl = origin;
  }

  viewerCapabilities(session) {
    return { ...(session.permission === 'watch' ? { permission: 'watch' } : {}),
      ...(Object.keys(this.capabilities).length ? { capabilities: this.capabilities } : {}) };
  }

  async createProbe({ ttlSeconds = 300, permission = 'control' } = {}) {
    if (this.closed) throw new Error('Probe gateway is closed');
    if (!this.localUrl) throw new Error('Probe gateway must be started before creating a probe');
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > 1800) throw new Error('Probe lifetime must be between 1 and 1800 seconds');
    if (!['watch', 'control'].includes(permission)) throw new Error('Invalid viewer permission');
    const active = [...this.sessions.values()].filter(({ mode }) => mode !== 'ended');
    if (active.length >= this.maxProbes) throw new Error('Too many active probes');
    const id = randomBytes(16).toString('hex');
    const inviteSecret = token();
    const expiresAt = this.now() + ttlSeconds * 1000;
    const session = { id, expiresAt, permission, mode: 'creating', generation: 0, inviteHash: digest(inviteSecret), budgets: { guesses: [], requests: [] }, clipboardWork: new Set() };
    session.transport = { funnelIngress: false, viewerBytesSent: 0, viewerBytesReceived: 0, peakBufferedAmount: 0, rttSamples: [] };
    this.sessions.set(id, session);
    const creation = this.finishCreation(session, inviteSecret);
    session.creation = creation;
    this.creations.add(creation);
    try {
      const link = await creation;
      session.published = true;
      return link;
    } finally {
      session.creationDone = true;
      this.creations.delete(creation);
    }
  }

  async finishCreation(session, inviteSecret) {
    try {
      const created = await this.supervisor.create({ probeId: session.id, expiresAt: session.expiresAt });
      if (typeof created?.ownedId !== 'string' || !created.ownedId || created.ownedId.length > 256)
        throw new Error('Supervisor did not return an owned instance id');
      session.ownedId = created.ownedId;
      this.throwIfCreationEnded(session);
      const owned = await this.supervisor.read(session.ownedId);
      if (owned?.state !== 'running') throw new Error('Owned VNC server is not running');
      this.throwIfCreationEnded(session);
      const registration = validRegistration(await this.supervisor.register({ probeId: session.id, ownedId: session.ownedId }));
      session.endpoint = registration.endpoint;
      session.credentials = registration.credentials;
      this.throwIfCreationEnded(session);
      session.mode = 'unclaimed';
    } catch (error) {
      const reason = session.endingReason || (this.closed ? 'gateway_shutdown' : session.expiresAt <= this.now() ? 'expired' : 'setup_failed');
      if (session.ownedId) await this.runCleanup(session, reason);
      else this.sessions.delete(session.id);
      const message = reason === 'setup_failed' ? 'Could not create the disposable VNC probe' : `Probe creation ${reason === 'expired' ? 'expired' : 'ended'}`;
      throw Object.assign(new Error(message), { cause: error, probeId: session.id });
    }
    const origin = this.origin, prefix = this.prefix;
    return { id: session.id, url: origin + `${prefix}` + session.id + '/#invite=' + inviteSecret, expiresAt: session.expiresAt };
  }

  throwIfCreationEnded(session) {
    if (session.endingReason || this.closed || session.expiresAt <= this.now()) {
      session.endingReason ||= this.closed ? 'gateway_shutdown' : 'expired';
      throw new Error('Probe creation ended');
    }
  }

  status(id) {
    const session = this.sessions.get(id);
    if (!session) throw new Error('Unknown probe');
    return {
      id,
      mode: session.mode,
      ...(session.reason ? { reason: session.reason } : {}),
      expiresAt: session.expiresAt,
      ...(this.completionDisposition ? { disposition: this.completionDisposition } : {}),
      transport: {
        route: this.lanHttpOrigin ? 'lan' : this.origin?.startsWith('https:') ? 'https' : 'loopback',
        funnelIngress: session.transport.funnelIngress,
        viewerBytesSent: session.transport.viewerBytesSent,
        viewerBytesReceived: session.transport.viewerBytesReceived,
        peakBufferedAmount: session.transport.peakBufferedAmount,
        // Ping/pong RTT includes queued bytes and browser/network turnaround;
        // it does not measure framebuffer rendering or input-to-paint latency.
        websocketRttMs: rttSummary(session.transport.rttSamples),
      },
      ...(session.mode === 'cleanup_failed' ? { ownedId: session.ownedId } : {}),
    };
  }

  originAllowed(req) { return Boolean(this.origin) && req.headers.origin === this.origin; }

  observeIngress(req, session) {
    // Diagnostic only: callers authenticate before observing this header.
    if (req.headers['tailscale-funnel-request'] === '?1') session.transport.funnelIngress = true;
  }

  observeBuffer(session, ws) {
    session.transport.peakBufferedAmount = Math.max(session.transport.peakBufferedAmount, ws.bufferedAmount);
  }

  sessionFor(id) {
    const session = this.sessions.get(id);
    if (!session) throw problem('Invalid or expired probe', 404);
    return session;
  }

  // Each handoff keeps separate one minute budgets, so one kind of traffic can't use up another's:
  // guesses is wrong cookies and invitation tokens, requests is the owner's own calls, and Done has none.
  // A budget holds at most its limit of timestamps, so a flood cannot grow it.
  spend(session, budget, limit) {
    const cutoff = this.now() - 60_000;
    const times = session.budgets[budget].filter((at) => at > cutoff);
    session.budgets[budget] = times;
    if (times.length >= limit) throw problem(budget === 'guesses' ? 'Authentication rate exceeded' : 'Request rate exceeded', 429);
    times.push(this.now());
  }

  // The cookie is checked first, so only a refused guess spends the guess budget. A valid cookie always passes.
  checkCookie(req, session) {
    if (matches(cookieValue(req), session.sessionHash)) return;
    this.spend(session, 'guesses', GUESS_LIMIT);
    throw problem('Invalid viewer session', 401);
  }

  // countSuccess false lets a valid request through without spending the request budget.
  // The viewer checks focus after each tap, which would otherwise use that budget up during a long form.
  authorize(req, session, { countSuccess = true } = {}) {
    if (['ending', 'ended', 'cleanup_failed'].includes(session.mode)) throw problem('Probe access ended', 410);
    this.checkCookie(req, session);
    if (session.expiresAt <= this.now()) { void this.end(session, 'expired'); throw problem('Probe expired', 410); }
    if (countSuccess) this.spend(session, 'requests', REQUEST_LIMIT);
    return session;
  }

  // Done must always work for the owner, so it spends no request budget. Ending is idempotent.
  authorizeCleanup(req, session) {
    this.checkCookie(req, session);
    return session;
  }

  async handle(req, res) {
    security(res);
    try {
      const url = new URL(req.url, 'http://localhost');
      const routePath = (suffix) => {
        const prefix = this.prefix;
        return `${prefix}` + suffix;
      };
      const page = url.pathname.match(new RegExp('^' + routePath('([a-f0-9]{32})/$')));
      const action = url.pathname.match(new RegExp('^' + routePath('([a-f0-9]{32})/(claim|credentials|control|done|clipboard|focus)$')));
      if (req.method === 'GET' && page) {
        const session = this.sessionFor(page[1]);
        if (['ending', 'ended', 'cleanup_failed'].includes(session.mode)) throw problem('Probe access ended', 410);
        const data = (await readFile(new URL('probe.html', PUBLIC), 'utf8')).replaceAll(PREFIX, this.prefix);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(data); return;
      }
      if (req.method === 'GET' && url.pathname === routePath('assets/probe.js')) return await this.servePublic(res, 'probe.js', 'text/javascript');
      if (req.method === 'GET' && url.pathname === routePath('assets/probe.css')) return await this.servePublic(res, 'probe.css', 'text/css');
      if (req.method === 'GET' && url.pathname === routePath('assets/trackpad.js')) return await this.servePublic(res, 'trackpad.js', 'text/javascript');
      if (req.method === 'GET' && url.pathname.startsWith(routePath('novnc/'))) return await this.serveNoVnc(res, url.pathname.slice(routePath('novnc/').length));
      if (req.method !== 'POST' || !action) { req.resume(); throw problem('Not found', 404); }
      if (!this.originAllowed(req)) { req.resume(); throw problem('Origin denied', 403); }
      const session = this.sessionFor(action[1]);
      const input = await jsonBody(req, action[2] === 'clipboard' ? 128 * 1024 : MAX_BODY);
      if (action[2] === 'claim') {
        this.claim(res, session, input);
        this.observeIngress(req, session);
        return;
      }
      if (action[2] === 'done') {
        this.authorizeCleanup(req, session);
        this.observeIngress(req, session);
        if (session.mode === 'cleanup_failed') await this.retryCleanup(session.id);
        else await this.end(session, 'done');
        const failed = session.mode === 'cleanup_failed';
        return sendJson(res, failed ? 503 : 200, { mode: session.mode, reason: session.reason || 'done',
          ...(this.completionDisposition ? { disposition: this.completionDisposition } : {}) });
      }
      if (action[2] === 'focus') {
        if (!this.capabilities.focus) throw problem('Not found', 404);
        this.authorize(req, session, { countSuccess: false });
        return await this.focus(res, session);
      }
      this.authorize(req, session);
      this.observeIngress(req, session);
      if (action[2] === 'credentials') {
        if (session.mode !== 'watch') throw problem('Credentials are unavailable in this state', 409);
        return sendJson(res, 200, { mode: 'watch', password: session.credentials.watch, generation: session.generation, expiresAt: session.expiresAt, ...this.viewerCapabilities(session) });
      }
      if (action[2] === 'control') return await this.takeControl(res, session);
      if (action[2] === 'clipboard') return await this.clipboard(res, session, input);
      throw problem('Not found', 404);
    } catch (error) {
      sendJson(res, error.status || 500, { error: error.status ? error.message : 'Probe request failed' });
    }
  }

  async servePublic(res, name, type) {
    const data = (await readFile(new URL(name, PUBLIC), 'utf8')).replaceAll(PREFIX, this.prefix);
    res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8` }); res.end(data);
  }

  async serveNoVnc(res, relative) {
    if (!this.noVncAssetsDir || !relative || relative.includes('\\') || relative.split('/').includes('..')) throw problem('Not found', 404);
    let decoded;
    try { decoded = decodeURIComponent(relative); } catch { throw problem('Not found', 404); }
    if (!/^[A-Za-z0-9_./-]+\.js$/.test(decoded)) throw problem('Not found', 404);
    const file = resolve(this.noVncAssetsDir, decoded);
    if (!file.startsWith(this.noVncAssetsDir + sep)) throw problem('Not found', 404);
    const data = decoded === 'core/util/browser.js' ? boundH264Probe(await readFile(file, 'utf8')) : await readFile(file);
    res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' }); res.end(data);
  }

  claim(res, session, input) {
    if (session.mode !== 'unclaimed' || !matches(input?.token, session.inviteHash)) {
      this.spend(session, 'guesses', GUESS_LIMIT);
      throw problem('Invalid, claimed, or expired invitation', 401);
    }
    const secret = token();
    delete session.inviteHash;
    session.sessionHash = digest(secret);
    session.mode = 'watch';
    const seconds = Math.max(0, Math.floor((session.expiresAt - this.now()) / 1000));
    const prefix = this.prefix;
    sendJson(res, 200, { mode: 'watch', expiresAt: session.expiresAt }, {
      'Set-Cookie': 'novnc_probe=' + secret + '; Path=' + `${prefix}` + session.id + '/; Max-Age=' + seconds + '; HttpOnly; ' + (this.lanHttpOrigin ? '' : 'Secure; ') + 'SameSite=Strict',
    });
  }

  async takeControl(res, session) {
    if (session.permission !== 'control') throw problem('Watch-only invitation', 403);
    if (session.mode !== 'watch') throw problem('Control request already used', 409);
    if (!session.socket || session.socket.readyState !== WebSocket.OPEN) throw problem('The watch stream is not connected', 409);
    session.mode = 'control-starting';
    session.generation++;
    session.socket.expectedClose = true;
    session.socket.close(4000, 'control promotion');
    if (typeof this.supervisor.promote === 'function') {
      const work = Promise.resolve().then(() => this.supervisor.promote({ ownedId: session.ownedId, probeId: session.id, expiresAt: session.expiresAt }));
      session.promotionWork = work;
      try {
        const registration = validRegistration(await work);
        if (session.mode !== 'control-starting' || this.closed || session.expiresAt <= this.now()) throw problem('Control request ended', 409);
        session.endpoint = registration.endpoint; session.credentials = registration.credentials;
      } catch (error) {
        await this.end(session, 'promotion_failed');
        throw problem(error.status ? error.message : 'Could not take control; browser recovery may be required', 409);
      } finally { if (session.promotionWork === work) session.promotionWork = undefined; }
    }
    if (session.mode !== 'control-starting') throw problem('Control request ended', 409);
    session.mode = 'control-pending';
    session.promotionAvailable = true;
    session.reconnectBy = Math.min(session.expiresAt, this.now() + this.promotionMs);
    session.promotionTimer = setTimeout(() => {
      if (session.mode === 'control-pending') void this.end(session, 'promotion_failed');
    }, Math.max(1, session.reconnectBy - this.now()));
    session.promotionTimer.unref();
    sendJson(res, 200, { mode: 'control-pending', password: session.credentials.control, generation: session.generation, reconnectBy: session.reconnectBy, ...this.viewerCapabilities(session) });
  }

  async focus(res, session) {
    if (session.mode !== 'control') throw problem('Take control before reading focus', 409);
    const generation = session.generation;
    let state;
    try { state = await this.supervisor.focusRead(session.ownedId); } catch { state = undefined; }
    if (session.mode !== 'control' || session.generation !== generation) throw problem('Control ended', 409);
    sendJson(res, 200, focusAnswer(state));
  }

  async clipboard(res, session, input) {
    if (session.mode !== 'control' || this.capabilities.clipboard !== 'utf8') throw problem('Take control before using the clipboard', 409);
    if (!input || !['read', 'write'].includes(input.action)) throw problem('Invalid clipboard action', 400);
    if (input.action === 'write' && typeof input.text !== 'string') throw problem('Clipboard text required', 400);
    if (input.action === 'write' && Buffer.byteLength(input.text, 'utf8') > 65536) throw problem('Clipboard text is too large', 413);
    const generation = session.generation;
    const work = Promise.resolve().then(() => input.action === 'read'
      ? this.supervisor.clipboardRead(session.ownedId)
      : this.supervisor.clipboardWrite(session.ownedId, input.text));
    session.clipboardWork.add(work);
    try {
      const result = await work;
      if (session.mode !== 'control' || session.generation !== generation) throw problem('Clipboard control ended', 409);
      if (input.action === 'read') {
        if (typeof result?.text !== 'string' || Buffer.byteLength(result.text, 'utf8') > 65536) throw problem('Clipboard text is unavailable or too large', 413);
        sendJson(res, 200, { text: result.text });
      } else sendJson(res, 200, { written: true });
    } finally { session.clipboardWork.delete(work); }
  }

  async upgrade(req, socket, head) {
    let session;
    let reserved = false;
    let upstream;
    let attached = false;
    let abandoned = false;
    const controller = new AbortController();
    const onRawClose = () => {
      abandoned = true;
      controller.abort(new Error('Viewer disconnected during VNC connection'));
      if (upstream && !attached) upstream.destroy();
      if (session && reserved && !attached) {
        session.connecting = false;
        void (session.mode === 'control-pending' ? this.end(session, 'promotion_failed') : this.demote(session, 'unexpected_disconnect'));
      }
    };
    socket.once('close', onRawClose);
    try {
      const path = new URL(req.url, 'http://localhost').pathname;
      const prefix = this.prefix;
      const route = path.match(new RegExp('^' + `${prefix}` + '([a-f0-9]{32})/stream/(\\d+)$'));
      if (!route) throw problem('Not found', 404);
      if (!this.originAllowed(req)) throw problem('Origin denied', 403);
      session = this.sessionFor(route[1]);
      this.authorize(req, session);
      this.observeIngress(req, session);
      const generation = Number(route[2]);
      if (!Number.isSafeInteger(generation) || generation !== session.generation) throw problem('Stale stream generation', 409);
      if (session.socket || session.connecting) throw problem('A viewer is already connected', 409);
      if (session.mode === 'control-pending') {
        if (!session.promotionAvailable || this.now() > session.reconnectBy) throw problem('Control promotion expired', 409);
        session.promotionAvailable = false;
      } else if (session.mode !== 'watch') throw problem('Stream unavailable', 409);
      session.connecting = true;
      reserved = true;
      const connectTask = Promise.resolve().then(() => this.upstreamConnect({ path: session.endpoint.path, signal: controller.signal }));
      connectTask.then((late) => { if (abandoned) late?.destroy?.(); }, () => {});
      let timer;
      try {
        upstream = await Promise.race([
          connectTask,
          new Promise((_, reject) => {
            timer = setTimeout(() => {
              abandoned = true;
              controller.abort(new Error('VNC connection timed out'));
              reject(problem('VNC server unavailable', 502));
            }, this.upstreamConnectMs);
            timer.unref();
          }),
        ]);
      } catch (error) {
        if (error.status) throw error;
        throw problem('VNC server unavailable', abandoned && socket.destroyed ? 499 : 502);
      } finally { clearTimeout(timer); }
      if (abandoned || socket.destroyed) { upstream?.destroy?.(); throw problem('Viewer disconnected', 499); }
      if (!upstream || typeof upstream.write !== 'function' || typeof upstream.destroy !== 'function') {
        upstream?.destroy?.(); throw problem('VNC server unavailable', 502);
      }
      if (['ending', 'ended', 'cleanup_failed'].includes(session.mode) || generation !== session.generation || session.expiresAt <= this.now()) {
        upstream.destroy(); throw problem('Probe access ended', 410);
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        attached = true;
        socket.off('close', onRawClose);
        this.attach(session, ws, upstream);
      });
    } catch (error) {
      abandoned = true;
      controller.abort(error);
      if (upstream && !attached) upstream.destroy();
      socket.off('close', onRawClose);
      if (session && reserved) {
        session.connecting = false;
        if (!['ending', 'ended', 'cleanup_failed'].includes(session.mode)) {
          const reason = session.mode === 'control-pending' ? 'promotion_failed' : error.status === 499 ? 'unexpected_disconnect' : 'stream_failed';
          void (reason === 'unexpected_disconnect' ? this.demote(session, reason) : this.end(session, reason));
        }
      }
      rejectUpgrade(socket, error.status || 500, error.status ? error.message : 'Upgrade failed');
    }
  }

  attach(session, ws, upstream) {
    session.connecting = false;
    session.socket = ws;
    session.upstream = upstream;
    ws.probeSession = session;
    ws.alive = true;
    ws.on('pong', () => {
      ws.alive = true;
      if (ws.expectedClose || ws.probePingAt === undefined) return;
      const elapsed = this.monotonicNow() - ws.probePingAt;
      ws.probePingAt = undefined;
      if (!Number.isFinite(elapsed) || elapsed < 0) return;
      session.transport.rttSamples.push(elapsed);
      if (session.transport.rttSamples.length > 32) session.transport.rttSamples.shift();
    });
    if (session.mode === 'control-pending') {
      clearTimeout(session.promotionTimer);
      session.promotionTimer = undefined;
      session.mode = 'control';
    }
    let settled = false;
    const unexpected = (viewer) => () => {
      if (settled) return;
      settled = true;
      const clear = () => {
        if (session.socket === ws) session.socket = undefined;
        if (session.upstream === upstream) session.upstream = undefined;
        upstream.destroy();
      };
      if (ws.expectedClose || ['ending', 'ended', 'cleanup_failed'].includes(session.mode)) { clear(); return; }
      void (viewer ? this.demote(session, 'unexpected_disconnect') : this.end(session, 'unexpected_disconnect')).finally(clear);
    };
    upstream.on('data', (chunk) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      this.observeBuffer(session, ws);
      if (ws.bufferedAmount > MAX_BUFFERED) { ws.terminate(); return; }
      upstream.pause?.();
      session.transport.viewerBytesSent = Math.min(Number.MAX_SAFE_INTEGER, session.transport.viewerBytesSent + chunk.byteLength);
      ws.send(chunk, { binary: true }, () => upstream.resume?.());
      this.observeBuffer(session, ws);
    });
    upstream.once('error', unexpected(false));
    upstream.once('close', unexpected(false));
    ws.on('message', (data, isBinary) => {
      if (!isBinary || upstream.destroyed) { ws.close(1003, 'binary RFB required'); return; }
      session.transport.viewerBytesReceived = Math.min(Number.MAX_SAFE_INTEGER, session.transport.viewerBytesReceived + data.byteLength);
      if (!upstream.write(data)) {
        ws._socket?.pause();
        upstream.once('drain', () => ws._socket?.resume());
      }
    });
    ws.once('error', unexpected(true));
    ws.once('close', unexpected(true));
  }

  demote(session, reason) {
    if (session.mode === 'demoting') return session.demoteDone;
    if (!['watch', 'control'].includes(session.mode) || typeof this.supervisor.demote !== 'function' || this.closed) return this.end(session, reason);
    session.mode = 'demoting';
    session.generation++;
    if (session.socket) { session.socket.expectedClose = true; session.socket.terminate(); }
    session.upstream?.destroy();
    session.socket = session.upstream = undefined;
    const work = (async () => {
      await Promise.allSettled([...session.clipboardWork]);
      const registration = validRegistration(await this.supervisor.demote({ ownedId: session.ownedId, probeId: session.id, expiresAt: session.expiresAt, reason }));
      if (session.mode !== 'demoting') return;
      session.endpoint = registration.endpoint; session.credentials = registration.credentials;
      session.mode = 'watch';
    })();
    session.demoteWork = work;
    // runCleanup awaits demoteWork, never demoteDone, which itself calls end().
    session.demoteDone = work.catch(() => {}).then(() => {
      if (session.demoteWork === work) session.demoteWork = undefined;
      if (session.mode === 'demoting') return this.end(session, reason);
    });
    return session.demoteDone;
  }

  heartbeat() {
    for (const ws of this.wss.clients) {
      if (!ws.alive) { ws.terminate(); continue; }
      ws.alive = false;
      this.observeBuffer(ws.probeSession, ws);
      ws.probePingAt = this.monotonicNow();
      try { ws.ping(); this.observeBuffer(ws.probeSession, ws); } catch { ws.terminate(); }
    }
  }

  async end(session, reason) {
    session.reason ||= reason;
    session.endingReason ||= reason;
    if (session.mode === 'ended') return;
    if (session.mode === 'creating' || !session.creationDone && session.creation) {
      session.mode = 'ending';
      await session.creation.catch(() => {});
      return session.cleanupInFlight;
    }
    if (session.mode === 'cleanup_failed') return;
    return this.runCleanup(session, session.reason);
  }

  async runCleanup(session, reason) {
    if (session.cleanupInFlight) return session.cleanupInFlight;
    if (session.mode === 'ended') return;
    session.reason ||= reason;
    session.mode = 'ending';
    delete session.inviteHash;
    clearTimeout(session.promotionTimer);
    if (session.socket) {
      session.socket.expectedClose = true;
      session.socket.terminate();
    }
    session.upstream?.destroy();
    const attempt = (async () => {
      let verified = false;
      try { await this.supervisor.cancelPromotion?.(session.ownedId); } catch {}
      await session.promotionWork?.catch(() => {});
      await session.demoteWork?.catch(() => {});
      await Promise.allSettled([...session.clipboardWork]);
      try { await this.supervisor.destroy(session.ownedId, { reason: session.reason }); } catch {}
      try { verified = await this.supervisor.verifyExited(session.ownedId) === true; } catch {}
      session.endpoint = undefined;
      session.credentials = undefined;
      const mode = verified ? 'ended' : 'cleanup_failed';
      try { await this.onEnded?.(session, { ...this.status(session.id), mode }); }
      catch { verified = false; }
      session.mode = verified ? 'ended' : 'cleanup_failed';
      if (verified) {
        session.endedAt = this.now();
        if (session.published && !NO_VIEWER_GRACE.has(session.reason)) session.graceUntil = this.monotonicNow() + this.endedGraceMs;
      }
    })();
    session.cleanupInFlight = attempt;
    try { await attempt; }
    finally { if (session.cleanupInFlight === attempt) session.cleanupInFlight = undefined; this.enforceGate(); }
  }

  async retryCleanup(id) {
    const session = this.sessionFor(id);
    if (session.mode === 'ended') return { mode: 'ended', reason: session.reason };
    if (session.mode === 'ending') await session.cleanupInFlight;
    else if (session.mode === 'cleanup_failed') await this.runCleanup(session, session.reason || 'cleanup_retry');
    else throw new Error('Cleanup retry is only available after access has ended');
    return { mode: session.mode, reason: session.reason };
  }

  // A closed tab or a phone gone to sleep leaves a claimed handoff with no viewer, holding its x11vnc until the
  // link expires (up to 30 minutes). It ends once no viewer has been attached for abandonMs, ten minutes by
  // default: long enough to switch to an authenticator or mail app on the phone and come back, and far longer than
  // a reload or a short network drop, both of which come back with the same cookie. The window is measured on the
  // monotonic clock, so a wall-clock step can neither end a handoff early nor keep it.
  unattended(session) {
    return session.mode === 'watch' && Boolean(session.sessionHash) && !session.socket && !session.connecting;
  }

  async sweep() {
    this.enforceGate();
    const work = [], now = this.now();
    for (const session of this.sessions.values()) {
      // An ended session answers a late Done or page load with "ended" for a while, then goes. A cleanup_failed one stays retryable.
      if (session.mode === 'ended') { session.endedAt ??= now; if (now - session.endedAt >= this.endedRetentionMs) this.sessions.delete(session.id); continue; }
      if (['ending', 'ended', 'cleanup_failed'].includes(session.mode)) continue;
      if (session.expiresAt <= now) { work.push(this.end(session, 'expired')); continue; }
      if (!this.unattended(session)) { delete session.unattendedSince; continue; }
      const elapsed = this.monotonicNow();
      session.unattendedSince ??= elapsed;
      if (elapsed - session.unattendedSince >= this.abandonMs) work.push(this.end(session, 'abandoned'));
    }
    await Promise.allSettled(work);
  }

  async close() {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.closePromise = (async () => {
      clearInterval(this.expiryTimer); clearInterval(this.heartbeatTimer);
      const work = [];
      for (const session of this.sessions.values()) {
        if (session.mode === 'cleanup_failed') work.push(this.runCleanup(session, session.reason || 'gateway_shutdown'));
        else if (session.mode !== 'ended') work.push(this.end(session, 'gateway_shutdown'));
      }
      await Promise.allSettled(work);
      await Promise.allSettled([...this.creations]);
      for (const ws of this.wss.clients) ws.terminate();
      this.wss.close();
      await closeServer(this.server, this.upgradeSockets, this.closeGraceMs);
    })();
    return this.closePromise;
  }
}

export const noVncProbePrefix = PREFIX;
