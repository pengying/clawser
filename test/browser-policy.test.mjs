import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as policyModule from '../src/browser-policy.mjs';

const currentConfig = () => ({ commands: { ownerAllowFrom: ['telegram:6630894248', 'whatsapp:+16502841993'] }, browser: { defaultProfile: 'daily', profiles: {
  daily: { cdpUrl: 'http://127.0.0.1:9222', attachOnly: true },
  other: { cdpUrl: 'http://127.0.0.1:9223', attachOnly: true },
} } });
const identity = () => ({ sessionKey: 'agent:main:googlechat:group:spaces/demo', sessionId: 'incarnation', runId: 'run', toolCallId: 'call', requester: { senderIsOwner: true, senderId: 'owner', channel: 'googlechat' } });
const administrativeIdentity = () => ({ sessionKey: 'agent:fixture:main', sessionId: 'incarnation', runId: 'admin-run', toolCallId: 'admin-call', requester: { senderIsOwner: true, channel: 'webchat' } });
const event = params => ({ toolName: 'browser', params: { action: 'snapshot', target: 'host', ...params } });
function fixture() {
  let config = currentConfig(), available = true, drift = 0;
  const pluginConfig = { ownerGroupSessions: ['agent:main:googlechat:group:spaces/demo'] };
  const api = { pluginConfig, config: currentConfig(), runtime: { config: { current: () => config } } };
  const guard = policyModule.createBrowserBindingGuard(api, { onDrift: () => { drift++; } });
  guard.pin();
  const policy = policyModule.createBrowserAccessPolicy({ api, binding: guard, assertAvailable() { if (!available) throw new Error('service unavailable'); } });
  return { api, guard, policy, get config() { return config; }, set config(value) { config = value; }, set available(value) { available = value; }, get drift() { return drift; } };
}
test('verified per-turn owner can use the pinned host browser and aliases; subsequent member cannot', () => {
  const f = fixture(), ctx = identity();
  assert.equal(f.policy.id, 'clawser-browser-access');
  for (const toolName of ['browser', 'node_browser_1', 'tools.browser', 'browser_2']) assert.equal(f.policy.evaluate({ ...event(), toolName }, ctx), undefined);
  ctx.requester.senderIsOwner = false;
  const denied = f.policy.evaluate(event({ owner: true, senderIsOwner: true, requester: { senderIsOwner: true } }), ctx);
  assert.equal(denied.allow, false); assert.match(denied.reason, /owner/i); assert.doesNotMatch(denied.reason, /9222|daily/);
  assert.equal(f.policy.evaluate({ toolName: 'browser_handoff' }, {}), undefined);
});

test('authenticated administrative main context permits an absent sender ID while retaining per-turn ownership', () => {
  const f = fixture();
  for (const ctx of [administrativeIdentity(), { ...administrativeIdentity(), channelId: 'webchat' }]) assert.equal(f.policy.evaluate(event(), ctx), undefined);
  const member = administrativeIdentity(); member.requester.senderIsOwner = false;
  assert.equal(f.policy.evaluate(event({ owner: true, senderIsOwner: true }), member).allow, false);
  const telegram = { ...administrativeIdentity(), sessionKey: 'agent:main:telegram:direct:1', requester: { senderIsOwner: true, channel: 'telegram' } };
  assert.equal(f.policy.evaluate(event(), telegram).allow, false);
  telegram.requester.senderId = 'native-owner';
  assert.equal(f.policy.evaluate(event(), telegram), undefined);
});

test('administrative main exception rejects malformed sender identity, channel and incomplete lifecycle', () => {
  const f = fixture();
  const denied = ctx => assert.equal(f.policy.evaluate(event(), ctx)?.allow, false);
  for (const value of [undefined, null, '', ' ', 0, {}, []]) {
    const ctx = administrativeIdentity(); ctx.requester.senderId = value; denied(ctx);
  }
  const inherited = administrativeIdentity(); inherited.requester = Object.assign(Object.create({ senderId: undefined }), inherited.requester); denied(inherited);
  for (const value of [undefined, null, false, 'true', 1]) {
    const ctx = administrativeIdentity(); ctx.requester.senderIsOwner = value; denied(ctx);
  }
  for (const channel of [undefined, null, '', 'telegram', 'googlechat', 'Webchat']) {
    const ctx = administrativeIdentity(); ctx.requester.channel = channel; denied(ctx);
  }
  for (const channelId of [undefined, null, '', 'telegram', 'main']) denied({ ...administrativeIdentity(), channelId });
  for (const field of ['sessionKey', 'sessionId', 'runId', 'toolCallId']) {
    const ctx = administrativeIdentity(); delete ctx[field]; denied(ctx);
  }
  for (const sessionKey of ['agent:fixture:main:thread:child', 'agent:fixture:MAIN', 'agent:fixture:main\n', 'agent:fixture:telegram:direct:1', 'agent:main:googlechat:group:spaces/demo', 'agent:fixture:cron:job', 'agent:fixture:subagent:child']) denied({ ...administrativeIdentity(), sessionKey });
});

test('administrative main authority preserves profile, routing, availability and retired binding checks', () => {
  const f = fixture();
  for (const params of [{ target: 'node' }, { target: 'sandbox' }, { profile: 'other' }, { cdpUrl: 'http://localhost:9999' }, { executablePath: '/untrusted/chrome' }, { action: 'start' }]) assert.equal(f.policy.evaluate(event(params), administrativeIdentity())?.allow, false);
  f.available = false;
  assert.equal(f.policy.evaluate(event(), administrativeIdentity()).allow, false);
  f.available = true;
  f.config.browser.defaultProfile = 'other';
  assert.equal(f.policy.evaluate(event(), administrativeIdentity()).allow, false);
  f.config = currentConfig();
  assert.equal(f.policy.evaluate(event(), administrativeIdentity()).allow, false);
});
test('native policy rejects incomplete host identity and disallowed sessions', () => {
  const f = fixture();
  for (const field of ['sessionKey', 'sessionId', 'runId', 'toolCallId']) {
    const ctx = identity(); delete ctx[field]; assert.equal(f.policy.evaluate(event(), ctx).allow, false);
  }
  for (const patch of [undefined, {}, { senderIsOwner: true, senderId: 'owner' }, { senderIsOwner: true, senderId: ' ', channel: 'googlechat' }]) assert.equal(f.policy.evaluate(event(), { ...identity(), requester: patch }).allow, false);
  for (const sessionKey of ['agent:main:googlechat:group:spaces/other', 'agent:main:subagent:child', 'agent:main:cron:job']) assert.equal(f.policy.evaluate(event(), { ...identity(), sessionKey }).allow, false);
  assert.equal(f.policy.evaluate(event(), { ...identity(), sessionKey: 'agent:main:telegram:direct:1' }), undefined);
});
test('routing is confined to the pinned host profiles and cannot select alternative browser state', () => {
  const f = fixture();
  for (const params of [{ target: 'node' }, { target: 'sandbox' }, { target: '' }, { target: 'HOST' }, { target: null }, { profile: 'other' }, { profile: 'user' }, { profile: '' }, { profile: ' daily ' }, { node: 'remote' }, { baseUrl: 'http://localhost:9999' }, { cdpUrl: 'http://localhost:9999' }, { endpoint: 'http://localhost:9999' }, { browser: 'chrome' }, { systemProfile: 'Default' }, { into: 'other' }, { dashboard: 'other' }, { action: 'start' }, { action: 'create-profile' }, { action: 'importprofile' }, { action: 'profiles' }]) {
    assert.equal(f.policy.evaluate(event(params), identity())?.allow, false, JSON.stringify(params));
  }
  for (const action of ['tabs', 'open', 'snapshot', 'act', 'navigate', 'close']) assert.equal(f.policy.evaluate(event({ action }), identity()), undefined);
});
test('a call without a target is routed to the pinned host browser instead of refused', () => {
  const f = fixture();
  for (const ctx of [identity(), administrativeIdentity()]) {
    const params = { action: 'tabs', profile: 'daily' };
    const decision = f.policy.evaluate({ toolName: 'browser', params }, ctx);
    assert.deepEqual(decision, { params: { action: 'tabs', profile: 'daily', target: 'host' } });
    assert.equal(params.target, undefined, 'the original call is not mutated');
  }
  const member = identity(); member.requester.senderIsOwner = false;
  assert.equal(f.policy.evaluate({ toolName: 'browser', params: { action: 'tabs' } }, member).allow, false);
  for (const params of [{ action: 'tabs', profile: 'other' }, { action: 'tabs', cdpUrl: 'http://localhost:9999' }, { action: 'start' }])
    assert.equal(f.policy.evaluate({ toolName: 'browser', params }, identity()).allow, false, JSON.stringify(params));
});
test('a refused profile listing tells the agent which call to make instead', () => {
  const reason = fixture().policy.evaluate(event({ action: 'profiles' }), identity()).reason;
  assert.match(reason, /action="tabs"/); assert.match(reason, /target="host"/); assert.match(reason, /profile="daily"/);
});
test('current configuration API and service faults deny before native I/O without snapshot fallback', () => {
  const f = fixture(); f.available = false;
  assert.equal(f.policy.evaluate(event(), identity()).allow, false);
  f.available = true;
  for (const value of [() => { throw new Error('offline'); }, () => ({}), undefined]) {
    f.api.runtime.config.current = value; assert.equal(f.policy.evaluate(event(), identity()).allow, false);
  }
});
test('default, endpoint and eligibility drift invalidate one service generation permanently', () => {
  for (const mutate of [config => { config.browser.defaultProfile = 'other'; }, config => { config.browser.profiles.daily.cdpUrl = 'http://127.0.0.1:9555'; }, config => { config.browser.profiles.daily.attachOnly = false; }]) {
    const f = fixture(); mutate(f.config);
    assert.equal(f.policy.evaluate(event(), identity()).allow, false); assert.equal(f.drift, 1);
    f.config = currentConfig(); assert.equal(f.policy.evaluate(event(), identity()).allow, false); assert.equal(f.drift, 1);
  }
});
test('missing profile follows native current default even for explicit noVNC profile selection', () => {
  const f = fixture(); f.api.pluginConfig.desktop = { enabled: true, profile: 'other' }; f.guard.pin();
  assert.equal(f.policy.evaluate(event(), identity()).allow, false);
  assert.equal(f.policy.evaluate(event({ profile: 'other' }), identity()), undefined);
});

test('plugin manifest declares the trusted policy capability for normal native acceptance', async () => {
  const { readFile } = await import('node:fs/promises');
  const manifest = JSON.parse(await readFile(new URL('../openclaw.plugin.json', import.meta.url), 'utf8'));
  assert.deepEqual(manifest.contracts.trustedToolPolicies, ['clawser-browser-access']);
  assert.doesNotMatch(manifest.configSchema.properties.desktop.description, /Legacy tab sharing is the default/);
});
test('live plugin settings compare with SDK schema defaults and still detect changed operator settings', () => {
  const f = fixture();
  f.api.pluginConfig = { port: 18796, ownerGroupSessions: [], desktop: { enabled: false }, funnel: { enabled: false, httpsPort: 10000 }, cloudflare: { enabled: false, startupTimeoutMs: 90000 } };
  f.config.plugins = { entries: { 'browser-handoff': { enabled: true, config: { desktop: {}, funnel: {}, cloudflare: {} } } } };
  assert.doesNotThrow(() => f.guard.pin());
  const ctx = { ...identity(), sessionKey: 'agent:main:telegram:direct:1' };
  assert.equal(f.policy.evaluate(event(), ctx), undefined);
  f.config.plugins.entries['browser-handoff'].config.port = 19999;
  assert.equal(f.policy.evaluate(event(), ctx).allow, false); assert.equal(f.drift, 1);
});
test('removing or disabling the current plugin entry retires its pinned generation', () => {
  for (const remove of [entries => { delete entries['browser-handoff']; }, entries => { entries['browser-handoff'].enabled = false; }]) {
    const f = fixture();
    f.config.plugins = { entries: { 'browser-handoff': { enabled: true, config: f.api.pluginConfig } } };
    f.guard.pin(); remove(f.config.plugins.entries);
    assert.equal(f.policy.evaluate(event(), identity())?.allow, false);
    assert.equal(f.drift, 1);
  }
});
test('binding monitor checks at one-second intervals and stops once a generation is invalidated', () => {
  const f = fixture(); let tick, scheduled = 0, cleared = 0;
  const stop = policyModule.monitorBrowserBinding(f.guard, { setInterval(callback, ms) { tick = callback; scheduled++; assert.equal(ms, 1000); return { unref() {} }; }, clearInterval() { cleared++; } });
  assert.equal(scheduled, 1); tick(); assert.equal(cleared, 0);
  f.config.browser.defaultProfile = 'other'; tick(); assert.equal(f.drift, 1); assert.equal(cleared, 1);
  stop(); assert.equal(cleared, 1);
});
test('native page-text reads remain available on the pinned existing host connection', () => {
  const f = fixture();
  assert.equal(f.policy.evaluate(event({ action: 'text' }), identity()), undefined);
});

test('preparation snapshots intended host settings while mismatching current config stays unarmed and retryable', () => {
  const f = fixture(); f.api.config = structuredClone(f.config);
  f.api.config.plugins = { entries: { 'browser-handoff': { enabled: true, config: f.api.pluginConfig } } };
  f.config.plugins = { entries: { 'browser-handoff': { enabled: false, config: f.api.pluginConfig } } };
  const prepared = f.guard.prepare();
  assert.equal(Object.isFrozen(prepared.config.browser.profiles), true);
  assert.equal(f.guard.matches(prepared), false); assert.equal(f.drift, 0);
  f.config.plugins.entries['browser-handoff'].enabled = true;
  assert.equal(f.guard.matches(prepared), true); assert.doesNotThrow(() => f.guard.pin(prepared));
  assert.equal(f.guard.current().binding.profile, 'daily');
});
test('prepared browser settings retain only the selected binding inputs, excluding unrelated host secrets', () => {
  const f = fixture(); f.api.config = structuredClone(f.config);
  f.api.config.channels = { private: { token: 'unrelated-fixture-secret' } };
  f.api.config.plugins = { entries: { 'browser-handoff': { enabled: true, config: f.api.pluginConfig }, unrelated: { config: { token: 'other-fixture-secret' } } } };
  const prepared = f.guard.prepare();
  assert.equal(prepared.config.channels, undefined);
  assert.equal(prepared.config.plugins.entries.unrelated, undefined);
  assert.equal(prepared.config.browser.profiles.other, undefined);
  assert.equal(prepared.config.browser.profiles.daily.cdpUrl, 'http://127.0.0.1:9222');
});

// A background exec started in the owner's DM finishes, and its completion starts a turn there. OpenClaw marks it
// trigger "event", binds the owner's authority from the command's own requester, and names no sender ID. The shape
// below is what the Telegram DM thread of a configured owner gets.
const ownerDm = 'agent:main:telegram:direct:6630894248:thread:6630894248:17619';
const ownerEvent = (overrides = {}) => ({ sessionKey: ownerDm, sessionId: 'dm-incarnation', runId: 'event-run', toolCallId: 'browser-call', trigger: 'event',
  requester: { channel: 'telegram', accountId: 'default', senderIsOwner: true }, ...overrides });

test('a turn OpenClaw starts for the owner in the owner\'s own DM may use the browser', () => {
  const f = fixture();
  for (const sessionKey of [ownerDm, 'agent:main:telegram:direct:6630894248', 'agent:other:whatsapp:direct:+16502841993', 'agent:main:telegram:dm:6630894248'])
    assert.equal(f.policy.evaluate(event(), ownerEvent({ sessionKey })), undefined, sessionKey);
  for (const extra of [{ execRequestOwners: [{ runId: 'owner-run' }] }, { requester: { channel: 'internal', senderIsOwner: true } }, { channelId: 'telegram' }])
    assert.equal(f.policy.evaluate(event(), ownerEvent(extra)), undefined, JSON.stringify(extra));
  for (const toolName of ['node_browser_1', 'tools.browser', 'browser_2']) assert.equal(f.policy.evaluate({ ...event(), toolName }, ownerEvent()), undefined);
  // An omitted target is pinned to the host as for any owner turn, and routing stays confined.
  assert.deepEqual(f.policy.evaluate({ toolName: 'browser', params: { action: 'tabs' } }, ownerEvent()), { params: { action: 'tabs', target: 'host' } });
  for (const params of [{ target: 'node' }, { profile: 'other' }, { cdpUrl: 'http://localhost:9999' }, { action: 'start' }]) assert.equal(f.policy.evaluate(event(params), ownerEvent())?.allow, false, JSON.stringify(params));
});

test('an owner event turn keeps the availability and configuration checks', () => {
  const f = fixture(); f.available = false;
  assert.equal(f.policy.evaluate(event(), ownerEvent()).allow, false);
  f.available = true; f.config.browser.defaultProfile = 'other';
  assert.equal(f.policy.evaluate(event(), ownerEvent()).allow, false); assert.equal(f.drift, 1);
});

test('an event turn in a group chat is still refused, even one the owner may use the browser in', () => {
  const f = fixture(), group = 'agent:main:googlechat:group:spaces/demo';
  assert.equal(f.policy.evaluate(event(), { ...identity(), sessionKey: group }), undefined, 'the owner\'s own group turn keeps its access');
  for (const sessionKey of [group, 'agent:main:whatsapp:group:1@g.us', 'agent:main:slack:channel:c1', 'agent:main:telegram:group:6630894248'])
    assert.equal(f.policy.evaluate(event(), ownerEvent({ sessionKey }))?.allow, false, sessionKey);
});

test('an event turn is refused in someone else\'s DM or when it names another sender', () => {
  const f = fixture();
  for (const sessionKey of ['agent:main:telegram:direct:999', 'agent:main:telegram:direct:999:thread:999:1', 'agent:main:whatsapp:direct:6630894248', 'agent:main:googlechat:direct:6630894248', 'agent:main:telegram:direct:66308942480', 'agent:main:telegram:direct:*'])
    assert.equal(f.policy.evaluate(event(), ownerEvent({ sessionKey }))?.allow, false, sessionKey);
  for (const requester of [{ channel: 'telegram', senderIsOwner: false }, { channel: 'telegram', senderId: '999' }, { channel: 'telegram', senderIsOwner: false, senderId: '999' },
    { channel: 'telegram', senderIsOwner: true, senderId: '' }, { channel: 'telegram', senderIsOwner: true, senderId: undefined }, { channel: 'telegram', senderIsOwner: true, senderId: null }])
    assert.equal(f.policy.evaluate(event(), ownerEvent({ requester }))?.allow, false, JSON.stringify(requester));
});

test('an event turn without host owner provenance tied to the owner\'s DM is refused', () => {
  const f = fixture();
  const denied = (overrides, label) => assert.equal(f.policy.evaluate(event(), ownerEvent(overrides))?.allow, false, label);
  for (const trigger of [undefined, 'user', 'cron', 'heartbeat', 'memory', 'Event']) denied({ trigger }, String(trigger));
  for (const requester of [undefined, null, 'owner', {}, { channel: 'telegram' }, { channel: 'telegram', senderIsOwner: 'true' }, { channel: 'telegram', senderIsOwner: 1 }, { senderIsOwner: true }, { channel: ' ', senderIsOwner: true }])
    denied({ requester }, JSON.stringify(requester));
  for (const field of ['sessionKey', 'sessionId', 'runId', 'toolCallId']) denied({ [field]: undefined }, field);
  for (const sessionKey of ['agent:main:main', 'agent:main:telegram:direct:6630894248:subagent:x', 'agent:main:cron:job', 'agent:main:subagent:child', 'agent:main:hook:inbox', 'agent:main:telegram:direct:6630894248:cron:x', 'agent:main:telegram:direct:6630894248\n', ' agent:main:telegram:direct:6630894248'])
    denied({ sessionKey }, sessionKey);
  // The owner list comes from the current config; without it, or with only a wildcard, nobody's DM qualifies.
  for (const commands of [undefined, {}, { ownerAllowFrom: [] }, { ownerAllowFrom: ['*'] }, { ownerAllowFrom: 'telegram:6630894248' }, { ownerAllowFrom: ['6630894248'] }, { ownerAllowFrom: ['telegram:*'] }]) {
    f.config.commands = commands; denied({}, JSON.stringify(commands));
  }
  f.config = currentConfig();
  f.api.runtime.config.current = () => { throw new Error('offline'); };
  denied({}, 'unreadable config');
});

test('a refused call is logged by the shape of its host context, without identifiers', () => {
  const f = fixture(), lines = [];
  f.api.logger = { info: line => lines.push(line) };
  f.policy.evaluate(event(), ownerEvent({ sessionKey: 'agent:main:telegram:direct:999', requester: { channel: 'telegram', senderIsOwner: false }, execRequestOwners: [{ runId: 'owner-run' }] }));
  f.policy.evaluate(event(), { ...ownerEvent({ trigger: 'Ev\nil' }), runId: undefined });
  assert.equal(f.policy.evaluate(event(), ownerEvent()), undefined);
  assert.equal(lines.length, 2);
  assert.deepEqual(JSON.parse(lines[0].slice(lines[0].indexOf('{'))), { trigger: 'event', senderIsOwner: false, senderId: 'absent', channel: true, execRequestOwners: 1, session: 'direct', missing: [] });
  assert.deepEqual(JSON.parse(lines[1].slice(lines[1].indexOf('{'))), { trigger: 'other', senderIsOwner: true, senderId: 'absent', channel: true, execRequestOwners: 0, session: 'direct', missing: ['runId'] });
  for (const line of lines) assert.doesNotMatch(line, /999|6630894248|owner-run|event-run|dm-incarnation/);
});

test('non-browser tools are never refused or broken by malformed host context', () => {
  const f = fixture();
  for (const ctx of [undefined, null, {}, { requester: null }, { requester: 'x', trigger: 'event' }, ownerEvent({ execRequestOwners: [null, 1] })])
    for (const toolName of ['exec', 'read', 'browser_handoff']) assert.equal(f.policy.evaluate({ toolName, params: {} }, ctx), undefined);
});
